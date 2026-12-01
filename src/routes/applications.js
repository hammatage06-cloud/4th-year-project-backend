import { Router } from "express";
import rateLimit from "express-rate-limit";
import { z } from "zod";
import { decryptEnvironment, encryptEnvironment, redactSecrets } from "../crypto.js";
import { env } from "../config.js";
import { pool } from "../db.js";
import { deploymentQueue } from "../queue.js";
import {
  analyzeDirectory,
  cloneRepository,
  removeWorkspace,
} from "../services/repository.js";
import {
  getMetrics,
  getPodLogs,
  getPods,
} from "../services/kubernetes.js";
import {
  analyzeSchema,
  appCreateSchema,
  configSchema,
  parseGitHubRepo,
} from "../validation.js";

const router = Router();
const ID_SCHEMA = z.string().uuid();
const analyzeLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  limit: 20,
  standardHeaders: "draft-7",
  legacyHeaders: false,
  message: { error: "Repository analysis limit reached. Try again later." },
});
const activeDeploymentStatuses = ["pending", "cloning", "analyzing", "building", "deploying", "health_check"];
const activeApplicationStatuses = [...activeDeploymentStatuses, "BUILDING", "DEPLOYING", "STOPPING"];

function apiDeploymentStatus(status) {
  if (status === "cloning") return "CLONING";
  if (status === "analyzing") return "ANALYZING";
  if (status === "building") return "BUILDING";
  if (status === "deploying") return "DEPLOYING";
  if (status === "health_check") return "HEALTH_CHECK";
  const statuses = {
    pending: "QUEUED",
    running: "RUNNING",
    failed: "FAILED",
    cancelled: "CANCELLED",
    superseded: "SUPERSEDED",
  };
  return statuses[status] || String(status).toUpperCase();
}

function apiApplicationStatus(status) {
  if (activeDeploymentStatuses.includes(status)) return apiDeploymentStatus(status);
  return String(status || "CREATED").toUpperCase();
}

function serializeApplication(row) {
  return {
    id: row.id,
    name: row.name,
    repo: row.repo,
    branch: row.branch,
    port: row.port,
    profile: row.profile,
    framework: row.framework,
    build_command: row.build_command,
    start_command: row.start_command,
    environment_keys: row.environment_keys || [],
    status: apiApplicationStatus(row.status),
    url: row.status === "STOPPED" ? null : row.public_url,
    created_at: row.created_at,
  };
}

async function findApplication(req, res, id) {
  const parsed = ID_SCHEMA.safeParse(id);
  if (!parsed.success) {
    res.status(400).json({ error: "Application ID is invalid." });
    return null;
  }
  const result = await pool.query(
    `SELECT a.*
       FROM applications a
      WHERE a.id = $1 AND a.deleted_at IS NULL
        AND ($2::text = 'admin' OR a.owner_id = $3)`,
    [parsed.data, req.user.role, req.user.sub],
  );
  if (!result.rowCount) {
    res.status(404).json({ error: "Application not found." });
    return null;
  }
  return result.rows[0];
}

async function writeAudit(userId, action, detail) {
  await pool.query(
    "INSERT INTO audit_logs (user_id, action, detail) VALUES ($1, $2, $3)",
    [userId, action, detail],
  );
}

async function queueDeployment(app, userId, res) {
  const client = await pool.connect();
  let deployment;
  let previousStatus;
  try {
    await client.query("BEGIN");
    const locked = await client.query(
      "SELECT id, status FROM applications WHERE id = $1 AND deleted_at IS NULL FOR UPDATE",
      [app.id],
    );
    if (!locked.rowCount) {
      await client.query("ROLLBACK");
      return res.status(404).json({ error: "Application not found." });
    }
    if (activeApplicationStatuses.includes(locked.rows[0].status)) {
      await client.query("ROLLBACK");
      return res.status(409).json({ error: "A deployment is already in progress." });
    }
    if (["DELETING", "DELETED", "DELETE_FAILED", "STOPPING"].includes(locked.rows[0].status)) {
      await client.query("ROLLBACK");
      return res.status(409).json({ error: "This application cannot be deployed in its current state." });
    }
    previousStatus = locked.rows[0].status;
    const inserted = await client.query(
      `INSERT INTO deployments (application_id, status)
       VALUES ($1, 'pending')
       RETURNING id, status, queued_at`,
      [app.id],
    );
    deployment = inserted.rows[0];
    await client.query("UPDATE applications SET status = 'pending' WHERE id = $1", [app.id]);
    await client.query(
      "INSERT INTO audit_logs (user_id, action, detail) VALUES ($1, 'app.deploy.queued', $2)",
      [userId, app.name],
    );
    await client.query("COMMIT");
  } catch (error) {
    await client.query("ROLLBACK");
    throw error;
  } finally {
    client.release();
  }
  try {
    await deploymentQueue.add("deploy", { deploymentId: deployment.id }, { jobId: deployment.id });
  } catch (error) {
    await pool.query(
      "UPDATE deployments SET status = 'failed', error = 'Deployment queue is unavailable.', finished_at = now() WHERE id = $1",
      [deployment.id],
    );
    await pool.query(
      "UPDATE applications SET status = $2 WHERE id = $1 AND status = 'pending'",
      [app.id, previousStatus],
    );
    return res.status(503).json({ error: "Could not queue the deployment. Try again shortly." });
  }
  return res.status(202).json({
    id: deployment.id,
    status: apiDeploymentStatus(deployment.status),
    queued_at: deployment.queued_at,
  });
}

router.post("/analyze", analyzeLimiter, async (req, res) => {
  const parsed = analyzeSchema.safeParse(req.body);
  if (!parsed.success) {
    return res.status(400).json({
      error: "Invalid repository details.",
      details: parsed.error.issues.map((issue) => `${issue.path.join(".")}:${issue.message}`),
    });
  }
  let workspace;
  try {
    const cloned = await cloneRepository(parsed.data.repo, parsed.data.branch);
    workspace = cloned.workspace;
    return res.json({
      ...await analyzeDirectory(cloned.source),
      repo: cloned.repo,
      branch: parsed.data.branch,
    });
  } finally {
    await removeWorkspace(workspace);
  }
});

router.get("/", async (req, res) => {
  const result = await pool.query(
    `SELECT a.*
       FROM applications a
      WHERE a.deleted_at IS NULL
        AND ($1::text = 'admin' OR a.owner_id = $2)
      ORDER BY a.created_at DESC`,
    [req.user.role, req.user.sub],
  );
  return res.json(result.rows.map(serializeApplication));
});

router.post("/", async (req, res) => {
  const parsed = appCreateSchema.safeParse(req.body);
  if (!parsed.success) {
    return res.status(400).json({
      error: "Invalid application configuration.",
      details: parsed.error.issues.map((issue) => `${issue.path.join(".")}:${issue.message}`),
    });
  }
  let repo;
  try {
    repo = parseGitHubRepo(parsed.data.repo).repo;
  } catch (error) {
    return res.status(400).json({ error: error.message });
  }
  if (req.user.role !== "admin") {
    const count = await pool.query(
      "SELECT count(*)::int AS count FROM applications WHERE owner_id = $1 AND deleted_at IS NULL",
      [req.user.sub],
    );
    if (count.rows[0].count >= 3) {
      return res.status(429).json({ error: "Application limit reached (3)." });
    }
  }
  const ciphertext = encryptEnvironment(parsed.data.environment);
  try {
    const result = await pool.query(
      `INSERT INTO applications
       (owner_id, name, repo, branch, port, profile, framework, build_command,
        start_command, environment_keys, environment_ciphertext, status)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, 'CREATED')
       RETURNING *`,
      [
        req.user.sub,
        parsed.data.name,
        repo,
        parsed.data.branch,
        parsed.data.port,
        parsed.data.profile,
        parsed.data.framework,
        parsed.data.build_command,
        parsed.data.start_command,
        Object.keys(parsed.data.environment),
        ciphertext,
      ],
    );
    await writeAudit(req.user.sub, "app.create", parsed.data.name);
    return res.status(201).json(serializeApplication(result.rows[0]));
  } catch (error) {
    if (error.code === "23505") return res.status(409).json({ error: "Application name already taken." });
    throw error;
  }
});

router.get("/:id", async (req, res) => {
  const app = await findApplication(req, res, req.params.id);
  if (!app) return;
  const result = await pool.query(
    `SELECT id, status, image, error, queued_at, started_at, finished_at
       FROM deployments WHERE application_id = $1
      ORDER BY queued_at DESC LIMIT 20`,
    [app.id],
  );
  const deployments = result.rows.map((deployment) => ({
    ...deployment,
    status: apiDeploymentStatus(deployment.status),
    run_url: null,
  }));
  return res.json({
    ...serializeApplication(app),
    deployments,
  });
});

router.post("/:id/deploy", async (req, res) => {
  const app = await findApplication(req, res, req.params.id);
  if (!app) return;
  return queueDeployment(app, req.user.sub, res);
});

router.post("/:id/restart", async (req, res) => {
  const app = await findApplication(req, res, req.params.id);
  if (!app) return;
  return queueDeployment(app, req.user.sub, res);
});

router.post("/:id/stop", async (req, res) => {
  const app = await findApplication(req, res, req.params.id);
  if (!app) return;
  if (app.status !== "RUNNING") {
    return res.status(409).json({ error: "Only a running application can be stopped." });
  }
  const updated = await pool.query(
    "UPDATE applications SET status = 'STOPPING' WHERE id = $1 AND status = 'RUNNING' RETURNING id",
    [app.id],
  );
  if (!updated.rowCount) return res.status(409).json({ error: "Application state changed. Refresh and try again." });
  try {
    await deploymentQueue.add("lifecycle", { applicationId: app.id, action: "stop" }, {
      jobId: `stop-${app.id}-${Date.now()}`,
      attempts: 3,
      backoff: { type: "exponential", delay: 3000 },
    });
  } catch {
    await pool.query(
      "UPDATE applications SET status = 'RUNNING' WHERE id = $1 AND status = 'STOPPING'",
      [app.id],
    );
    return res.status(503).json({ error: "Could not queue application stop. Try again shortly." });
  }
  await writeAudit(req.user.sub, "app.stop.queued", app.name);
  return res.status(202).json({ status: "STOPPING" });
});

router.patch("/:id/config", async (req, res) => {
  const parsed = configSchema.safeParse(req.body);
  if (!parsed.success) {
    return res.status(400).json({
      error: "Invalid application configuration.",
      details: parsed.error.issues.map((issue) => `${issue.path.join(".")}:${issue.message}`),
    });
  }
  const parsedId = ID_SCHEMA.safeParse(req.params.id);
  if (!parsedId.success) return res.status(400).json({ error: "Application ID is invalid." });
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    const found = await client.query(
      `SELECT * FROM applications
        WHERE id = $1 AND deleted_at IS NULL
          AND ($2::text = 'admin' OR owner_id = $3)
        FOR UPDATE`,
      [parsedId.data, req.user.role, req.user.sub],
    );
    if (!found.rowCount) {
      await client.query("ROLLBACK");
      return res.status(404).json({ error: "Application not found." });
    }
    const app = found.rows[0];
    if (activeApplicationStatuses.includes(app.status) || ["DELETING", "DELETED", "DELETE_FAILED"].includes(app.status)) {
      await client.query("ROLLBACK");
      return res.status(409).json({ error: "Configuration cannot be changed during an active deployment." });
    }
    const environment = {
      ...decryptEnvironment(app.environment_ciphertext),
      ...parsed.data.environment,
    };
    const result = await client.query(
      `UPDATE applications
          SET port = $2, profile = $3, framework = $4, build_command = $5,
              start_command = $6, environment_keys = $7, environment_ciphertext = $8
        WHERE id = $1 RETURNING *`,
      [
        app.id,
        parsed.data.port,
        parsed.data.profile,
        parsed.data.framework,
        parsed.data.build_command,
        parsed.data.start_command,
        Object.keys(environment),
        encryptEnvironment(environment),
      ],
    );
    await client.query(
      "INSERT INTO audit_logs (user_id, action, detail) VALUES ($1, 'app.config', $2)",
      [req.user.sub, app.name],
    );
    await client.query("COMMIT");
    return res.json(serializeApplication(result.rows[0]));
  } catch (error) {
    await client.query("ROLLBACK");
    throw error;
  } finally {
    client.release();
  }
});

router.delete("/:id", async (req, res) => {
  const app = await findApplication(req, res, req.params.id);
  if (!app) return;
  if (app.status === "DELETING") return res.status(202).json({ status: "DELETING" });
  await pool.query("UPDATE applications SET status = 'DELETING' WHERE id = $1", [app.id]);
  try {
    await deploymentQueue.add(
      "lifecycle",
      { applicationId: app.id, action: "delete" },
      { jobId: `delete-${app.id}-${Date.now()}`, attempts: 5, backoff: { type: "exponential", delay: 5000 } },
    );
  } catch {
    await pool.query(
      "UPDATE applications SET status = $2 WHERE id = $1 AND status = 'DELETING'",
      [app.id, app.status],
    );
    return res.status(503).json({ error: "Could not queue application removal. Try again shortly." });
  }
  await writeAudit(req.user.sub, "app.delete", app.name);
  return res.status(202).json({ status: "DELETING" });
});

router.get("/:id/logs", async (req, res) => {
  const app = await findApplication(req, res, req.params.id);
  if (!app) return;
  const parsedLimit = Number.parseInt(String(req.query.lines || "200"), 10);
  const limit = Number.isFinite(parsedLimit) ? Math.min(Math.max(parsedLimit, 1), 1000) : 200;
  const latest = await pool.query(
    `SELECT id, created_at, line
       FROM deployment_logs
      WHERE deployment_id = (
        SELECT id FROM deployments WHERE application_id = $1 ORDER BY queued_at DESC LIMIT 1
      )
      ORDER BY id DESC LIMIT $2`,
    [app.id, limit],
  );
  const secrets = decryptEnvironment(app.environment_ciphertext);
  const buildLines = latest.rows.reverse().map((entry) =>
    `${entry.created_at.toISOString()} ${redactSecrets(entry.line, secrets)}`,
  );
  let runtimeLines = [];
  if (app.status === "RUNNING") {
    runtimeLines = (await getPodLogs(app, limit))
      .split(/\r?\n/)
      .filter(Boolean)
      .slice(-limit)
      .map((line) => `${new Date().toISOString()} ${redactSecrets(line, secrets)}`);
  }
  const output = [...buildLines, ...runtimeLines].slice(-limit).join("\n");
  if (!output) return res.status(404).json({ error: "No logs available yet." });
  res.type("text/plain").send(`${output}\n`);
});

router.get("/:id/pods", async (req, res) => {
  const app = await findApplication(req, res, req.params.id);
  if (!app) return;
  return res.json(await getPods(app));
});

router.get("/:id/metrics", async (req, res) => {
  const app = await findApplication(req, res, req.params.id);
  if (!app) return;
  return res.json(await getMetrics(app));
});

export { router as applicationsRouter };
