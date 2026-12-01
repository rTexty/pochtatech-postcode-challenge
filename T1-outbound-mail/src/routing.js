import { collapseWhitespace } from './canonical.js';

export function norm(value) {
  return collapseWhitespace(value ?? '');
}

export function parseCountries(value) {
  if (Array.isArray(value)) return value.map((entry) => norm(entry)).filter(Boolean);
  return String(value ?? '')
    .split(',')
    .map((entry) => norm(entry))
    .filter(Boolean);
}

export function pointInRanges(point, ranges) {
  if (!/^\d{6}$/.test(String(point ?? ''))) return false;
  const n = Number(point);
  return ranges.some((range) => n >= range.lo && n <= range.hi);
}

function sameText(a, b) {
  return norm(a) === norm(b);
}

export function matchPlanRows(rows, facts, { projectMissingIndex = false } = {}) {
  const required = ['office', 'kind', 'category', 'method'];
  const validIndex = /^\d{6}$/.test(String(facts.destinationIndex ?? ''));
  const missing = required.filter((field) => !norm(facts[field]));
  if (!validIndex) missing.push('destinationIndex');
  if (missing.length && (!projectMissingIndex || missing.some(field => field !== 'destinationIndex'))) return { rows: [], pairs: [], missing, blankCountryBlocks: false, countryUnproven: false };

  const matches = [];
  for (const row of rows) {
    if (!sameText(row.office, facts.office)) continue;
    if (!sameText(row.kind, facts.kind)) continue;
    if (!sameText(row.category, facts.category)) continue;
    if (!sameText(row.method, facts.method)) continue;
    if (validIndex && !pointInRanges(facts.destinationIndex, row.ranges)) continue;

    if (['class', 'grade'].some(field => norm(row[field]) && norm(facts[field]) && !sameText(row[field], facts[field]))) continue;

    const countries = row.countries ?? [];
    let blankCountry = countries.length === 0;
    let countryUnproven = false;
    if (countries.length) {
      const country = norm(facts.country);
      if (country) {
        if (!countries.includes(country)) continue;
      } else {
        countryUnproven = true;
      }
    }
    matches.push({ ...row, blankCountry, countryUnproven });
  }

  const pairMap = new Map();
  for (const row of matches) {
    const key = `${norm(row.containerDir)}\u0000${norm(row.waybillDir)}`;
    if (!pairMap.has(key)) {
      pairMap.set(key, {
        containerDir: row.containerDir,
        waybillDir: row.waybillDir,
        rowIds: [],
        blankCountry: false,
        countryUnproven: false,
      });
    }
    const pair = pairMap.get(key);
    pair.rowIds.push(row.rowId);
    pair.blankCountry ||= row.blankCountry;
    pair.countryUnproven ||= row.countryUnproven;
  }
  const pairs = [...pairMap.values()].sort((a, b) => {
    const c = norm(a.containerDir).localeCompare(norm(b.containerDir), 'ru');
    return c || norm(a.waybillDir).localeCompare(norm(b.waybillDir), 'ru');
  });
  const hasExplicitSupporting = matches.some((row) => !row.blankCountry && !row.countryUnproven);
  const supported = new Set(matches.filter(row => !row.blankCountry && !row.countryUnproven).map(pairKey));
  const blankCountryBlocks = matches.some(row => row.blankCountry && !supported.has(pairKey(row)));
  const countryUnproven = blankCountryBlocks || (matches.some(row => row.countryUnproven) && !hasExplicitSupporting);
  return { rows: matches, pairs, missing, blankCountryBlocks, countryUnproven };
}

export function pairKey(pair) {
  return `${norm(pair.containerDir)}\u0000${norm(pair.waybillDir)}`;
}

export function binMatchesPair(bin, pair) {
  return norm(bin.containerDir) === norm(pair.containerDir) && norm(bin.waybillDir) === norm(pair.waybillDir);
}

export function parseIndexExpression(expression) {
  const source = String(expression ?? '');
  const terms = source.split(',').map((part) => part.trim());
  if (!terms.length || terms.some((part) => part === '')) {
    throw new Error(`Malformed index expression: empty term in ${JSON.stringify(source)}`);
  }
  const ranges = [];
  for (const term of terms) {
    if (/^\d{6}$/.test(term)) {
      ranges.push({ lo: Number(term), hi: Number(term), raw: term });
      continue;
    }
    const match = term.match(/^(\d{6})\s*\.\.\s*(\d{6})$/);
    if (!match) throw new Error(`Malformed index range term: ${JSON.stringify(term)}`);
    const lo = Number(match[1]);
    const hi = Number(match[2]);
    if (lo > hi) throw new Error(`Reversed index range term: ${JSON.stringify(term)}`);
    ranges.push({ lo, hi, raw: term });
  }
  return ranges;
}
