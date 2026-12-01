import { randomBytes } from "node:crypto";
import bcrypt from "bcryptjs";
import { Router } from "express";
import { OAuth2Client } from "google-auth-library";
import { z } from "zod";
import { env } from "../config.js";
import { issueToken } from "../auth.js";
import { pool } from "../db.js";

const router = Router();
const google = env.GOOGLE_CLIENT_ID
  ? new OAuth2Client(env.GOOGLE_CLIENT_ID, env.GOOGLE_CLIENT_SECRET, env.GOOGLE_CALLBACK_URL)
  : null;
const signupSchema = z.object({
  email: z.string().email().max(254),
  password: z.string().min(8).max(72),
});

function publicUser(user) {
  return { id: user.id, email: user.email, role: user.role };
}

async function findOrCreateGoogleUser(payload) {
  if (!payload.sub || !payload.email || payload.email_verified !== true) {
    const error = new Error("Google account email is not verified.");
    error.status = 401;
    throw error;
  }
  const result = await pool.query(
    `INSERT INTO users (email, google_sub)
     VALUES (lower($1), $2)
     ON CONFLICT (email) DO UPDATE
       SET google_sub = COALESCE(users.google_sub, EXCLUDED.google_sub)
       WHERE users.google_sub IS NULL OR users.google_sub = EXCLUDED.google_sub
     RETURNING id, email, role`,
    [payload.email, payload.sub],
  );
  if (!result.rowCount) {
    const error = new Error("This email is already connected to another Google account.");
    error.status = 409;
    throw error;
  }
  return result.rows[0];
}

router.post("/register", async (req, res) => {
  const parsed = signupSchema.safeParse(req.body);
  if (!parsed.success) {
    return res.status(400).json({
      error: "Invalid registration details.",
      details: parsed.error.issues.map((issue) => `${issue.path.join(".")}:${issue.message}`),
    });
  }
  if (Buffer.byteLength(parsed.data.password, "utf8") > 72) {
    return res.status(400).json({ error: "Password must be 72 bytes or fewer." });
  }
  const email = parsed.data.email.trim().toLowerCase();
  const passwordHash = await bcrypt.hash(parsed.data.password, 12);
  try {
    const result = await pool.query(
      "INSERT INTO users (email, password_hash) VALUES ($1, $2) RETURNING id, email, role",
      [email, passwordHash],
    );
    const user = result.rows[0];
    return res.status(201).json({ token: issueToken(user), user: publicUser(user) });
  } catch (error) {
    if (error.code === "23505") return res.status(409).json({ error: "An account with this email already exists." });
    throw error;
  }
});

router.post("/login", async (req, res) => {
  const parsed = signupSchema.safeParse(req.body);
  if (!parsed.success || Buffer.byteLength(parsed.data?.password || "", "utf8") > 72) {
    return res.status(400).json({ error: "Enter a valid email and password." });
  }
  const email = parsed.data.email.trim().toLowerCase();
  const result = await pool.query(
    "SELECT id, email, role, password_hash FROM users WHERE email = $1",
    [email],
  );
  const user = result.rows[0];
  if (!user?.password_hash || !(await bcrypt.compare(parsed.data.password, user.password_hash))) {
    return res.status(401).json({ error: "Invalid email or password." });
  }
  await pool.query(
    "INSERT INTO audit_logs (user_id, action, detail) VALUES ($1, 'auth.login', 'email')",
    [user.id],
  );
  return res.json({ token: issueToken(user), user: publicUser(user) });
});

router.get("/google", async (req, res) => {
  if (!google) return res.status(503).json({ error: "Google sign-in is not configured." });
  const state = randomBytes(32).toString("base64url");
  await req.redis.set(`oauth:state:${state}`, "1", "EX", 300);
  res.cookie("dh_oauth_state", state, {
    httpOnly: true,
    secure: env.NODE_ENV === "production",
    sameSite: "lax",
    maxAge: 300000,
    path: "/api/auth/google",
  });
  return res.redirect(google.generateAuthUrl({
    access_type: "online",
    prompt: "select_account",
    scope: ["openid", "email", "profile"],
    state,
  }));
});

router.get("/google/callback", async (req, res) => {
  if (!google) return res.redirect(`${env.FRONTEND_ORIGIN}/login?oauth_error=not_configured`);
  const state = String(req.query.state || "");
  const savedState = req.cookies?.dh_oauth_state;
  res.clearCookie("dh_oauth_state", { path: "/api/auth/google" });
  if (!state || !savedState || state !== savedState || !(await req.redis.getdel(`oauth:state:${state}`))) {
    return res.redirect(`${env.FRONTEND_ORIGIN}/login?oauth_error=invalid_state`);
  }
  try {
    const { tokens } = await google.getToken(String(req.query.code || ""));
    if (!tokens.id_token) throw new Error("Google did not return an ID token.");
    const ticket = await google.verifyIdToken({
      idToken: tokens.id_token,
      audience: env.GOOGLE_CLIENT_ID,
    });
    const user = await findOrCreateGoogleUser(ticket.getPayload() || {});
    await pool.query(
      "INSERT INTO audit_logs (user_id, action, detail) VALUES ($1, 'auth.login', 'google')",
      [user.id],
    );
    const code = randomBytes(32).toString("base64url");
    await req.redis.set(`oauth:exchange:${code}`, user.id, "EX", 60, "NX");
    return res.redirect(`${env.FRONTEND_ORIGIN}/login?oauth_code=${encodeURIComponent(code)}`);
  } catch (error) {
    const code = error.status === 409 ? "account_conflict" : "provider_error";
    return res.redirect(`${env.FRONTEND_ORIGIN}/login?oauth_error=${code}`);
  }
});

router.post("/google/exchange", async (req, res) => {
  const code = typeof req.body?.code === "string" ? req.body.code : "";
  if (!/^[A-Za-z0-9_-]{40,64}$/.test(code)) {
    return res.status(400).json({ error: "OAuth exchange code is invalid." });
  }
  const userId = await req.redis.getdel(`oauth:exchange:${code}`);
  if (!userId) return res.status(401).json({ error: "OAuth exchange code has expired." });
  const result = await pool.query("SELECT id, email, role FROM users WHERE id = $1", [userId]);
  if (!result.rowCount) return res.status(401).json({ error: "OAuth account no longer exists." });
  const user = result.rows[0];
  return res.json({ token: issueToken(user), user: publicUser(user) });
});

export { router as authRouter };
