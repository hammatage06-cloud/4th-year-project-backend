import jwt from "jsonwebtoken";
import { env } from "./config.js";

function issueToken(user) {
  return jwt.sign(
    { role: user.role },
    env.JWT_SECRET,
    {
      algorithm: "HS256",
      subject: user.id,
      issuer: "deployhub-api",
      audience: "deployhub-web",
      expiresIn: "1h",
    },
  );
}

function requireAuth(req, res, next) {
  const authorization = req.get("authorization") || "";
  const [scheme, token, extra] = authorization.split(" ");
  if (scheme !== "Bearer" || !token || extra) {
    return res.status(401).json({ error: "Authentication required." });
  }
  try {
    req.user = jwt.verify(token, env.JWT_SECRET, {
      algorithms: ["HS256"],
      issuer: "deployhub-api",
      audience: "deployhub-web",
    });
    return next();
  } catch {
    return res.status(401).json({ error: "Session expired. Sign in again." });
  }
}

function requireAdmin(req, res, next) {
  if (req.user?.role !== "admin") {
    return res.status(403).json({ error: "Administrator access required." });
  }
  return next();
}

export { issueToken, requireAdmin, requireAuth };
