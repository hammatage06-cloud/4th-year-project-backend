import "dotenv/config";
import { z } from "zod";

const schema = z.object({
  NODE_ENV: z.enum(["development", "test", "production"]).default("development"),
  PORT: z.coerce.number().int().min(1).max(65535).default(4000),
  FRONTEND_ORIGIN: z.string().url().refine((value) => new URL(value).origin === value).default("http://localhost:5173"),
  DATABASE_URL: z.string().min(1),
  REDIS_URL: z.string().url().default("redis://localhost:6379"),
  JWT_SECRET: z.string().min(32),
  ENV_ENCRYPTION_KEY: z.string().min(1),
  GOOGLE_CLIENT_ID: z.string().optional().default(""),
  GOOGLE_CLIENT_SECRET: z.string().optional().default(""),
  GOOGLE_CALLBACK_URL: z.string().url().default("http://localhost:4000/api/auth/google/callback"),
  PUBLIC_BASE_DOMAIN: z.string().regex(
    /^(?=.{1,253}$)(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/i,
  ),
  INGRESS_CLASS: z.string().default("traefik"),
  INGRESS_TLS_SECRET: z.string().optional().default(""),
  IMAGE_REGISTRY: z.string().regex(/^[a-z0-9.-]+(?::\d+)?$/i),
  IMAGE_NAMESPACE: z.string().regex(/^[a-z0-9]+(?:[._-][a-z0-9]+)*(?:\/[a-z0-9]+(?:[._-][a-z0-9]+)*)*$/).default("deployhub"),
  REGISTRY_USERNAME: z.string().optional().default(""),
  REGISTRY_PASSWORD: z.string().optional().default(""),
  BUILDKIT_HOST: z.string().url(),
  BUILDKIT_CA_CERT: z.string().optional().default(""),
  BUILDKIT_CLIENT_CERT: z.string().optional().default(""),
  BUILDKIT_CLIENT_KEY: z.string().optional().default(""),
  BUILDKIT_TIMEOUT_MS: z.coerce.number().int().positive().default(900000),
  DEPLOYMENT_TIMEOUT_MS: z.coerce.number().int().positive().default(180000),
  APP_EGRESS_MODE: z.enum(["restricted", "unrestricted"]).default("restricted"),
}).superRefine((config, context) => {
  if (Boolean(config.GOOGLE_CLIENT_ID) !== Boolean(config.GOOGLE_CLIENT_SECRET)) {
    context.addIssue({
      code: "custom",
      path: ["GOOGLE_CLIENT_SECRET"],
      message: "Set both Google OAuth credentials or leave both empty.",
    });
  }
});

const parsed = schema.safeParse(process.env);
if (!parsed.success) {
  const problems = parsed.error.issues.map((issue) => `${issue.path.join(".")}: ${issue.message}`);
  throw new Error(`Invalid backend configuration:\n${problems.join("\n")}`);
}

const env = parsed.data;
if (env.JWT_SECRET === "replace-with-at-least-32-random-bytes") {
  throw new Error("JWT_SECRET must be replaced with a unique random value.");
}

let encryptionKey;
try {
  encryptionKey = Buffer.from(env.ENV_ENCRYPTION_KEY, "base64");
} catch {
  throw new Error("ENV_ENCRYPTION_KEY must be base64-encoded.");
}
if (
  encryptionKey.length !== 32 ||
  encryptionKey.toString("base64").replace(/=+$/, "") !== env.ENV_ENCRYPTION_KEY.replace(/=+$/, "")
) {
  throw new Error("ENV_ENCRYPTION_KEY must decode to exactly 32 bytes.");
}
env.encryptionKey = encryptionKey;

if (env.NODE_ENV === "production" && !env.FRONTEND_ORIGIN.startsWith("https://")) {
  throw new Error("FRONTEND_ORIGIN must use HTTPS in production.");
}

export { env };
