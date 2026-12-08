const crypto = require("crypto");

function sha256(value) {
  return crypto.createHash("sha256").update(String(value)).digest("hex");
}

/**
 * Deterministic JSON stringify with sorted keys.
 * PostgreSQL jsonb does not preserve key order, so hashing a re-serialised
 * object would produce a different digest unless we canonicalise first.
 */
function canonical(value) {
  if (value === null || typeof value !== "object") return JSON.stringify(value ?? null);
  if (Array.isArray(value)) return `[${value.map(canonical).join(",")}]`;
  const keys = Object.keys(value).sort();
  return `{${keys.map((k) => `${JSON.stringify(k)}:${canonical(value[k])}`).join(",")}}`;
}

module.exports = { sha256, canonical };
