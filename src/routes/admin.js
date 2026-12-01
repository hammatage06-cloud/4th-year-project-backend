import { Router } from "express";
import { pool } from "../db.js";
import { clusterSummary } from "../services/kubernetes.js";

const router = Router();

function deploymentStatus(status) {
  const statuses = {
    pending: "QUEUED",
    cloning: "CLONING",
    analyzing: "ANALYZING",
    building: "BUILDING",
    deploying: "DEPLOYING",
    health_check: "HEALTH_CHECK",
    running: "RUNNING",
    failed: "FAILED",
    cancelled: "CANCELLED",
    superseded: "SUPERSEDED",
  };
  return statuses[status] || String(status).toUpperCase();
}

router.get("/cluster", async (req, res) => {
  return res.json(await clusterSummary());
});

router.get("/deployments", async (req, res) => {
  const result = await pool.query(
    `SELECT d.id, d.status, d.error, d.queued_at, a.name
       FROM deployments d
       JOIN applications a ON a.id = d.application_id
      WHERE a.deleted_at IS NULL
      ORDER BY d.queued_at DESC
      LIMIT 100`,
  );
  return res.json(result.rows.map((row) => ({ ...row, status: deploymentStatus(row.status) })));
});

router.get("/audit", async (req, res) => {
  const result = await pool.query(
    `SELECT l.user_id, l.action, l.detail, l.created_at AS at
       FROM audit_logs l
      ORDER BY l.created_at DESC
      LIMIT 100`,
  );
  return res.json(result.rows);
});

export { router as adminRouter };
