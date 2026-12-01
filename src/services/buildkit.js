import { spawn } from "node:child_process";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { env } from "../config.js";

function runBuildctl(args, options) {
  return new Promise((resolve, reject) => {
    const child = spawn("buildctl", args, {
      cwd: options.cwd,
      windowsHide: true,
      env: options.env,
      stdio: ["ignore", "pipe", "pipe"],
    });
    let tail = "";
    let pending = "";
    let outputSize = 0;
    let settled = false;
    const finish = (error) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (error) reject(error);
      else resolve();
    };
    const consume = (chunk) => {
      outputSize += chunk.length;
      if (outputSize > 20 * 1024 * 1024) {
        child.kill();
        finish(new Error("Build output exceeded its configured limit."));
        return;
      }
      pending += chunk.toString("utf8");
      const lines = pending.split(/\r?\n/);
      pending = lines.pop() || "";
      for (const line of lines) {
        const cleaned = line.replace(/\x1b\[[0-9;]*m/g, "").slice(0, 4000);
        tail = `${tail}\n${cleaned}`.slice(-8000);
        options.onLine(cleaned);
      }
    };
    const timer = setTimeout(() => {
      child.kill();
      finish(new Error("Build exceeded the configured time limit."));
    }, env.BUILDKIT_TIMEOUT_MS);
    child.stdout.on("data", consume);
    child.stderr.on("data", consume);
    child.on("error", (error) => finish(new Error(`Unable to start BuildKit client: ${error.message}`)));
    child.on("close", (code) => {
      if (pending) options.onLine(pending.slice(0, 4000));
      if (code === 0) finish();
      else finish(new Error(`BuildKit failed with exit code ${code}.${tail ? `\n${tail}` : ""}`));
    });
  });
}

async function buildImage({ source, dockerfile, image, onLine }) {
  if (!env.REGISTRY_USERNAME || !env.REGISTRY_PASSWORD) {
    throw new Error("Image registry credentials are not configured.");
  }
  if (!env.BUILDKIT_CA_CERT || !env.BUILDKIT_CLIENT_CERT || !env.BUILDKIT_CLIENT_KEY) {
    throw new Error("BuildKit must be configured with mutual TLS certificates.");
  }
  const dockerConfig = await mkdtemp(join(tmpdir(), "deployhub-registry-"));
  const auth = Buffer.from(`${env.REGISTRY_USERNAME}:${env.REGISTRY_PASSWORD}`).toString("base64");
  const configPath = join(dockerConfig, "config.json");
  await writeFile(
    configPath,
    JSON.stringify({ auths: { [env.IMAGE_REGISTRY]: { username: env.REGISTRY_USERNAME, password: env.REGISTRY_PASSWORD, auth } } }),
    { mode: 0o600 },
  );
  const args = [
    "--addr", env.BUILDKIT_HOST,
    "--tlscacert", env.BUILDKIT_CA_CERT,
    "--tlscert", env.BUILDKIT_CLIENT_CERT,
    "--tlskey", env.BUILDKIT_CLIENT_KEY,
    "build",
    "--frontend", "dockerfile.v0",
    "--local", `context=${source}`,
    "--local", `dockerfile=${source}`,
    "--opt", `filename=${dockerfile}`,
    "--output", `type=image,name=${image},push=true`,
    "--progress", "plain",
  ];
  try {
    await runBuildctl(args, {
      cwd: source,
      env: {
        PATH: process.env.PATH,
        HOME: process.env.HOME || tmpdir(),
        DOCKER_CONFIG: dockerConfig,
      },
      onLine,
    });
  } finally {
    await rm(dockerConfig, { recursive: true, force: true });
  }
}

export { buildImage };
