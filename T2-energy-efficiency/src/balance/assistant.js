// Bounded multilingual typed agent (AG-T2-01) and multimodal field companion
// (AI-T2-01 / AI-T2-02) for the Balance backend.
//
// Lead wiring contract (docs/balance/architecture.md):
//   migrate(db)                      additive, idempotent schema for assistant_* tables
//   run({db,user,operation,body,command,refresh,signal,invoke})
//
// Authority levels (owner brief §12.3):
//   READ    — typed tools over scoped domain reads (network.query, facility.summary, ...)
//   COMPUTE — deterministic calculators and previews (tariff.compare, reading.preview,
//             planning.portfolio via the read-only sibling invoke channel)
//   PREPARE — assistant_extractions drafts (media extraction and prepare.* tools).
//             Drafts never touch domain tables.
//   COMMIT  — `confirm` re-checks live grants and executes the real domain mutation
//             (readings via insertReading, evidence rows) inside command().
//
// Inference: local Ollama only (POST /api/chat). Endpoint and models resolve from
// meta keys assistant.ollamaBase / assistant.chatModel / assistant.extractModel,
// then BALANCE_ASSISTANT_* env vars, then the defaults below. When Ollama is
// unreachable the stream returns an explicit inference_unavailable error — nothing
// is fabricated or silently degraded.
//
// Media: JPEG/PNG images go to the vision model; WAV and other audio blobs are
// passed through the `images` channel (Ollama 0.40.x has no dedicated audio field —
// the multimodal projector accepts the blob, verified live with gemma4:e4b);
// text and PDF-extracted text go to the extraction model. All extracted values are
// unverified drafts until a human confirms them; deterministic validation
// (locale-aware decimal normalization, unit/register matching, prior-reading
// delta guards) runs before anything is staged.

import { extractionFormats } from './assistant-schema.js';
import { renderFirstPage } from './assistant-pdf.js';
import { mayReadMeter, mayReadCase, mayReadAccountMetadata } from '../data-access.js';
import { analysisTools, analysisRoutes } from './agent-analysis.js';
import { programTool, prepareProgram, confirmProgram, budgetKopecks } from './agent-program.js';
import { inflateSync } from 'node:zlib';
import { activeGrants, hasCapability, requireAccountScope, requireCapability, requireFacilityScope } from '../auth.js';
import { getMeta, parseJson, readTx } from '../db.js';
import { receiveInvoice, insertReading, latestReadingBefore, networkRows, previewReading, tariffCompare } from '../services.js';
import {
  clampLimit, cmpDecimal, conflictError, decimalToString, fixedClockNow, forbiddenError, isIsoInstant,
  malformedError, mulDecimal, divDecimal, notFoundError, parseDecimal, randomId, requireIsoDate,
  requireIsoInstant, requireInteger, requireKeys, requireMutationEnvelope, requireNonEmptyString, sha256,
  stableStringify, validationError,
} from '../util.js';

// ---------------------------------------------------------------------------
// Configuration (meta override -> env -> default)
// ---------------------------------------------------------------------------

const DEFAULTS = Object.freeze({
  ollamaBase: 'http://127.0.0.1:11434',
  chatModel: 'gemma4:e4b',
  extractModel: 'gemma4:e4b',
  maxToolRounds: 4,
  callTimeoutMs: 90000,
  chatTimeoutMs: 300000,
  extractionTtlHours: 24,
});

const ENV_KEYS = Object.freeze({
  ollamaBase: 'OLLAMA_BASE', chatModel: 'CHAT_MODEL', extractModel: 'EXTRACT_MODEL',
  maxToolRounds: 'MAX_TOOL_ROUNDS', callTimeoutMs: 'CALL_TIMEOUT_MS',
  chatTimeoutMs: 'CHAT_TIMEOUT_MS', extractionTtlHours: 'EXTRACTION_TTL_HOURS',
});

function setting(db, key) {
  const meta = getMeta(db, `assistant.${key}`);
  if (meta !== null && meta !== undefined && String(meta) !== '') return String(meta);
  const env = process.env[`BALANCE_ASSISTANT_${ENV_KEYS[key] ?? key.toUpperCase()}`];
  return env === undefined || env === '' ? DEFAULTS[key] : env;
}

const ollamaBase = (db) => String(setting(db, 'ollamaBase')).replace(/\/+$/, '');
const chatModel = (db) => String(setting(db, 'chatModel'));
const extractModel = (db) => String(setting(db, 'extractModel'));
const callTimeoutMs = (db) => Math.min(300000, Math.max(5000, Number(setting(db, 'callTimeoutMs')) || DEFAULTS.callTimeoutMs));
const maxToolRounds = (db) => Math.min(8, Math.max(1, Number(setting(db, 'maxToolRounds')) || DEFAULTS.maxToolRounds));
const extractionTtlHours = (db) => Math.min(24 * 30, Math.max(1, Number(setting(db, 'extractionTtlHours')) || DEFAULTS.extractionTtlHours));

// ---------------------------------------------------------------------------
// Schema
// ---------------------------------------------------------------------------

export function migrate(db) {
  db.exec(`
CREATE TABLE IF NOT EXISTS assistant_media (
  id TEXT PRIMARY KEY,
  actor_id TEXT NOT NULL,
  mime TEXT NOT NULL,
  file_name TEXT NOT NULL,
  bytes BLOB NOT NULL,
  size INTEGER NOT NULL,
  digest TEXT NOT NULL,
  created_at TEXT NOT NULL,
  seq INTEGER NOT NULL
) STRICT;
CREATE INDEX IF NOT EXISTS assistant_media_actor ON assistant_media(actor_id, created_at);

CREATE TABLE IF NOT EXISTS assistant_extractions (
  id TEXT PRIMARY KEY,
  actor_id TEXT NOT NULL,
  target TEXT NOT NULL,
  status TEXT NOT NULL,
  region TEXT,
  facility_id TEXT,
  account_id TEXT,
  meter_id TEXT,
  run_id TEXT,
  fields_json TEXT NOT NULL,
  warnings_json TEXT NOT NULL,
  model TEXT,
  media_id TEXT,
  digest TEXT,
  expires_at TEXT NOT NULL,
  version INTEGER NOT NULL,
  result_json TEXT,
  created_at TEXT NOT NULL,
  seq INTEGER NOT NULL
) STRICT;
CREATE INDEX IF NOT EXISTS assistant_extractions_actor ON assistant_extractions(actor_id, status, seq);

CREATE TABLE IF NOT EXISTS assistant_runs (
  id TEXT PRIMARY KEY,
  conversation_id TEXT,
  actor_id TEXT NOT NULL,
  model TEXT NOT NULL,
  status TEXT NOT NULL,
  request_text TEXT NOT NULL,
  answer TEXT,
  trace_json TEXT NOT NULL,
  usage_json TEXT,
  error TEXT,
  created_at TEXT NOT NULL,
  seq INTEGER NOT NULL
) STRICT;
CREATE INDEX IF NOT EXISTS assistant_runs_actor ON assistant_runs(actor_id, conversation_id, seq);

CREATE TABLE IF NOT EXISTS assistant_conversations (
  id TEXT PRIMARY KEY,
  actor_id TEXT NOT NULL,
  region TEXT NOT NULL,
  version INTEGER NOT NULL,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  seq INTEGER NOT NULL
) STRICT;
CREATE INDEX IF NOT EXISTS assistant_conversations_actor ON assistant_conversations(actor_id, seq);
`);
}

// ---------------------------------------------------------------------------
// Small helpers
// ---------------------------------------------------------------------------

function inferenceError(status, code, message) {
  const err = new Error(message);
  err.status = status;
  err.code = code;
  return err;
}

function parseJsonLoose(text) {
  if (typeof text !== 'string') return null;
  let candidate = text.trim();
  const fence = candidate.match(/```(?:json)?\s*([\s\S]*?)```/);
  if (fence) candidate = fence[1].trim();
  const start = candidate.indexOf('{');
  const end = candidate.lastIndexOf('}');
  if (start < 0 || end <= start) return null;
  try { return JSON.parse(candidate.slice(start, end + 1)); } catch { return null; }
}

function safeStringify(value) {
  try {
    return JSON.stringify(value, (key, v) => (typeof v === 'bigint' ? v.toString() : v));
  } catch {
    return String(value);
  }
}

function truncateJson(value, limit) {
  const text = safeStringify(value);
  if (text.length <= limit) return value;
  return { truncated: true, preview: text.slice(0, limit) };
}

async function sessionUser(refresh, fallback) {
  if (typeof refresh !== 'function') return fallback;
  const next = await refresh();
  return next || fallback;
}

function refreshedUser(refresh, fallback) {
  if (typeof refresh !== 'function') return fallback;
  const next = refresh();
  if (next && typeof next.then === 'function') return fallback;
  return next || fallback;
}

function grantsSummary(db, userId) {
  return activeGrants(db, userId).slice(0, 60).map((grant) => ({
    capability: grant.capability,
    scope: grant.scope ?? {},
  }));
}

function scopeLabel(scope) {
  const parts = [];
  for (const key of ['region', 'facilityId', 'accountId', 'resource', 'payer']) {
    if (scope?.[key] !== undefined) parts.push(`${key}=${scope[key]}`);
  }
  if (scope?.accounts) parts.push(`accounts=${JSON.stringify(scope.accounts)}`);
  if (scope?.facilities) parts.push(`facilities=${JSON.stringify(scope.facilities)}`);
  return parts.length ? `{${parts.join(',')}}` : '{}';
}

function plusHours(iso, hours) {
  return new Date(Date.parse(iso) + hours * 3600000).toISOString();
}

// Locale-aware decimal normalization for extracted values: Russian documents use
// "1 234,56" while canonical storage requires "1234.56". This is the deterministic
// "comma guard" — the model may return either form, we normalize before validation.
function normalizeDecimalLocale(raw) {
  if (raw === null || raw === undefined) return null;
  let s = String(raw).trim();
  if (!s) return null;
  s = s.replace(/[−–—]/g, '-').replace(/\s/g, '');
  if (!/^[+-]?[\d.,]+$/.test(s)) return null;
  const negative = s.startsWith('-');
  const body = /^[+-]/.test(s) ? s.slice(1) : s;
  const lastComma = body.lastIndexOf(',');
  const lastDot = body.lastIndexOf('.');
  let out;
  if (lastComma >= 0 && lastDot >= 0) {
    // Both separators: the rightmost is decimal, the other is thousands.
    if (lastComma > lastDot) out = body.replace(/\./g, '').replace(',', '.');
    else out = body.replace(/,/g, '');
  } else if (lastComma >= 0) {
    const commas = body.split(',').length - 1;
    out = commas > 1 ? body.replace(/,/g, '') : body.replace(',', '.');
  } else if (lastDot >= 0) {
    const dots = body.split('.').length - 1;
    out = dots > 1 ? body.replace(/\./g, '') : body;
  } else {
    out = body;
  }
  const candidate = `${negative ? '-' : ''}${out.replace(/^0+(?=\d)/, '')}`;
  try { return decimalToString(parseDecimal(candidate)); } catch { return null; }
}

// Flexible date parsing for extracted fields: ISO, YYYY-MM-DD, DD.MM.YYYY, DD/MM/YYYY.
function parseExtractedDate(raw) {
  if (raw === null || raw === undefined) return null;
  const s = String(raw).trim();
  if (!s) return null;
  const iso = s.match(/^(\d{4})-(\d{2})-(\d{2})/);
  if (iso) return `${iso[1]}-${iso[2]}-${iso[3]}`;
  const dmy = s.match(/^(\d{1,2})[./](\d{1,2})[./](\d{4})/);
  if (dmy) {
    const [, dd, mm, yyyy] = dmy;
    const candidate = `${yyyy}-${mm.padStart(2, '0')}-${dd.padStart(2, '0')}`;
    return isNaTeDate(candidate) ? candidate : null;
  }
  return null;
}

function isNaTeDate(value) {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
  const d = new Date(`${value}T00:00:00Z`);
  return Number.isFinite(d.getTime()) && d.toISOString().slice(0, 10) === value;
}

// Accepts full ISO instants as well as the flexible date forms handled by
// parseExtractedDate; returns a canonical ISO instant or null.
function parseExtractedInstant(raw) {
  if (raw === null || raw === undefined) return null;
  const s = String(raw).trim();
  if (!s) return null;
  if (isIsoInstant(s)) return new Date(s).toISOString();
  const date = parseExtractedDate(s);
  return date ? `${date}T00:00:00.000Z` : null;
}

// Minimal honest PDF text extractor: inflates FlateDecode streams and pulls text
// showing operators. Coverage is partial by design; callers flag it.
function pdfText(bytes) {
  const buf = Buffer.isBuffer(bytes) ? bytes : Buffer.from(bytes);
  const latin = buf.toString('latin1');
  const chunks = [];
  let pos = 0, remaining=2000000;
  while (pos < latin.length && remaining>0) {
    const streamAt = latin.indexOf('stream', pos);
    if (streamAt < 0) break;
    let start = streamAt + 6;
    if (latin[start] === '\r') start += 1;
    if (latin[start] === '\n') start += 1;
    const end = latin.indexOf('endstream', start);
    if (end < 0) break;
    let data = buf.subarray(start, end);
    const dictStart = latin.lastIndexOf('<<', streamAt);
    const dict = dictStart >= 0 ? latin.slice(dictStart, streamAt) : '';
    try {
      if (/FlateDecode/.test(dict)) data = inflateSync(data,{maxOutputLength:remaining});
    } catch { pos=end+9; continue; }
    if (data.length>remaining) break;
    remaining-=data.length;
    const text = data.toString('latin1');
    for (const match of text.matchAll(/\(((?:\\.|[^\\()])*)\)\s*Tj/g)) chunks.push(unescapePdf(match[1]));
    for (const match of text.matchAll(/\[((?:[^\[\]])*)\]\s*TJ/g)) {
      for (const part of match[1].matchAll(/\(((?:\\.|[^\\()])*)\)/g)) chunks.push(unescapePdf(part[1]));
    }
    pos = end + 9;
  }
  return chunks.join(' ').replace(/\s+/g, ' ').trim();
}

function unescapePdf(s) {
  return s.replace(/\\([nrtbf()\\])/g, (_, ch) => ({ n: '\n', r: '\r', t: '\t', b: '\b', f: '\f', '(': '(', ')': ')', '\\': '\\' }[ch] ?? ch));
}

// ---------------------------------------------------------------------------
// Ollama client (local inference only)
// ---------------------------------------------------------------------------

async function ollamaChat(db, { model, messages, tools, format, options = {}, signal, timeoutMs }) {
  const base = ollamaBase(db);
  const ctrl = new AbortController();
  let timedOut = false;
  const timer = setTimeout(() => { timedOut = true; ctrl.abort(); }, timeoutMs ?? callTimeoutMs(db));
  const onAbort = () => ctrl.abort();
  if (signal) {
    if (signal.aborted) ctrl.abort();
    else signal.addEventListener('abort', onAbort, { once: true });
  }
  try {
    const res = await fetch(`${base}/api/chat`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ model, stream: false, messages, tools, format, options, ...(format && model.startsWith('gemma4') ? {think:false} : {}) }),
      signal: ctrl.signal,
    });
    if (!res.ok) {
      const detail = (await res.text().catch(() => '')).slice(0, 300);
      if (res.status === 404) throw inferenceError(503, 'inference_model_missing', `local model ${model} is not installed in Ollama`);
      throw inferenceError(503, 'inference_unavailable', `local Ollama request failed (${res.status}): ${detail}`);
    }
    return await res.json();
  } catch (error) {
    if (error?.code === 'inference_model_missing' || error?.code === 'inference_unavailable') throw error;
    if (timedOut) throw inferenceError(504, 'inference_timeout', 'local inference timed out');
    if (signal?.aborted) throw inferenceError(499, 'inference_aborted', 'assistant request aborted');
    throw inferenceError(503, 'inference_unavailable', `local Ollama is unreachable at ${base}`);
  } finally {
    clearTimeout(timer);
    signal?.removeEventListener?.('abort', onAbort);
  }
}

async function ollamaTags(db, timeoutMs = 4000) {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), timeoutMs);
  try {
    const res = await fetch(`${ollamaBase(db)}/api/tags`, { signal: ctrl.signal });
    if (!res.ok) return { available: false, models: [] };
    const data = await res.json();
    return { available: true, models: (data.models ?? []).map((m) => m.name) };
  } catch {
    return { available: false, models: [] };
  } finally {
    clearTimeout(timer);
  }
}

// ---------------------------------------------------------------------------
// Media input decoding and validation
// ---------------------------------------------------------------------------

const MAX_MEDIA_BYTES = 4 * 1024 * 1024;
const MAX_TEXT_CHARS = 20000;
const MAX_BASE64_CHARS = Math.ceil(MAX_MEDIA_BYTES / 3) * 4 + 16;

const IMAGE_MIMES = new Set(['image/jpeg', 'image/png']);
const SIGNATURES = {
  'image/jpeg': [0xff, 0xd8, 0xff],
  'image/png': [0x89, 0x50, 0x4e, 0x47],
  'application/pdf': [0x25, 0x50, 0x44, 0x46], // %PDF
};

function decodeMedia(media) {
  if (!media || typeof media !== 'object' || Array.isArray(media)) throw malformedError('media object required');
  requireKeys(media, ['mime', 'fileName', 'base64']);
  const mime = requireNonEmptyString(media.mime, 'media.mime', 80).toLowerCase();
  const fileName = requireNonEmptyString(media.fileName, 'media.fileName', 240);
  if (typeof media.base64 !== 'string' || !/^[A-Za-z0-9+/=\r\n]+$/.test(media.base64)) {
    throw validationError('media.base64', 'invalid base64 payload');
  }
  if (media.base64.length > MAX_BASE64_CHARS) throw validationError('media.base64', 'media exceeds 4 MiB', 'payload_too_large', 413);
  const bytes = Buffer.from(media.base64, 'base64');
  if (!bytes.length) throw validationError('media.base64', 'empty media payload');
  if (bytes.length > MAX_MEDIA_BYTES) throw validationError('media.base64', 'media exceeds 4 MiB', 'payload_too_large', 413);
  const kind = mime.startsWith('image/') ? 'image'
    : mime.startsWith('audio/') ? 'audio'
      : mime === 'application/pdf' ? 'document'
        : mime.startsWith('text/') ? 'text' : null;
  if (!kind) throw validationError('media.mime', 'unsupported media type; expected image, audio, PDF or text');
  if (kind === 'image') {
    if (!IMAGE_MIMES.has(mime)) throw validationError('media.mime', 'only JPEG and PNG images are accepted');
    const sig = SIGNATURES[mime];
    if (!bytes.subarray(0, sig.length).equals(Buffer.from(sig))) throw validationError('media.mime', 'file signature does not match media type');
  } else if (kind === 'document') {
    if (!bytes.subarray(0, 5).equals(Buffer.from('%PDF-'))) throw validationError('media.mime', 'file signature does not match media type');
  } else if (kind === 'audio') {
    const head = bytes.subarray(0, 12).toString('latin1');
    const known = head.startsWith('RIFF') || head.startsWith('OggS') || head.startsWith('ID3') || head.startsWith('\xFF\xFB') || head.includes('ftyp');
    if (!known) throw validationError('media.mime', 'unrecognized audio payload; WAV, OGG, MP3 or M4A expected');
  } else {
    // text/*: decode as UTF-8 text
    const text = bytes.toString('utf8');
    if (text.length > MAX_TEXT_CHARS) throw validationError('media.base64', 'text exceeds 20000 characters', 'payload_too_large', 413);
    return { kind: 'text', mime, fileName, bytes, text, digest: sha256(bytes), base64: media.base64.replace(/\s+/g, '') };
  }
  return { kind, mime, fileName, bytes, digest: sha256(bytes), base64: media.base64.replace(/\s+/g, '') };
}

function loadTextInput(body) {
  const text = requireNonEmptyString(body.text, 'text', MAX_TEXT_CHARS);
  return { kind: 'text', mime: 'text/plain', fileName: 'pasted-text.txt', bytes: Buffer.from(text, 'utf8'), text, digest: sha256(text), base64: null };
}

// ---------------------------------------------------------------------------
// Extraction targets: prompts, schemas, deterministic validation
// ---------------------------------------------------------------------------

const EXTRACT_TARGETS = Object.freeze(['meter_reading', 'invoice_document', 'inspection_note']);

const EXTRACT_SYSTEM = 'You are a precision document field extractor for a utility-cost management system. '
  + 'Output ONLY a single JSON object — no prose, no markdown fences. Use null for fields you cannot determine. '
  + 'Never invent values: if a field is unreadable or absent, use null.';

function extractPrompt(target, { scope, hint, coverage }) {
  const scopeLine = scope?.meter ? `Expected registered unit: ${scope.meter.unit}. A different unit visible on the instrument must be reported.` : '';
  const hintLine = hint ? `User hint: ${String(hint).slice(0, 500)}` : '';
  const coverageLine = coverage ? `Note: ${coverage}` : '';
  const common = 'Rules: decimal numbers use "." separator (convert "," decimal commas); dates ISO YYYY-MM-DD '
    + '(convert DD.MM.YYYY); money amounts in integer kopecks (RUB cents); keep units canonical '
    + '(kWh, Gcal, m3, kW, h, RUB). ';
  if (target === 'meter_reading') {
    return `${scopeLine}\n${hintLine}\n${coverageLine}\nExtract utility meter reading fields from the attached ${'media'}. ${common}`
      + 'Return JSON: {"value": string|null, "unit": string|null, "register": string|null, '
      + '"observedAt": string|null, "serial": string|null, "confidence": "high"|"medium"|"low"}. '
      + 'value is the meter counter reading as a decimal string; observedAt is the reading date; '
      + 'serial is the device serial number if visible.';
  }
  if (target === 'invoice_document') {
    return `${scopeLine}\n${hintLine}\n${coverageLine}\nExtract supplier invoice fields from the attached document. ${common}`
      + 'Return JSON: {"invoiceNumber": string|null, "periodFrom": string|null, "periodTo": string|null, '
      + '"supplier": string|null, "currency": "RUB"|null, "lines": [{"label": string, "quantity": string|null, '
      + '"unit": string|null, "amountK": integer|null}], "confidence": "high"|"medium"|"low"}. '
      + 'amountK is integer kopecks; quantity is a decimal string; lines is the itemized charge list.';
  }
  return `${scopeLine}\n${hintLine}\n${coverageLine}\nExtract a field inspection / maintenance note. ${common}`
    + 'Return JSON: {"summary": string|null, "defects": [{"node": string|null, "description": string, '
    + '"severity": "low"|"medium"|"high"|null}], "materials": [string], "durationMinutes": integer|null, '
    + '"confidence": "high"|"medium"|"low"}. defects lists observed faults; materials lists mentioned spare parts.';
}

const UNIT_ALIASES = Object.freeze({
  'квт·ч': 'kWh', 'квт.ч': 'kWh', 'квт ч': 'kWh', 'kwh': 'kWh', 'kw·h': 'kWh',
  'гкал': 'Gcal', 'гигакалория': 'Gcal',
  'м3': 'm3', 'м³': 'm3', 'куб.м': 'm3', 'кубический метр': 'm3',
  'квт': 'kW', 'kw': 'kW',
  'руб': 'RUB', '₽': 'RUB',
});

function normalizeUnit(raw) {
  if (raw === null || raw === undefined) return null;
  const s = String(raw).trim();
  if (!s) return null;
  const lower = s.toLowerCase();
  if (UNIT_ALIASES[lower]) return UNIT_ALIASES[lower];
  if (/^kwh$/i.test(s)) return 'kWh';
  if (/^gcal$/i.test(s)) return 'Gcal';
  if (/^m3$|^м3$/i.test(s)) return 'm3';
  return s.length <= 20 ? s : null;
}

function meterScope(db, meterId) {
  const meter = db.prepare('SELECT m.*, f.region FROM meters m JOIN facilities f ON f.id=m.facility_id WHERE m.id=?').get(meterId);
  if (!meter) throw notFoundError('unknown or out-of-scope meter');
  return meter;
}

function meterAuthScope(meter) {
  return { region: meter.region, facilityId: meter.facility_id, accountId: meter.account_id ?? undefined, resource: meter.resource };
}

function validateMeterReadingFields(db, fields, { meterId = null, observedAtHint = null } = {}) {
  const warnings = [];
  const out = { value: null, unit: null, register: null, observedAt: null, serial: null };
  const rawValue = normalizeDecimalLocale(fields.value);
  if (rawValue === null) {
    if (fields.value !== null && fields.value !== undefined && String(fields.value).trim() !== '') {
      warnings.push({ code: 'value_unparsed', field: 'value', message: 'extracted value is not a valid decimal' });
    } else {
      warnings.push({ code: 'value_missing', field: 'value', message: 'no meter value could be read' });
    }
  } else {
    out.value = rawValue;
    if (String(fields.value).includes(',')) warnings.push({ code: 'decimal_comma_normalized', field: 'value', message: 'decimal comma normalized to point separator' });
  }
  out.unit = normalizeUnit(fields.unit);
  if (fields.unit && !out.unit) warnings.push({ code: 'unit_unparsed', field: 'unit', message: 'unit could not be normalized' });
  out.register = typeof fields.register === 'string' && fields.register.trim() ? fields.register.trim().slice(0, 80) : null;
  out.serial = typeof fields.serial === 'string' && fields.serial.trim() ? fields.serial.trim().slice(0, 120) : null;
  out.observedAt = parseExtractedInstant(fields.observedAt) ?? parseExtractedInstant(observedAtHint);
  if (!out.observedAt) warnings.push({ code: 'observed_at_missing', field: 'observedAt', message: 'reading date could not be determined; confirm requires one' });

  // Deterministic plausibility guards against the prior accepted reading.
  if (meterId && db) {
    const meter = meterScope(db, meterId);
    if (!out.unit) out.unit = meter.unit;
    if (!out.register) out.register = meter.register;
    if (out.unit !== meter.unit) warnings.push({ code: 'unit_mismatch', field: 'unit', message: `extracted unit ${out.unit} differs from meter unit ${meter.unit}` });
    if (out.register.toLowerCase() !== meter.register.toLowerCase()) {
      warnings.push({ code: 'register_mismatch', field: 'register', message: `extracted register ${out.register} differs from meter register ${meter.register}` });
    }
    if (out.value !== null && out.observedAt) {
      const prior = latestReadingBefore(db, meter.id, meter.register, out.observedAt);
      if (prior) {
        try {
          const v = parseDecimal(out.value);
          const p = parseDecimal(prior.value);
          if (cmpDecimal(v, p) < 0) warnings.push({ code: 'negative_delta', field: 'value', message: 'value is below the previous reading; rollover evidence may be required' });
          if (p.num !== 0n) {
            const tenfold = mulDecimal(p, parseDecimal('10'));
            const tenth = divDecimal(p, parseDecimal('10'));
            if (cmpDecimal(v, tenfold) === 0 || cmpDecimal(v, tenth) === 0) {
              warnings.push({ code: 'possible_digit_shift', field: 'value', message: 'value is exactly 10x or 0.1x the previous reading — check for a decimal-place error' });
            }
          }
        } catch { /* prior value unparsable — skip guard */ }
      }
    }
  }
  return { fields: out, warnings };
}

function validateInvoiceFields(fields) {
  const warnings = [];
  const out = {
    invoiceNumber: typeof fields.invoiceNumber === 'string' && fields.invoiceNumber.trim() ? fields.invoiceNumber.trim().slice(0, 120) : null,
    periodFrom: parseExtractedDate(fields.periodFrom),
    periodTo: parseExtractedDate(fields.periodTo),
    supplier: typeof fields.supplier === 'string' && fields.supplier.trim() ? fields.supplier.trim().slice(0, 200) : null,
    currency: fields.currency === 'RUB' ? 'RUB' : null,
    lines: [],
  };
  if (!out.currency) warnings.push({code:'currency_unverified',field:'currency',message:'verify that the supplier charges are in RUB'});
  if (!out.invoiceNumber) warnings.push({code:'number_missing',field:'invoiceNumber',message:'invoice number requires review'});
  if (!out.periodTo) warnings.push({code:'period_missing',field:'periodTo',message:'invoice end date requires review'});
  if (!out.periodFrom) warnings.push({ code: 'period_missing', field: 'periodFrom', message: 'invoice period could not be determined' });
  if (out.periodFrom && out.periodTo && out.periodFrom >= out.periodTo) warnings.push({ code: 'period_inverted', field: 'periodTo', message: 'period end precedes period start' });
  const rawLines = Array.isArray(fields.lines) ? fields.lines.slice(0, 50) : [];
  if (Array.isArray(fields.lines) && fields.lines.length > 50) warnings.push({ code: 'lines_truncated', field: 'lines', message: 'invoice has more than 50 lines; only the first 50 were kept' });
  for (const line of rawLines) {
    let amountK = null;
    if (Number.isSafeInteger(line?.amountK)) amountK = line.amountK;
    else if (typeof line?.amountK === 'number' && Number.isFinite(line.amountK)) {
      amountK = Math.round(line.amountK);
      warnings.push({ code: 'amount_rounded', field: 'lines.amountK', message: 'a fractional kopeck amount was rounded to an integer' });
    }
    if (amountK === null) {
      warnings.push({ code: 'amount_unparsed', field: 'lines.amountK', message: 'a line amount is not an integer kopeck value' });
    }
    out.lines.push({
      label: typeof line?.label === 'string' && line.label.trim() ? line.label.trim().slice(0, 200) : 'line',
      quantity: normalizeDecimalLocale(line?.quantity),
      unit: normalizeUnit(line?.unit),
      amountK,
    });
  }
  if (!out.lines.length) warnings.push({ code: 'lines_missing', field: 'lines', message: 'no invoice lines could be extracted' });
  return { fields: out, warnings };
}

function validateInspectionFields(fields) {
  const warnings = [];
  const out = {
    summary: typeof fields.summary === 'string' && fields.summary.trim() ? fields.summary.trim().slice(0, 2000) : null,
    defects: [],
    materials: [],
    durationMinutes: Number.isSafeInteger(fields.durationMinutes) && fields.durationMinutes > 0 && fields.durationMinutes <= 1440 ? fields.durationMinutes : null,
  };
  if (!out.summary) warnings.push({ code: 'summary_missing', field: 'summary', message: 'no inspection summary could be extracted' });
  const rawDefects = Array.isArray(fields.defects) ? fields.defects.slice(0, 20) : [];
  for (const defect of rawDefects) {
    if (typeof defect?.description !== 'string' || !defect.description.trim()) continue;
    const severity = ['low', 'medium', 'high'].includes(defect.severity) ? defect.severity : null;
    if (defect.severity && !severity) warnings.push({ code: 'severity_unknown', field: 'defects.severity', message: `unknown severity "${defect.severity}" kept as null` });
    out.defects.push({
      node: typeof defect.node === 'string' && defect.node.trim() ? defect.node.trim().slice(0, 120) : null,
      description: defect.description.trim().slice(0, 500),
      severity,
    });
  }
  if (Array.isArray(fields.materials)) {
    out.materials = fields.materials.filter((m) => typeof m === 'string' && m.trim()).slice(0, 30).map((m) => m.trim().slice(0, 120));
  }
  return { fields: out, warnings };
}

function validateExtraction(target, parsed, context = {}) {
  let result;
  if (target === 'meter_reading') {
    result = validateMeterReadingFields(context.db ?? null, parsed, {
      meterId: context.meterId ?? null,
      observedAtHint: context.observedAtHint ?? null,
    });
  } else if (target === 'invoice_document') {
    result = validateInvoiceFields(parsed);
  } else {
    result = validateInspectionFields(parsed);
  }
  const requiredPresent = target === 'meter_reading' ? result.fields.value !== null
    : target === 'invoice_document' ? result.fields.lines.length > 0
      : result.fields.summary !== null;
  const confidence = !requiredPresent ? 'low' : result.warnings.length ? 'medium' : 'high';
  return { fields: result.fields, warnings: result.warnings, confidence };
}

// ---------------------------------------------------------------------------
// Typed tool catalog (bounded, server-authorized)
// ---------------------------------------------------------------------------

const RESOURCE_SET = new Set(['electricity', 'heat', 'water', 'gas']);

function strProp(description, extra = {}) { return { type: 'string', description, ...extra }; }
function numProp(description, extra = {}) { return { type: 'number', description, ...extra }; }

const TOOL_DEFS = Object.freeze([
  programTool, ...analysisTools,
  {
    type: 'function',
    function: {
      name: 'network.query',
      description: 'READ: query scoped network facts (consumption, payable amounts, deltas, per-m2/per-visitor metrics) for facilities the user is authorized to see. Deterministic server-side data with source references.',
      parameters: { type: 'object', additionalProperties: false, properties: {
        region: strProp('Region code, e.g. north or south. Defaults to the user region.'),
        resource: { type: 'string', enum: [...RESOURCE_SET], description: 'Utility resource; default electricity.' },
        periodFrom: strProp('Period start YYYY-MM-DD'), periodTo: strProp('Period end YYYY-MM-DD'),
        compareFrom: strProp('Comparison period start YYYY-MM-DD'), compareTo: strProp('Comparison period end YYYY-MM-DD'),
        limit: numProp('Page size 1-200, default 50.'),
      } },
    },
  },
  {
    type: 'function',
    function: {
      name: 'network.scan',
      description: 'READ: run the intelligence stream regional scan (baselines/anomaly context). May be unavailable depending on deployment.',
      parameters: { type: 'object', additionalProperties: false, properties: {
        region: strProp('Region code'), resource: { type: 'string', enum: [...RESOURCE_SET] },
      }, required: ['region'] },
    },
  },
  {
    type: 'function',
    function: {
      name: 'planning.portfolio',
      description: 'COMPUTE: run the planning stream portfolio optimization for a region under a budget. Returns a simulated plan; it does not mutate anything.',
      parameters: { type: 'object', additionalProperties: false, properties: {
        region: strProp('Region code'), budgetRubles: strProp('Budget in rubles, up to two decimal places.'), teams: numProp('Available crew count.'),
      }, required: ['region'] },
    },
  },
  {
    type: 'function',
    function: {
      name: 'facility.summary',
      description: 'READ: facility card — identity, meters with units/registers/verification due, latest accepted readings, account and open-case counts.',
      parameters: { type: 'object', additionalProperties: false, properties: {
        facilityId: strProp('Facility identifier, e.g. N-03.'),
      }, required: ['facilityId'] },
    },
  },
  {
    type: 'function',
    function: {
      name: 'tariff.compare',
      description: 'COMPUTE: deterministic tariff replay comparison for an account (current vs alternative terms). Simulated result, no writes.',
      parameters: { type: 'object', additionalProperties: false, properties: {
        accountId: strProp('Account identifier'), periodFrom: strProp('Invoice period start YYYY-MM-DD'),
        periodTo: strProp('Invoice period end YYYY-MM-DD'), alternativeId: strProp('Alternative terms version id.'),
      }, required: ['accountId'] },
    },
  },
  {
    type: 'function',
    function: {
      name: 'reading.preview',
      description: 'COMPUTE: deterministic preview of a meter reading submission — delta vs prior reading, rollover/hold checks, projected cost. No write.',
      parameters: { type: 'object', additionalProperties: false, properties: {
        meterId: strProp('Meter identifier'), observedAt: strProp('Reading instant ISO 8601'),
        value: strProp('Counter value decimal string'), unit: strProp('Unit, defaults to meter unit'),
        register: strProp('Register, defaults to meter register'),
      }, required: ['meterId', 'observedAt', 'value'] },
    },
  },
  {
    type: 'function',
    function: {
      name: 'prepare.reading',
      description: 'PREPARE: stage a meter-reading draft for human confirmation. Runs the deterministic preview; the draft is NOT submitted until a human confirms it.',
      parameters: { type: 'object', additionalProperties: false, properties: {
        meterId: strProp('Meter identifier'), observedAt: strProp('Reading instant ISO 8601'),
        value: strProp('Counter value decimal string'), unit: strProp('Unit, defaults to meter unit'),
        register: strProp('Register, defaults to meter register'),
      }, required: ['meterId', 'observedAt', 'value'] },
    },
  },
  {
    type: 'function',
    function: {
      name: 'prepare.inspection',
      description: 'PREPARE: stage an inspection-note draft (summary + defects) for human confirmation. The draft is NOT persisted to domain records until confirmed.',
      parameters: { type: 'object', additionalProperties: false, properties: {
        facilityId: strProp('Facility identifier'), summary: strProp('Inspection summary text'),
        defects: { type: 'array', items: { type: 'object', properties: {
          node: strProp('Affected node'), description: strProp('Defect description'), severity: { type: 'string', enum: ['low', 'medium', 'high'] },
        } } },
      }, required: ['facilityId', 'summary'] },
    },
  },
]);

const TOOL_NAME_SET = new Set(TOOL_DEFS.map((t) => t.function.name));

function toolError(code, message, details = undefined) {
  return { ok: false, error: { code, message, ...(details ? { details } : {}) } };
}

async function execTool(db, { user, invoke, signal, pendingDrafts }, name, args) {
  try {
    if (analysisRoutes.has(name.replace('.','/'))) {
      const [stream,op] = name.split('.');
      return {ok:true, tool:name, result:truncateJson(await invoke(stream,op,args),12000)};
    }
    switch (name) {
      case 'network.query': return toolNetworkQuery(db, user, args);
      case 'network.scan': return await toolNetworkScan(db, user, invoke, args);
      case 'planning.portfolio': return await toolPlanningPortfolio(db, user, invoke, args);
      case 'facility.summary': return toolFacilitySummary(db, user, args);
      case 'tariff.compare': return toolTariffCompare(db, user, args);
      case 'reading.preview': return toolReadingPreview(db, user, args);
      case 'prepare.program': return prepareProgram(db, user, args, pendingDrafts);
      case 'prepare.reading': return toolPrepareReading(db, user, args, pendingDrafts);
      case 'prepare.inspection': return toolPrepareInspection(db, user, args, pendingDrafts);
      default: return toolError('unknown_tool', `no tool named ${name}`);
    }
  } catch (error) {
    return toolError(error.code ?? 'tool_error', error.message, error.details);
  }
}

function toolNetworkQuery(db, user, args) {
  const region = typeof args.region === 'string' && args.region.trim() ? args.region.trim().slice(0, 40) : user.region;
  const resource = args.resource ?? null;
  if (resource !== null && !RESOURCE_SET.has(resource)) throw validationError('resource', 'expected electricity, heat, water or gas');
  requireCapability(db, user, 'network.read', { region, ...(resource ? { resource } : {}) });
  const query = { region, limit: clampLimit(args.limit, 50, 200) };
  if (resource) query.resource = resource;
  for (const key of ['periodFrom', 'periodTo', 'compareFrom', 'compareTo']) {
    if (args[key] !== undefined && args[key] !== null) query[key] = requireIsoDate(String(args[key]), key);
  }
  const out = readTx(db, () => networkRows(db, user, query));
  const items = out.items.slice(0, 25);
  return {
    ok: true,
    level: 'read',
    context: out.context,
    coverage: out.coverage,
    totals: out.totals,
    total: out.total,
    items,
    truncated: out.items.length > items.length || out.total > items.length,
    epistemic: 'measured',
  };
}

async function toolNetworkScan(db, user, invoke, args) {
  const region = requireNonEmptyString(args.region, 'region', 40);
  const input = { region };
  if (args.resource) {
    if (!RESOURCE_SET.has(args.resource)) throw validationError('resource', 'expected electricity, heat, water or gas');
    input.resource = args.resource;
  }
  if (typeof invoke !== 'function') return { ok: true, available: false, tool: 'intelligence.scan', error: { code: 'invoke_unavailable', message: 'sibling tool channel is not wired' } };
  try {
    const result = await invoke('intelligence', 'scan', input);
    return { ok: true, available: true, tool: 'intelligence.scan', result: truncateJson(result, 12000), epistemic: 'computed' };
  } catch (error) {
    return { ok: true, available: false, tool: 'intelligence.scan', error: { code: error.code ?? 'tool_unavailable', message: error.message } };
  }
}

async function toolPlanningPortfolio(db, user, invoke, args) {
  const region = requireNonEmptyString(args.region, 'region', 40);
  const input = { region };
  if (args.budgetRubles !== undefined || args.budgetK !== undefined) input.budgetK = budgetKopecks(args);
  if (args.teams !== undefined && args.teams !== null) input.teams = requireInteger(Number(args.teams), 'teams', { min: 1, max: 1000 });
  if (typeof invoke !== 'function') return { ok: true, available: false, tool: 'planning.portfolio', error: { code: 'invoke_unavailable', message: 'sibling tool channel is not wired' } };
  try {
    const result = await invoke('planning', 'portfolio', input);
    return { ok: true, available: true, tool: 'planning.portfolio', result: truncateJson(result, 12000), epistemic: 'simulated' };
  } catch (error) {
    return { ok: true, available: false, tool: 'planning.portfolio', error: { code: error.code ?? 'tool_unavailable', message: error.message } };
  }
}

function toolFacilitySummary(db, user, args) {
  const facilityId = requireNonEmptyString(args.facilityId, 'facilityId', 80);
  const facility = requireFacilityScope(db, user, facilityId);
  const caps = ['branch.read', 'network.read', 'meter.read', 'meter.manage', 'reading.submit'];
  if (!caps.some((cap) => hasCapability(db, user.id, cap, { region: facility.region, facilityId: facility.id }))) {
    throw forbiddenError('missing grant for facility detail');
  }
  return readTx(db, () => {
    const version = db.prepare('SELECT name, address, area_m2, floors, time_zone FROM facility_versions WHERE facility_id=? ORDER BY version DESC LIMIT 1').get(facility.id);
    const accounts = db.prepare('SELECT id, facility_id, resource, state FROM accounts WHERE facility_id=?').all(facility.id);
    const meters = db.prepare('SELECT id, account_id, resource, register, unit, boundary, verification_due, state FROM meters WHERE facility_id=? ORDER BY resource, id').all(facility.id);
    const meterViews = meters.filter(row => mayReadMeter(db,user,{...row,facility_id:facility.id})).map((meter) => {
      const last = db.prepare("SELECT observed_at, value, unit, status FROM readings WHERE meter_id=? AND register=? AND status='accepted' ORDER BY observed_at DESC LIMIT 1").get(meter.id, meter.register);
      return { ...meter, lastReading: last ?? null };
    });
    const openCases = db.prepare("SELECT facility_id,account_id,resource FROM cases WHERE facility_id=? AND status NOT IN ('closed','abandoned')").all(facility.id).filter(row=>mayReadCase(db,user,row)).length;
    return {
      ok: true,
      level: 'read',
      facility: { id: facility.id, region: facility.region, status: facility.status, typeKey: facility.type_key ?? null, currentVersion: facility.current_version, ...(version ?? {}) },
      accounts: accounts.filter(row=>mayReadAccountMetadata(db,user,row)).map((a) => ({ id: a.id, resource: a.resource, state: a.state })),
      meters: meterViews,
      openCases,
      epistemic: 'measured',
    };
  });
}

function toolTariffCompare(db, user, args) {
  const accountId = requireNonEmptyString(args.accountId, 'accountId', 80);
  const account = requireAccountScope(db, user, accountId);
  const region = db.prepare('SELECT region FROM facilities WHERE id=?').get(account.facility_id)?.region ?? user.region;
  const scope = { region, facilityId: account.facility_id, accountId, resource: account.resource };
  const payer = ['post', 'landlord'].find((p) => hasCapability(db, user.id, 'accounts.read', { ...scope, payer: p }));
  if (!payer) throw forbiddenError('missing grant: accounts.read');
  const query = { mode: 'account' };
  if (args.periodFrom) query.periodFrom = requireIsoDate(String(args.periodFrom), 'periodFrom');
  if (args.periodTo) query.periodTo = requireIsoDate(String(args.periodTo), 'periodTo');
  if (args.alternativeId) query.alternativeId = requireNonEmptyString(args.alternativeId, 'alternativeId', 120);
  const result = readTx(db, () => tariffCompare(db, accountId, query));
  return { ok: true, level: 'compute', result: truncateJson(result, 12000), epistemic: 'simulated' };
}

function normalizeReadingArgs(db, user, args) {
  const meterId = requireNonEmptyString(args.meterId, 'meterId', 80);
  const meter = meterScope(db, meterId);
  requireFacilityScope(db, user, meter.facility_id);
  const scope = meterAuthScope(meter);
  if (!['reading.submit', 'meter.read', 'meter.manage'].some((cap) => hasCapability(db, user.id, cap, scope))) {
    throw forbiddenError('missing grant for meter reading preview');
  }
  const observedAt = requireIsoInstant(String(args.observedAt), 'observedAt');
  const value = normalizeDecimalLocale(args.value);
  if (value === null) throw validationError('value', 'expected a decimal counter value');
  const unit = args.unit ? normalizeUnit(args.unit) : meter.unit;
  const register = args.register ? requireNonEmptyString(args.register, 'register', 80) : meter.register;
  return { meter, scope, body: { observedAt, value, unit, register, evidenceIds: [] } };
}

function toolReadingPreview(db, user, args) {
  const { meter, body } = normalizeReadingArgs(db, user, args);
  const preview = previewReading(db, meter, body);
  return { ok: true, level: 'compute', preview, epistemic: 'simulated' };
}

function toolPrepareReading(db, user, args, pendingDrafts) {
  const { meter, scope, body } = normalizeReadingArgs(db, user, args);
  requireCapability(db, user, 'reading.submit', scope);
  const preview = previewReading(db, meter, body);
  const draftId = randomId('ext');
  const warnings = [];
  if (!preview.valid && preview.holdCode) warnings.push({ code: preview.holdCode, field: 'value', message: preview.message ?? preview.holdCode });
  if (body.unit !== meter.unit) warnings.push({ code: 'unit_mismatch', field: 'unit', message: `unit ${body.unit} differs from meter unit ${meter.unit}` });
  pendingDrafts.push({
    id: draftId,
    target: 'meter_reading',
    status: 'draft',
    region: meter.region,
    facilityId: meter.facility_id,
    accountId: meter.account_id ?? null,
    meterId: meter.id,
    runId: null,
    fields: { value: body.value, unit: body.unit, register: body.register, observedAt: body.observedAt, serial: null },
    warnings,
    model: null,
    mediaId: null,
    digest: sha256(stableStringify({ meterId: meter.id, ...body })),
  });
  return {
    ok: true,
    level: 'prepare',
    draftId,
    status: 'awaiting_human_confirmation',
    fields: { meterId: meter.id, value: body.value, unit: body.unit, register: body.register, observedAt: body.observedAt },
    preview,
    warnings,
    note: 'Draft staged for human confirmation; nothing was submitted.',
  };
}

function toolPrepareInspection(db, user, args, pendingDrafts) {
  const facilityId = requireNonEmptyString(args.facilityId, 'facilityId', 80);
  const facility = requireFacilityScope(db, user, facilityId);
  requireCapability(db, user, 'evidence.write', { region: facility.region, facilityId: facility.id });
  const summary = requireNonEmptyString(args.summary, 'summary', 2000);
  const defects = Array.isArray(args.defects) ? args.defects.slice(0, 20).map((d) => ({
    node: typeof d?.node === 'string' ? d.node.slice(0, 120) : null,
    description: String(d?.description ?? '').slice(0, 500),
    severity: ['low', 'medium', 'high'].includes(d?.severity) ? d.severity : null,
  })).filter((d) => d.description) : [];
  const draftId = randomId('ext');
  pendingDrafts.push({
    id: draftId,
    target: 'inspection_note',
    status: 'draft',
    region: facility.region,
    facilityId: facility.id,
    accountId: null,
    meterId: null,
    runId: null,
    fields: { summary, defects, materials: [], durationMinutes: null },
    warnings: [],
    model: null,
    mediaId: null,
    digest: sha256(stableStringify({ facilityId: facility.id, summary, defects })),
  });
  return { ok: true, level: 'prepare', draftId, status: 'awaiting_human_confirmation', note: 'Draft staged for human confirmation; nothing was persisted to domain records.' };
}

// ---------------------------------------------------------------------------
// Chat agent loop
// ---------------------------------------------------------------------------

function buildSystemPrompt(db, user, context) {
  const grants = grantsSummary(db, user.id);
  const grantText = grants.length
    ? grants.map((g) => `- ${g.capability} ${scopeLabel(g.scope)}`).join('\n')
    : '- (no active grants)';
  const contextText = context && Object.keys(context).length ? `\nFocused context: ${JSON.stringify(context)}` : '';
  return [
    'You are the Balance assistant — a bounded operational-financial agent for a postal-network utility cost management system.',
    `User region: ${user.region}. User role: ${user.role}. Business date (demo clock): ${fixedClockNow(db)}.`,
    'Authorized grants (never exceed these scopes; tools enforce them server-side):',
    grantText,
    contextText,
    'Available typed tools:',
    '- network.query {region?,resource?,periodFrom?,periodTo?,compareFrom?,compareTo?,limit?} — READ scoped network facts with source references.',
    '- network.scan {region,resource?} — READ intelligence regional scan (may be unavailable).',
    '- prepare.program {region,title,budgetRubles,teams} — Stage the approved interventions selected by the optimizer for human adoption. Use this tool when asked to prepare a program.',
    '- planning.portfolio {region,budgetRubles?,teams?} — COMPUTE simulated budget portfolio (no writes).',
    '- facility.summary {facilityId} — READ facility card with meters and latest readings.',
    '- tariff.compare {accountId,periodFrom?,periodTo?,alternativeId?} — COMPUTE deterministic tariff replay comparison.',
    '- reading.preview {meterId,observedAt,value,unit?,register?} — COMPUTE deterministic reading delta/cost preview.',
    '- prepare.reading {meterId,observedAt,value,unit?,register?} — PREPARE a meter-reading draft for human confirmation.',
    '- prepare.inspection {facilityId,summary,defects?} — PREPARE an inspection-note draft for human confirmation.',
    'Rules:',
    '1. Never invent numbers, facts, or tool results — every figure must come from a tool result or the user.',
    '2. Mark simulated/projected values as simulated; measured facts as measured.',
    '3. Prepared drafts are NOT submitted — a human must review and confirm them; always say so.',
    '4. If a tool returns an error or is unavailable, report that honestly.',
    '5. Answer in the same language the user writes in (Russian or English).',
    '6. Be concise and operational; cite facility ids and source references when relevant.',
  ].join('\n');
}

function validateChatContext(db, user, context) {
  if (context === undefined || context === null) return {};
  if (typeof context !== 'object' || Array.isArray(context)) throw malformedError('context object required');
  requireKeys(context, ['facilityId', 'resource', 'periodFrom', 'periodTo']);
  const out = {};
  if (context.facilityId !== undefined && context.facilityId !== null) {
    const facility = requireFacilityScope(db, user, requireNonEmptyString(context.facilityId, 'context.facilityId', 80));
    out.facilityId = facility.id;
    out.region = facility.region;
  }
  if (context.resource !== undefined && context.resource !== null) {
    if (!RESOURCE_SET.has(context.resource)) throw validationError('context.resource', 'expected electricity, heat, water or gas');
    out.resource = context.resource;
  }
  for (const key of ['periodFrom', 'periodTo']) {
    if (context[key] !== undefined && context[key] !== null) out[key] = requireIsoDate(String(context[key]), `context.${key}`);
  }
  return out;
}

async function runAgentLoop(db, { user, invoke, signal, message, history, context, mediaB64, pendingDrafts }) {
  const messages = [{ role: 'system', content: buildSystemPrompt(db, user, context) }];
  for (const pair of history) {
    if (pair.requestText) messages.push({ role: 'user', content: pair.requestText });
    if (pair.answer) messages.push({ role: 'assistant', content: pair.answer });
  }
  const userMessage = { role: 'user', content: message };
  if (mediaB64) userMessage.images = [mediaB64];
  messages.push(userMessage);

  const trace = [];
  const rounds = maxToolRounds(db);
  const timeout = Number(setting(db, 'chatTimeoutMs')) || DEFAULTS.chatTimeoutMs;
  const deadline = Date.now() + timeout;
  let answer = null;
  let status = 'completed';
  let usage = { promptEvalCount: 0, evalCount: 0, durationMs: 0 };
  const toolNames = new Set();

  for (let round = 0; round < rounds; round += 1) {
    const remaining = deadline - Date.now();
    if (remaining <= 0) { status = 'timeout'; break; }
    const resp = await ollamaChat(db, {
      model: chatModel(db),
      messages,
      tools: TOOL_DEFS,
      options: { num_predict: 1500, temperature: 0.2 },
      signal,
      timeoutMs: Math.min(callTimeoutMs(db), remaining),
    });
    usage.promptEvalCount += resp.prompt_eval_count ?? 0;
    usage.evalCount += resp.eval_count ?? 0;
    usage.durationMs += resp.total_duration ? Math.round(resp.total_duration / 1e6) : 0;
    const msg = resp.message ?? {};
    const calls = Array.isArray(msg.tool_calls) ? msg.tool_calls.slice(0, 4) : [];
    trace.push({
      round,
      content: typeof msg.content === 'string' ? msg.content.slice(0, 4000) : null,
      toolCalls: calls.map((c) => {
        const fn = c.function ?? c;
        return { name: fn.name ?? c.name, arguments: truncateJson(typeof fn.arguments === 'string' ? safeJson(fn.arguments) : (fn.arguments ?? {}), 800) };
      }),
    });
    if (!calls.length) {
      answer = typeof msg.content === 'string' ? msg.content : '';
      break;
    }
    messages.push({ role: 'assistant', content: msg.content ?? '', ...(msg.tool_calls ? { tool_calls: msg.tool_calls } : {}) });
    for (const call of calls) {
      const fn = call.function ?? call;
      const name = fn.name ?? call.name;
      const args = typeof fn.arguments === 'string' ? safeJson(fn.arguments) : (fn.arguments ?? {});
      toolNames.add(name);
      const result = TOOL_NAME_SET.has(name)
        ? await execTool(db, { user, invoke, signal, pendingDrafts }, name, args && typeof args === 'object' ? args : {})
        : toolError('unknown_tool', `no tool named ${name}`);
      const last = trace[trace.length - 1];
      last.toolResults = last.toolResults ?? [];
      last.toolResults.push({
        name,
        arguments: truncateJson(args, 800),
        ok: result?.ok === true,
        level: result?.level ?? null,
        error: result?.error?.code ?? null,
        result: truncateJson(result, 4000),
      });
      messages.push({ role: 'tool', name, content: safeStringify(result).slice(0, 6000) });
    }
    if (round === rounds - 1) {
      status = 'tool_budget_exhausted';
      messages.push({ role: 'user', content: 'Tool call budget exhausted. Summarize what you found and the concrete next steps in one short answer, without calling more tools.' });
      const final = await ollamaChat(db, {
        model: chatModel(db),
        messages,
        options: { num_predict: 1200, temperature: 0.2 },
        signal,
        timeoutMs: Math.min(callTimeoutMs(db), Math.max(1000, deadline - Date.now())),
      });
      usage.promptEvalCount += final.prompt_eval_count ?? 0;
      usage.evalCount += final.eval_count ?? 0;
      usage.durationMs += final.total_duration ? Math.round(final.total_duration / 1e6) : 0;
      answer = typeof final.message?.content === 'string' ? final.message.content : '';
    }
  }
  if (answer === null) answer = '';
  return { answer, status, trace, usage: { ...usage, model: chatModel(db), rounds: trace.length }, toolNames: [...toolNames] };
}

function safeJson(text) {
  try { return JSON.parse(text); } catch { return {}; }
}

// ---------------------------------------------------------------------------
// Extraction execution (inference outside write transactions)
// ---------------------------------------------------------------------------

async function runExtraction(db, { target, input, scope, hint, signal }) {
  let imageBase64=input.kind==='image' || input.kind==='audio' ? input.base64 : null;
  let coverage = null;
  let documentText = null;
  if (input.kind === 'document') {
    documentText = pdfText(input.bytes);
    if (documentText.length < 10) {
      imageBase64=await renderFirstPage(input.bytes,signal);
      coverage='pdf_first_page_image';
    } else coverage = 'pdf_text_partial';
  }
  const model=imageBase64 ? chatModel(db) : extractModel(db);
  const prompt = extractPrompt(target, { scope, hint, coverage });
  const messages = [{ role: 'system', content: EXTRACT_SYSTEM }];
  if (imageBase64) {
    const note = input.kind === 'audio'
      ? 'Audio attached (WAV). Transcribe speech and extract the requested fields.'
      : 'Image/document attached. Extract the requested fields.';
    messages.push({ role: 'user', content: `${prompt}\n${note}`, images: [imageBase64] });
  } else {
    const bodyText = input.kind === 'text' ? input.text : documentText;
    messages.push({ role: 'user', content: `${prompt}\n\n${String(bodyText).slice(0, 60000)}` });
  }
  const resp = await ollamaChat(db, {
    model,
    messages,
    format: extractionFormats[target],
    options: { num_predict: 896, temperature: 0.0 },
    signal,
    timeoutMs: callTimeoutMs(db),
  });
  const raw = resp.message?.content ?? '';
  const parsed = parseJsonLoose(raw);
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw inferenceError(502, 'extraction_parse_failed', 'model did not return a structured JSON object');
  }
  const warnings = [];
  if (input.kind === 'audio' && !String(raw).trim()) warnings.push({ code: 'audio_empty', message: 'audio transcription returned no content' });
  const context = target === 'meter_reading' ? { db, meterId: scope?.meterId ?? null, observedAtHint: scope?.observedAt ?? null } : {};
  const validated = validateExtraction(target, parsed, context);
  return {
    fields: validated.fields,
    warnings: [...warnings, ...validated.warnings],
    confidence: validated.confidence,
    model,
    coverage,
    usage: { promptEvalCount: resp.prompt_eval_count ?? 0, evalCount: resp.eval_count ?? 0, durationMs: resp.total_duration ? Math.round(resp.total_duration / 1e6) : 0 },
  };
}

// ---------------------------------------------------------------------------
// Draft persistence helpers (inside command workers)
// ---------------------------------------------------------------------------

function insertMediaRow(db, ctx, actorId, media) {
  const id = randomId('med');
  db.prepare('INSERT INTO assistant_media(id,actor_id,mime,file_name,bytes,size,digest,created_at,seq) VALUES(?,?,?,?,?,?,?,?,?)')
    .run(id, actorId, media.mime, media.fileName, media.bytes, media.bytes.length, media.digest, ctx.at, ctx.seq);
  return id;
}

function insertExtractionRow(db, ctx, actorId, draft, { runId = null, mediaId = null, model = null, expiresAt }) {
  db.prepare(`INSERT INTO assistant_extractions(id,actor_id,target,status,region,facility_id,account_id,meter_id,run_id,fields_json,warnings_json,model,media_id,digest,expires_at,version,result_json,created_at,seq)
    VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`)
    .run(draft.id, actorId, draft.target, 'draft', draft.region ?? null, draft.facilityId ?? null, draft.accountId ?? null,
      draft.meterId ?? null, runId, safeStringify(draft.fields), safeStringify(draft.warnings ?? []),
      model ?? draft.model ?? null, mediaId ?? draft.mediaId ?? null, draft.digest ?? null, expiresAt,
      1, null, ctx.at, ctx.seq);
  return draft.id;
}

function extractionView(row, now) {
  if (!row) return null;
  const effective = row.status === 'draft' && row.expires_at <= now ? 'expired' : row.status;
  return {
    id: row.id,
    actorId: row.actor_id,
    target: row.target,
    status: effective,
    storedStatus: row.status,
    region: row.region,
    facilityId: row.facility_id,
    accountId: row.account_id,
    meterId: row.meter_id,
    runId: row.run_id,
    fields: parseJson(row.fields_json, {}),
    warnings: parseJson(row.warnings_json, []),
    model: row.model,
    mediaId: row.media_id,
    digest: row.digest,
    expiresAt: row.expires_at,
    version: row.version,
    result: parseJson(row.result_json, null),
    createdAt: row.created_at,
  };
}

function loadExtraction(db, id) {
  return db.prepare('SELECT * FROM assistant_extractions WHERE id=?').get(id);
}

// ---------------------------------------------------------------------------
// Operations
// ---------------------------------------------------------------------------

function opStatus(db) {
  return ollamaTags(db).then((tags) => ({
    inference: 'ollama',
    base: ollamaBase(db),
    available: tags.available,
    chatModel: chatModel(db),
    extractModel: extractModel(db),
    models: tags.models,
    maxToolRounds: maxToolRounds(db),
    extractionTtlHours: extractionTtlHours(db),
  }));
}

function opTools() {
  return {
    tools: TOOL_DEFS.map((t) => ({ name: t.function.name, level: t.function.name.startsWith('prepare.') ? 'prepare' : (['tariff.compare', 'reading.preview', 'planning.portfolio'].includes(t.function.name) ? 'compute' : 'read'), description: t.function.description, parameters: t.function.parameters })),
    authority: ['read', 'compute', 'prepare', 'commit'],
    note: 'The model never writes domain tables. PREPARE tools stage assistant_extractions drafts; COMMIT runs only through the confirm operation with live grant checks.',
  };
}

function opRuns(db, user, body) {
  requireKeys(body, ['runId', 'conversationId', 'limit', 'operationId', 'expectedVersion']);
  const limit = clampLimit(body.limit, 20, 50);
  return readTx(db, () => {
    if (body.runId) {
      const row = db.prepare('SELECT * FROM assistant_runs WHERE id=?').get(requireNonEmptyString(body.runId, 'runId', 80));
      if (!row || row.actor_id !== user.id) throw notFoundError('unknown or out-of-scope assistant run');
      return runView(row, true);
    }
    const rows = body.conversationId
      ? db.prepare('SELECT * FROM assistant_runs WHERE actor_id=? AND conversation_id=? ORDER BY seq DESC LIMIT ?').all(user.id, requireNonEmptyString(body.conversationId, 'conversationId', 80), limit)
      : db.prepare('SELECT * FROM assistant_runs WHERE actor_id=? ORDER BY seq DESC LIMIT ?').all(user.id, limit);
    return { items: rows.map((row) => runView(row, false)), total: rows.length };
  });
}

function runView(row, full) {
  const doc = parseJson(row.trace_json, { rounds: [] });
  const rounds = Array.isArray(doc) ? doc : (Array.isArray(doc?.rounds) ? doc.rounds : []);
  const usage = parseJson(row.usage_json, null);
  const view = {
    id: row.id,
    conversationId: row.conversation_id,
    model: row.model,
    status: row.status,
    requestText: row.request_text.slice(0, 500),
    answer: row.answer,
    createdAt: row.created_at,
    usage,
    toolNames: [...new Set(rounds.flatMap((t) => (t.toolCalls ?? []).map((c) => c.name)))],
    rounds: rounds.length,
  };
  if (full) {
    view.trace = rounds;
    view.context = doc?.context ?? null;
    view.media = doc?.media ?? null;
    view.error = row.error;
  }
  return view;
}

function opExtractions(db, user, body) {
  requireKeys(body, ['extractionId', 'status', 'limit', 'operationId', 'expectedVersion']);
  const now = fixedClockNow(db);
  const limit = clampLimit(body.limit, 20, 100);
  return readTx(db, () => {
    if (body.extractionId) {
      const row = loadExtraction(db, requireNonEmptyString(body.extractionId, 'extractionId', 80));
      if (!row || row.actor_id !== user.id) throw notFoundError('unknown or out-of-scope extraction');
      return extractionView(row, now);
    }
    const status = body.status ?? null;
    if (status !== null && !['draft', 'confirmed', 'rejected', 'expired'].includes(status)) throw validationError('status', 'expected draft, confirmed, rejected or expired');
    const rows = status === 'expired'
      ? db.prepare("SELECT * FROM assistant_extractions WHERE actor_id=? AND status='draft' AND expires_at<=? ORDER BY seq DESC LIMIT ?").all(user.id, now, limit)
      : status
        ? db.prepare('SELECT * FROM assistant_extractions WHERE actor_id=? AND status=? ORDER BY seq DESC LIMIT ?').all(user.id, status, limit)
        : db.prepare('SELECT * FROM assistant_extractions WHERE actor_id=? ORDER BY seq DESC LIMIT ?').all(user.id, limit);
    return { items: rows.map((row) => extractionView(row, now)), total: rows.length };
  });
}

async function opChat({ db, user, body, command, refresh, signal, invoke }) {
  requireMutationEnvelope(body, ['message', 'conversationId', 'context', 'media']);
  const message = requireNonEmptyString(body.message, 'message', 4000);
  const context = validateChatContext(db, user, body.context);
  if (!activeGrants(db, user.id).length) throw forbiddenError('assistant requires at least one active grant');
  const media = body.media !== undefined && body.media !== null ? decodeMedia(body.media) : null;
  if (media && media.kind !== 'image') throw validationError('media.mime', 'chat attachments accept images only; use the extract operation for audio/documents');

  const conversationId = body.conversationId ? requireNonEmptyString(body.conversationId, 'conversationId', 80) : null;
  let conversation = null;
  if (conversationId) {
    conversation = readTx(db, () => db.prepare('SELECT * FROM assistant_conversations WHERE id=?').get(conversationId));
    if (!conversation || conversation.actor_id !== user.id) throw notFoundError('unknown or out-of-scope conversation');
    if (body.expectedVersion !== conversation.version) {
      throw conflictError('expectedVersion', `stale conversation version: current ${conversation.version}`);
    }
  } else if (body.expectedVersion !== 0) {
    throw conflictError('expectedVersion', 'a new conversation uses expectedVersion 0');
  }

  const history = conversation
    ? readTx(db, () => db.prepare('SELECT request_text AS requestText, answer FROM assistant_runs WHERE conversation_id=? AND status=? ORDER BY seq DESC LIMIT 6')
      .all(conversation.id, 'completed').reverse())
    : [];

  const pendingDrafts = [];
  const loop = await runAgentLoop(db, {
    user, invoke, signal, message, history,
    context: Object.keys(context).length ? context : null,
    mediaB64: media?.base64 ?? null,
    pendingDrafts,
  });

  const mediaForStore = media ? { mime: media.mime, fileName: media.fileName, bytes: media.bytes, digest: media.digest } : null;

  return command(['message', 'conversationId', 'context', 'media'], (live) => {
    const current = refreshedUser(refresh, live);
    if (current.id !== user.id) throw forbiddenError('session user changed');
    if (!activeGrants(db, current.id).length) throw forbiddenError('assistant requires at least one active grant');
    if (context.facilityId) requireFacilityScope(db, current, context.facilityId);
    if (conversationId) {
      const fresh = db.prepare('SELECT * FROM assistant_conversations WHERE id=?').get(conversationId);
      if (!fresh || fresh.actor_id !== current.id) throw notFoundError('unknown or out-of-scope conversation');
      if (fresh.version !== body.expectedVersion) throw conflictError('expectedVersion', `stale conversation version: current ${fresh.version}`);
    }
  }, (ctx) => {
    const at = ctx.at;
    let convId;
    let convVersion;
    if (conversation) {
      convId = conversation.id;
      convVersion = conversation.version + 1;
      db.prepare('UPDATE assistant_conversations SET version=?, updated_at=? WHERE id=?').run(convVersion, at, convId);
    } else {
      convId = randomId('conv');
      convVersion = 1;
      db.prepare('INSERT INTO assistant_conversations(id,actor_id,region,version,created_at,updated_at,seq) VALUES(?,?,?,?,?,?,?)')
        .run(convId, user.id, user.region, 1, at, at, ctx.seq);
    }
    const runId = randomId('run');
    const mediaId = mediaForStore ? insertMediaRow(db, ctx, user.id, mediaForStore) : null;
    const ttl = extractionTtlHours(db);
    const draftIds = [];
    for (const draft of pendingDrafts) {
      draft.runId = runId;
      const id = insertExtractionRow(db, ctx, user.id, draft, { runId, mediaId: null, expiresAt: plusHours(at, ttl) });
      draftIds.push({ extractionId: id, target: draft.target });
    }
    const traceJson = safeStringify({ context, media: media ? { id: mediaId, mime: media.mime, digest: media.digest } : null, rounds: loop.trace });
    db.prepare(`INSERT INTO assistant_runs(id,conversation_id,actor_id,model,status,request_text,answer,trace_json,usage_json,error,created_at,seq)
      VALUES(?,?,?,?,?,?,?,?,?,?,?,?)`)
      .run(runId, convId, user.id, loop.usage.model, loop.status, message.slice(0, 4000), loop.answer, traceJson,
        safeStringify(loop.usage), loop.status === 'timeout' ? 'tool budget or deadline exhausted' : null, at, ctx.seq);
    ctx.emit({
      type: 'assistant.run.completed', entityId: runId, entityVersion: convVersion, actorId: user.id,
      scope: { region: user.region },
      payload: { conversationId: convId, status: loop.status, tools: loop.toolNames, drafts: draftIds },
    });
    return {
      entityId: runId,
      version: convVersion,
      result: {
        runId,
        conversationId: convId,
        conversationVersion: convVersion,
        answer: loop.answer,
        status: loop.status,
        model: loop.usage.model,
        usage: loop.usage,
        tools: loop.toolNames,
        drafts: draftIds,
        mediaId,
        epistemic: 'assistant_generated',
      },
    };
  });
}

function resolveExtractScope(db, user, body) {
  const target = requireNonEmptyString(body.target, 'target', 40);
  if (!EXTRACT_TARGETS.includes(target)) throw validationError('target', `expected one of ${EXTRACT_TARGETS.join(', ')}`);
  const scope = { target };
  if (target === 'meter_reading') {
    const meterId = requireNonEmptyString(body.meterId, 'meterId', 80);
    const meter = meterScope(db, meterId);
    requireFacilityScope(db, user, meter.facility_id);
    const authScope = meterAuthScope(meter);
    requireCapability(db, user, 'reading.submit', authScope);
    scope.meter = meter;
    scope.meterId = meter.id;
    scope.region = meter.region;
    scope.facilityId = meter.facility_id;
    scope.accountId = meter.account_id ?? null;
    if (body.facilityId && body.facilityId !== meter.facility_id) throw validationError('facilityId', 'does not match the meter facility');
    if (body.accountId && body.accountId !== meter.account_id) throw validationError('accountId', 'does not match the meter account');
    if (body.observedAt) scope.observedAt = requireIsoInstant(String(body.observedAt), 'observedAt');
    if (body.register) scope.register = requireNonEmptyString(body.register, 'register', 80);
  } else if (target === 'invoice_document') {
    const accountId = requireNonEmptyString(body.accountId, 'accountId', 80);
    const account = requireAccountScope(db, user, accountId);
    const region = db.prepare('SELECT region FROM facilities WHERE id=?').get(account.facility_id)?.region ?? user.region;
    const authScope = { region, facilityId: account.facility_id, accountId, resource: account.resource };
    const payer = ['post', 'landlord'].find((p) => hasCapability(db, user.id, 'accounts.read', { ...authScope, payer: p }));
    if (!payer) throw forbiddenError('missing grant: accounts.read');
    scope.account = account;
    scope.accountId = account.id;
    scope.region = region;
    scope.facilityId = account.facility_id;
    if (body.facilityId && body.facilityId !== account.facility_id) throw validationError('facilityId', 'does not match the account facility');
  } else {
    const facilityId = requireNonEmptyString(body.facilityId, 'facilityId', 80);
    const facility = requireFacilityScope(db, user, facilityId);
    requireCapability(db, user, 'evidence.write', { region: facility.region, facilityId: facility.id });
    scope.facility = facility;
    scope.facilityId = facility.id;
    scope.region = facility.region;
    if (body.accountId) throw validationError('accountId', 'inspection notes are facility-scoped');
    if (body.meterId) throw validationError('meterId', 'inspection notes are facility-scoped');
  }
  return scope;
}

async function opExtract({ db, user, body, command, refresh, signal }) {
  requireMutationEnvelope(body, ['target', 'media', 'text', 'facilityId', 'accountId', 'meterId', 'observedAt', 'register', 'hint']);
  const scope = resolveExtractScope(db, user, body);
  const hint = body.hint ? requireNonEmptyString(body.hint, 'hint', 500) : null;
  const hasMedia = body.media !== undefined && body.media !== null;
  const hasText = body.text !== undefined && body.text !== null;
  if (hasMedia === hasText) throw validationError('media', 'provide exactly one of media or text');
  const input = hasMedia ? decodeMedia(body.media) : loadTextInput(body);
  if (input.kind === 'text' && !input.text.trim()) throw validationError('text', 'text payload is empty');

  const extraction = await runExtraction(db, { target: scope.target, input, scope, hint, signal });
  const fields = extraction.fields;
  const warnings = extraction.warnings;
  const confidence = extraction.confidence;

  const mediaForStore = input.bytes && input.kind !== 'text'
    ? { mime: input.mime, fileName: input.fileName, bytes: input.bytes, digest: input.digest }
    : input.kind === 'text'
      ? { mime: 'text/plain', fileName: input.fileName, bytes: input.bytes, digest: input.digest }
      : null;

  return command(['target', 'media', 'text', 'facilityId', 'accountId', 'meterId', 'observedAt', 'register', 'hint'], (live) => {
    const current = refreshedUser(refresh, live);
    if (current.id !== user.id) throw forbiddenError('session user changed');
    // Re-resolve scope under the write lock so grants checked at inference time
    // are re-verified at commit time.
    const again = resolveExtractScope(db, current, body);
    if (again.target !== scope.target) throw forbiddenError('session scope changed');
  }, (ctx) => {
    const mediaId = mediaForStore ? insertMediaRow(db, ctx, user.id, mediaForStore) : null;
    const draftId = randomId('ext');
    const draft = {
      id: draftId,
      target: scope.target,
      region: scope.region ?? null,
      facilityId: scope.facilityId ?? null,
      accountId: scope.accountId ?? null,
      meterId: scope.meterId ?? null,
      fields,
      warnings,
      model: extraction.model,
      mediaId,
      digest: input.digest,
    };
    const expiresAt = plusHours(ctx.at, extractionTtlHours(db));
    insertExtractionRow(db, ctx, user.id, draft, { expiresAt });
    ctx.emit({
      type: 'assistant.extraction.created', entityId: draftId, entityVersion: 1, actorId: user.id,
      scope: { region: scope.region ?? user.region, facilityId: scope.facilityId ?? undefined, accountId: scope.accountId ?? undefined },
      payload: { target: scope.target, confidence, digest: input.digest, mediaId },
    });
    return {
      entityId: draftId,
      version: 1,
      result: {
        extractionId: draftId,
        target: scope.target,
        status: 'draft',
        fields,
        warnings,
        confidence,
        model: extraction.model,
        coverage: extraction.coverage,
        mediaId,
        digest: input.digest,
        expiresAt,
        usage: extraction.usage,
        epistemic: 'ai_extracted_unverified',
      },
    };
  });
}

// ---------------------------------------------------------------------------
// Human confirmation -> real domain mutation
// ---------------------------------------------------------------------------

const CONFIRM_FIELD_KEYS = ['value', 'unit', 'register', 'observedAt', 'serial', 'currency', 'invoiceNumber', 'periodFrom', 'periodTo', 'supplier', 'lines', 'summary', 'defects', 'materials', 'durationMinutes'];

function applyCorrections(fields, corrections, target) {
  const out = { ...fields };
  if (!corrections || typeof corrections !== 'object' || Array.isArray(corrections)) return out;
  for (const [key, value] of Object.entries(corrections)) {
    if (!CONFIRM_FIELD_KEYS.includes(key)) throw validationError(`corrections.${key}`, 'field is not correctable');
    out[key] = value;
  }
  // Re-validate corrected fields through the same deterministic pipeline.
  if (target === 'meter_reading') {
    const checked = validateMeterReadingFields(null, out, {});
    return checked.fields;
  }
  if (target === 'invoice_document') return validateInvoiceFields(out).fields;
  return validateInspectionFields(out).fields;
}

function confirmMeterReading(db, ctx, user, ext, fields) {
  const meterId = ext.meter_id;
  if (!meterId) throw validationError('extractionId', 'extraction is not linked to a meter');
  const meter = meterScope(db, meterId);
  requireFacilityScope(db, user, meter.facility_id);
  const scope = meterAuthScope(meter);
  requireCapability(db, user, 'reading.submit', scope);

  const value = normalizeDecimalLocale(fields.value);
  if (value === null) throw validationError('value', 'a valid counter value is required to confirm');
  const observedAt = fields.observedAt ? requireIsoInstant(String(fields.observedAt), 'observedAt') : null;
  if (!observedAt) throw validationError('observedAt', 'a reading timestamp is required to confirm');
  const unit = normalizeUnit(fields.unit) ?? meter.unit;
  const rawRegister = typeof fields.register === 'string' && fields.register.trim() ? fields.register.trim() : null;
  const register = rawRegister && rawRegister.toLowerCase() === meter.register.toLowerCase() ? meter.register : (rawRegister ?? meter.register);

  let evidenceId = null;
  if (ext.media_id) {
    const media = db.prepare('SELECT * FROM assistant_media WHERE id=?').get(ext.media_id);
    if (media && ['image/jpeg', 'image/png', 'application/pdf'].includes(media.mime)) {
      requireCapability(db, user, 'evidence.write', scope);
      evidenceId = randomId('ev');
      db.prepare(`INSERT INTO evidence(id,parent_kind,parent_id,kind,date,file_name,mime,bytes,digest,signer,document_ref,scope_json,claims_json,reviewed_by,reviewed_at,created_at)
        VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`)
        .run(evidenceId, 'meter', meter.id, 'photo', observedAt.slice(0, 10), media.file_name, media.mime,
          media.bytes, media.digest, null, null, JSON.stringify(scope), '[]', null, null, ctx.at);
    }
  }

  const body = { register, observedAt, value, unit, source: 'manual', evidenceIds: evidenceId ? [evidenceId] : [] };
  const preview = previewReading(db, meter, body);
  const out = insertReading(db, ctx, user, meter, body);
  return {
    readingId: out.reading.id,
    readingStatus: out.reading.status,
    holdCode: out.reading.holdCode,
    version: out.reading.version,
    duplicate: out.duplicate,
    evidenceId,
    preview: { valid: preview.valid, holdCode: preview.holdCode, delta: preview.delta, projectedCostK: preview.projectedCostK },
  };
}

function confirmInspection(db, ctx, user, ext, fields) {
  if (!ext.facility_id) throw validationError('extractionId', 'extraction is not linked to a facility');
  const facility = requireFacilityScope(db, user, ext.facility_id);
  const scope = { region: facility.region, facilityId: facility.id };
  requireCapability(db, user, 'evidence.write', scope);
  const summary = typeof fields.summary === 'string' && fields.summary.trim() ? fields.summary.trim().slice(0, 2000) : null;
  if (!summary) throw validationError('summary', 'a non-empty inspection summary is required to confirm');
  const source = ext.media_id && db.prepare('SELECT * FROM assistant_media WHERE id=? AND actor_id=?').get(ext.media_id,user.id);
  const insert = db.prepare(`INSERT INTO evidence(id,parent_kind,parent_id,kind,date,file_name,mime,bytes,digest,signer,document_ref,scope_json,claims_json,reviewed_by,reviewed_at,created_at)
    VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`);
  let sourceEvidenceId = null;
  if (source) {
    sourceEvidenceId = randomId('ev');
    insert.run(sourceEvidenceId,'branch',facility.id,'inspection_source',ctx.at.slice(0,10),source.file_name,source.mime,
      source.bytes,source.digest,null,ext.id,JSON.stringify(scope),'[]',null,null,ctx.at);
  }
  const evidenceId = randomId('ev');
  const bytes = Buffer.from(JSON.stringify({summary, defects:fields.defects ?? [], materials:fields.materials ?? [], durationMinutes:fields.durationMinutes ?? null, sourceEvidenceId},null,2),'utf8');
  insert.run(evidenceId,'branch',facility.id,'inspection_note',ctx.at.slice(0,10),'inspection.json','application/json',
    bytes,sha256(bytes),user.id,ext.id,JSON.stringify(scope),'[]',null,null,ctx.at);
  return { evidenceId, sourceEvidenceId, summary, defects: Array.isArray(fields.defects) ? fields.defects.length : 0 };
}

function confirmInvoiceDocument(db, ctx, user, ext, fields) {
  if (!ext.account_id) throw validationError('extractionId', 'extraction is not linked to an account');
  const account = requireAccountScope(db, user, ext.account_id);
  const region = db.prepare('SELECT region FROM facilities WHERE id=?').get(account.facility_id)?.region ?? user.region;
  const scope = { region, facilityId: account.facility_id, accountId: account.id, resource: account.resource };
  const payer = ['post', 'landlord'].find((p) => hasCapability(db, user.id, 'accounts.read', { ...scope, payer: p }));
  if (!payer) throw forbiddenError('missing grant: accounts.read');
  requireCapability(db,user,'reading.submit',scope);
  const media=ext.media_id && db.prepare('SELECT * FROM assistant_media WHERE id=? AND actor_id=?').get(ext.media_id,user.id);
  if (!media) throw validationError('media','original invoice source is required');
  requireCapability(db,user,'evidence.write',scope);
  const evidenceId=randomId('ev');
  db.prepare(`INSERT INTO evidence(id,parent_kind,parent_id,kind,date,file_name,mime,bytes,digest,signer,document_ref,scope_json,claims_json,created_at)
    VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?)`).run(evidenceId,'account',account.id,'supplier_invoice',ctx.at.slice(0,10),media.file_name,media.mime,
      media.bytes,media.digest,null,ext.id,JSON.stringify(scope),'[]',ctx.at);
  if (fields.currency!=='RUB') throw validationError('currency','confirmed invoice requires RUB');
  const lines=(fields.lines ?? []).map((line,index)=>({lineKey:String(index+1),unit:line.unit,quantity:line.quantity,amountK:line.amountK}));
  const receipt=receiveInvoice(db,ctx,user,account,{periodFrom:fields.periodFrom,periodTo:fields.periodTo,invoiceNumber:fields.invoiceNumber,evidenceId,lines});
  return {evidenceId,accountId:account.id,invoiceId:receipt.entityId,state:receipt.result.state,lines:lines.length};
}

function extractionAuthz(db, live, ext) {
  if (!ext || ext.actor_id !== live.id) throw notFoundError('unknown or out-of-scope extraction');
  if (ext.target === 'investment_program') {
    requireCapability(db,live,'planning.write',{region:ext.region});
    requireCapability(db,live,'planning.read',{region:ext.region});
  }
  if (ext.target === 'meter_reading') {
    const meter = meterScope(db, ext.meter_id);
    requireFacilityScope(db, live, meter.facility_id);
    const scope = meterAuthScope(meter);
    requireCapability(db, live, 'reading.submit', scope);
    if (ext.media_id) {
      const media = db.prepare('SELECT mime FROM assistant_media WHERE id=?').get(ext.media_id);
      if (media && ['image/jpeg', 'image/png', 'application/pdf'].includes(media.mime)) {
        requireCapability(db, live, 'evidence.write', scope);
      }
    }
  } else if (ext.target === 'inspection_note') {
    const facility = requireFacilityScope(db, live, ext.facility_id);
    requireCapability(db, live, 'evidence.write', { region: facility.region, facilityId: facility.id });
  } else if (ext.target === 'invoice_document') {
    const account = requireAccountScope(db, live, ext.account_id);
    const region = db.prepare('SELECT region FROM facilities WHERE id=?').get(account.facility_id)?.region ?? live.region;
    const scope = { region, facilityId: account.facility_id, accountId: account.id, resource: account.resource };
    requireCapability(db,live,'reading.submit',scope);
    requireCapability(db,live,'evidence.write',scope);
    const payer = ['post', 'landlord'].find((p) => hasCapability(db, live.id, 'accounts.read', { ...scope, payer: p }));
    if (!payer) throw forbiddenError('missing grant: accounts.read');
    if (ext.media_id) {
      const media = db.prepare('SELECT mime FROM assistant_media WHERE id=?').get(ext.media_id);
      if (media && ['image/jpeg', 'image/png', 'application/pdf'].includes(media.mime)) {
        requireCapability(db, live, 'evidence.write', scope);
      }
    }
  }
}

async function opConfirm({ db, user, body, command, refresh }) {
  requireMutationEnvelope(body, ['extractionId', 'corrections']);
  const extractionId = requireNonEmptyString(body.extractionId, 'extractionId', 80);
  const corrections = body.corrections ?? {};
  requireKeys(corrections, CONFIRM_FIELD_KEYS);

  return command(['extractionId', 'corrections'], (live) => {
    const current = refreshedUser(refresh, live);
    if (current.id !== user.id) throw forbiddenError('session user changed');
    const ext = loadExtraction(db, extractionId);
    extractionAuthz(db, current, ext);
  }, (ctx) => {
    const ext = loadExtraction(db, extractionId);
    if (!ext) throw notFoundError('unknown or out-of-scope extraction');
    if (ext.status !== 'draft') throw conflictError('extractionId', `extraction is ${ext.status}, not a draft`);
    if (ext.expires_at <= ctx.at) throw conflictError('extractionId', 'extraction expired; run extract again');
    if (ext.version !== body.expectedVersion) throw conflictError('expectedVersion', `stale extraction version: current ${ext.version}`);

    const storedFields = parseJson(ext.fields_json, {});
    if (ext.target === 'investment_program' && Object.keys(corrections).length) throw validationError('corrections','prepare a new program to change its inputs');
    const fields = ext.target === 'investment_program' ? storedFields : applyCorrections(storedFields, corrections, ext.target);

    let domainResult;
    if (ext.target === 'meter_reading') domainResult = confirmMeterReading(db, ctx, user, ext, fields);
    else if (ext.target === 'inspection_note') domainResult = confirmInspection(db, ctx, user, ext, fields);
    else if (ext.target === 'investment_program') domainResult = confirmProgram(db,user,fields,ctx);
    else domainResult = confirmInvoiceDocument(db, ctx, user, ext, fields);

    const newVersion = ext.version + 1;
    db.prepare(`UPDATE assistant_extractions SET status='confirmed', fields_json=?, result_json=?, version=? WHERE id=?`)
      .run(safeStringify(fields), safeStringify(domainResult), newVersion, ext.id);
    ctx.emit({
      type: 'assistant.extraction.confirmed', entityId: ext.id, entityVersion: newVersion, actorId: user.id,
      scope: { region: ext.region ?? user.region, facilityId: ext.facility_id ?? undefined, accountId: ext.account_id ?? undefined, meterId: ext.meter_id ?? undefined },
      payload: { target: ext.target, result: domainResult },
    });
    return {
      entityId: ext.id,
      version: newVersion,
      result: { extractionId: ext.id, target: ext.target, status: 'confirmed', fields, ...domainResult, epistemic: 'human_confirmed' },
    };
  });
}

async function opReject({ db, user, body, command, refresh }) {
  requireMutationEnvelope(body, ['extractionId', 'reason']);
  const extractionId = requireNonEmptyString(body.extractionId, 'extractionId', 80);
  const reason = body.reason === undefined || body.reason === null ? null : requireNonEmptyString(body.reason, 'reason', 500);

  return command(['extractionId', 'reason'], (live) => {
    const current = refreshedUser(refresh, live);
    if (current.id !== user.id) throw forbiddenError('session user changed');
    const ext = loadExtraction(db, extractionId);
    if (!ext || ext.actor_id !== current.id) throw notFoundError('unknown or out-of-scope extraction');
  }, (ctx) => {
    const ext = loadExtraction(db, extractionId);
    if (!ext) throw notFoundError('unknown or out-of-scope extraction');
    if (ext.status !== 'draft') throw conflictError('extractionId', `extraction is ${ext.status}, not a draft`);
    if (ext.version !== body.expectedVersion) throw conflictError('expectedVersion', `stale extraction version: current ${ext.version}`);
    const newVersion = ext.version + 1;
    db.prepare(`UPDATE assistant_extractions SET status='rejected', version=? WHERE id=?`).run(newVersion, ext.id);
    ctx.emit({
      type: 'assistant.extraction.rejected', entityId: ext.id, entityVersion: newVersion, actorId: user.id,
      scope: { region: ext.region ?? user.region },
      payload: { target: ext.target, reason },
    });
    return { entityId: ext.id, version: newVersion, result: { extractionId: ext.id, status: 'rejected' } };
  });
}

// ---------------------------------------------------------------------------
// Entry point
// ---------------------------------------------------------------------------

const READ_OPERATIONS = new Set(['status', 'tools', 'runs', 'extractions']);
const MUTATION_OPERATIONS = new Set(['chat', 'extract', 'confirm', 'reject']);

export async function run({ db, user, operation, body, command, refresh, signal, invoke }) {
  const actor = await sessionUser(refresh, user);
  if (!actor) throw forbiddenError('session required');
  if (typeof operation !== 'string' || !operation) throw notFoundError('unknown assistant operation');
  body = body ?? {};
  if (READ_OPERATIONS.has(operation)) {
    switch (operation) {
      case 'status': return opStatus(db);
      case 'tools': return opTools();
      case 'runs': return opRuns(db, actor, body);
      case 'extractions': return opExtractions(db, actor, body);
    }
  }
  if (MUTATION_OPERATIONS.has(operation)) {
    if (typeof command !== 'function') throw new Error('assistant mutations require the command helper');
    switch (operation) {
      case 'chat': return opChat({ db, user: actor, body, command, refresh, signal, invoke });
      case 'extract': return opExtract({ db, user: actor, body, command, refresh, signal });
      case 'confirm': return opConfirm({ db, user: actor, body, command, refresh });
      case 'reject': return opReject({ db, user: actor, body, command, refresh });
    }
  }
  throw notFoundError('unknown assistant operation');
}
