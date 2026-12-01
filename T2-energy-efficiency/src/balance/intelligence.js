// Intelligence stream (KF-T2-01/02, DC-T2-01, AI-T2-03 backend).
// Network statistics with empirical-Bayes baselines and FDR control, inverse
// (underconsumption) risk hypotheses, security/HR hypothesis views, facility
// twin/compare, measured-data ingestion and capability-checked investigations
// that land as ordinary visible cases/work. All findings are hypotheses
// (epistemic 'inferred'), never confirmed incidents; monetary values are
// integer kopecks.
//
// Cohort privacy: cluster aggregates are computed only over facilities the
// caller can actually see (precomputed grant check, one query per operation).
// Restricted facilities never contribute to cohort medians. When the visible
// cohort is too small the scan falls back to a self-referential trend model
// and disclures the restriction instead of silently reusing a leaky proxy.
import { parseJson, readTx } from '../db.js';
import {
  activeGrants,
  hasCapability,
  requireCapability,
  requireFacilityScope,
  scopeMatches,
} from '../auth.js';
import { snapshotCase } from '../case-evidence.js';
import { requireEffectiveType, civilDate } from '../lifecycle.js';
import { validateCustomValues, validateWorkBooking } from '../services.js';
import {
  clampLimit,
  conflictError,
  decimalToString,
  forbiddenError,
  malformedError,
  notFoundError,
  nowIso,
  parseDecimal,
  randomId,
  requireBoolean,
  requireInteger,
  requireIsoDate,
  requireIsoInstant,
  requireMutationEnvelope,
  requireNonEmptyString,
  validationError,
} from '../util.js';
import * as core from './intelligence-core.js';

const READ_CAPS = ['network.read', 'explain.read', 'triage.read'];
const TWIN_CAPS = [...READ_CAPS, 'branch.read'];
const STANDARD_RESOURCES = new Set(['electricity', 'heat', 'water', 'gas']);
const HEAT_LIKE = new Set(['heat', 'gas', 'water']);
const WORK_ACTIVE_STATES = "('planned','acknowledged','in_progress','awaiting_verification')";
// Minimum visible-cohort size before a cluster median may anchor a model.
// Below this the cohort could be dominated by a handful of facilities, so the
// scan switches to a self-referential model and discloses the restriction.
const MIN_COHORT = 5;
const SQL_CHUNK = 400;
const INGEST_MAX_OBSERVATIONS = 500;
const INGEST_MAX_ACTIVITY_BYTES = 4096;

// Stream-owned context for ingested measured data: provenance (source),
// measured weather (hdd + weather_source), period time zone and free-form
// activity metrics, keyed exactly like network_facts.
const CONTEXT_DDL = `
CREATE TABLE IF NOT EXISTS intelligence_fact_context (
  facility_id TEXT NOT NULL,
  period_from TEXT NOT NULL,
  period_to TEXT NOT NULL,
  resource TEXT NOT NULL,
  source TEXT NOT NULL,
  hdd REAL,
  weather_source TEXT,
  time_zone TEXT,
  activity_json TEXT,
  ingested_by TEXT NOT NULL,
  ingested_at TEXT NOT NULL,
  seq INTEGER NOT NULL,
  PRIMARY KEY(facility_id, period_from, period_to, resource)
) STRICT;`;

const contextTableCache = new WeakMap();

function hasContextTable(db) {
  if (!contextTableCache.has(db)) {
    let exists = false;
    try {
      exists = !!db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='intelligence_fact_context'").get();
    } catch { exists = false; }
    contextTableCache.set(db, exists);
  }
  return contextTableCache.get(db);
}

function ensureContextTable(db) {
  db.exec(CONTEXT_DDL);
  contextTableCache.set(db, true);
}

export function migrate(db) {
  ensureContextTable(db);
}

// ---------------------------------------------------------------- scope helpers

// One grant fetch per operation; every visibility decision is then pure JS.
// This is what makes a region-wide scan over ~38k facilities affordable.
function visibility(db, user) {
  const grants = activeGrants(db, user.id);
  const can = (capability, scope = {}) =>
    grants.some((g) => g.capability === capability && scopeMatches(g.scope, scope));
  return { can, canAny: (caps, scope = {}) => caps.some((c) => can(c, scope)) };
}

function facilityVisible(vis, facility, caps = READ_CAPS) {
  return vis.canAny(caps, { region: facility.region, facilityId: facility.id });
}

function requireVisibleFacility(db, user, vis, facilityId, caps = READ_CAPS) {
  const facility = requireFacilityScope(db, user, facilityId);
  if (!facilityVisible(vis, facility, caps)) {
    throw forbiddenError(`missing grant: ${caps.join('|')} for ${facilityId}`);
  }
  return facility;
}

function regionFacilities(db, vis, region, caps = READ_CAPS) {
  const rows = db.prepare(`SELECT f.*, fv.name, fv.area_m2, fv.climate_band, fv.custom_values_json, fv.time_zone
    FROM facilities f LEFT JOIN facility_versions fv ON fv.facility_id=f.id AND fv.version=f.current_version
    WHERE f.region=? AND f.status='active' ORDER BY f.id`).all(region);
  return rows.filter((f) => facilityVisible(vis, f, caps));
}

function accountsOf(db, facilityId) {
  return db.prepare('SELECT * FROM accounts WHERE facility_id=?').all(facilityId);
}

// Payable visibility needs db for accountsOf plus the precomputed grants;
// returns a cached per-facility predicate.
function makePayableVisible(db, vis) {
  const cache = new Map();
  return (facility) => {
    if (!cache.has(facility.id)) {
      const accounts = accountsOf(db, facility.id);
      cache.set(facility.id, accounts.length > 0 && accounts.every((a) => vis.can('accounts.read',
        { region: facility.region, facilityId: facility.id, accountId: a.id })));
    }
    return cache.get(facility.id);
  };
}

function requireResource(db, resource) {
  requireNonEmptyString(resource, 'resource', 80);
  if (STANDARD_RESOURCES.has(resource)) return resource;
  const row = db.prepare(`SELECT id FROM config_versions WHERE kind='resource' AND key=? AND state='published' LIMIT 1`).get(resource);
  if (!row) throw validationError('resource', 'unknown resource');
  return resource;
}

// ---------------------------------------------------------------- facts loading

const FACT_CONTEXT_COLS = `ctx.source AS ctx_source, ctx.hdd AS ctx_hdd,
  ctx.weather_source AS ctx_weather_source, ctx.time_zone AS ctx_time_zone,
  ctx.activity_json AS ctx_activity_json`;

function contextJoin() {
  return hasContextTableActive
    ? `LEFT JOIN intelligence_fact_context ctx
       ON ctx.facility_id=nf.facility_id AND ctx.period_from=nf.period_from
       AND ctx.period_to=nf.period_to AND ctx.resource=nf.resource`
    : '';
}
// Set per run() invocation so loaders stay synchronous.
let hasContextTableActive = false;

function factSelectCols() {
  return hasContextTableActive ? `nf.*, ${FACT_CONTEXT_COLS}` : 'nf.*';
}

// Explicit facility-id list (chunked to stay far below SQLite's variable cap).
function loadFacts(db, facilityIds, resources = null) {
  const out = [];
  for (let i = 0; i < facilityIds.length; i += SQL_CHUNK) {
    const chunk = facilityIds.slice(i, i + SQL_CHUNK);
    const placeholders = chunk.map(() => '?').join(',');
    const resFilter = resources?.length ? ` AND nf.resource IN (${resources.map(() => '?').join(',')})` : '';
    out.push(...db.prepare(`SELECT ${factSelectCols()} FROM network_facts nf
      ${contextJoin()}
      WHERE nf.facility_id IN (${placeholders})
      AND nf.applicable=1 AND nf.valid=1 AND nf.quantity IS NOT NULL${resFilter}
      ORDER BY nf.facility_id, nf.resource, nf.period_from`).all(...chunk, ...(resources ?? [])));
  }
  return out;
}

// Region-scoped load used by cohort scans: one JOIN instead of a giant IN list,
// then restricted to caller-visible facilities in JS (restricted facilities
// never contribute to aggregates the caller cannot see).
function loadRegionFacts(db, region, resources, visibleIds) {
  const resFilter = resources?.length ? ` AND nf.resource IN (${resources.map(() => '?').join(',')})` : '';
  const rows = db.prepare(`SELECT ${factSelectCols()} FROM network_facts nf
    JOIN facilities f ON f.id=nf.facility_id AND f.status='active'
    ${contextJoin()}
    WHERE f.region=? AND nf.applicable=1 AND nf.valid=1 AND nf.quantity IS NOT NULL${resFilter}`).all(region, ...(resources ?? []));
  return rows.filter((r) => visibleIds.has(r.facility_id));
}

function toNumber(value) {
  if (value === null || value === undefined) return null;
  const n = Number(value);
  return Number.isFinite(n) ? n : null;
}

function factIntensity(fact, facilityArea) {
  const qty = toNumber(fact.quantity);
  if (qty === null) return null;
  const area = toNumber(fact.area_m2) ?? facilityArea;
  return area && area > 0 ? qty / area : null;
}

function contextOf(fact) {
  return {
    hdd: fact.ctx_hdd === null || fact.ctx_hdd === undefined ? null : Number(fact.ctx_hdd),
    weatherSource: fact.ctx_weather_source ?? null,
    source: fact.ctx_source ?? null,
    timeZone: fact.ctx_time_zone ?? null,
    activity: fact.ctx_activity_json ? parseJson(fact.ctx_activity_json, null) : null,
  };
}

// Series per facility+resource, sorted by period_from. Key uses a separator that
// cannot appear in facility ids or resource keys.
const SERIES_SEP = '';

function buildSeries(facts, areaOf) {
  const map = new Map();
  for (const fact of facts) {
    const key = `${fact.facility_id}${SERIES_SEP}${fact.resource}`;
    if (!map.has(key)) map.set(key, []);
    map.get(key).push(fact);
  }
  const out = new Map();
  for (const [key, rows] of map) {
    rows.sort((a, b) => a.period_from.localeCompare(b.period_from));
    const [facilityId, resource] = key.split(SERIES_SEP);
    out.set(key, {
      facilityId,
      resource,
      points: rows.map((f) => {
        const area = toNumber(f.area_m2) ?? areaOf(f.facility_id) ?? null;
        const qty = toNumber(f.quantity);
        return {
          periodFrom: f.period_from,
          periodTo: f.period_to,
          quantity: qty,
          intensity: qty !== null && area && area > 0 ? qty / area : null,
          area,
          visitors: f.visitors,
          payableK: f.payable_k,
          unit: f.unit,
          synthetic: !!f.synthetic,
          ...contextOf(f),
        };
      }),
    });
  }
  return out;
}

// Cluster index per (resource, period_from): median intensity across the
// caller-visible region facilities — the "neighbors as a free weather station"
// proxy. `facts` must already be restricted to visible facilities.
function clusterFromFacts(facts, areaOf) {
  const byPeriod = new Map();
  for (const fact of facts) {
    const intensity = factIntensity(fact, areaOf.get(fact.facility_id));
    if (intensity === null) continue;
    const key = `${fact.resource}${SERIES_SEP}${fact.period_from}`;
    if (!byPeriod.has(key)) byPeriod.set(key, []);
    byPeriod.get(key).push(intensity);
  }
  const out = new Map();
  for (const [key, values] of byPeriod) {
    const [resource, periodFrom] = key.split(SERIES_SEP);
    out.set(`${resource}|${periodFrom}`, {
      median: core.median(values),
      mad: core.madSigma(values),
      size: values.length,
    });
  }
  return out;
}

// Cluster index over the caller-visible facilities of a region. `facilities`
// are the already-filtered visible rows (carry fv.area_m2 as area_m2).
function clusterIndexFor(db, region, resources, facilities) {
  const visibleIds = new Set(facilities.map((f) => f.id));
  const areaOf = new Map(facilities.map((f) => [f.id, toNumber(f.area_m2)]));
  const facts = loadRegionFacts(db, region, resources, visibleIds);
  return clusterFromFacts(facts, areaOf);
}

// ------------------------------------------------------------- series scoring

// Cohort adequacy for a set of cluster lookups: median cohort size must reach
// MIN_COHORT, otherwise cluster-derived statistics could be dominated by a few
// facilities the caller happens to see.
function cohortRestricted(sizes) {
  const usable = sizes.filter((s) => s !== null && s !== undefined);
  if (!usable.length) return true;
  return (core.median(usable) ?? 0) < MIN_COHORT;
}

// Self-referential fallback: own OLS of intensity on period ordinal fitted on
// the baseline, held-out residual z. No cohort data involved.
function evaluateSelfTrend(series, pts, evalCount) {
  const baseline = pts.slice(0, pts.length - evalCount);
  const evalPts = pts.slice(pts.length - evalCount);
  if (baseline.length < 3) return null;
  const xs = baseline.map((_, i) => i);
  const ys = baseline.map((p) => p.intensity);
  const fit = core.ols(xs, ys);
  if (!fit) return null;
  const resid = ys.map((y, i) => y - (fit.intercept + fit.slope * i));
  const sigma = Math.sqrt(resid.reduce((s, r) => s + r * r, 0) / Math.max(baseline.length - 2, 1));
  const meanY = core.mean(ys);
  const sigmaEff = Math.max(sigma, 0.04 * Math.abs(meanY ?? 0), 1e-9);
  let best = null;
  evalPts.forEach((p, j) => {
    const x = baseline.length + j;
    const expected = fit.intercept + fit.slope * x;
    const z = (p.intensity - expected) / sigmaEff;
    if (!best || Math.abs(z) > Math.abs(best.z)) best = { p, expected, z };
  });
  if (!best) return null;
  return {
    periodFrom: best.p.periodFrom,
    periodTo: best.p.periodTo,
    direction: best.z >= 0 ? 'over' : 'under',
    zScore: best.z,
    model: 'self_trend',
    lambda: null,
    slope: fit.slope,
    intercept: fit.intercept,
    sigma: sigmaEff,
    clusterSize: null,
    expectedIntensity: best.expected,
    actualIntensity: best.p.intensity,
    residualIntensity: best.p.intensity - best.expected,
    point: best.p,
    area: best.p.area,
    evalCount,
    cohortRestricted: true,
  };
}

// Evaluate one series. `shrunk` is the EB-pooled {lambda, slope} for this
// series' archetype group (or null). Model precedence: measured HDD where
// coverage supports it, then EB-shrunk cluster signature when the visible
// cohort is adequate, then self-referential trend with disclosure.
function evaluateSeries(facility, series, cluster, shrunk) {
  const pts = series.points.filter((p) => p.intensity !== null);
  if (pts.length < 4) {
    // Cross-sectional fallback: latest intensity vs cluster distribution.
    const latest = pts[pts.length - 1];
    const c = latest ? cluster.get(`${series.resource}|${latest.periodFrom}`) : null;
    if (!latest || !c || c.size < MIN_COHORT || c.median === null) return null;
    const scale = Math.max(c.mad ?? 0, 0.05 * Math.abs(c.median), 1e-9);
    const z = (latest.intensity - c.median) / scale;
    return {
      facilityId: facility.id,
      resource: series.resource,
      periodFrom: latest.periodFrom,
      periodTo: latest.periodTo,
      direction: z >= 0 ? 'over' : 'under',
      zScore: z,
      model: 'cross_section',
      lambda: null,
      clusterSize: c.size,
      expectedIntensity: c.median,
      actualIntensity: latest.intensity,
      residualIntensity: latest.intensity - c.median,
      point: latest,
      area: latest.area,
      evalCount: 1,
      cohortRestricted: false,
    };
  }

  const evalCount = pts.length >= 7 ? 3 : 1;
  const baseline = pts.slice(0, pts.length - evalCount);
  const evalPts = pts.slice(pts.length - evalCount);

  // Candidate x-values: measured HDD (preferred) or visible-cohort median.
  const hddUsable = baseline.filter((p) => p.hdd !== null && Number.isFinite(p.hdd));
  const clusterUsable = baseline
    .map((p) => ({ p, c: cluster.get(`${series.resource}|${p.periodFrom}`) }))
    .filter((r) => r.c && r.c.median !== null && Number.isFinite(r.c.median));
  const cohortOk = !cohortRestricted(clusterUsable.map((r) => r.c.size));

  // 1) Measured-weather model: intensity ~ HDD on covered baseline points.
  if (hddUsable.length >= 3) {
    const fit = core.ols(hddUsable.map((p) => p.hdd), hddUsable.map((p) => p.intensity));
    if (fit) {
      const resid = hddUsable.map((p) => p.intensity - (fit.intercept + fit.slope * p.hdd));
      const sigma = Math.sqrt(resid.reduce((s, r) => s + r * r, 0) / Math.max(hddUsable.length - 2, 1));
      const meanY = core.mean(hddUsable.map((p) => p.intensity));
      const sigmaEff = Math.max(sigma, 0.04 * Math.abs(meanY ?? 0), 1e-9);
      let best = null;
      for (const p of evalPts) {
        if (p.hdd === null || !Number.isFinite(p.hdd)) continue;
        const expected = fit.intercept + fit.slope * p.hdd;
        const z = (p.intensity - expected) / sigmaEff;
        if (!best || Math.abs(z) > Math.abs(best.z)) best = { p, expected, z };
      }
      if (best) {
        return {
          facilityId: facility.id,
          resource: series.resource,
          periodFrom: best.p.periodFrom,
          periodTo: best.p.periodTo,
          direction: best.z >= 0 ? 'over' : 'under',
          zScore: best.z,
          model: 'hdd',
          lambda: null,
          slope: fit.slope,
          intercept: fit.intercept,
          sigma: sigmaEff,
          clusterSize: null,
          expectedIntensity: best.expected,
          actualIntensity: best.p.intensity,
          residualIntensity: best.p.intensity - best.expected,
          point: best.p,
          area: best.p.area,
          evalCount,
          cohortRestricted: false,
          weatherCoverage: { hddBaseline: hddUsable.length, baseline: baseline.length },
        };
      }
    }
  }

  // 2) EB-shrunk cluster signature (visible cohort must be adequate).
  if (cohortOk && clusterUsable.length >= 3) {
    const fitRaw = core.ols(clusterUsable.map((r) => r.c.median), clusterUsable.map((r) => r.p.intensity));
    if (fitRaw) {
      const slope = shrunk?.slope ?? fitRaw.slope;
      const lambda = shrunk?.lambda ?? null;
      const meanX = core.mean(clusterUsable.map((r) => r.c.median));
      const meanY = core.mean(clusterUsable.map((r) => r.p.intensity));
      const intercept = meanY - slope * meanX;
      const resid = clusterUsable.map((r) => r.p.intensity - (intercept + slope * r.c.median));
      const sigma = Math.sqrt(resid.reduce((s, r) => s + r * r, 0) / Math.max(clusterUsable.length - 2, 1));
      const sigmaEff = Math.max(sigma, 0.04 * Math.abs(meanY), 1e-9);
      let best = null;
      for (const p of evalPts) {
        const c = cluster.get(`${series.resource}|${p.periodFrom}`);
        if (!c || c.median === null || !Number.isFinite(c.median)) continue;
        const expected = intercept + slope * c.median;
        const z = (p.intensity - expected) / sigmaEff;
        if (!best || Math.abs(z) > Math.abs(best.z)) best = { p, x: c.median, c, expected, z };
      }
      if (best) {
        return {
          facilityId: facility.id,
          resource: series.resource,
          periodFrom: best.p.periodFrom,
          periodTo: best.p.periodTo,
          direction: best.z >= 0 ? 'over' : 'under',
          zScore: best.z,
          model: 'signature_eb',
          lambda,
          slope,
          intercept,
          sigma: sigmaEff,
          clusterSize: best.c.size,
          expectedIntensity: best.expected,
          actualIntensity: best.p.intensity,
          residualIntensity: best.p.intensity - best.expected,
          point: best.p,
          area: best.p.area,
          evalCount,
          cohortRestricted: false,
        };
      }
    }
  }

  // 3) Self-referential trend — disclosed small-cohort fallback.
  const self = evaluateSelfTrend(series, pts, evalCount);
  if (self) {
    self.facilityId = facility.id;
    self.resource = series.resource;
    return self;
  }
  return null;
}

// First pass: raw per-series OLS slopes for EB pooling (cluster-proxy model
// only). Returns items aligned with `keys` so shrunk results map back.
function collectSlopeItems(series, facilityById, cluster) {
  const items = [];
  const keys = [];
  for (const [key, s] of series) {
    const pts = s.points.filter((p) => p.intensity !== null);
    if (pts.length < 4) continue;
    if (pts.slice(0, pts.length - (pts.length >= 7 ? 3 : 1)).filter((p) => p.hdd !== null).length >= 3) continue;
    const evalCount = pts.length >= 7 ? 3 : 1;
    const baseline = pts.slice(0, pts.length - evalCount);
    const usable = baseline
      .map((p) => ({ p, c: cluster.get(`${s.resource}|${p.periodFrom}`) }))
      .filter((r) => r.c && r.c.median !== null && Number.isFinite(r.c.median));
    if (usable.length < 3 || cohortRestricted(usable.map((r) => r.c.size))) continue;
    const fit = core.ols(usable.map((r) => r.c.median), usable.map((r) => r.p.intensity));
    if (!fit) continue;
    const facility = facilityById.get(s.facilityId);
    items.push({ slope: fit.slope, se: fit.seSlope, group: `${facility?.region ?? ''}|${s.resource}|${facility?.type_key ?? ''}` });
    keys.push(key);
  }
  return { items, keys };
}

// Change attribution vs the previous period — hypothesis, never confirmed cause.
function attributeChange(series, evalPeriodFrom, cluster, payVisible) {
  const pts = series.points;
  const idx = pts.findIndex((p) => p.periodFrom === evalPeriodFrom);
  if (idx <= 0) return null;
  const cur = pts[idx];
  const prev = pts[idx - 1];
  const cCur = cluster.get(`${series.resource}|${cur.periodFrom}`)?.median;
  const cPrev = cluster.get(`${series.resource}|${prev.periodFrom}`)?.median;
  const clusterGrowthPct = cCur && cPrev ? ((cCur - cPrev) / cPrev) * 100 : null;
  const expectedQty = clusterGrowthPct !== null && prev.quantity !== null
    ? prev.quantity * (1 + clusterGrowthPct / 100) : null;
  const residQty = expectedQty !== null && cur.quantity !== null ? cur.quantity - expectedQty : null;
  const dQty = cur.quantity !== null && prev.quantity !== null ? cur.quantity - prev.quantity : null;
  const dPay = payVisible && cur.payableK !== null && prev.payableK !== null ? cur.payableK - prev.payableK : null;
  const rate0 = payVisible && prev.payableK && prev.quantity ? prev.payableK / prev.quantity : null;
  const rate1 = payVisible && cur.payableK && cur.quantity ? cur.payableK / cur.quantity : null;
  const rateChangePct = rate0 && rate1 ? ((rate1 - rate0) / rate0) * 100 : null;
  const v0 = prev.visitors;
  const v1 = cur.visitors;
  const visitorGrowthPct = v0 > 0 && v1 !== null ? ((v1 - v0) / v0) * 100 : null;

  let primary = 'unresolved_physical';
  const qtyRel = dQty !== null && prev.quantity ? Math.abs(dQty / prev.quantity) : null;
  if (rateChangePct !== null && Math.abs(rateChangePct) > 3 && qtyRel !== null && qtyRel < 0.10) {
    primary = 'price_or_tariff';
  } else if (residQty !== null && dQty !== null && Math.abs(dQty) > 0 &&
    Math.abs(residQty) <= 0.15 * Math.abs(dQty)) {
    primary = 'cluster_common';
  } else if (visitorGrowthPct !== null && Math.abs(visitorGrowthPct) > 30 && residQty !== null) {
    primary = 'activity_linked';
  }
  return {
    primary,
    quantityDelta: dQty,
    payableDeltaK: dPay,
    clusterGrowthPct,
    visitorGrowthPct,
    rateChangePct,
    epistemic: 'inferred',
  };
}

// ------------------------------------------------------------------- scan op

function scanCompute(db, user, body) {
  const vis = visibility(db, user);
  const region = requireNonEmptyString(body.region, 'region', 80);
  const resource = body.resource ? requireResource(db, body.resource) : null;
  const resources = resource ? [resource] : [...STANDARD_RESOURCES];
  const q = body.q === undefined ? 0.1 : Number(body.q);
  if (!(q > 0 && q <= 1)) throw validationError('q', 'must be in (0,1]');
  const limit = body.limit === undefined ? 50 : clampLimit(body.limit, 1, 200);
  const budget = body.budget === undefined ? null : requireInteger(body.budget, 'budget', { min: 1, max: 100000 });
  const repairCostK = body.repairCostK === undefined ? 900_000 : requireInteger(body.repairCostK, 'repairCostK', { min: 0 });
  const visitCostK = body.visitCostK === undefined ? 900_000 : requireInteger(body.visitCostK, 'visitCostK', { min: 0 });

  const facilities = regionFacilities(db, vis, region);
  if (!facilities.length) {
    return { region, resource, findings: [], scanned: 0, note: 'no visible active facilities in region' };
  }
  const visibleIds = new Set(facilities.map((f) => f.id));
  const facilityById = new Map(facilities.map((f) => [f.id, f]));
  const areaOf = new Map(facilities.map((f) => [f.id, toNumber(f.area_m2)]));
  const facts = loadRegionFacts(db, region, resources, visibleIds);
  const series = buildSeries(facts, (id) => areaOf.get(id));
  const cluster = clusterFromFacts(facts, areaOf);
  const { items, keys } = collectSlopeItems(series, facilityById, cluster);
  const shrunk = core.ebShrinkSlopes(items);
  const shrunkByKey = new Map(keys.map((k, i) => [k, shrunk[i]]));

  const candidates = [];
  for (const [key, s] of series) {
    if (!visibleIds.has(s.facilityId)) continue;
    const facility = facilityById.get(s.facilityId);
    if (!facility) continue;
    const evald = evaluateSeries(facility, s, cluster, shrunkByKey.get(key) ?? null);
    if (evald) candidates.push({ ...evald, facility, series: s });
  }

  // Multiple-testing control across the scanned family (exp1/exp6).
  const pvalues = candidates.map((c) => core.twoSidedP(c.zScore));
  const rejected = core.bhRejected(pvalues, q);
  const survivors = candidates.map((c, i) => ({ c, p: pvalues[i] })).filter((_, i) => rejected[i]);

  const payableOf = makePayableVisible(db, vis);
  const modelCounts = {};
  for (const cand of candidates) modelCounts[cand.model] = (modelCounts[cand.model] ?? 0) + 1;
  const cohortSizes = [...cluster.values()].map((c) => c.size);
  const hddPoints = facts.reduce((n, f) => n + (f.ctx_hdd !== null && f.ctx_hdd !== undefined ? 1 : 0), 0);

  const findings = survivors.map(({ c, p }) => {
    const payVisible = payableOf(c.facility);
    const attribution = attributeChange(c.series, c.periodFrom, cluster, payVisible);
    // Estimated annual recoverable-loss signal for ENG ranking (statistical,
    // not a ledger amount; requires visible payable to price the residual).
    let eng = null;
    const qty = c.point?.quantity ?? null;
    const pay = c.point?.payableK ?? null;
    if (payVisible && pay && qty && qty > 0 && pay > 0 && c.residualIntensity !== null && c.area) {
      const residQty = Math.abs(c.residualIntensity) * c.area;
      const rateK = pay / qty; // kopecks per unit — signal only
      const g = core.expectedNetGain({ signalK: residQty * 12 * rateK, billK: pay * 12, repairCostK, visitCostK });
      eng = {
        pFault: Math.round(g.pFault * 10000) / 10000,
        conditionalLossK: Math.round(g.conditionalLossK),
        netGainK: Math.round(g.netGainK),
      };
    }
    const hypothesis = c.direction === 'over' ? 'unexplained_overconsumption' : 'unexplained_underconsumption';
    return {
      facilityId: c.facility.id,
      facilityName: c.facility.name ?? null,
      resource: c.resource,
      periodFrom: c.periodFrom,
      periodTo: c.periodTo,
      direction: c.direction,
      hypothesis,
      zScore: Math.round(c.zScore * 1000) / 1000,
      pValue: Math.round(p * 1e6) / 1e6,
      bhQ: q,
      model: c.model,
      lambda: c.lambda === null || c.lambda === undefined ? null : Math.round(c.lambda * 1000) / 1000,
      clusterSize: c.clusterSize,
      cohortRestricted: !!c.cohortRestricted,
      weatherCoverage: c.weatherCoverage ?? null,
      expectedIntensity: c.expectedIntensity,
      actualIntensity: c.actualIntensity,
      residualPct: c.expectedIntensity
        ? Math.round(((c.actualIntensity - c.expectedIntensity) / Math.abs(c.expectedIntensity)) * 1000) / 10
        : null,
      visitors: c.point?.visitors ?? null,
      attribution,
      eng,
      payableRestricted: !payVisible,
      epistemic: 'inferred',
      confirmed: false,
      synthetic: c.point?.synthetic ?? false,
      sourceRefs: [{ kind: 'network_fact', id: `${c.facility.id}|${c.resource}|${c.periodFrom}`, version: 1, evidenceId: null }],
    };
  });

  findings.sort((a, b) => (b.eng?.netGainK ?? -Infinity) - (a.eng?.netGainK ?? -Infinity) || Math.abs(b.zScore) - Math.abs(a.zScore));
  const capped = budget !== null ? findings.slice(0, budget) : findings.slice(0, limit);

  return {
    region,
    resource,
    generatedAt: nowIso(),
    familySize: candidates.length,
    survivors: survivors.length,
    q,
    budget,
    findings: capped,
    coverage: {
      facilitiesVisible: facilities.length,
      factsLoaded: facts.length,
      cohort: {
        medianSize: core.median(cohortSizes),
        minSize: cohortSizes.length ? Math.min(...cohortSizes) : 0,
        restricted: cohortRestricted(cohortSizes),
        note: 'cluster aggregates include only facilities visible to the caller; restricted facilities never contribute',
      },
      weather: {
        hddPoints,
        totalPoints: facts.length,
        coveragePct: facts.length ? Math.round((hddPoints / facts.length) * 1000) / 10 : 0,
        note: 'measured HDD coverage from ingested context; missing coverage falls back to cluster proxy or self trend',
      },
      models: modelCounts,
    },
    methodology: {
      baseline: 'per-facility OLS of intensity on measured HDD where covered, else EB-shrunk cluster-proxy signature, else self trend',
      detection: 'held-out latest-period standardized residual; BH-FDR across scanned family',
      ranking: 'expected net gain (exp4 posterior) when payable visible; else |z|',
      epistemic: 'all findings are hypotheses (inferred), not confirmed incidents',
    },
  };
}

async function scanOp({ db, user, body }) {
  for (const key of ['operationId', 'expectedVersion', 'persist']) {
    if (body[key] !== undefined) throw malformedError(`${key} is not allowed: scan is a read-only calculation`);
  }
  return readTx(db, () => scanCompute(db, user, body));
}

// ------------------------------------------------------------------ baseline

function baselineOp(db, user, body, vis) {
  const facility = requireVisibleFacility(db, user, vis, requireNonEmptyString(body.facilityId, 'facilityId', 160));
  const resource = requireResource(db, requireNonEmptyString(body.resource, 'resource', 80));
  const facts = loadFacts(db, [facility.id], [resource]);
  const areaOf = new Map([[facility.id, toNumber(facility.area_m2)]]);
  const series = buildSeries(facts, (id) => areaOf.get(id)).get(`${facility.id}${SERIES_SEP}${resource}`);
  const cohortFacilities = regionFacilities(db, vis, facility.region);
  const cluster = clusterIndexFor(db, facility.region, [resource], cohortFacilities);
  const points = (series?.points ?? []).map((p) => ({
    ...p,
    clusterIntensity: cluster.get(`${resource}|${p.periodFrom}`)?.median ?? null,
    clusterSize: cluster.get(`${resource}|${p.periodFrom}`)?.size ?? null,
  }));
  const payVisible=makePayableVisible(db,vis)(facility);
  const hddPoints = points.filter((p) => p.hdd !== null).length;
  return {
    facilityId: facility.id,
    facilityName: facility.name ?? null,
    resource,
    region: facility.region,
    points:points.map(point=>({...point,payableK:payVisible ? point.payableK : null})),
    payableRestricted:!payVisible,
    clusterCoverage: points.filter((p) => p.clusterIntensity !== null).length,
    weatherCoverage: {
      hddPoints,
      totalPoints: points.length,
      note: 'measured HDD ingested via intelligence/ingest; absent coverage is disclosed, not imputed',
    },
    note: 'intensity = quantity / area_m2; cluster intensity = visible-cohort median (weather proxy)',
    epistemic: 'measured',
  };
}

// ------------------------------------------------------------------- compare

function compareOp(db, user, body, vis) {
  const facilityIds = body.facilityIds;
  if (!Array.isArray(facilityIds) || facilityIds.length < 2 || facilityIds.length > 5) {
    throw validationError('facilityIds', 'expected 2..5 facility ids');
  }
  const resource = requireResource(db, requireNonEmptyString(body.resource, 'resource', 80));
  const periodFrom = requireIsoDate(body.periodFrom, 'periodFrom');
  const periodTo = requireIsoDate(body.periodTo, 'periodTo');
  if (periodFrom >= periodTo) throw validationError('periodTo', 'must be after periodFrom');
  const compareFrom = body.compareFrom ? requireIsoDate(body.compareFrom, 'compareFrom') : null;
  const compareTo = body.compareTo ? requireIsoDate(body.compareTo, 'compareTo') : null;

  const facilities = facilityIds.map((id) => requireVisibleFacility(db, user, vis, id));
  const regions = new Set(facilities.map((f) => f.region));
  const facts = loadFacts(db, facilityIds, [resource]);
  const areaOf = new Map(facilities.map((f) => [f.id, toNumber(f.area_m2)]));
  const series = buildSeries(facts, (id) => areaOf.get(id));
  const clusters = new Map();
  for (const region of regions) {
    clusters.set(region, clusterIndexFor(db, region, [resource], regionFacilities(db, vis, region)));
  }
  const payableOf = makePayableVisible(db, vis);

  const rows = facilities.map((facility) => {
    const s = series.get(`${facility.id}${SERIES_SEP}${resource}`);
    const pts = s?.points ?? [];
    const cur = pts.find((p) => p.periodFrom === periodFrom && p.periodTo === periodTo) ?? null;
    const payVisible = payableOf(facility);
    const cluster = clusters.get(facility.region);
    const cIndex = cur ? cluster.get(`${resource}|${cur.periodFrom}`) : null;
    const prev = compareFrom && compareTo
      ? pts.find((p) => p.periodFrom === compareFrom && p.periodTo === compareTo) ?? null
      : (cur ? pts.filter((p) => p.periodFrom < cur.periodFrom).pop() ?? null : null);
    const dQty = cur && prev && cur.quantity !== null && prev.quantity !== null ? cur.quantity - prev.quantity : null;
    const dPay = payVisible && cur?.payableK != null && prev?.payableK != null ? cur.payableK - prev.payableK : null;
    return {
      facilityId: facility.id,
      facilityName: facility.name ?? null,
      region: facility.region,
      typeKey: facility.type_key ?? null,
      available: !!cur,
      quantity: cur?.quantity ?? null,
      unit: cur?.unit ?? null,
      intensity: cur?.intensity ?? null,
      quantityPerVisitor: cur && cur.quantity !== null && cur.visitors > 0 ? cur.quantity / cur.visitors : null,
      visitors: cur?.visitors ?? null,
      payableK: payVisible ? (cur?.payableK ?? null) : null,
      payableRestricted: !payVisible,
      clusterMedianIntensity: cIndex?.median ?? null,
      clusterSize: cIndex?.size ?? null,
      deltaVsClusterPct: cur?.intensity != null && cIndex?.median
        ? Math.round(((cur.intensity - cIndex.median) / Math.abs(cIndex.median)) * 1000) / 10 : null,
      comparePeriod: prev ? { periodFrom: prev.periodFrom, periodTo: prev.periodTo, quantity: prev.quantity, payableK: payVisible ? prev.payableK : null } : null,
      deltaQuantity: dQty,
      deltaPayableK: dPay,
      context: cur ? { source: cur.source, hdd: cur.hdd, weatherSource: cur.weatherSource, timeZone: cur.timeZone, synthetic: cur.synthetic } : null,
      sourceRefs: cur ? [{ kind: 'network_fact', id: `${facility.id}|${resource}|${periodFrom}`, version: 1, evidenceId: null }] : [],
    };
  });

  return {
    resource,
    periodFrom,
    periodTo,
    compareFrom: compareFrom ?? rows.find((r) => r.comparePeriod)?.comparePeriod?.periodFrom ?? null,
    compareTo: compareTo ?? rows.find((r) => r.comparePeriod)?.comparePeriod?.periodTo ?? null,
    facilities: rows,
    note: 'intensity normalized by area; cluster median is the visible cohort (weather proxy)',
    epistemic: 'measured',
  };
}

// ---------------------------------------------------------------------- twin

function twinOp(db, user, body, vis) {
  const facility = requireVisibleFacility(db, user, vis, requireNonEmptyString(body.facilityId, 'facilityId', 160), TWIN_CAPS);
  const periodFrom = body.periodFrom ? requireIsoDate(body.periodFrom, 'periodFrom') : null;
  const periodTo = body.periodTo ? requireIsoDate(body.periodTo, 'periodTo') : null;
  const mode = body.mode === undefined ? 'current' : requireNonEmptyString(body.mode, 'mode', 20);
  if (!['current', 'issued'].includes(mode)) throw validationError('mode', 'expected current|issued');

  let versionRow;
  if (mode === 'issued' && periodTo) {
    versionRow = db.prepare(`SELECT * FROM facility_versions WHERE facility_id=? AND state='published'
      AND effective_from<=? ORDER BY effective_from DESC, version DESC LIMIT 1`).get(facility.id, periodTo)
      ?? db.prepare(`SELECT * FROM facility_versions WHERE facility_id=? AND state='published' ORDER BY version DESC LIMIT 1`).get(facility.id);
  } else {
    versionRow = db.prepare('SELECT * FROM facility_versions WHERE facility_id=? AND version=?')
      .get(facility.id, facility.current_version);
  }

  const customValues = parseJson(versionRow?.custom_values_json, {});
  const withheld = new Set();
  const nodes = [];
  const link = (node) => { node.parentId = facility.id; nodes.push(node); };

  link({
    id: facility.id, kind: 'facility', label: versionRow?.name ?? facility.id,
    state: facility.status, version: facility.current_version,
    metrics: {
      region: facility.region, typeKey: facility.type_key, areaM2: toNumber(versionRow?.area_m2),
      climateBand: versionRow?.climate_band ?? null, timeZone: versionRow?.time_zone ?? null,
      floors: versionRow?.floors ?? null,
    },
    customValues,
    sourceRefs: [{ kind: 'facility_version', id: versionRow?.id ?? facility.id, version: facility.current_version, evidenceId: null }],
  });

  for (const meter of db.prepare('SELECT * FROM meters WHERE facility_id=? ORDER BY resource, register').all(facility.id)) {
    link({ id: meter.id, kind: 'meter', label: `${meter.resource}/${meter.register}`, state: meter.state,
      metrics: { resource: meter.resource, unit: meter.unit, boundary: meter.boundary, verificationDue: meter.verification_due },
      sourceRefs: [{ kind: 'meter', id: meter.id, version: meter.version, evidenceId: null }] });
  }
  for (const eq of db.prepare('SELECT * FROM equipment WHERE facility_id=? ORDER BY id').all(facility.id)) {
    link({ id: eq.id, kind: 'equipment', label: eq.type_version_id, state: 'active',
      metrics: { typeVersionId: eq.type_version_id },
      sourceRefs: [{ kind: 'equipment', id: eq.id, version: eq.version, evidenceId: null }] });
  }

  const accounts = accountsOf(db, facility.id);
  let accountsReadable = true;
  for (const account of accounts) {
    if (!vis.can('accounts.read', { region: facility.region, facilityId: facility.id, accountId: account.id })) {
      accountsReadable = false;
      break;
    }
  }
  if (accountsReadable) {
    for (const account of accounts) {
      link({ id: account.id, kind: 'account', label: account.supplier, state: account.state,
        metrics: { resource: account.resource, contract: account.contract },
        sourceRefs: [{ kind: 'account', id: account.id, version: account.version, evidenceId: null }] });
    }
  } else if (accounts.length) {
    withheld.add('accounts');
    nodes.push({ id: `${facility.id}:accounts`, kind: 'withheld', label: 'accounts', parentId: facility.id,
      state: 'restricted', metrics: { count: accounts.length }, sourceRefs: [] });
  }

  const vParams = [facility.id];
  let vSql = 'SELECT * FROM visitors WHERE facility_id=?';
  if (periodFrom) { vSql += ' AND period_from>=?'; vParams.push(periodFrom); }
  if (periodTo) { vSql += ' AND period_to<=?'; vParams.push(periodTo); }
  vSql += ' ORDER BY period_from';
  for (const v of db.prepare(vSql).all(...vParams)) {
    link({ id: v.id, kind: 'visitors', label: `${v.period_from}..${v.period_to}`, state: 'recorded',
      metrics: { count: v.count, reason: v.reason },
      sourceRefs: [{ kind: 'visitors', id: v.id, version: v.version, evidenceId: null }] });
  }

  // Latest measured fact per resource, including ingested provenance/weather.
  const factCols = hasContextTableActive ? `nf.*, ${FACT_CONTEXT_COLS}` : 'nf.*';
  const latestFacts = db.prepare(`SELECT ${factCols} FROM network_facts nf
    ${contextJoin()}
    WHERE nf.facility_id=? AND nf.applicable=1 AND nf.valid=1
    ORDER BY nf.resource, nf.period_from DESC`).all(facility.id);
  const seenResources = new Set();
  for (const fact of latestFacts) {
    if (seenResources.has(fact.resource)) continue;
    seenResources.add(fact.resource);
    const ctx = contextOf(fact);
    link({
      id: `${facility.id}|fact|${fact.resource}|${fact.period_from}`, kind: 'fact',
      label: `${fact.resource} ${fact.period_from}..${fact.period_to}`, state: 'measured',
      metrics: {
        resource: fact.resource, quantity: toNumber(fact.quantity), unit: fact.unit,
        visitors: fact.visitors, synthetic: !!fact.synthetic,
        source: ctx.source, hdd: ctx.hdd, weatherSource: ctx.weatherSource, timeZone: ctx.timeZone,
      },
      sourceRefs: [{ kind: 'network_fact', id: `${facility.id}|${fact.resource}|${fact.period_from}`, version: 1, evidenceId: null }],
    });
  }

  const workCap = ['workload.read', 'work.create', 'work.schedule', 'work.verify', 'work.complete', 'work.acknowledge', 'case.manage'];
  const canSeeWork = vis.canAny(workCap, { region: facility.region, facilityId: facility.id });
  if (canSeeWork) {
    for (const w of db.prepare('SELECT * FROM work WHERE facility_id=? ORDER BY due_at DESC LIMIT 20').all(facility.id)) {
      link({ id: w.id, kind: 'work', label: w.type_version_id, state: w.state,
        metrics: { teamId: w.team_id, assigneeId: w.assignee_id, scheduledAt: w.scheduled_at, dueAt: w.due_at, minutes: w.minutes, skill: w.skill },
        sourceRefs: [{ kind: 'work', id: w.id, version: w.version, evidenceId: null }] });
    }
  } else withheld.add('work');

  const caseCap = ['triage.read', 'case.manage', 'case.refer', 'explain.read'];
  const canSeeCases = vis.canAny(caseCap, { region: facility.region, facilityId: facility.id });
  if (canSeeCases) {
    for (const c of db.prepare('SELECT * FROM cases WHERE facility_id=? ORDER BY created_at DESC LIMIT 20').all(facility.id)) {
      if (!vis.canAny(caseCap,{region:facility.region,facilityId:facility.id,accountId:c.account_id,resource:c.resource})) continue;
      link({ id: c.id, kind: 'case', label: c.resource, state: c.status,
        metrics: { resource: c.resource, periodFrom: c.period_from, periodTo: c.period_to, payer: c.payer, deltaK: c.delta_k },
        sourceRefs: [{ kind: 'case', id: c.id, version: c.version, evidenceId: null }] });
    }
  } else withheld.add('cases');

  return {
    facilityId: facility.id,
    mode,
    version: { id: versionRow?.id ?? null, version: versionRow?.version ?? facility.current_version, state: versionRow?.state ?? null },
    nodes,
    withheld: [...withheld],
    note: 'node passport: facility, meters, equipment, accounts, visitors, measured facts, work, cases; financial detail requires accounts.read',
    epistemic: 'measured',
  };
}

// ------------------------------------------------------------- inverse risk (KF02)

function conservationSuspected(facility) {
  try {
    const custom = parseJson(facility.custom_values_json, {});
    return Object.entries(custom).some(([k,v]) => /conserv|mothball|closed|zakryt/i.test(k) && [true,'true','conserved','closed'].includes(v));
  } catch { return false; }
}

function recentWorks(db, facilityId, periodFrom, periodTo) {
  const from = new Date(new Date(periodFrom).getTime() - 45 * 86400000).toISOString();
  return db.prepare(`SELECT w.id, w.state, w.scheduled_at, w.type_version_id, cv.key AS type_key
    FROM work w LEFT JOIN config_versions cv ON cv.id=w.type_version_id
    WHERE w.facility_id=? AND w.scheduled_at>=? AND w.scheduled_at<=? AND w.state IN ${WORK_ACTIVE_STATES}
    ORDER BY w.scheduled_at`).all(facilityId, from, periodTo);
}

// Shared inverse-risk computation over a set of facilities+series. `facts` and
// `cluster` are precomputed over the caller-visible cohort by the caller.
function inverseRiskFindings(db, facilities, series, cluster, { staffedOnly = false } = {}) {
  const findings = [];
  const facilityById = new Map(facilities.map((f) => [f.id, f]));

  for (const s of series.values()) {
    const pts = s.points.filter((p) => p.intensity !== null && p.quantity !== null);
    if (pts.length < 2) continue;
    const cur = pts[pts.length - 1];
    const prev = pts[pts.length - 2];
    const cCur = cluster.get(`${s.resource}|${cur.periodFrom}`)?.median;
    const cPrev = cluster.get(`${s.resource}|${prev.periodFrom}`)?.median;
    if (!cCur || !cPrev || cPrev <= 0) continue;
    const clusterGrowth = cCur / cPrev - 1;
    const expectedQty = prev.quantity * (1 + clusterGrowth);
    if (!(expectedQty > 0)) continue;
    const dropRatio = cur.quantity / expectedQty;
    const dropPct = (1 - dropRatio) * 100;
    if (dropPct < 25) continue;

    const idxSeries = [...cluster.entries()]
      .filter(([k]) => k.startsWith(`${s.resource}|`))
      .map(([, v]) => v.median).filter((v) => v !== null);
    const idxMed = core.median(idxSeries);
    const coldSnap = idxMed !== null && cCur >= idxMed;

    const facility = facilityById.get(s.facilityId);
    const passport = db.prepare(`SELECT mode,version,needs_json,effective_at FROM field_passports
      WHERE facility_id=? AND effective_at<=? ORDER BY effective_at DESC LIMIT 1`).get(s.facilityId,cur.periodFrom+'T00:00:00.000Z');
    const conserved = passport ? passport.mode==='conserved' : Boolean(facility && conservationSuspected(facility));
    const requiredStandby = conserved && (passport ? parseJson(passport.needs_json,[]).includes(s.resource) : false);
    const works = recentWorks(db, s.facilityId, cur.periodFrom, cur.periodTo);
    const staffed = (cur.visitors ?? 0) > 0 || (prev.visitors ?? 0) > 0;
    if (staffedOnly && !staffed) continue;

    const meterFloor = Math.max(0.005 * expectedQty, 1e-9);
    let hypothesis = null;
    let severity = null;
    if (requiredStandby && cur.quantity <= meterFloor) {
      hypothesis='STANDBY_SERVICE_REVIEW';
      severity='high';
    } else if (cur.quantity <= meterFloor && staffed) {
      hypothesis = 'METER_STALL_HAZARD';
      severity = 'high';
    } else if (HEAT_LIKE.has(s.resource) && dropRatio < 0.55 && coldSnap && !conserved) {
      hypothesis = 'FREEZE_BURST_HAZARD';
      severity = dropRatio < 0.35 ? 'critical' : 'high';
    } else if (dropRatio < 0.7 && !conserved) {
      hypothesis = 'UNDERCONSUMPTION_REVIEW';
      severity = 'medium';
    }
    if (!hypothesis) continue;

    findings.push({
      facilityId: s.facilityId,
      facilityName: facility?.name ?? null,
      resource: s.resource,
      hypothesis,
      severity,
      periodFrom: cur.periodFrom,
      periodTo: cur.periodTo,
      evidence: {
        actualQuantity: cur.quantity,
        expectedQuantity: Math.round(expectedQty * 1000) / 1000,
        dropPct: Math.round(dropPct * 10) / 10,
        clusterGrowthPct: Math.round(clusterGrowth * 1000) / 10,
        clusterIntensity: cCur,
        coldSeasonProxy: coldSnap,
        visitors: cur.visitors ?? null,
        staffed,
        conservationSuspected: conserved,
        operatingMode: passport?.mode ?? null, operatingModeVersion: passport?.version ?? null, requiredStandby,
        recentWorks: works.map((w) => ({ id: w.id, state: w.state, typeKey: w.type_key, scheduledAt: w.scheduled_at })),
      },
      sanpinContext: hypothesis === 'FREEZE_BURST_HAZARD' && staffed
        ? { norm: 'SanPiN 1.2.3685-21', assessment: 'hypothesis', note: 'possible workplace temperature risk — HR review, not a diagnosis' }
        : null,
      suggestedAction: hypothesis === 'METER_STALL_HAZARD'
        ? 'instrument_inspection'
        : hypothesis === 'FREEZE_BURST_HAZARD'
          ? 'priority_dispatch'
          : 'status_verification',
      epistemic: 'inferred',
      confirmed: false,
      sourceRefs: [{ kind: 'network_fact', id: `${s.facilityId}|${s.resource}|${cur.periodFrom}`, version: 1, evidenceId: null }],
    });
  }
  const rank = { critical: 0, high: 1, medium: 2 };
  findings.sort((a, b) => (rank[a.severity] ?? 9) - (rank[b.severity] ?? 9) || b.evidence.dropPct - a.evidence.dropPct);
  return findings;
}

// Load visible-cohort facts+series+cluster once for region-wide ops.
// `caps` restricts which facilities may contribute (and be reported).
function cohortData(db, vis, region, resources, caps = READ_CAPS) {
  const facilities = regionFacilities(db, vis, region, caps);
  if (!facilities.length) return null;
  const visibleIds = new Set(facilities.map((f) => f.id));
  const areaOf = new Map(facilities.map((f) => [f.id, toNumber(f.area_m2)]));
  const facts = loadRegionFacts(db, region, resources, visibleIds);
  return { facilities, visibleIds, areaOf, facts, series: buildSeries(facts, (id) => areaOf.get(id)), cluster: clusterFromFacts(facts, areaOf) };
}

function riskOp(db, user, body, vis) {
  const region = requireNonEmptyString(body.region, 'region', 80);
  const resource = body.resource ? requireResource(db, body.resource) : null;
  const resources = resource ? [resource] : [...STANDARD_RESOURCES];
  const data = cohortData(db, vis, region, resources);
  if (!data) return { region, resource, findings: [], note: 'no visible active facilities' };
  const findings = inverseRiskFindings(db, data.facilities, data.series, data.cluster);
  return {
    region,
    resource,
    generatedAt: nowIso(),
    findings: findings.slice(0, clampLimit(body.limit, 1, 200) ?? 50),
    cohortSize: data.visibleIds.size,
    note: 'inverse risk: underconsumption vs visible-cohort weather proxy; hypotheses only, never confirmed incidents',
    epistemic: 'inferred',
  };
}

// --------------------------------------------------------------- security (AI03)

function securityOp(db, user, body, vis) {
  const region = requireNonEmptyString(body.region, 'region', 80);
  const resource = body.resource ? requireResource(db, body.resource) : 'electricity';
  if (!vis.canAny(['security.read'], { region })) {
    throw forbiddenError('missing grant: security.read');
  }
  const data = cohortData(db, vis, region, [resource], ['security.read']);
  if (!data) return { region, resource, findings: [], note: 'no visible active facilities' };
  const { series, cluster } = data;

  const findings = [];
  for (const s of series.values()) {
    const pts = s.points.filter((p) => p.quantity !== null && p.intensity !== null);
    if (!pts.length) continue;
    const cur = pts[pts.length - 1];
    if (cur.visitors !== 0 || cur.quantity <= 0) continue;
    const cIndex = cluster.get(`${resource}|${cur.periodFrom}`);
    const clusterMedian = cIndex?.median ?? null;
    const baseloadRatio = clusterMedian && clusterMedian > 0 ? cur.intensity / clusterMedian : null;
    const zeroPts = pts.filter((p) => p.visitors === 0 && p.quantity > 0);
    const intensities = zeroPts.map((p) => p.intensity);
    const meanI = core.mean(intensities);
    const sdI = intensities.length > 1 ? Math.sqrt(core.variance(intensities, 1) ?? 0) : null;
    const stable = meanI && sdI !== null ? sdI / meanI < 0.15 : false;
    const confidence = zeroPts.length >= 2 && stable ? 'moderate' : 'low';
    findings.push({
      facilityId: s.facilityId,
      resource,
      hypothesis: 'unexplained_baseload',
      confidence,
      periodFrom: cur.periodFrom,
      periodTo: cur.periodTo,
      evidence: {
        quantity: cur.quantity,
        intensity: cur.intensity,
        visitors: 0,
        zeroActivityPeriods: zeroPts.length,
        loadStabilityCv: sdI !== null && meanI ? Math.round((sdI / meanI) * 1000) / 1000 : null,
        baseloadRatioVsCluster: baseloadRatio !== null ? Math.round(baseloadRatio * 100) / 100 : null,
        clusterSize: cIndex?.size ?? null,
      },
      classification: 'hypothesis_only',
      requires: 'instrument_inspection',
      route: 'security_review',
      note: 'flat consumption during recorded closure is a hypothesis for inspection, never an accusation',
      epistemic: 'inferred',
      confirmed: false,
      sourceRefs: [{ kind: 'network_fact', id: `${s.facilityId}|${resource}|${cur.periodFrom}`, version: 1, evidenceId: null }],
    });
  }
  findings.sort((a, b) => (b.evidence.baseloadRatioVsCluster ?? 0) - (a.evidence.baseloadRatioVsCluster ?? 0));
  return {
    region,
    resource,
    generatedAt: nowIso(),
    findings: findings.slice(0, clampLimit(body.limit, 1, 200) ?? 50),
    cohortSize: data.visibleIds.size,
    note: 'security radar: unexplained baseload hypotheses only; monthly aggregates cannot resolve intraday profiles',
    epistemic: 'inferred',
  };
}

// ---------------------------------------------------------------------- hr (AI03)

function hrOp(db, user, body, vis) {
  const region = requireNonEmptyString(body.region, 'region', 80);
  if (!vis.canAny(['workload.read', 'hr.read'], { region })) {
    throw forbiddenError('missing grant: workload.read|hr.read');
  }
  const data = cohortData(db, vis, region, ['heat', 'gas'], ['workload.read', 'hr.read', 'branch.read']);
  const tempRisk = data
    ? inverseRiskFindings(db, data.facilities, data.series, data.cluster, { staffedOnly: true })
        .filter((f) => f.hypothesis === 'FREEZE_BURST_HAZARD')
        .map((f) => ({ facilityId: f.facilityId, resource: f.resource, hypothesis: f.hypothesis, severity: f.severity, periodFrom: f.periodFrom, sanpinContext: f.sanpinContext }))
    : [];
  const teams = db.prepare(`SELECT w.team_id, COUNT(*) AS open_count, SUM(w.minutes) AS open_minutes,
      SUM(CASE WHEN w.due_at < ? THEN 1 ELSE 0 END) AS overdue_count,
      SUM(CASE WHEN w.mandatory_reason IS NOT NULL THEN 1 ELSE 0 END) AS mandatory_count
    FROM work w JOIN facilities f ON f.id=w.facility_id
    WHERE f.region=? AND w.state IN ${WORK_ACTIVE_STATES}
    GROUP BY w.team_id ORDER BY open_count DESC`).all(nowIso(), region);
  return {
    region,
    generatedAt: nowIso(),
    temperatureRisk: { count: tempRisk.length, items: tempRisk.slice(0, 50) },
    workload: {
      teams: teams.map((t) => ({ teamId: t.team_id, openCount: t.open_count, openMinutes: t.open_minutes, overdueCount: t.overdue_count, mandatoryCount: t.mandatory_count })),
    },
    note: 'HR view: temperature-risk hypotheses (staffed facilities) and crew load; no commercial amounts',
    epistemic: 'inferred',
  };
}

// ------------------------------------------------------------------ ingest op

const INGEST_OBS_KEYS = ['facilityId', 'resource', 'periodFrom', 'periodTo', 'quantity', 'unit',
  'payableK', 'visitors', 'areaM2', 'applicable', 'valid', 'exclusionReasons', 'synthetic',
  'source', 'hdd', 'weatherSource', 'timeZone', 'activity'];

function facilitiesByIds(db, ids) {
  const map = new Map();
  for (let i = 0; i < ids.length; i += SQL_CHUNK) {
    const chunk = ids.slice(i, i + SQL_CHUNK);
    const placeholders = chunk.map(() => '?').join(',');
    for (const row of db.prepare(`SELECT * FROM facilities WHERE id IN (${placeholders})`).all(...chunk)) {
      map.set(row.id, row);
    }
  }
  return map;
}

function optionalDecimal(value, field, { allowNull = true, minExclusive = null } = {}) {
  if (value === null) {
    if (allowNull) return null;
    throw validationError(field, 'must not be null');
  }
  if (typeof value === 'number' && Number.isSafeInteger(value)) value = String(value);
  if (typeof value !== 'string') throw validationError(field, 'expected decimal string');
  const d = parseDecimal(value, field);
  if (d.num < 0n) throw validationError(field, 'must be non-negative');
  if (minExclusive !== null && d.num <= 0n) throw validationError(field, 'must be positive');
  return decimalToString(d);
}

function validTimeZone(tz) {
  try {
    new Intl.DateTimeFormat('en-US', { timeZone: tz });
    return true;
  } catch { return false; }
}

function validateObservation(db, region, obs, index) {
  const at = `observations[${index}]`;
  if (!obs || typeof obs !== 'object' || Array.isArray(obs)) throw malformedError(`${at} must be an object`);
  for (const key of Object.keys(obs)) {
    if (!INGEST_OBS_KEYS.includes(key)) throw malformedError(`${at}.${key} is not allowed`);
  }
  const facilityId = requireNonEmptyString(obs.facilityId, `${at}.facilityId`, 160);
  const resource = requireResource(db, requireNonEmptyString(obs.resource, `${at}.resource`, 80));
  const periodFrom = requireIsoDate(obs.periodFrom, `${at}.periodFrom`);
  const periodTo = requireIsoDate(obs.periodTo, `${at}.periodTo`);
  if (periodFrom >= periodTo) throw validationError(`${at}.periodTo`, 'must be after periodFrom');
  const unit = requireNonEmptyString(obs.unit, `${at}.unit`, 40);
  const source = requireNonEmptyString(obs.source, `${at}.source`, 120);

  const out = {
    facilityId, resource, periodFrom, periodTo, unit, source,
    has: {},
    fact: {},
    context: {},
  };
  const setFact = (key, column, value) => { out.has[key] = true; out.fact[column] = value; };
  const setCtx = (key, value) => { out.has[key] = true; out.context[key] = value; };

  if (Object.hasOwn(obs, 'quantity')) {
    setFact('quantity', 'quantity', obs.quantity === null ? null : optionalDecimal(obs.quantity, `${at}.quantity`));
  }
  if (Object.hasOwn(obs, 'payableK')) {
    setFact('payableK', 'payable_k', obs.payableK === null ? null : requireInteger(obs.payableK, `${at}.payableK`, { min: 0 }));
  }
  if (Object.hasOwn(obs, 'visitors')) {
    setFact('visitors', 'visitors', obs.visitors === null ? null : requireInteger(obs.visitors, `${at}.visitors`, { min: 0 }));
  }
  if (Object.hasOwn(obs, 'areaM2')) {
    setFact('areaM2', 'area_m2', obs.areaM2 === null ? null : optionalDecimal(obs.areaM2, `${at}.areaM2`, { minExclusive: 0 }));
  }
  if (Object.hasOwn(obs, 'applicable')) setFact('applicable', 'applicable', requireBoolean(obs.applicable, `${at}.applicable`) ? 1 : 0);
  if (Object.hasOwn(obs, 'valid')) setFact('valid', 'valid', requireBoolean(obs.valid, `${at}.valid`) ? 1 : 0);
  if (Object.hasOwn(obs, 'synthetic')) setFact('synthetic', 'synthetic', requireBoolean(obs.synthetic, `${at}.synthetic`) ? 1 : 0);
  if (Object.hasOwn(obs, 'exclusionReasons')) {
    const list = obs.exclusionReasons;
    if (!Array.isArray(list) || list.length > 20 || list.some((r) => typeof r !== 'string' || r.length > 120)) {
      throw validationError(`${at}.exclusionReasons`, 'expected array of <=20 strings (<=120 chars)');
    }
    setFact('exclusionReasons', 'exclusion_reasons_json', JSON.stringify(list));
  }
  if (Object.hasOwn(obs, 'hdd')) {
    if (obs.hdd === null) {
      setCtx('hdd', null);
    } else {
      const n = typeof obs.hdd === 'number' ? obs.hdd : Number(optionalDecimal(obs.hdd, `${at}.hdd`));
      if (!Number.isFinite(n) || n < 0) throw validationError(`${at}.hdd`, 'expected non-negative number');
      setCtx('hdd', n);
    }
  }
  if (Object.hasOwn(obs, 'weatherSource')) {
    setCtx('weatherSource', obs.weatherSource === null ? null : requireNonEmptyString(obs.weatherSource, `${at}.weatherSource`, 120));
  }
  if (out.context.hdd !== undefined && out.context.hdd !== null && !out.context.weatherSource) {
    throw validationError(`${at}.weatherSource`, 'required when hdd is provided');
  }
  if (Object.hasOwn(obs, 'timeZone')) {
    if (obs.timeZone !== null) {
      const tz = requireNonEmptyString(obs.timeZone, `${at}.timeZone`, 64);
      if (!validTimeZone(tz)) throw validationError(`${at}.timeZone`, 'unknown IANA time zone');
      setCtx('timeZone', tz);
    } else setCtx('timeZone', null);
  }
  if (Object.hasOwn(obs, 'activity')) {
    if (obs.activity === null) {
      setCtx('activity', null);
    } else {
      if (typeof obs.activity !== 'object' || Array.isArray(obs.activity)) {
        throw validationError(`${at}.activity`, 'expected object');
      }
      const json = JSON.stringify(obs.activity);
      if (json.length > INGEST_MAX_ACTIVITY_BYTES) throw validationError(`${at}.activity`, 'activity payload too large');
      setCtx('activity', json);
    }
  }
  return out;
}

function validateIngest(db, user, body) {
  const region = requireNonEmptyString(body.region, 'region', 80);
  const observations = body.observations;
  if (!Array.isArray(observations) || !observations.length || observations.length > INGEST_MAX_OBSERVATIONS) {
    throw validationError('observations', `expected 1..${INGEST_MAX_OBSERVATIONS} observations`);
  }
  const prepared = observations.map((obs, i) => validateObservation(db, region, obs, i));
  const ids = [...new Set(prepared.map((o) => o.facilityId))];
  const facilities = facilitiesByIds(db, ids);
  for (const o of prepared) {
    const facility = facilities.get(o.facilityId);
    if (!facility) throw notFoundError(`unknown or out-of-scope facility: ${o.facilityId}`);
    if (facility.status !== 'active') throw validationError('facilityId', `${o.facilityId} is not active`);
    if (facility.region !== region) {
      throw validationError('region', `${o.facilityId} belongs to ${facility.region}, not ${region}`);
    }
    o.facility = facility;
  }
  return { region, prepared, facilities };
}

// Column map for the fact upsert; order is fixed for the INSERT column list.
const FACT_UPSERT_COLUMNS = [
  ['quantity', 'quantity'], ['payableK', 'payable_k'], ['visitors', 'visitors'], ['areaM2', 'area_m2'],
  ['applicable', 'applicable'], ['valid', 'valid'], ['exclusionReasons', 'exclusion_reasons_json'],
  ['synthetic', 'synthetic'],
];

function upsertFact(db, obs) {
  // Always insert all columns; omitted optionals get schema defaults on insert
  // and are simply not SET on conflict (partial-update upsert semantics).
  // unit is required on every observation, so it always participates in SET.
  const provided = FACT_UPSERT_COLUMNS.filter(([k]) => obs.has[k]);
  const insertCols = ['facility_id', 'period_from', 'period_to', 'resource', 'unit',
    'quantity', 'payable_k', 'visitors', 'area_m2', 'applicable', 'valid',
    'exclusion_reasons_json', 'synthetic'];
  const insertVals = [
    obs.facilityId, obs.periodFrom, obs.periodTo, obs.resource, obs.unit,
    obs.has.quantity ? obs.fact.quantity : null,
    obs.has.payableK ? obs.fact.payable_k : null,
    obs.has.visitors ? obs.fact.visitors : null,
    obs.has.areaM2 ? obs.fact.area_m2 : null,
    obs.has.applicable ? obs.fact.applicable : 1,
    obs.has.valid ? obs.fact.valid : 1,
    obs.has.exclusionReasons ? obs.fact.exclusion_reasons_json : '[]',
    obs.has.synthetic ? obs.fact.synthetic : 0,
  ];
  const setClause = ['unit=excluded.unit', ...provided.map(([, c]) => `${c}=excluded.${c}`)].join(', ');
  const sql = `INSERT INTO network_facts(${insertCols.join(',')}) VALUES(${insertCols.map(() => '?').join(',')})
    ON CONFLICT(facility_id,period_from,period_to,resource) DO UPDATE SET ${setClause}`;
  db.prepare(sql).run(...insertVals);
}

function upsertContext(db, obs, userId, at, seq) {
  const ctxProvided = ['source', 'hdd', 'weatherSource', 'timeZone', 'activity']
    .filter((k) => obs.has[k] || k === 'source');
  const colMap = { source: 'source', hdd: 'hdd', weatherSource: 'weather_source', timeZone: 'time_zone', activity: 'activity_json' };
  const insertCols = ['facility_id', 'period_from', 'period_to', 'resource',
    'source', 'hdd', 'weather_source', 'time_zone', 'activity_json', 'ingested_by', 'ingested_at', 'seq'];
  const insertVals = [
    obs.facilityId, obs.periodFrom, obs.periodTo, obs.resource,
    obs.source,
    obs.has.hdd ? obs.context.hdd : null,
    obs.has.weatherSource ? obs.context.weatherSource : null,
    obs.has.timeZone ? obs.context.timeZone : null,
    obs.has.activity ? obs.context.activity : null,
    userId, at, seq,
  ];
  const setClause = ctxProvided.map((k) => `${colMap[k]}=excluded.${colMap[k]}`).join(', ');
  const sql = `INSERT INTO intelligence_fact_context(${insertCols.join(',')}) VALUES(${insertCols.map(() => '?').join(',')})
    ON CONFLICT(facility_id,period_from,period_to,resource) DO UPDATE SET ${setClause}, ingested_by=excluded.ingested_by, ingested_at=excluded.ingested_at, seq=excluded.seq`;
  db.prepare(sql).run(...insertVals);
}

async function ingestOp({ db, user, body, command }) {
  const allowed = ['region', 'observations'];
  requireMutationEnvelope(body, allowed);
  validateIngest(db, user, body);
  return command(allowed, (liveUser) => {
    const v = validateIngest(db, liveUser, body);
    // Precompute the caller's grants once, then check every facility in JS —
    // a 500-observation batch must not cost 500 grant queries.
    const grants = activeGrants(db, liveUser.id);
    for (const facility of v.facilities.values()) {
      const ok = grants.some((g) => g.capability === 'import.write' &&
        scopeMatches(g.scope, { region: facility.region, facilityId: facility.id }));
      if (!ok) throw forbiddenError(`missing grant: import.write for ${facility.id}`);
    }
  }, (ctx) => {
    const v = validateIngest(db, user, body);
    ensureContextTable(db);
    const batchId = randomId('ing');
    let factsUpserted = 0;
    let hddCount = 0;
    let syntheticCount = 0;
    for (const obs of v.prepared) {
      upsertFact(db, obs);
      upsertContext(db, obs, user.id, ctx.at, ctx.seq);
      factsUpserted += 1;
      if (obs.context.hdd !== null && obs.context.hdd !== undefined) hddCount += 1;
      if (obs.fact.synthetic) syntheticCount += 1;
    }
    ctx.emit({
      type: 'intelligence.facts.ingested',
      entityId: batchId,
      entityVersion: 1,
      actorId: user.id,
      grant: 'import.write',
      scope: { region: v.region },
      payload: {
        observations: v.prepared.length,
        facilities: v.facilities.size,
        resources: [...new Set(v.prepared.map((o) => o.resource))],
        hddCount,
        syntheticCount,
      },
    });
    return {
      entityId: batchId,
      version: 1,
      result: {
        batchId,
        region: v.region,
        observations: v.prepared.length,
        facilities: v.facilities.size,
        factsUpserted,
        contextRows: v.prepared.length,
        hddCount,
        syntheticCount,
      },
    };
  });
}

// --------------------------------------------------------------- investigate

const INVESTIGATE_ALLOWED = ['facilityId', 'resource', 'periodFrom', 'periodTo', 'hypothesis', 'title',
  'note', 'ownerId', 'dueAt', 'accountId', 'work'];

function validateInvestigate(db, user, body) {
  const facilityId = requireNonEmptyString(body.facilityId, 'facilityId', 160);
  const facility = requireFacilityScope(db, user, facilityId);
  const resource = requireResource(db, requireNonEmptyString(body.resource, 'resource', 80));
  const periodFrom = requireIsoDate(body.periodFrom, 'periodFrom');
  const periodTo = requireIsoDate(body.periodTo, 'periodTo');
  if (periodFrom >= periodTo) throw validationError('periodTo', 'must be after periodFrom');
  const hypothesis = body.hypothesis === undefined ? null : requireNonEmptyString(body.hypothesis, 'hypothesis', 500);
  if (!hypothesis) throw validationError('hypothesis', 'required');
  let account = null;
  if (body.accountId !== undefined) {
    account = db.prepare('SELECT * FROM accounts WHERE id=?').get(requireNonEmptyString(body.accountId, 'accountId', 160));
    if (!account) throw notFoundError('unknown account');
    if (account.facility_id !== facilityId) throw validationError('accountId', 'account belongs to another facility');
    if (account.resource !== resource) throw validationError('accountId', 'account resource mismatch');
  }
  const ownerId = body.ownerId ?? user.id;
  const owner = db.prepare('SELECT * FROM users WHERE id=?').get(ownerId);
  if (!owner || owner.region !== facility.region || !hasCapability(db, owner.id, 'case.manage',
    { region: facility.region, facilityId: facility.id, accountId: account?.id, resource })) {
    throw forbiddenError('owner lacks case authority for this scope');
  }
  if (body.dueAt !== undefined) requireIsoInstant(body.dueAt, 'dueAt');
  let work = null;
  if (body.work !== undefined) {
    if (!body.work || typeof body.work !== 'object' || Array.isArray(body.work)) throw malformedError('work must be an object');
    const allowedWork = ['typeVersionId', 'teamId', 'assigneeId', 'scheduledAt', 'dueAt', 'minutes', 'skill',
      'mandatoryReason', 'customValues', 'equipmentId'];
    for (const key of Object.keys(body.work)) {
      if (!allowedWork.includes(key)) throw malformedError(`work.${key} is not allowed`);
    }
    work = body.work;
  }
  return { facility, resource, periodFrom, periodTo, hypothesis, account, ownerId, work };
}

async function investigateOp({ db, user, body, command }) {
  const allowed = INVESTIGATE_ALLOWED;
  requireMutationEnvelope(body, allowed);
  validateInvestigate(db, user, body);
  return command(allowed, (liveUser) => {
    const v = validateInvestigate(db, liveUser, body);
    requireCapability(db, liveUser, 'case.manage',
      { region: v.facility.region, facilityId: v.facility.id, accountId: v.account?.id, resource: v.resource });
    if (v.work) {
      requireCapability(db, liveUser, 'work.create', { region: v.facility.region, facilityId: v.facility.id });
    }
  }, (ctx) => {
    const v = validateInvestigate(db, user, body);
    const caseId = randomId('case');
    const candidates = [{
      key: 'intelligence',
      label: v.hypothesis,
      status: 'hypothesis',
      sourceRefs: [
        { kind: 'facility', id: v.facility.id, version: v.facility.current_version, evidenceId: null },
      ],
    }];
    const buckets = ['physical', 'price', 'reading_error', 'other_payer', 'unresolved']
      .map((key) => ({ key, amountK: key === 'unresolved' ? null : 0, lines: [] }));
    db.prepare(`INSERT INTO cases(id,version,facility_id,account_id,invoice_id,compare_invoice_id,resource,period_from,period_to,status,disposition,payer,delta_k,buckets_json,candidates_json,owner_id,due_at,created_at,updated_at,seq)
      VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`)
      .run(caseId, 1, v.facility.id, v.account?.id ?? null, null, null, v.resource, v.periodFrom, v.periodTo,
        'triage', null, 'unknown', null, JSON.stringify(buckets), JSON.stringify(candidates),
        v.ownerId, body.dueAt ?? null, ctx.at, ctx.at, ctx.seq);
    snapshotCase(db, caseId, ctx.at, ctx.seq);
    ctx.emit({ type: 'case.transitioned', entityId: caseId, entityVersion: 1, actorId: user.id,
      grant: 'case.manage', scope: { facilityId: v.facility.id, accountId: v.account?.id ?? null },
      payload: { from: null, to: 'triage', hypothesis: v.hypothesis, origin: 'intelligence' } });

    let workId = null;
    if (v.work) {
      const zone = db.prepare('SELECT time_zone FROM facility_versions WHERE facility_id=? AND version=?')
        .get(v.facility.id, v.facility.current_version)?.time_zone;
      requireEffectiveType(db, v.work.typeVersionId, 'work', civilDate(v.work.scheduledAt, zone));
      const custom = validateCustomValues(db, v.work.typeVersionId, v.work.customValues || {});
      validateWorkBooking(db, v.work);
      workId = randomId('work');
      db.prepare(`INSERT INTO work(id,version,facility_id,type_version_id,equipment_id,case_id,team_id,assignee_id,scheduled_at,due_at,minutes,skill,mandatory_reason,custom_values_json,state,created_at,seq)
        VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`)
        .run(workId, 1, v.facility.id, v.work.typeVersionId, v.work.equipmentId || null, caseId,
          v.work.teamId, v.work.assigneeId || null, v.work.scheduledAt, v.work.dueAt, v.work.minutes,
          v.work.skill, v.work.mandatoryReason || null, JSON.stringify(custom), 'planned', ctx.at, ctx.seq);
      ctx.emit({ type: 'work.transitioned', entityId: workId, entityVersion: 1, actorId: user.id,
        grant: 'work.create', scope: { facilityId: v.facility.id },
        payload: { from: null, to: 'planned', caseId, origin: 'intelligence' } });
    }

    return { entityId: caseId, version: 1, result: { caseId, status: 'triage', workId } };
  });
}

// ------------------------------------------------------------------ run export

export async function run({ db, user, operation, body = {}, command, refresh, signal }) {
  if (!db || !user) throw new Error('intelligence stream requires db and user');
  if (signal?.aborted) throw conflictError('signal', 'operation aborted');
  void refresh;
  hasContextTableActive = hasContextTable(db);
  const vis = visibility(db, user);
  switch (operation) {
    case 'scan': return scanOp({ db, user, body });
    case 'baseline': return readTx(db, () => baselineOp(db, user, body, vis));
    case 'compare': return readTx(db, () => compareOp(db, user, body, vis));
    case 'twin': return readTx(db, () => twinOp(db, user, body, vis));
    case 'risk': return readTx(db, () => riskOp(db, user, body, vis));
    case 'security': return readTx(db, () => securityOp(db, user, body, vis));
    case 'hr': return readTx(db, () => hrOp(db, user, body, vis));
    case 'ingest': return ingestOp({ db, user, body, command });
    case 'investigate': return investigateOp({ db, user, body, command });
    default: throw notFoundError(`unknown intelligence operation: ${operation}`);
  }
}

export const INTELLIGENCE_CAPABILITIES = ['network.read', 'explain.read', 'triage.read', 'branch.read',
  'security.read', 'workload.read', 'hr.read', 'accounts.read', 'case.manage', 'work.create', 'import.write'];
export const INTELLIGENCE_OPERATIONS = ['scan', 'baseline', 'compare', 'twin', 'risk', 'security', 'hr', 'ingest', 'investigate'];
