import { createHash } from 'node:crypto';

export function canonicalize(value) {
  if (value === null || typeof value === 'boolean' || typeof value === 'string') return JSON.stringify(value);
  if (typeof value === 'number') {
    if (!Number.isSafeInteger(value)) throw new TypeError(`Canonical JSON requires safe integers, got ${value}`);
    return String(value);
  }
  if (Array.isArray(value)) return `[${value.map((entry) => canonicalize(entry)).join(',')}]`;
  if (value && typeof value === 'object') {
    const keys = Object.keys(value).filter((key) => value[key] !== undefined).sort();
    return `{${keys.map((key) => `${JSON.stringify(key)}:${canonicalize(value[key])}`).join(',')}}`;
  }
  throw new TypeError(`Unsupported canonical JSON value: ${String(value)}`);
}

export function sha256Text(text) {
  return createHash('sha256').update(text, 'utf8').digest('hex');
}

export function sha256Bytes(bytes) {
  return createHash('sha256').update(bytes).digest('hex');
}

export function digestCanonical(value) {
  return sha256Text(canonicalize(value));
}

export function parseJson(text, fallback = null) {
  if (text === null || text === undefined || text === '') return fallback;
  return JSON.parse(text);
}

export function normalizeIdentifier(value) {
  return String(value ?? '').trim();
}

export function collapseWhitespace(value) {
  return String(value ?? '').trim().replace(/\s+/gu, ' ');
}

export function iso(ms) {
  return new Date(ms).toISOString();
}

export function millis(value) {
  if (value === null || value === undefined || value === '') return null;
  const ms = Date.parse(value);
  if (!Number.isFinite(ms)) throw new Error(`Invalid RFC3339 time: ${value}`);
  return ms;
}

export function uuidLike(prefix, streamId, n) {
  const cleanStream = String(streamId).replace(/[^a-zA-Z0-9]/g, '').slice(-8) || 'stream';
  return `${prefix}-${cleanStream}-${String(n).padStart(6, '0')}`;
}
