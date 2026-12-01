import crypto from 'node:crypto';

export const MSK_OFFSET_MS = 3 * 60 * 60 * 1000;
export const MINUTE_MS = 60 * 1000;
export const DAY_MS = 24 * 60 * 60 * 1000;

export class ApiError extends Error {
  constructor(status, code, message, details = {}) {
    super(message);
    this.status = status;
    this.statusCode = status;
    this.code = code;
    this.details = details;
    this.expose = true;
  }
}

export function problem(status, code, message, details = {}) {
  return new ApiError(status, code, message, details);
}

export function nowIso() {
  return new Date().toISOString();
}

export function validateIdempotencyKey(value) {
  if (!validIdempotencyKey(value)) throw badInput('Idempotency-Key must be 1–80 URL-safe ASCII characters', { field: 'Idempotency-Key', rule: 'idempotency_key' });
  return value;
}

export function badInput(message, details = {}) {
  return new ApiError(400, 'INVALID_INPUT', message, details);
}

export function conflict(code, message, details = {}) {
  return new ApiError(409, code, message, details);
}

export function forbidden(message = 'Недостаточно прав для операции', details = {}) {
  return new ApiError(403, 'FORBIDDEN', message, details);
}

export function unauthorized(message = 'Требуется вход в демонстрационную учётную запись') {
  return new ApiError(401, 'UNAUTHORIZED', message, {});
}

export function notFound(message = 'Объект не найден') {
  return new ApiError(404, 'NOT_FOUND', message, {});
}

export function iso(ms) {
  return new Date(ms).toISOString();
}

export function parseIso(value, field = 'date') {
  const parts = typeof value === 'string' && /^(\d{4})-(\d\d)-(\d\d)T(\d\d):(\d\d)(?::(\d\d)(?:\.\d{1,3})?)?(?:Z|[+-]\d\d:\d\d)$/.exec(value);
  if (parts) {
    const [, year, month, day, hour, minute, second = '0'] = parts;
    const maxDay = daysInMoscowMonth(Number(year), Number(month));
    const ms = Date.parse(value);
    if (Number(year) >= 100 && Number(month) >= 1 && Number(month) <= 12 && Number(day) >= 1 && Number(day) <= maxDay &&
        Number(hour) <= 23 && Number(minute) <= 59 && Number(second) <= 59 && Number.isFinite(ms)) return ms;
  }
  throw badInput('Некорректная дата в ISO 8601', { field, rule: 'iso8601' });
}

export function optionalIso(value, field = 'date') {
  return value === null || value === undefined ? null : parseIso(value, field);
}

export function requireObject(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw badInput('Ожидался JSON-объект', { rule: 'object' });
  }
  return value;
}

export function exactFields(obj, allowed) {
  requireObject(obj);
  const set = new Set(allowed);
  for (const key of Object.keys(obj)) {
    if (!set.has(key)) throw badInput('Неизвестное поле запроса', { field: key, rule: 'unknown_field' });
  }
  return obj;
}

export function requireInt(value, field, min = Number.MIN_SAFE_INTEGER, max = Number.MAX_SAFE_INTEGER) {
  if (!Number.isSafeInteger(value) || value < min || value > max) {
    throw badInput('Ожидалось целое число в допустимом диапазоне', { field, rule: 'integer_range', min, max });
  }
  return value;
}

export function optionalInt(value, field, min, max) {
  return value === null ? null : requireInt(value, field, min, max);
}

export function requireBool(value, field) {
  if (typeof value !== 'boolean') throw badInput('Ожидалось булево значение', { field, rule: 'boolean' });
  return value;
}

export function requireString(value, field, min = 1, max = 500, pattern = null) {
  if (typeof value !== 'string' || value.length < min || value.length > max || (pattern && !pattern.test(value))) {
    throw badInput('Некорректная строка', { field, rule: 'string', min, max });
  }
  return value;
}

export function requireEnum(value, field, values) {
  if (!values.includes(value)) throw badInput('Недопустимое значение', { field, rule: 'enum', allowed: values });
  return value;
}

export function assertSafeMoney(value, field) {
  return requireInt(value, field, -Number.MAX_SAFE_INTEGER, Number.MAX_SAFE_INTEGER);
}

export function canonicalize(value) {
  if (Array.isArray(value)) return `[${value.map(canonicalize).join(',')}]`;
  if (value && typeof value === 'object') {
    return `{${Object.keys(value).sort().map((key) => `${JSON.stringify(key)}:${canonicalize(value[key])}`).join(',')}}`;
  }
  return JSON.stringify(value);
}

export function sha256(text) {
  return crypto.createHash('sha256').update(text).digest('hex');
}

export function randomId(prefix) {
  return `${prefix}-${crypto.randomUUID()}`;
}

export function randomToken() {
  return crypto.randomBytes(32).toString('base64url');
}

export function validIdempotencyKey(value) {
  return typeof value === 'string' && /^[A-Za-z0-9_-]{1,80}$/.test(value);
}

export function escapeHtml(value) {
  return String(value ?? '')
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&#39;');
}

export function formatRub(kop) {
  if (kop === null || kop === undefined) return '—';
  const sign = kop < 0 ? '−' : '';
  const abs = Math.abs(kop);
  const rub = Math.floor(abs / 100).toString().replace(/\B(?=(\d{3})+(?!\d))/g, ' ');
  const cents = String(abs % 100).padStart(2, '0');
  return `${sign}${rub},${cents} ₽`;
}

export function formatDateTime(ms) {
  if (ms === null || ms === undefined) return '—';
  return new Intl.DateTimeFormat('ru-RU', {
    timeZone: 'Europe/Moscow',
    day: '2-digit',
    month: '2-digit',
    year: 'numeric',
    hour: '2-digit',
    minute: '2-digit'
  }).format(new Date(ms));
}

export function formatDate(ms) {
  if (ms === null || ms === undefined) return '—';
  return new Intl.DateTimeFormat('ru-RU', {
    timeZone: 'Europe/Moscow',
    day: '2-digit',
    month: '2-digit',
    year: 'numeric'
  }).format(new Date(ms));
}

export function moscowParts(ms) {
  const shifted = new Date(ms + MSK_OFFSET_MS);
  return {
    year: shifted.getUTCFullYear(),
    month: shifted.getUTCMonth() + 1,
    day: shifted.getUTCDate(),
    hour: shifted.getUTCHours(),
    minute: shifted.getUTCMinutes(),
    second: shifted.getUTCSeconds(),
    millisecond: shifted.getUTCMilliseconds()
  };
}

export function utcFromMoscow(year, month, day, hour = 0, minute = 0, second = 0, millisecond = 0) {
  return Date.UTC(year, month - 1, day, hour, minute, second, millisecond) - MSK_OFFSET_MS;
}

export function daysInMoscowMonth(year, month) {
  return new Date(Date.UTC(year, month, 0)).getUTCDate();
}

export function addMonthsClampedMoscow(ms, months) {
  const p = moscowParts(ms);
  const originalDay = p.day;
  const totalMonth = p.year * 12 + (p.month - 1) + months;
  const year = Math.floor(totalMonth / 12);
  const month = (totalMonth % 12) + 1;
  const day = Math.min(originalDay, daysInMoscowMonth(year, month));
  return utcFromMoscow(year, month, day, p.hour, p.minute, p.second, p.millisecond);
}

export function addMoscowCalendarDays(ms, days) {
  const p = moscowParts(ms);
  return utcFromMoscow(p.year, p.month, p.day + days, p.hour, p.minute, p.second, p.millisecond);
}

export function startOfNextMoscowMonth(ms) {
  const p = moscowParts(ms);
  return utcFromMoscow(p.year, p.month + 1, 1, 0, 0, 0, 0);
}

export function startOfMoscowMonth(ms) {
  const p = moscowParts(ms);
  return utcFromMoscow(p.year, p.month, 1, 0, 0, 0, 0);
}

export function serviceDateMoscow(ms) {
  const p = moscowParts(ms);
  return `${p.year}-${String(p.month).padStart(2, '0')}-${String(p.day).padStart(2, '0')}`;
}

export function roundHalfUpRatio(numerator, denominator) {
  if (!Number.isSafeInteger(numerator) || !Number.isSafeInteger(denominator) || denominator <= 0) {
    throw new Error('roundHalfUpRatio requires safe integers and positive denominator');
  }
  const absolute = Math.abs(numerator);
  const remainder = absolute % denominator;
  const quotient = (absolute - remainder) / denominator;
  const rounded = quotient + Number(remainder >= Math.ceil(denominator / 2));
  return numerator < 0 && rounded !== 0 ? -rounded : rounded;
}

export function roundHalfUpBp(product) {
  return roundHalfUpRatio(product, 10000);
}

function logBinomialProbability(n, k, p) {
  if (p === 0) return k === 0 ? 0 : -Infinity;
  if (p === 1) return k === n ? 0 : -Infinity;
  let logC = 0;
  for (let i = 1; i <= k; i += 1) logC += Math.log(n - k + i) - Math.log(i);
  return logC + k * Math.log(p) + (n - k) * Math.log(1 - p);
}

function logSumExp(values) {
  const max = Math.max(...values);
  if (max === -Infinity) return -Infinity;
  return max + Math.log(values.reduce((sum, value) => sum + Math.exp(value - max), 0));
}

export function binomialAtLeast(n, p, k) {
  if (!Number.isSafeInteger(n) || n < 0 || !Number.isSafeInteger(k)) throw new Error('invalid binomial arguments');
  if (k <= 0) return 1;
  if (k > n || p === 0) return 0;
  if (p === 1) return 1;
  const logZero = n * Math.log1p(-p);
  if (k === 1) return -Math.expm1(logZero);
  if (k === 2) return Math.max(0, -Math.expm1(logZero) - Math.exp(Math.log(n) + Math.log(p) + (n - 1) * Math.log1p(-p)));
  const logs = [];
  for (let x = k; x <= n; x += 1) logs.push(logBinomialProbability(n, x, p));
  return Math.min(1, Math.exp(logSumExp(logs)));
}

export function expectedCappedCreditKop({ windows, missBp, periodRemaining = 2, yearRemaining = 12, creditKop = 50000 }) {
  requireIntegerNoThrow(windows, 'windows');
  requireIntegerNoThrow(missBp, 'missBp');
  const r = Math.max(0, Math.min(periodRemaining, yearRemaining, windows));
  if (r === 0 || windows === 0 || missBp === 0) return 0;
  const p = missBp / 10000;
  let expectedUnits = 0;
  for (let k = 1; k <= r; k += 1) expectedUnits += binomialAtLeast(windows, p, k);
  return roundHalfUpRatio(Math.round(expectedUnits * 1000000 * creditKop), 1000000);
}

function requireIntegerNoThrow(value, name) {
  if (!Number.isSafeInteger(value) || value < 0) throw new Error(`${name} must be a non-negative safe integer`);
}

export function annualIndependentCreditProjection({ windowsPerMonth = 20, missBp = 200, months = 12, periodCap = 2, yearCap = 12, firstPeriodRemaining = periodCap, yearRemaining = yearCap, creditKop = 50000 }) {

  requireIntegerNoThrow(firstPeriodRemaining, 'firstPeriodRemaining');
  requireIntegerNoThrow(yearRemaining, 'yearRemaining');
  const usableYear = Math.min(yearCap, yearRemaining);
  let distribution = new Map([[0, 1]]);
  const contractualCap = Math.min(periodCap, windowsPerMonth);
  const cap = missBp === 0 ? 0 : contractualCap;
  const tails = Array.from({ length: cap + 1 }, (_, k) => k === 0 ? 1 : binomialAtLeast(windowsPerMonth, missBp / 10000, k));
  const monthly = tails.map((probability, k) => Math.max(0, probability - (tails[k + 1] ?? 0)));
  for (let month = 0; month < months; month += 1) {
    const usableMonth = month === 0 ? Math.min(firstPeriodRemaining, contractualCap) : contractualCap;
    const next = new Map();
    for (const [usedBefore, stateProbability] of distribution) {
      for (const [posted, probability] of monthly.entries()) {
        const usedAfter = Math.min(usableYear, usedBefore + Math.min(posted, usableMonth));
        next.set(usedAfter, (next.get(usedAfter) ?? 0) + stateProbability * probability);
      }
    }
    distribution = next;
  }
  const totalExpectedUnits = [...distribution.entries()].reduce((sum, [used, probability]) => sum + used * probability, 0);
  const possiblePeriods = months === 0 ? 0 : Math.min(firstPeriodRemaining, contractualCap) + (months - 1) * contractualCap;
  const remainingMaximumKop = Math.min(usableYear, possiblePeriods) * creditKop;
  return {
    remainingMaximumKop,
    firstPeriodRemaining,
    yearRemaining: usableYear,
    horizonMonths: months,
    expectedKop: roundHalfUpRatio(Math.round(totalExpectedUnits * 1000000 * creditKop), 1000000),
    worstKop: missBp === 0 ? 0 : remainingMaximumKop,
    contractualMaximumKop: Math.min(months * contractualCap, yearCap) * creditKop,
    distribution: [...distribution.entries()].map(([used, probability]) => ({ used, probability }))
  };
}

export function csvEscape(value) {
  let text = String(value ?? '');
  if (/^[=+\-@]/.test(text)) text = `'${text}`;
  if (/[",\n\r]/.test(text)) text = `"${text.replaceAll('"', '""')}"`;
  return text;
}

export function csvRows(rows) {
  return rows.map((row) => row.map(csvEscape).join(',')).join('\r\n') + '\r\n';
}

export function clamp(value, min, max) {
  return Math.max(min, Math.min(max, value));
}

export function compareNullableNumber(a, b) {
  if (a === null && b === null) return 0;
  if (a === null) return 1;
  if (b === null) return -1;
  return a - b;
}
