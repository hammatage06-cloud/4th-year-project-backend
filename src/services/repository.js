import { spawn } from "node:child_process";
import { mkdtemp, readFile, readdir, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parseGitHubRepo } from "../validation.js";

const MAX_SOURCE_BYTES = 512 * 1024 * 1024;
const MAX_SOURCE_FILES = 20000;

function packageManager(directory, files, manifest) {
  const declared = String(manifest.packageManager || "").split("@")[0];
  if (["pnpm", "yarn"].includes(declared)) return declared;
  if (files.includes("pnpm-lock.yaml")) return "pnpm";
  if (files.includes("yarn.lock")) return "yarn";
  return "npm";
}

async function readOptional(directory, file, maxBytes = 1024 * 1024) {
  try {
    const info = await stat(join(directory, file));
    if (!info.isFile() || info.size > maxBytes) return null;
    return await readFile(join(directory, file), "utf8");
  } catch {
    return null;
  }
}

async function inspectTree(directory) {
  const stack = [directory];
  let bytes = 0;
  let files = 0;
  while (stack.length) {
    const current = stack.pop();
    const entries = await readdir(current, { withFileTypes: true });
    for (const entry of entries) {
      if (entry.name === ".git") continue;
      const path = join(current, entry.name);
      if (entry.isSymbolicLink()) continue;
      if (entry.isDirectory()) {
        stack.push(path);
      } else if (entry.isFile()) {
        files++;
        const info = await stat(path);
        bytes += info.size;
        if (files > MAX_SOURCE_FILES || bytes > MAX_SOURCE_BYTES) {
          throw new Error("Repository exceeds the deployment source limits.");
        }
      }
    }
  }
  return { bytes, files };
}

function runGit(args, { cwd, timeoutMs = 120000, onOutput } = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn("git", ["-c", "http.followRedirects=false", ...args], {
      cwd,
      windowsHide: true,
      env: {
        PATH: process.env.PATH,
        HOME: process.env.HOME,
        USERPROFILE: process.env.USERPROFILE,
        GIT_TERMINAL_PROMPT: "0",
        GIT_CONFIG_NOSYSTEM: "1",
        GIT_CONFIG_GLOBAL: process.platform === "win32" ? "NUL" : "/dev/null",
      },
      stdio: ["ignore", "pipe", "pipe"],
    });
    let outputBytes = 0;
    let settled = false;
    const timer = setTimeout(() => {
      child.kill();
      finish(new Error("Repository operation timed out."));
    }, timeoutMs);
    const finish = (error, value) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (error) reject(error);
      else resolve(value);
    };
    const consume = (chunk) => {
      outputBytes += chunk.length;
      if (outputBytes > 1024 * 1024) {
        child.kill();
        finish(new Error("Repository operation produced excessive output."));
        return;
      }
      if (onOutput) onOutput(chunk.toString("utf8"));
    };
    child.stdout.on("data", consume);
    child.stderr.on("data", consume);
    child.on("error", (error) => finish(new Error(`Unable to start git: ${error.message}`)));
    child.on("close", (code) => {
      if (code !== 0) finish(new Error("GitHub repository could not be cloned."));
      else finish(null);
    });
  });
}

async function cloneRepository(repoInput, branch, onOutput) {
  const { repo, cloneUrl } = parseGitHubRepo(repoInput);
  const workspace = await mkdtemp(join(tmpdir(), "deployhub-"));
  const source = join(workspace, "source");
  try {
    await runGit(
      [
        "clone",
        "--depth",
        "1",
        "--single-branch",
        "--branch",
        branch,
        "--filter=blob:limit=2m",
        "--",
        cloneUrl,
        source,
      ],
      { cwd: workspace, onOutput },
    );
    const limits = await inspectTree(source);
    return { workspace, source, repo, ...limits };
  } catch (error) {
    await rm(workspace, { recursive: true, force: true });
    throw error;
  }
}

async function analyzeDirectory(directory) {
  const entries = await readdir(directory, { withFileTypes: true });
  const files = entries.filter((entry) => entry.isFile()).map((entry) => entry.name);
  const dockerfile = files.includes("Dockerfile");
  const packageText = await readOptional(directory, "package.json");
  let manifest = {};
  if (packageText) {
    try {
      manifest = JSON.parse(packageText);
    } catch {
      throw new Error("The repository has an invalid package.json.");
    }
  }
  const dependencies = { ...manifest.dependencies, ...manifest.devDependencies };
  const scripts = manifest.scripts || {};
  const manager = packageManager(directory, files, manifest);
  let framework = "Docker";
  let buildCommand = "";
  let startCommand = "";
  let port = 3000;

  if (dockerfile) {
    const content = (await readOptional(directory, "Dockerfile", 128 * 1024)) || "";
    framework = /FROM\s+(?:node|oven\/bun)/i.test(content)
      ? "Node.js"
      : /FROM\s+python/i.test(content)
        ? "Python"
        : /FROM\s+golang/i.test(content)
          ? "Go"
          : "Docker";
    port = Number((content.match(/^\s*EXPOSE\s+(\d+)/im) || [])[1]) || 3000;
    startCommand = "";
  } else if (packageText) {
    const nextConfig = await readOptional(directory, "next.config.js")
      || await readOptional(directory, "next.config.mjs")
      || await readOptional(directory, "next.config.ts");
    const viteConfig = await readOptional(directory, "vite.config.js")
      || await readOptional(directory, "vite.config.ts")
      || await readOptional(directory, "vite.config.mjs");
    const vueConfig = await readOptional(directory, "vue.config.js");
    framework = dependencies.next || nextConfig
      ? "Next.js"
      : dependencies.vite || viteConfig
        ? "Vite"
        : dependencies.vue || vueConfig
          ? "Vue"
          : dependencies.express
            ? "Express"
            : dependencies.react
              ? "React"
              : "Node.js";
    buildCommand = scripts.build ? `${manager} run build` : "";
    startCommand = scripts.start
      ? `${manager} start`
      : framework === "Vite"
        ? `${manager} run preview -- --host 0.0.0.0 --port ${port}`
        : framework === "Next.js"
          ? "./node_modules/.bin/next start -H 0.0.0.0"
          : "node server.js";
    port = framework === "Express" || framework === "Node.js" ? 8080 : 3000;
  } else if (files.includes("requirements.txt") || files.includes("pyproject.toml")) {
    framework = files.includes("manage.py") ? "Django" : "Python";
    buildCommand = files.includes("requirements.txt")
      ? "pip install -r requirements.txt"
      : "pip install .";
    startCommand = files.includes("manage.py")
      ? "python manage.py runserver 0.0.0.0:$PORT"
      : "python app.py";
    port = 8000;
  } else if (files.includes("go.mod")) {
    framework = "Go";
    buildCommand = "go build -o /out/server .";
    startCommand = "/app/server";
    port = 8080;
  } else if (files.includes("Cargo.toml")) {
    framework = "Rust";
    buildCommand = "cargo build --release";
    const cargoManifest = await readOptional(directory, "Cargo.toml");
    const packageName = cargoManifest?.match(/^\s*name\s*=\s*"([A-Za-z0-9_-]+)"/m)?.[1] || "app";
    startCommand = `./target/release/${packageName}`;
    port = 8080;
  } else {
    throw new Error("No supported application manifest or Dockerfile was found at the repository root.");
  }

  return {
    framework,
    build_command: buildCommand,
    start_command: startCommand,
    port,
    profile: "small",
  };
}

function dockerfileRun(command) {
  return `RUN ${JSON.stringify(["sh", "-lc", command])}`;
}

async function writeBuildDockerfile(directory, config) {
  if (await readOptional(directory, "Dockerfile", 128 * 1024)) return "Dockerfile";
  const framework = config.framework.toLowerCase();
  let contents;
  if (framework === "python" || framework === "django") {
    contents = [
      "FROM python:3.12-slim",
      "WORKDIR /app",
      "COPY . .",
      dockerfileRun(config.build_command || "pip install ."),
      `EXPOSE ${config.port}`,
      `CMD ${JSON.stringify(["sh", "-lc", config.start_command || "python app.py"])}`,
    ];
  } else if (framework === "go") {
    contents = [
      "FROM golang:1.23-alpine AS build",
      "WORKDIR /src",
      "COPY . .",
      "RUN mkdir -p /out",
      dockerfileRun(config.build_command || "go build -o /out/server ."),
      "FROM alpine:3.21",
      "COPY --from=build /out/server /app/server",
      `EXPOSE ${config.port}`,
      `CMD ${JSON.stringify(["sh", "-lc", config.start_command || "/app/server"])}`,
    ];
  } else if (framework === "rust") {
    const binary = config.start_command.replace(/^\.\//, "");
    contents = [
      "FROM rust:1.83-slim",
      "WORKDIR /app",
      "COPY . .",
      dockerfileRun(config.build_command || "cargo build --release"),
      `EXPOSE ${config.port}`,
      `CMD ${JSON.stringify(["sh", "-lc", binary || "./target/release/app"])}`,
    ];
  } else {
    const rootEntries = await readdir(directory);
    let manifest = {};
    const packageText = await readOptional(directory, "package.json");
    if (packageText) manifest = JSON.parse(packageText);
    const manager = packageManager(directory, rootEntries, manifest);
    const installCommand = manager === "pnpm"
      ? "corepack enable && pnpm install --frozen-lockfile"
      : manager === "yarn"
        ? "corepack enable && yarn install --frozen-lockfile"
        : rootEntries.includes("package-lock.json") || rootEntries.includes("npm-shrinkwrap.json")
          ? "npm ci"
          : "npm install";
    contents = [
      "FROM node:22-alpine",
      "WORKDIR /app",
      "COPY . .",
      dockerfileRun(installCommand),
      ...(config.build_command ? [dockerfileRun(config.build_command)] : []),
      `ENV PORT=${config.port}`,
      `EXPOSE ${config.port}`,
      `CMD ${JSON.stringify(["sh", "-lc", config.start_command || "npm start"])}`,
    ];
  }
  const destination = join(directory, "DeployHub.Dockerfile");
  await writeFile(destination, `${contents.join("\n")}\n`, { mode: 0o600 });
  const ignorePath = join(directory, ".dockerignore");
  const ignore = (await readOptional(directory, ".dockerignore")) || "";
  if (!ignore.split(/\r?\n/).includes(".git")) {
    await writeFile(ignorePath, `${ignore.trimEnd()}\n.git\n`, { mode: 0o600 });
  }
  return "DeployHub.Dockerfile";
}

async function removeWorkspace(workspace) {
  if (workspace) await rm(workspace, { recursive: true, force: true });
}

export {
  analyzeDirectory,
  cloneRepository,
  packageManager,
  removeWorkspace,
  writeBuildDockerfile,
};
