// ../trial-5e63e20bda34/plugins/amadeus/src/shared/units.ts
var UNIT_GIB = { B: 1 / 1024 ** 3, KB: 1 / 1024 ** 2, MB: 1 / 1024, GB: 1, TB: 1024, KIB: 1 / 1024 ** 2, MIB: 1 / 1024, GIB: 1, TIB: 1024 };
var BYTES_PER_GIB = 1024 ** 3;
function capacityGiB(value) {
  if (typeof value === "number") return Number.isFinite(value) ? value / 1024 ** 3 : null;
  if (typeof value !== "string") return null;
  const match = /^\s*(-?\d+(?:\.\d+)?)\s*([KMGT]?i?B)\s*$/iu.exec(value);
  const factor = match?.[2] ? UNIT_GIB[match[2].toUpperCase()] : void 0;
  return match?.[1] && factor !== void 0 ? Number(match[1]) * factor : null;
}
function formatCapacity(gib) {
  if (gib === null || !Number.isFinite(gib)) return "\u672A\u77E5";
  const size = Math.abs(gib);
  if (size >= 1024) return `${(gib / 1024).toFixed(2)} TiB`;
  if (size >= 1) return `${gib.toFixed(2)} GiB`;
  if (size >= 1 / 1024) return `${Math.round(gib * 1024)} MiB`;
  if (size >= 1 / 1024 ** 2) return `${Math.round(gib * 1024 ** 2)} KiB`;
  if (size > 0) return `${Math.round(gib * BYTES_PER_GIB)} B`;
  return "0 B";
}
function formatBytes(bytes) {
  return formatCapacity(Number.isFinite(bytes) ? bytes / BYTES_PER_GIB : null);
}
function formatDecimalBytes(bytes) {
  if (!Number.isFinite(bytes) || bytes < 0) return "\u672A\u77E5";
  const units = ["B", "KB", "MB", "GB", "TB", "PB"];
  let size = bytes;
  let unit = 0;
  while (size >= 1e3 && unit < units.length - 1) {
    size /= 1e3;
    unit += 1;
  }
  return unit === 0 ? `${Math.round(size)} ${units[unit]}` : `${size.toFixed(2)} ${units[unit]}`;
}
function withByteText(value) {
  if (Array.isArray(value)) return value.map((item) => withByteText(item));
  if (!value || typeof value !== "object") return value;
  const out = {};
  for (const [key, item] of Object.entries(value)) {
    if (key === "points") {
      out[key] = item;
      continue;
    }
    out[key] = withByteText(item);
  }
  for (const [key, item] of Object.entries(value)) {
    if (key === "points" || !/Bytes$/u.test(key)) continue;
    const textKey = `${key}Text`;
    if (typeof item === "number") out[textKey] = formatBytes(item);
    else if (Object.prototype.hasOwnProperty.call(value, textKey)) out[textKey] = "\u672A\u77E5";
  }
  return out;
}
export {
  capacityGiB,
  formatBytes,
  formatCapacity,
  formatDecimalBytes,
  withByteText
};
