import { Queue } from "bullmq";
import IORedis from "ioredis";
import { env } from "./config.js";

const connection = new IORedis(env.REDIS_URL, {
  maxRetriesPerRequest: null,
  enableReadyCheck: true,
});
const deploymentQueue = new Queue("deployhub-deployments", {
  connection,
  defaultJobOptions: {
    attempts: 2,
    backoff: { type: "exponential", delay: 5000 },
    removeOnComplete: { age: 86400, count: 1000 },
    removeOnFail: { age: 604800, count: 5000 },
  },
});

export { connection, deploymentQueue };
