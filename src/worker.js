import { Worker } from "bullmq";
import IORedis from "ioredis";
import { env } from "./config.js";
import { pool } from "./db.js";
import { processJob } from "./services/deployment-worker.js";

const connection = new IORedis(env.REDIS_URL, {
  maxRetriesPerRequest: null,
  enableReadyCheck: true,
});
const worker = new Worker("deployhub-deployments", processJob, {
  connection,
  concurrency: 2,
});

worker.on("completed", (job) => {
  console.log(`Completed ${job.name} job ${job.id}.`);
});
worker.on("failed", async (job, error) => {
  console.error(`Job ${job?.id || "unknown"} failed:`, error.message);
  if (!job || job.attemptsMade < (job.opts.attempts || 1)) return;
  if (job.name !== "lifecycle") return;
  const status = job.data.action === "delete" ? "DELETE_FAILED" : "STOP_FAILED";
  try {
    await pool.query(
      "UPDATE applications SET status = $2 WHERE id = $1 AND deleted_at IS NULL",
      [job.data.applicationId, status],
    );
  } catch (databaseError) {
    console.error("Could not persist lifecycle failure:", databaseError.message);
  }
});
worker.on("error", (error) => {
  console.error("Deployment worker error:", error.message);
});

await Promise.all([connection.ping(), pool.query("SELECT 1"), worker.waitUntilReady()]);
console.log("DeployHub deployment worker is ready.");

let closing = false;
async function shutdown(signal) {
  if (closing) return;
  closing = true;
  console.log(`Received ${signal}; shutting down worker.`);
  await Promise.allSettled([worker.close(), connection.quit(), pool.end()]);
  process.exit(0);
}

process.on("SIGINT", () => void shutdown("SIGINT"));
process.on("SIGTERM", () => void shutdown("SIGTERM"));
