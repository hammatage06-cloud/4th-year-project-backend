import { app } from "./app.js";
import { env } from "./config.js";
import { pool } from "./db.js";
import { connection, deploymentQueue } from "./queue.js";

await Promise.all([pool.query("SELECT 1"), connection.ping()]);
const server = app.listen(env.PORT, () => {
  console.log(`DeployHub API listening on port ${env.PORT}.`);
});

let closing = false;
async function shutdown(signal) {
  if (closing) return;
  closing = true;
  console.log(`Received ${signal}; shutting down API.`);
  server.close(async (error) => {
    if (error) console.error("HTTP server shutdown failed:", error.message);
    await Promise.allSettled([
      deploymentQueue.close(),
      connection.quit(),
      pool.end(),
    ]);
    process.exit(error ? 1 : 0);
  });
  setTimeout(() => process.exit(1), 10000).unref();
}

process.on("SIGINT", () => void shutdown("SIGINT"));
process.on("SIGTERM", () => void shutdown("SIGTERM"));
