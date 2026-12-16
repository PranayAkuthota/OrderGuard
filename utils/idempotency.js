const crypto = require("node:crypto");

const MAX_IDEMPOTENCY_KEY_LENGTH = 128;
const INVALID_KEY_CHAR_RE = /[\s\u0000-\u001f\u007f]/;

/**
 * Extract and validate the optional Idempotency-Key header from an Express or mock request.
 * Returns `null` when absent, a trimmed key string when valid, or throws a 400 Error when malformed.
 */
function parseIdempotencyKey(req) {
  let rawKey;
  if (req && typeof req.get === "function") {
    rawKey = req.get("Idempotency-Key");
  } else if (req?.headers) {
    rawKey = req.headers["idempotency-key"] ?? req.headers["Idempotency-Key"];
  }

  if (rawKey === undefined || rawKey === null) {
    return null;
  }

  if (typeof rawKey !== "string") {
    const err = new Error("Invalid Idempotency-Key header ❌");
    err.statusCode = 400;
    err.isBusinessError = true;
    throw err;
  }

  const trimmed = rawKey.trim();
  if (
    trimmed.length === 0 ||
    trimmed.length > MAX_IDEMPOTENCY_KEY_LENGTH ||
    INVALID_KEY_CHAR_RE.test(trimmed)
  ) {
    const err = new Error(
      `Invalid Idempotency-Key header: must be 1-${MAX_IDEMPOTENCY_KEY_LENGTH} non-whitespace characters ❌`
    );
    err.statusCode = 400;
    err.isBusinessError = true;
    throw err;
  }

  return trimmed;
}

/**
 * Build a deterministic SHA-256 fingerprint of canonical order creation inputs so retries
 * with different payloads under the same Idempotency-Key can be rejected with 409 Conflict.
 */
function computeOrderPayloadHash({
  customerName,
  customerEmail,
  phone,
  address,
  paymentMethod,
  items
}) {
  const canonicalItems = [...items]
    .map((item) => ({
      productId: String(item.productId),
      quantity: Number(item.quantity)
    }))
    .sort((a, b) => a.productId.localeCompare(b.productId));

  const canonical = {
    customerName: String(customerName).trim(),
    customerEmail: String(customerEmail).trim().toLowerCase(),
    phone: phone === undefined || phone === null ? "" : String(phone),
    address: String(address).trim(),
    paymentMethod:
      paymentMethod === undefined || paymentMethod === null
        ? "Credit Card"
        : String(paymentMethod),
    items: canonicalItems
  };

  return crypto.createHash("sha256").update(JSON.stringify(canonical)).digest("hex");
}

function isDuplicateKeyError(err) {
  return Boolean(err && (err.code === 11000 || err.code === 11001));
}

module.exports = {
  MAX_IDEMPOTENCY_KEY_LENGTH,
  parseIdempotencyKey,
  computeOrderPayloadHash,
  isDuplicateKeyError
};

