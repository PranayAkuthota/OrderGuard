/**
 * Centralized Express error-handling middleware translating parse, validation, cast,
 * duplicate-key, and unexpected server errors into clean JSON responses.
 */
function errorHandler(err, req, res, next) {
  if (!err) {
    return next();
  }
  if (res.headersSent) {
    return next(err);
  }

  let statusCode = Number.isInteger(err.statusCode)
    ? err.statusCode
    : Number.isInteger(err.status)
      ? err.status
      : 500;
  let message = err.message || "Internal server error";

  if (err.type === "entity.parse.failed" || (err instanceof SyntaxError && statusCode === 400)) {
    statusCode = 400;
    message = "Invalid JSON request body";
  } else if (err.name === "ValidationError") {
    statusCode = 400;
  } else if (err.name === "CastError") {
    statusCode = 400;
    message = `Invalid ${err.path || "identifier"}`;
  } else if (err.code === 11000 || err.code === 11001) {
    statusCode = 409;
    message = "Duplicate resource conflict";
  }

  if (statusCode < 400 || statusCode > 599) {
    statusCode = 500;
  }

  if (statusCode >= 500) {
    console.error("Unhandled server error:", err);
    if (process.env.NODE_ENV === "production") {
      message = "Internal server error";
    }
  }

  return res.status(statusCode).json({ error: message });
}

module.exports = errorHandler;

