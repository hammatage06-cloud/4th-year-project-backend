import { z } from "zod";

const APP_NAME_RE = /^[a-z][a-z0-9-]{1,30}[a-z0-9]$/;
const ENV_NAME_RE = /^[A-Z_][A-Z0-9_]{0,127}$/;
const COMMAND_RE = /^[^\r\n\0]{0,512}$/;
const RESERVED_ENV_NAMES = new Set(["PORT", "NODE_ENV"]);

function isValidBranch(branch) {
  if (
    typeof branch !== "string" ||
    branch.length < 1 ||
    branch.length > 100 ||
    branch.startsWith("-") ||
    branch.includes("..") ||
    branch.includes("@{") ||
    /[\s~^:?*[\]\\]/.test(branch)
  ) return false;
  const parts = branch.split("/");
  return parts.every((part) => part && !part.startsWith(".") && !part.endsWith(".") && !part.endsWith(".lock"));
}

function parseGitHubRepo(input) {
  if (typeof input !== "string" || input.length > 300) {
    throw new Error("Provide a GitHub repository URL.");
  }
  const value = input.trim();
  let path;
  if (/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(value)) {
    path = value;
  } else {
    let url;
    try {
      url = new URL(value);
    } catch {
      throw new Error("Use https://github.com/owner/repository.");
    }
    if (
      url.protocol !== "https:" ||
      url.hostname.toLowerCase() !== "github.com" ||
      url.port ||
      url.username ||
      url.password ||
      url.search ||
      url.hash
    ) {
      throw new Error("Only public repositories hosted at https://github.com are allowed.");
    }
    path = url.pathname.replace(/^\/|\/$/g, "").replace(/\.git$/i, "");
  }
  const parts = path.split("/");
  if (parts.length !== 2 || parts.some((part) => !/^[A-Za-z0-9_.-]+$/.test(part))) {
    throw new Error("Use a GitHub URL in owner/repository format.");
  }
  return { repo: `${parts[0]}/${parts[1]}`, cloneUrl: `https://github.com/${parts[0]}/${parts[1]}.git` };
}

const environmentSchema = z.record(z.string(), z.string().max(4096)).refine(
  (values) => Object.keys(values).length <= 100 && Object.entries(values).every(([key, value]) =>
    ENV_NAME_RE.test(key) && !RESERVED_ENV_NAMES.has(key) && value.length <= 4096,
  ),
  "Environment variable names or values are invalid.",
);

const appCreateSchema = z.object({
  name: z.string().regex(APP_NAME_RE),
  repo: z.string().min(1).max(300),
  branch: z.string().refine(isValidBranch, "Branch name is invalid.").default("main"),
  port: z.coerce.number().int().min(1024).max(65535).default(3000),
  profile: z.enum(["small", "medium"]).default("small"),
  framework: z.string().max(80).default("Auto-detect"),
  build_command: z.string().regex(COMMAND_RE).default(""),
  start_command: z.string().regex(COMMAND_RE).default(""),
  environment: environmentSchema.default({}),
});

const analyzeSchema = z.object({
  repo: z.string().min(1).max(300),
  branch: z.string().refine(isValidBranch, "Branch name is invalid.").default("main"),
});

const configSchema = z.object({
  port: z.coerce.number().int().min(1024).max(65535),
  profile: z.enum(["small", "medium"]),
  framework: z.string().max(80),
  build_command: z.string().regex(COMMAND_RE),
  start_command: z.string().regex(COMMAND_RE),
  environment: environmentSchema.default({}),
});

export {
  analyzeSchema,
  appCreateSchema,
  configSchema,
  ENV_NAME_RE,
  isValidBranch,
  parseGitHubRepo,
};
