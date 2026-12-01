import assert from "node:assert/strict";
import test from "node:test";

process.env.NODE_ENV = "test";
process.env.DATABASE_URL = "postgres://test:test@localhost:5432/test";
process.env.JWT_SECRET = "test-secret-value-that-is-at-least-32-bytes";
process.env.ENV_ENCRYPTION_KEY = Buffer.alloc(32, 7).toString("base64");
process.env.PUBLIC_BASE_DOMAIN = "apps.example.test";
process.env.IMAGE_REGISTRY = "registry.example.test";
process.env.BUILDKIT_HOST = "tcp://buildkit.example.test:1234";

const { decryptEnvironment, encryptEnvironment, redactSecrets } = await import("../src/crypto.js");

test("environment values are encrypted, round-trip correctly, and redact short secrets", () => {
  const secrets = { API_KEY: "abc", DB_PASSWORD: "sensitive-value" };
  const stored = encryptEnvironment(secrets);
  assert.equal(stored.includes("sensitive-value"), false);
  assert.deepEqual(decryptEnvironment(stored), secrets);
  assert.equal(
    redactSecrets("key=abc password=sensitive-value", secrets),
    "key=[REDACTED] password=[REDACTED]",
  );
});
