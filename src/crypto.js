import { createCipheriv, createDecipheriv, randomBytes } from "node:crypto";
import { env } from "./config.js";

function encryptEnvironment(values) {
  if (!Object.keys(values).length) return null;
  const iv = randomBytes(12);
  const cipher = createCipheriv("aes-256-gcm", env.encryptionKey, iv);
  const ciphertext = Buffer.concat([
    cipher.update(JSON.stringify(values), "utf8"),
    cipher.final(),
  ]);
  return Buffer.concat([iv, cipher.getAuthTag(), ciphertext]).toString("base64");
}

function decryptEnvironment(encoded) {
  if (!encoded) return {};
  const packed = Buffer.from(encoded, "base64");
  if (packed.length < 29) throw new Error("Stored environment secret is invalid.");
  const iv = packed.subarray(0, 12);
  const tag = packed.subarray(12, 28);
  const ciphertext = packed.subarray(28);
  const decipher = createDecipheriv("aes-256-gcm", env.encryptionKey, iv);
  decipher.setAuthTag(tag);
  const plaintext = Buffer.concat([decipher.update(ciphertext), decipher.final()]).toString("utf8");
  const parsed = JSON.parse(plaintext);
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new Error("Stored environment secret is invalid.");
  }
  return parsed;
}

function redactSecrets(text, secrets) {
  let output = String(text);
  for (const value of Object.values(secrets || {})) {
    if (typeof value === "string" && value.length > 0) {
      output = output.split(value).join("[REDACTED]");
    }
  }
  return output;
}

export { decryptEnvironment, encryptEnvironment, redactSecrets };
