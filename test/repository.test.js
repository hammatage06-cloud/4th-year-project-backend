import assert from "node:assert/strict";
import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import {
  analyzeDirectory,
  packageManager,
  writeBuildDockerfile,
} from "../src/services/repository.js";
import { appCreateSchema, isValidBranch, parseGitHubRepo } from "../src/validation.js";

test("GitHub repository parser rejects non-GitHub and credentialed URLs", () => {
  assert.equal(parseGitHubRepo("https://github.com/acme/demo.git").repo, "acme/demo");
  assert.throws(() => parseGitHubRepo("https://github.com.evil.test/acme/demo"));
  assert.throws(() => parseGitHubRepo("https://user:pass@github.com/acme/demo"));
  assert.throws(() => parseGitHubRepo("git@github.com:acme/demo.git"));
});

test("branch validation rejects Git-forbidden syntax and empty path segments", () => {
  assert.equal(isValidBranch("feature/api-v2"), true);
  assert.equal(isValidBranch("feature//api"), false);
  assert.equal(isValidBranch("feature@{1}"), false);
  assert.equal(isValidBranch("-option"), false);
  for (const branch of ["feature?name", "feature[name]", "feature\\name", "feature name", "foo~bar", "foo^bar", "foo:bar", "foo*bar"]) {
    assert.equal(isValidBranch(branch), false, branch);
  }
});

test("application validation rejects platform-owned environment variables", () => {
  const parsed = appCreateSchema.safeParse({
    name: "test-app",
    repo: "acme/test-app",
    environment: { PORT: "9000" },
  });
  assert.equal(parsed.success, false);
});

test("framework analysis reads package contents and build scripts", async (t) => {
  const directory = await mkdtemp(join(tmpdir(), "deployhub-test-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  await writeFile(join(directory, "package.json"), JSON.stringify({
    packageManager: "pnpm@9.0.0",
    dependencies: { vite: "^6.0.0" },
    scripts: { build: "vite build" },
  }));
  await writeFile(join(directory, "pnpm-lock.yaml"), "lockfileVersion: '9.0'");
  const detected = await analyzeDirectory(directory);
  assert.equal(detected.framework, "Vite");
  assert.equal(detected.build_command, "pnpm run build");
  assert.equal(detected.start_command, "pnpm run preview -- --host 0.0.0.0 --port 3000");
  assert.equal(packageManager(directory, ["pnpm-lock.yaml"], {}), "pnpm");
});

test("generated Go and Node Dockerfiles use consistent runtime artifacts", async (t) => {
  const directory = await mkdtemp(join(tmpdir(), "deployhub-test-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const goDir = join(directory, "go");
  const nodeDir = join(directory, "node");
  await mkdir(goDir);
  await mkdir(nodeDir);
  await writeFile(join(nodeDir, "package.json"), JSON.stringify({ scripts: { build: "vite build" } }));
  const goDockerfile = await writeBuildDockerfile(goDir, {
    framework: "Go",
    port: 8080,
    build_command: "go build -o /out/server .",
    start_command: "/app/server",
  });
  const nodeDockerfile = await writeBuildDockerfile(nodeDir, {
    framework: "Node.js",
    port: 3000,
    build_command: "npm run build",
    start_command: "node server.js",
  });
  const { readFile } = await import("node:fs/promises");
  const goContents = await readFile(join(goDir, goDockerfile), "utf8");
  const nodeContents = await readFile(join(nodeDir, nodeDockerfile), "utf8");
  assert.match(goContents, /-o \/out\/server/);
  assert.match(goContents, /COPY --from=build \/out\/server \/app\/server/);
  assert.match(nodeContents, /npm install/);
  assert.doesNotMatch(nodeContents, /npm ci/);
});
