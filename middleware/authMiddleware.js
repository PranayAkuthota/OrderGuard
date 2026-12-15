const jwt = require("jsonwebtoken");
const { getJwtSecret } = require("../config/jwt");

/**
 * Verify JWT bearer token and attach decoded user claims to req.user.
 */
function authMiddleware(req, res, next) {
  let token = req.headers["authorization"];

  if (!token) return res.status(401).send("Access denied ❌");

  // Handle 'Bearer <token>' format
  if (token.startsWith("Bearer ")) {
    token = token.slice(7, token.length).trim();
  }

  const secret = getJwtSecret();

  try {
    const verified = jwt.verify(token, secret);
    req.user = verified;
    next();
  } catch (err) {
    res.status(401).send("Invalid or expired token ❌");
  }
}

/**
 * Enforce that the authenticated user has one of the allowed roles.
 */
function requireRole(...roles) {
  return (req, res, next) => {
    if (!req.user?.role || !roles.includes(req.user.role)) {
      return res.status(403).send("Access denied: Insufficient permissions ❌");
    }
    next();
  };
}

authMiddleware.auth = authMiddleware;
authMiddleware.requireRole = requireRole;

module.exports = authMiddleware;