import { decryptEnvironment, redactSecrets } from "../crypto.js";
import { env } from "../config.js";
import { pool } from "../db.js";
import { buildImage } from "./buildkit.js";
import { applyDeployment, deleteApplication, stopApplication, waitForReady } from "./kubernetes.js";
import {
  analyzeDirectory,
  cloneRepository,
  removeWorkspace,
  writeBuildDockerfile,
} from "./repository.js";

async function writeLogs(deploymentId, lines, secrets = {}) {
  const cleanLines = lines
    .map((line) => redactSecrets(line, secrets).slice(0, 4000))
    .filter((line) => line.length > 0);
  if (!cleanLines.length) return;
  await pool.query(
    "INSERT INTO deployment_logs (deployment_id, line) SELECT $1, unnest($2::text[])",
    [deploymentId, cleanLines],
  );
}

async function setDeploymentStatus(deploymentId, status, extra = {}) {
  await pool.query(
    `UPDATE deployments
       SET status = $2,
           started_at = COALESCE(started_at, CASE WHEN $2 = 'pending' THEN NULL ELSE now() END),
           finished_at = CASE WHEN $2 IN ('running', 'failed', 'cancelled', 'superseded') THEN now() ELSE NULL END,
           image = COALESCE($3, image),
           error = $4
     WHERE id = $1`,
    [deploymentId, status, extra.image || null, extra.error || null],
  );
}

async function loadDeployment(deploymentId) {
  const result = await pool.query(
    `SELECT d.id AS deployment_id, d.status AS deployment_status, d.application_id,
            a.owner_id, a.name, a.repo, a.branch, a.port, a.profile, a.framework,
            a.build_command, a.start_command, a.environment_ciphertext, a.status AS app_status
       FROM deployments d
       JOIN applications a ON a.id = d.application_id
      WHERE d.id = $1 AND a.deleted_at IS NULL`,
    [deploymentId],
  );
  return result.rows[0] || null;
}

async function updateApplication(app, status, publicUrl = undefined) {
  await pool.query(
    `UPDATE applications
        SET status = $2,
            public_url = CASE WHEN $3::text IS NULL THEN public_url ELSE $3 END
      WHERE id = $1`,
    [app.application_id, status, publicUrl === undefined ? null : publicUrl],
  );
}

async function processDeployment(deploymentId) {
  const app = await loadDeployment(deploymentId);
  if (!app) {
    await setDeploymentStatus(deploymentId, "cancelled");
    return;
  }
  if (["DELETING", "DELETED"].includes(app.app_status)) {
    await setDeploymentStatus(deploymentId, "cancelled");
    return;
  }
  let workspace;
  let secrets = {};
  try {
    secrets = decryptEnvironment(app.environment_ciphertext);
    await setDeploymentStatus(deploymentId, "cloning");
    await updateApplication(app, "BUILDING");
    await writeLogs(deploymentId, [`Cloning ${app.repo} (${app.branch}) from GitHub.`]);

    const cloned = await cloneRepository(app.repo, app.branch);
    workspace = cloned.workspace;
    await setDeploymentStatus(deploymentId, "analyzing");
    const detected = await analyzeDirectory(cloned.source);
    const config = {
      framework: app.framework && app.framework !== "Auto-detect" ? app.framework : detected.framework,
      build_command: app.build_command || detected.build_command,
      start_command: app.start_command || detected.start_command,
      port: app.port || detected.port,
      profile: app.profile,
    };
    const dockerfile = await writeBuildDockerfile(cloned.source, config);
    await pool.query(
      `UPDATE applications
          SET framework = $2, build_command = $3, start_command = $4
        WHERE id = $1`,
      [app.application_id, config.framework, config.build_command, config.start_command],
    );
    await writeLogs(deploymentId, [
      `Analyzed ${cloned.files} source files (${Math.ceil(cloned.bytes / 1024)} KiB).`,
      `Detected ${config.framework}; application port ${config.port}.`,
    ], secrets);

    await setDeploymentStatus(deploymentId, "building");
    await writeLogs(deploymentId, ["Building and pushing an isolated image with BuildKit."]);
    const image = `${env.IMAGE_REGISTRY}/${env.IMAGE_NAMESPACE}/${app.name}:${deploymentId}`;
    let logWrites = Promise.resolve();
    try {
      await buildImage({
        source: cloned.source,
        dockerfile,
        image,
        onLine: (line) => {
          logWrites = logWrites.then(() => writeLogs(deploymentId, [line], secrets));
        },
      });
    } finally {
      await logWrites;
    }
    await setDeploymentStatus(deploymentId, "deploying", { image });
    await updateApplication(app, "DEPLOYING");
    await writeLogs(deploymentId, [`Applying image ${image} to Kubernetes.`], secrets);
    const resources = await applyDeployment(
      { ...app, ...config },
      { id: deploymentId },
      image,
      secrets,
    );
    let healthLogged = false;
    await setDeploymentStatus(deploymentId, "health_check", { image });
    await waitForReady(resources.namespace, app.name, env.DEPLOYMENT_TIMEOUT_MS, async () => {
      if (healthLogged) return;
      healthLogged = true;
      await setDeploymentStatus(deploymentId, "health_check", { image });
      await writeLogs(deploymentId, ["Waiting for the Kubernetes readiness check."], secrets);
    });
    const client = await pool.connect();
    try {
      await client.query("BEGIN");
      await client.query(
        `UPDATE deployments SET status = 'running', image = $2, finished_at = now()
          WHERE id = $1`,
        [deploymentId, image],
      );
      await client.query(
        `UPDATE deployments SET status = 'superseded', finished_at = now()
          WHERE application_id = $1 AND id <> $2 AND status = 'running'`,
        [app.application_id, deploymentId],
      );
      await client.query(
        "UPDATE applications SET status = 'RUNNING', public_url = $2 WHERE id = $1",
        [app.application_id, resources.url],
      );
      await client.query(
        "INSERT INTO audit_logs (user_id, action, detail) VALUES ($1, 'app.deploy', $2)",
        [app.owner_id, app.name],
      );
      await client.query(
        "INSERT INTO deployment_logs (deployment_id, line) VALUES ($1, $2)",
        [
          deploymentId,
          redactSecrets("Deployment is healthy and accepting traffic.", secrets),
        ],
      );
      await client.query("COMMIT");
    } catch (error) {
      await client.query("ROLLBACK");
      throw error;
    } finally {
      client.release();
    }
  } catch (error) {
    const message = redactSecrets(error.message || "Deployment failed.", secrets).slice(0, 8000);
    await setDeploymentStatus(deploymentId, "failed", { error: message });
    await pool.query(
      `UPDATE applications SET status = CASE
         WHEN status IN ('DELETING', 'DELETED', 'STOPPING', 'STOPPED') THEN status
         WHEN public_url IS NOT NULL THEN 'RUNNING' ELSE 'FAILED' END
       WHERE id = $1`,
      [app.application_id],
    );
    await writeLogs(deploymentId, [`Deployment failed: ${message}`], secrets);
    await pool.query(
      "INSERT INTO audit_logs (user_id, action, detail) VALUES ($1, 'app.deploy.failed', $2)",
      [app.owner_id, app.name],
    );
    throw error;
  } finally {
    try {
      await removeWorkspace(workspace);
    } catch (error) {
      console.error("Could not remove deployment workspace:", error.message);
    }
  }
}

async function processLifecycle(job) {
  const { applicationId, action } = job.data;
  const result = await pool.query(
    `SELECT id, owner_id, name, profile, status
       FROM applications WHERE id = $1 AND deleted_at IS NULL`,
    [applicationId],
  );
  const app = result.rows[0];
  if (!app) return;
  if (action === "stop" && app.status !== "DELETING") {
    await stopApplication(app);
    await pool.query(
      "UPDATE applications SET status = 'STOPPED', public_url = NULL WHERE id = $1",
      [applicationId],
    );
    await pool.query(
      "INSERT INTO audit_logs (user_id, action, detail) VALUES ($1, 'app.stop', $2)",
      [app.owner_id, app.name],
    );
  } else if (action === "delete") {
    await deleteApplication(app);
    await pool.query(
      "UPDATE applications SET status = 'DELETED', public_url = NULL, deleted_at = now() WHERE id = $1",
      [applicationId],
    );
  }
}

async function processJob(job) {
  if (!["lifecycle", "deploy"].includes(job.name)) {
    throw new Error(`Unknown deployment job type: ${job.name}`);
  }
  const applicationId = job.name === "lifecycle"
    ? job.data.applicationId
    : (await pool.query("SELECT application_id FROM deployments WHERE id = $1", [job.data.deploymentId])).rows[0]?.application_id;
  if (!applicationId) return;
  const client = await pool.connect();
  try {
    await client.query("SELECT pg_advisory_lock(hashtextextended($1, 0))", [applicationId]);
    if (job.name === "lifecycle") return await processLifecycle(job);
    return await processDeployment(job.data.deploymentId);
  } finally {
    try {
      await client.query("SELECT pg_advisory_unlock(hashtextextended($1, 0))", [applicationId]);
    } finally {
      client.release();
    }
  }
}

export { processJob, processLifecycle, processDeployment, writeLogs };
