import crypto from 'node:crypto';

export const FIXED_NOW = '2026-12-05T09:00:00.000Z';

export function sha256(data) {
  return crypto.createHash('sha256').update(data).digest('hex');
}

export function randomId(prefix) {
  return `${prefix}-${crypto.randomUUID()}`;
}

export function escapeHtml(value) {
  return String(value ?? '')
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&#39;');
}

export function escapeXml(value) {
  return escapeHtml(value);
}

function gcd(a, b) {
  a = a < 0n ? -a : a;
  b = b < 0n ? -b : b;
  while (b) {
    const t = a % b;
    a = b;
    b = t;
  }
  return a || 1n;
}

export function rational(num, den = 1n) {
  num = BigInt(num);
  den = BigInt(den);
  if (den === 0n) throw new Error('division by zero');
  if (den < 0n) {
    num = -num;
    den = -den;
  }
  const g = gcd(num, den);
  return { num: num / g, den: den / g };
}

export function parseDecimal(value, field = 'decimal') {
  if (typeof value === 'number' && Number.isInteger(value)) value = String(value);
  if (typeof value !== 'string' || value.length > 128 || !/^-?(?:0|[1-9]\d*)(?:\.\d+)?$/.test(value)) {
    throw validationError(field, 'expected a canonical decimal string');
  }
  const negative = value.startsWith('-');
  const body = negative ? value.slice(1) : value;
  const [whole, frac = ''] = body.split('.');
  const digits = `${whole}${frac}`.replace(/^0+(?=\d)/, '') || '0';
  let num = BigInt(digits);
  if (negative && num !== 0n) num = -num;
  return rational(num, 10n ** BigInt(frac.length));
}

export function decimalFromInt(value) {
  return rational(BigInt(value), 1n);
}

export function decimalToString(d) {
  let { num, den } = rational(d.num, d.den);
  if (den === 1n) return num.toString();
  const negative = num < 0n;
  if (negative) num = -num;
  // Every parsed or tariff decimal in the product has a terminating decimal
  // expansion. Convert exact rational intermediates by scaling by 2/5 factors
  // instead of exposing a fraction payload that operators can misread.
  let twos = 0;
  while (den % 2n === 0n) { den /= 2n; twos += 1; }
  let fives = 0;
  while (den % 5n === 0n) { den /= 5n; fives += 1; }
  if (den === 1n) {
    const scale = Math.max(twos, fives);
    const scaled = num * (2n ** BigInt(Math.max(0, scale - twos))) * (5n ** BigInt(Math.max(0, scale - fives)));
    const whole = scaled / (10n ** BigInt(scale));
    const frac = (scaled % (10n ** BigInt(scale))).toString().padStart(scale, '0').replace(/0+$/, '');
    return `${negative && (whole !== 0n || frac) ? '-' : ''}${whole.toString()}${frac ? `.${frac}` : ''}`;
  }
  return `${negative ? '-' : ''}${num.toString()}/${den.toString()}`;
}

export function normalizeDecimalString(value) {
  return decimalToString(parseDecimal(value));
}

export function addDecimal(a, b) {
  a = rational(a.num, a.den);
  b = rational(b.num, b.den);
  return rational(a.num * b.den + b.num * a.den, a.den * b.den);
}

export function subDecimal(a, b) {
  return addDecimal(a, rational(-b.num, b.den));
}

export function mulDecimal(a, b) {
  return rational(a.num * b.num, a.den * b.den);
}

export function divDecimal(a, b) {
  if (b.num === 0n) throw new Error('division by zero');
  return rational(a.num * b.den, a.den * b.num);
}

export function cmpDecimal(a, b) {
  const left = a.num * b.den;
  const right = b.num * a.den;
  return left < right ? -1 : left > right ? 1 : 0;
}

export function decimalToNumber(d) {
  return Number(d.num) / Number(d.den);
}

export function roundHalfUp(d) {
  const sign = d.num < 0n ? -1n : 1n;
  const n = d.num < 0n ? -d.num : d.num;
  const rounded = (2n * n + d.den) / (2n * d.den);
  const out = sign * rounded;
  if (out > BigInt(Number.MAX_SAFE_INTEGER) || out < BigInt(Number.MIN_SAFE_INTEGER)) {
    throw validationError('amountK', 'integer overflow');
  }
  return Number(out);
}

export function moneyRubles(kopecks) {
  if (kopecks === null || kopecks === undefined) return 'н/д';
  const sign = kopecks < 0 ? '−' : '';
  const abs = Math.abs(kopecks);
  const rub = Math.floor(abs / 100).toString().replace(/\B(?=(\d{3})+(?!\d))/g, ' ');
  const kop = String(abs % 100).padStart(2, '0');
  return `${sign}${rub},${kop} ₽`;
}

export function signedNumber(value) {
  if (value === null || value === undefined) return 'н/д';
  return value > 0 ? `+${value}` : String(value);
}

export function validationError(field, reason, code = 'validation_failed', status = 422) {
  const err = new Error(`${field}: ${reason}`);
  err.status = status;
  err.code = code;
  err.details = { field, reason };
  return err;
}

export function conflictError(field, reason, code = 'conflict') {
  const err = new Error(`${field}: ${reason}`);
  err.status = 409;
  err.code = code;
  err.details = { field, reason };
  return err;
}

export function forbiddenError(reason = 'missing grant or CSRF') {
  const err = new Error(reason);
  err.status = 403;
  err.code = 'forbidden';
  err.details = { reason };
  return err;
}

export function notFoundError(reason = 'unknown or out-of-scope object') {
  const err = new Error(reason);
  err.status = 404;
  err.code = 'not_found';
  err.details = { reason };
  return err;
}

export function malformedError(reason = 'malformed input') {
  const err = new Error(reason);
  err.status = 400;
  err.code = 'malformed_input';
  err.details = { reason };
  return err;
}

export function isIsoDate(value) {
  if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
  const d = new Date(`${value}T00:00:00Z`);
  return Number.isFinite(d.getTime()) && d.toISOString().slice(0, 10) === value;
}

export function requireIsoDate(value, field) {
  if (!isIsoDate(value)) throw validationError(field, 'expected YYYY-MM-DD');
  return value;
}

export function isIsoInstant(value) {
  if (typeof value !== 'string') return false;
  const d = new Date(value);
  return Number.isFinite(d.getTime()) && /T/.test(value) && /(?:Z|[+-]\d{2}:?\d{2})$/.test(value);
}

export function requireIsoInstant(value, field) {
  if (!isIsoInstant(value)) throw validationError(field, 'expected ISO 8601 instant');
  return new Date(value).toISOString();
}

export function requireInteger(value, field, { min = null, max = null } = {}) {
  if (!Number.isSafeInteger(value)) throw validationError(field, 'expected integer');
  if (min !== null && value < min) throw validationError(field, `must be >= ${min}`);
  if (max !== null && value > max) throw validationError(field, `must be <= ${max}`);
  return value;
}

export function requireNonEmptyString(value, field, max = 1000) {
  if (typeof value !== 'string' || value.length === 0 || value.length > max) {
    throw validationError(field, 'expected a non-empty bounded string');
  }
  return value;
}

export function requireBoolean(value, field) {
  if (typeof value !== 'boolean') throw validationError(field, 'expected boolean');
  return value;
}

export function requireKeys(body, allowed) {
  if (!body || typeof body !== 'object' || Array.isArray(body)) throw malformedError('JSON object expected');
  const allowedSet = new Set(allowed);
  for (const key of Object.keys(body)) {
    if (!allowedSet.has(key)) throw validationError(key, 'unrecognized field', 'malformed_input', 400);
  }
  return body;
}

export function requireMutationEnvelope(body, allowed) {
  requireKeys(body, ['operationId', 'expectedVersion', ...allowed]);
  if (!Object.hasOwn(body, 'operationId') || !Object.hasOwn(body, 'expectedVersion')) throw malformedError('operationId and expectedVersion are required');
  requireNonEmptyString(body.operationId, 'operationId', 160);
  requireInteger(body.expectedVersion, 'expectedVersion', { min: 0 });
  return body;
}

const DECIMAL_KEY = /(?:^|_)(value|rate|rateK|share|factor|quantity|nightShare|billedKw|annualKwh|capacityRate|energySpread|rolloverModulus)$/;

function canonicalizeInner(value, key = '') {
  if (value === null || typeof value === 'number' || typeof value === 'boolean') return value;
  if (typeof value === 'string') {
    if (DECIMAL_KEY.test(key) && /^-?(?:0|[1-9]\d*)(?:\.\d+)?$/.test(value)) {
      try { return normalizeDecimalString(value); } catch { return value; }
    }
    return value;
  }
  if (Array.isArray(value)) {
    const items = value.map((item) => canonicalizeInner(item, key));
    if (/evidenceIds$/i.test(key)) return [...new Set(items)].sort();
    return items;
  }
  if (typeof value === 'object') {
    const out = {};
    for (const childKey of Object.keys(value).sort()) {
      out[childKey] = canonicalizeInner(value[childKey], childKey);
    }
    return out;
  }
  return undefined;
}

export function canonicalize(value) {
  return canonicalizeInner(value);
}

export function stableStringify(value) {
  return JSON.stringify(canonicalize(value));
}

export function operationFingerprint(target, body) {
  const semantic = { ...body };
  delete semantic.operationId;
  delete semantic.expectedVersion;
  return sha256(stableStringify({ target, body: semantic }));
}

export function csvEscape(value) {
  if (value === null || value === undefined) return '';
  if (typeof value === 'number') {
    if (!Number.isFinite(value) || (Number.isInteger(value) && !Number.isSafeInteger(value))) throw validationError('report', 'numeric overflow');
    return String(value);
  }
  let text = String(value);
  const stripped = text.replace(/^[\s\p{Cc}]+/u, '');
  if (/^[=+\-@]/.test(stripped)) text = `'${text}`;
  if (/[",\r\n]/.test(text)) return `"${text.replaceAll('"', '""')}"`;
  return text;
}

export function toCsv(rows, columns) {
  const lines = [columns.map((c) => csvEscape(c.label)).join(',')];
  for (const row of rows) {
    lines.push(columns.map((c) => csvEscape(typeof c.value === 'function' ? c.value(row) : row[c.value])).join(','));
  }
  return `\uFEFF${lines.join('\r\n')}\r\n`;
}

export function parseCsv(text) {
  if (text.charCodeAt(0) === 0xFEFF) text = text.slice(1);
  const rows = [];
  let row = [];
  let cell = '';
  let quoted = false;
  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i];
    if (quoted) {
      if (ch === '"') {
        if (text[i + 1] === '"') {
          cell += '"';
          i += 1;
        } else quoted = false;
      } else cell += ch;
      continue;
    }
    if (ch === '"') {
      quoted = true;
    } else if (ch === ',') {
      row.push(cell);
      cell = '';
    } else if (ch === '\n') {
      row.push(cell);
      rows.push(row);
      row = [];
      cell = '';
    } else if (ch !== '\r') {
      cell += ch;
    }
  }
  row.push(cell);
  if (row.length > 1 || row[0] !== '') rows.push(row);
  return rows;
}

function crc32(buf) {
  let table = crc32.table;
  if (!table) {
    table = new Uint32Array(256);
    for (let n = 0; n < 256; n += 1) {
      let c = n;
      for (let k = 0; k < 8; k += 1) c = c & 1 ? 0xEDB88320 ^ (c >>> 1) : c >>> 1;
      table[n] = c >>> 0;
    }
    crc32.table = table;
  }
  let crc = 0xFFFFFFFF;
  for (const byte of buf) crc = table[(crc ^ byte) & 0xFF] ^ (crc >>> 8);
  return (crc ^ 0xFFFFFFFF) >>> 0;
}

function columnName(index) {
  let out = '';
  index += 1;
  while (index > 0) {
    const rem = (index - 1) % 26;
    out = String.fromCharCode(65 + rem) + out;
    index = Math.floor((index - 1) / 26);
  }
  return out;
}

function zipStore(files) {
  const chunks = [];
  const central = [];
  let offset = 0;
  const dosTime = 0;
  const dosDate = 33;
  for (const file of files) {
    const name = Buffer.from(file.name, 'utf8');
    const data = Buffer.isBuffer(file.data) ? file.data : Buffer.from(file.data, 'utf8');
    const crc = crc32(data);
    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4);
    local.writeUInt16LE(0x0800, 6);
    local.writeUInt16LE(0, 8);
    local.writeUInt16LE(dosTime, 10);
    local.writeUInt16LE(dosDate, 12);
    local.writeUInt32LE(crc, 14);
    local.writeUInt32LE(data.length, 18);
    local.writeUInt32LE(data.length, 22);
    local.writeUInt16LE(name.length, 26);
    local.writeUInt16LE(0, 28);
    chunks.push(local, name, data);
    central.push({ name, data, crc, offset });
    offset += local.length + name.length + data.length;
  }
  const centralStart = offset;
  for (const entry of central) {
    const rec = Buffer.alloc(46);
    rec.writeUInt32LE(0x02014b50, 0);
    rec.writeUInt16LE(20, 4);
    rec.writeUInt16LE(20, 6);
    rec.writeUInt16LE(0x0800, 8);
    rec.writeUInt16LE(0, 10);
    rec.writeUInt16LE(dosTime, 12);
    rec.writeUInt16LE(dosDate, 14);
    rec.writeUInt32LE(entry.crc, 16);
    rec.writeUInt32LE(entry.data.length, 20);
    rec.writeUInt32LE(entry.data.length, 24);
    rec.writeUInt16LE(entry.name.length, 28);
    rec.writeUInt32LE(0, 30);
    rec.writeUInt16LE(0, 34);
    rec.writeUInt16LE(0, 36);
    rec.writeUInt32LE(0, 38);
    rec.writeUInt32LE(entry.offset, 42);
    chunks.push(rec, entry.name);
    offset += rec.length + entry.name.length;
  }
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(central.length, 8);
  end.writeUInt16LE(central.length, 10);
  end.writeUInt32LE(offset - centralStart, 12);
  end.writeUInt32LE(centralStart, 16);
  end.writeUInt16LE(0, 20);
  chunks.push(end);
  return Buffer.concat(chunks);
}

export function makeXlsx(rows, columns, { sheetName = 'data', annotations = [] } = {}) {
  const allRows = [columns.map((c) => c.label), ...rows.map((row) => columns.map((c) => typeof c.value === 'function' ? c.value(row) : row[c.value]))];
  const sheetRows = [];
  const integerTextCells = [];
  for (let r = 0; r < allRows.length; r += 1) {
    const cells = [];
    for (let c = 0; c < allRows[r].length; c += 1) {
      const value = allRows[r][c];
      if (value === null || value === undefined) continue;
      const ref = `${columnName(c)}${r + 1}`;
      if (typeof value === 'number' && Number.isSafeInteger(value) && Math.abs(value) <= 999999999999999) {
        cells.push(`<c r="${ref}"><v>${value}</v></c>`);
      } else if (typeof value === 'number' && Number.isFinite(value) && !Number.isInteger(value)) {
        cells.push(`<c r="${ref}"><v>${value}</v></c>`);
      } else {
        const text = String(value);
        if (typeof value === 'number') {
          if (!Number.isSafeInteger(value)) throw validationError('report', 'numeric overflow');
          integerTextCells.push(ref);
        }
        cells.push(`<c r="${ref}" t="inlineStr"><is><t xml:space="preserve">${escapeXml(text)}</t></is></c>`);
      }
    }
    sheetRows.push(`<row r="${r + 1}">${cells.join('')}</row>`);
  }
  const notes = integerTextCells.length ? [...annotations, `integer-text=${integerTextCells.join(',')}`] : annotations;
  const metadata = notes.map((line,i) => `<row r="${i+1}"><c r="A${i+1}" t="inlineStr"><is><t>${escapeXml(line)}</t></is></c></row>`).join('');
  const metaSheet=`<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><sheetData>${metadata}</sheetData></worksheet>`;
  const sheet = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><sheetData>${sheetRows.join('')}</sheetData></worksheet>`;
  return zipStore([
    { name: '[Content_Types].xml', data: '<?xml version="1.0" encoding="UTF-8" standalone="yes"?><Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/><Override PartName="/xl/workbook.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml"/><Override PartName="/xl/worksheets/sheet1.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/><Override PartName="/xl/worksheets/sheet2.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/></Types>' },
    { name: '_rels/.rels', data: '<?xml version="1.0" encoding="UTF-8" standalone="yes"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="xl/workbook.xml"/></Relationships>' },
    { name: 'xl/workbook.xml', data: `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"><sheets><sheet name="${escapeXml(sheetName)}" sheetId="1" r:id="rId1"/><sheet name="provenance" sheetId="2" r:id="rId2"/></sheets></workbook>` },
    { name: 'xl/_rels/workbook.xml.rels', data: '<?xml version="1.0" encoding="UTF-8" standalone="yes"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet1.xml"/><Relationship Id="rId2" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet2.xml"/></Relationships>' },
    { name: 'xl/worksheets/sheet1.xml', data: sheet },
    { name: 'xl/worksheets/sheet2.xml', data: metaSheet },
  ]);
}

export function readStoreZip(buf) {
  const files = new Map();
  let offset = 0;
  while (offset + 30 <= buf.length) {
    if (buf.readUInt32LE(offset) !== 0x04034b50) break;
    const size = buf.readUInt32LE(offset + 18);
    const nameLength = buf.readUInt16LE(offset + 26);
    const extraLength = buf.readUInt16LE(offset + 28);
    const name = buf.subarray(offset + 30, offset + 30 + nameLength).toString('utf8');
    const dataStart = offset + 30 + nameLength + extraLength;
    files.set(name, buf.subarray(dataStart, dataStart + size));
    offset = dataStart + size;
  }
  return files;
}

export function nowIso() {
  return new Date().toISOString();
}

export function fixedClockNow(db) {
  const row = db.prepare("SELECT value FROM meta WHERE key='demoClock'").get();
  return row ? row.value : nowIso();
}

export function jsonResponse(res, status, payload, headers = {}) {
  const body = JSON.stringify(payload);
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'content-length': Buffer.byteLength(body),
    ...headers,
  });
  res.end(body);
}

export function apiError(res, err) {
  const status = err.status || 500;
  jsonResponse(res, status, {
    error: {
      code: status === 500 ? 'internal_error' : err.code || 'error',
      message: status === 500 ? 'internal error' : err.message,
      details: status === 500 ? null : err.details || null,
    },
  });
}

export function assertSafeMoney(value, field = 'amountK') {
  if (!Number.isSafeInteger(value)) throw validationError(field, 'expected safe integer kopecks');
  return value;
}

export function clampLimit(value, fallback = 50, max = 200) {
  const n = Number(value);
  if (!Number.isInteger(n) || n < 1) return fallback;
  return Math.min(n, max);
}

export function localDateToUtcInstant(date, timeZone, end = false) {
  requireIsoDate(date, 'date');
  const wall = new Date(`${date}T${end ? '23:59:59.999' : '00:00:00.000'}Z`);
  const formatter = new Intl.DateTimeFormat('en-GB', { timeZone, timeZoneName: 'longOffset' });
  const offset = (instant) => formatter.formatToParts(instant).find((part) => part.type === 'timeZoneName').value.replace('GMT', '') || '+00:00';
  const convert = (zoneOffset) => new Date(`${wall.toISOString().slice(0, -1)}${zoneOffset}`);
  const estimate = convert(offset(wall));
  return convert(offset(estimate)).toISOString();
}

export function periodOverlaps(aFrom, aTo, bFrom, bTo) {
  return aFrom < bTo && bFrom < aTo;
}

export function decodeCursor(value) {
  if (!value) return null;
  try {
    const cursor = JSON.parse(Buffer.from(value, 'base64url').toString('utf8'));
    if (!Number.isSafeInteger(cursor.offset) || cursor.offset < 0) throw new Error();
    return cursor;
  } catch {
    throw malformedError('invalid cursor');
  }
}

export function exactMoneySum(values) {
  const result = values.reduce((sum, value) => sum + BigInt(requireInteger(value, 'amountK')), 0n);
  return requireInteger(Number(result), 'amountK');
}
