/**
 * Parse and clamp pagination query parameters.
 * Guarantees page >= 1 and 1 <= limit <= 100 (defaulting to 10).
 */
function parsePagination(query = {}) {
  const rawPage = Number.parseInt(query.page, 10);
  const rawLimit = Number.parseInt(query.limit, 10);

  const page = Number.isFinite(rawPage) && rawPage >= 1 ? rawPage : 1;
  const limit = Number.isFinite(rawLimit)
    ? Math.min(100, Math.max(1, rawLimit))
    : 10;

  return {
    page,
    limit,
    skip: (page - 1) * limit
  };
}

/**
 * Escape special regex characters so user search strings cannot trigger invalid regex errors.
 */
function escapeRegex(value) {
  return String(value).replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/**
 * Parse a `<field>_<asc|desc>` sort query using an explicit field allowlist.
 */
function parseSort(sort, allowedFields, defaultSort = { createdAt: -1 }) {
  if (!sort || typeof sort !== "string") {
    return defaultSort;
  }

  const lastUnderscore = sort.lastIndexOf("_");
  if (lastUnderscore <= 0) {
    return defaultSort;
  }

  const field = sort.slice(0, lastUnderscore);
  const direction = sort.slice(lastUnderscore + 1).toLowerCase();

  if (!allowedFields.includes(field)) {
    return defaultSort;
  }

  return { [field]: direction === "desc" ? -1 : 1 };
}

module.exports = {
  parsePagination,
  escapeRegex,
  parseSort
};

