import cookieParser from "cookie-parser";
import cors from "cors";
import express from "express";
import rateLimit from "express-rate-limit";
import helmet from "helmet";
import { env } from "./config.js";
import { pool } from "./db.js";
import { connection } from "./queue.js";
import { requireAdmin, requireAuth } from "./auth.js";
import { adminRouter } from "./routes/admin.js";
import { applicationsRouter } from "./routes/applications.js";
import { authRouter } from "./routes/auth.js";

const app = express();
const authLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  limit: 30,
  standardHeaders: "draft-7",
  legacyHeaders: false,
  message: { error: "Too many authentication attempts. Try again later." },
});

app.disable("x-powered-by");
app.use(helmet());
app.use(cors({ origin: env.FRONTEND_ORIGIN }));
app.use(express.json({ limit: "128kb" }));
app.use(cookieParser());
app.use((req, res, next) => {
  req.redis = connection;
  next();
});

app.get("/api/health", async (req, res) => {
  await Promise.all([pool.query("SELECT 1"), connection.ping()]);
  return res.json({ status: "ok" });
});
app.use("/api/auth", authLimiter, authRouter);
app.use("/api/applications", requireAuth, applicationsRouter);
app.use("/api/admin", requireAuth, requireAdmin, adminRouter);
app.use((req, res) => res.status(404).json({ error: "Not found." }));
app.use((error, req, res, next) => {
  if (res.headersSent) return next(error);
  console.error("API request failed:", error.message);
  const status = Number.isInteger(error.status) && error.status >= 400 && error.status < 500
    ? error.status
    : 500;
  return res.status(status).json({
    error: status === 500 ? "An unexpected server error occurred." : error.message,
  });
});

export { app };
