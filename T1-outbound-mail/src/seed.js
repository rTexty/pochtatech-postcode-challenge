import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { canonicalize, digestCanonical, iso, millis, normalizeIdentifier, sha256Bytes, uuidLike } from './canonical.js';
import { all, one, run } from './db.js';
import { matchPlanRows, parseIndexExpression } from './routing.js';

export const DEMO_CLOCK = '2026-11-27T10:00:00.000Z';
export const DEMO_CUTOFF = '2026-11-27T18:00:00.000Z';
export const OFFICE = '114000';

const ORIGIN_TYPES = new Map([
  ['Приём', 'accepted'],
  ['Досылка почты', 'redirected'],
  ['Возврат', 'returned'],
]);

export function passwordDigest(password) {
  return crypto.createHash('sha256').update(`smena-demo:${password}`, 'utf8').digest('hex');
}

export function ensureRuntimeFiles(root) {
  const dataDir = path.join(root, 'data');
  const assetsDir = path.join(root, 'public', 'assets');
  fs.mkdirSync(dataDir, { recursive: true });
  fs.mkdirSync(assetsDir, { recursive: true });
  const referenceSeed = path.resolve(root, '..', 'reference', 'surrogate.json');
  const bundledSeed = path.join(dataDir, 'surrogate.json');
  if (!fs.existsSync(bundledSeed) && fs.existsSync(referenceSeed)) fs.copyFileSync(referenceSeed, bundledSeed);
  const referenceFont = path.resolve(root, '..', 'reference', 'assets', 'GolosText.ttf');
  const referenceLicense = path.resolve(root, '..', 'reference', 'assets', 'Golos-OFL.txt');
  if (fs.existsSync(referenceFont) && !fs.existsSync(path.join(assetsDir, 'GolosText.ttf'))) {
    fs.copyFileSync(referenceFont, path.join(assetsDir, 'GolosText.ttf'));
  }
  if (fs.existsSync(referenceLicense) && !fs.existsSync(path.join(assetsDir, 'Golos-OFL.txt'))) {
    fs.copyFileSync(referenceLicense, path.join(assetsDir, 'Golos-OFL.txt'));
  }
}

export function seedPathFor(root, datasetKey = 'surrogate') {
  if (datasetKey === 'sample') return path.join(root, 'data', 'sample-surrogate.json');
  if (datasetKey === 'organizer') return path.join(root, 'data', 'organizer.json');
  return path.join(root, 'data', 'surrogate.json');
}

export function datasetLabelFor(key) {
  if (key === 'organizer') return 'Набор организатора';
  return 'Учебный набор';
}

export function loadSeedFile(filePath) {
  if (!fs.existsSync(filePath)) {
    throw new Error(`Seed file is missing: ${filePath}. Select the bundled surrogate or install the authorized organizer extract at product/data/organizer.json.`);
  }
  const bytes = fs.readFileSync(filePath);
  let seed;
  try {
    seed = JSON.parse(bytes.toString('utf8'));
  } catch (error) {
    throw new Error(`Seed file is not valid JSON: ${filePath}: ${error.message}`);
  }
  const digest = sha256Bytes(bytes);
  validateSeed(seed);
  return { seed, digest, path: filePath };
}

export function validateSeed(seed) {
  if (!seed || typeof seed !== 'object') throw new Error('Seed must be a JSON object');
  if (typeof seed.version !== 'string' || !seed.version) throw new Error('Seed version is required');
  const shipmentColumns = seed.columns?.shipments;
  const planColumns = seed.columns?.plan;
  const expectedShipments = ['barcode', 'kind', 'weightGrams', 'shortName', 'category', 'method', 'origin'];
  const expectedPlan = ['office', 'class', 'kind', 'category', 'grade', 'method', 'countries', 'rangeRef', 'containerDirection', 'waybillDirection'];
  if (JSON.stringify(shipmentColumns) !== JSON.stringify(expectedShipments)) throw new Error('Shipment columns do not match SEED-SCHEMA');
  if (JSON.stringify(planColumns) !== JSON.stringify(expectedPlan)) throw new Error('Plan columns do not match SEED-SCHEMA');
  if (!Array.isArray(seed.indexExpressions) || !seed.indexExpressions.length) throw new Error('indexExpressions must be a nonempty array');
  const expressions = seed.indexExpressions.map(parseIndexExpression);
  if (!Array.isArray(seed.shipments)) throw new Error('shipments must be an array');
  const identifiers = new Set();
  seed.shipments.forEach((row, index) => {
    if (!Array.isArray(row) || row.length !== 7) throw new Error(`shipment row ${index + 1} must have exactly 7 fields`);
    const barcode = normalizeIdentifier(row[0]);
    if (!barcode) throw new Error(`shipment row ${index + 1} has an empty barcode`);
    if (identifiers.has(barcode)) throw new Error(`duplicate normalized barcode ${barcode}`);
    identifiers.add(barcode);
    if (!/^\d+$/.test(String(row[2]))) throw new Error(`shipment ${barcode} weightGrams must be a safe integer gram string`);
    const weight = Number(row[2]);
    if (!Number.isSafeInteger(weight) || weight < 0) throw new Error(`shipment ${barcode} weightGrams is outside the safe nonnegative integer range`);
  });
  if (!Array.isArray(seed.plan)) throw new Error('plan must be an array');
  seed.plan.forEach((row, index) => {
    if (!Array.isArray(row) || row.length !== 10) throw new Error(`plan row ${index + 1} must have exactly 10 fields`);
    const rangeRef = row[7];
    if (!Number.isSafeInteger(rangeRef) || rangeRef < 0 || rangeRef >= expressions.length) {
      throw new Error(`plan row ${index + 1} rangeRef is not a nonnegative in-bounds integer`);
    }
  });
  if (!Array.isArray(seed.demo) || seed.demo.length !== 18) throw new Error('demo must contain exactly 18 positions');
  seed.demo.forEach((entry, index) => {
    const barcode = demoBarcode(entry);
    demoOverlay(entry);
    if (!barcode) throw new Error(`demo position ${index + 1} has no barcode`);
    if (!identifiers.has(barcode)) throw new Error(`demo barcode ${barcode} does not join exactly to a shipment`);
  });
}

export function demoBarcode(entry) {
  if (typeof entry === 'string') return normalizeIdentifier(entry);
  if (Array.isArray(entry)) return normalizeIdentifier(entry[0]);
  return normalizeIdentifier(entry?.barcode ?? entry?.id ?? entry?.identifier);
}

export function demoOverlay(entry) {
  if (!entry || typeof entry !== 'object' || Array.isArray(entry)) {
    return { indexValue: null, indexStatus: 'current', active: true, expiryAt: null, dimensionsMm: null, raw: entry };
  }
  const fixture = entry.fixtureIndex ?? entry.destinationIndex ?? entry.index ?? entry.fixture?.destinationIndex ?? null;
  let indexValue = null;
  let indexStatus = ({missing_index: 'missing', stale_authority: 'stale'})[entry.scenario] || 'current';
  let staleUntil = null;
  if (fixture && typeof fixture === 'object') {
    indexValue = fixture.value ?? fixture.point ?? fixture.index ?? fixture.destinationIndex ?? null;
    indexStatus = fixture.status ?? fixture.state ?? indexStatus;
    staleUntil = fixture.staleUntil ?? fixture.validUntil ?? null;
  } else if (fixture !== null && fixture !== undefined) {
    indexValue = fixture;
  }
  const eligibility = entry.eligibility && typeof entry.eligibility === 'object' ? entry.eligibility : {};
  if (eligibility.indexStatus && !fixture?.status) indexStatus = eligibility.indexStatus;
  if (eligibility.missingIndex === true) indexStatus = 'missing';
  if (eligibility.staleIndex === true) indexStatus = 'stale';
  const country = entry.fixture?.country ?? entry.fixtureCountry ?? entry.country ?? null;
  if (country !== null && !/^\d{3}$/.test(String(country).trim())) {
    throw new Error('Fixture country must be a three-digit country code');
  }
  const dimensions = entry.dimensionsMm ?? entry.dimensions ?? entry.fixtureDimensions ?? null;
  return {
    indexValue: indexValue === null || indexValue === undefined ? null : String(indexValue).trim(),
    indexStatus: String(indexStatus ?? 'current'),
    staleUntil,
    active: eligibility.active !== false && entry.active !== false,
    expiryAt: eligibility.expiryAt ?? entry.expiryAt ?? null,
    expiryUnknown: eligibility.expiryUnknown === true || entry.expiryUnknown === true,
    dimensionsMm: dimensions,
    country: country === null ? null : String(country).trim(),
    raw: entry,
  };
}

export function normalizePlanRows(seed) {
  const intervals = seed.indexExpressions.map(parseIndexExpression);
  return seed.plan.map((row, index) => {
    const rangeRef = row[7];
    return {
      rowId: `R${index + 1}`,
      office: String(row[0]).trim(),
      class: String(row[1] ?? '').trim(),
      kind: String(row[2] ?? '').trim(),
      category: String(row[3] ?? '').trim(),
      grade: String(row[4] ?? '').trim(),
      method: String(row[5] ?? '').trim(),
      countries: String(row[6] ?? '').split(',').map((part) => part.trim()).filter(Boolean),
      ranges: intervals[rangeRef],
      rangeRef,
      containerDir: String(row[8]).trim(),
      waybillDir: String(row[9]).trim(),
      raw: row.map((value) => value === null || value === undefined ? null : String(value)),
    };
  });
}

function insertEvent(db, stream, type, payload, at, batchId = null, policyId = 'demo-v1') {
  const seqRow = one(db, 'SELECT COALESCE(MAX(seq),0)+1 AS seq FROM event WHERE streamId=?', stream.streamId);
  const prev = one(db, 'SELECT hash FROM event WHERE streamId=? ORDER BY seq DESC LIMIT 1', stream.streamId);
  const envelope = {
    schema: 1,
    streamId: stream.streamId,
    seq: seqRow.seq,
    at,
    actorId: 'system',
    role: 'system',
    commandId: `seed-${stream.streamId}`,
    type,
    batchId,
    policyId,
    fixture: 1,
    payload,
    prevHash: prev?.hash ?? '0'.repeat(64),
  };
  const hashInput = canonicalize(envelope);
  const hash = crypto.createHash('sha256').update(hashInput, 'utf8').digest('hex');
  run(db, `INSERT INTO event(streamId,seq,at,actorId,role,commandId,type,batchId,policyId,fixture,payloadJson,prevHash,hash)
    VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?)`,
    stream.streamId, seqRow.seq, at, 'system', 'system', envelope.commandId, type, batchId, policyId, 1,
    JSON.stringify(payload), envelope.prevHash, hash);
  return { seq: seqRow.seq, hash };
}

function insertFact(db, streamId, legId, field, value, options) {
  const factId = options.factId ?? `${legId}:F:${field}:${options.revision ?? 1}`;
  run(db, `INSERT INTO fact(factId,streamId,legId,field,value,source,recordId,revision,effectiveFrom,effectiveTo,receivedAt,verification,actorId,basis,supersedesFactIds,fixture,createdAt)
    VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
    factId, streamId, legId, field, value === null || value === undefined ? null : String(value), options.source,
    options.recordId ?? null, options.revision ?? 1, options.effectiveFrom ?? null, options.effectiveTo ?? null,
    options.receivedAt ?? null, options.verification ?? 'verified', options.actorId ?? null, options.basis ?? null,
    JSON.stringify(options.supersedesFactIds ?? []), options.fixture ? 1 : 0, options.createdAt);
  return factId;
}

function baseFactsFor(db, streamId, legId, shipment, overlay, now, sourceRecordId, workbook = false) {
  const common = { recordId: sourceRecordId, revision: 1, effectiveFrom: 0, effectiveTo: null, receivedAt: 0, verification: 'verified', fixture: true, createdAt: now };
  insertFact(db, streamId, legId, 'identifier', shipment.barcode, { ...common, fixture: !workbook, source: 'registration' });
  insertFact(db, streamId, legId, 'office', OFFICE, { ...common, source: 'registration' });
  insertFact(db, streamId, legId, 'kind', shipment.kind, { ...common, fixture: !workbook, source: 'registration' });
  insertFact(db, streamId, legId, 'category', shipment.category, { ...common, fixture: !workbook, source: 'registration' });
  insertFact(db, streamId, legId, 'method', shipment.method, { ...common, fixture: !workbook, source: 'registration' });
  insertFact(db, streamId, legId, 'class', 'Внутренняя', { ...common, source: 'registration' });
  insertFact(db, streamId, legId, 'grade', 'Без разряда', { ...common, source: 'registration' });
  insertFact(db, streamId, legId, 'country', overlay.country ?? '643', { ...common, source: 'registration' });
  insertFact(db, streamId, legId, 'weightG', shipment.weightG, { ...common, fixture: !workbook, source: 'measurement' });
  const dims = overlay.dimensionsMm ?? { l: 200, w: 150, h: 80 };
  insertFact(db, streamId, legId, 'dimensionsMm', JSON.stringify(dims), { ...common, source: 'measurement' });
  insertFact(db, streamId, legId, 'active', overlay.active ? 'true' : 'false', { ...common, source: 'incoming' });
  if (shipment.type === 'accepted') {
    if (overlay.expiryUnknown) {
      insertFact(db, streamId, legId, 'expiryAt', null, { ...common, source: 'registration', verification: 'absent' });
    } else {
      insertFact(db, streamId, legId, 'expiryAt', overlay.expiryAt ?? '2026-11-27T09:00:00.000Z', { ...common, source: 'registration' });
    }
  }
  if (overlay.indexValue) {
    const missing = String(overlay.indexStatus).toLowerCase() === 'missing';
    const stale = String(overlay.indexStatus).toLowerCase() === 'stale';
    const effectiveTo = stale ? millis(overlay.staleUntil ?? '2026-11-27T09:30:00.000Z') : null;
    insertFact(db, streamId, legId, 'destinationIndex', overlay.indexValue, {
      ...common,
      source: 'incoming',
      verification: missing ? 'absent' : 'verified',
      effectiveTo,
      basis: missing ? 'fixture: destination evidence is initially unavailable' : stale ? 'fixture: stale incoming revision' : 'fixture: fictional destination overlay',
    });
  } else {
    insertFact(db, streamId, legId, 'destinationIndex', null, { ...common, source: 'incoming', verification: 'absent' });
  }
}

function shipmentObject(row, index) {
  return {
    rowIndex: index,
    barcode: normalizeIdentifier(row[0]),
    kind: String(row[1]).trim(),
    weightG: Number(row[2]),
    shortName: String(row[3]).trim(),
    category: String(row[4]).trim(),
    method: String(row[5]).trim(),
    origin: String(row[6]).trim(),
    type: ORIGIN_TYPES.get(String(row[6]).trim()) ?? null,
  };
}

function computeBinRoutes(seed, rows) {
  const planRows = normalizePlanRows(seed);
  const output = [];
  const seen = new Set();
  for (const demoEntry of seed.demo) {
    const barcode = demoBarcode(demoEntry);
    const shipment = rows.find((row) => row.barcode === barcode);
    const overlay = demoOverlay(demoEntry);
    if (!shipment || !overlay.indexValue) continue;
    const facts = {
      office: OFFICE,
      kind: shipment.kind,
      category: shipment.category,
      method: shipment.method,
      class: 'Внутренняя',
      grade: 'Без разряда',
      country: overlay.country ?? '643',
      destinationIndex: overlay.indexValue,
    };
    const matched = matchPlanRows(planRows.map((row) => ({ ...row })), facts);
    for (const pair of matched.pairs) {
      const key = `${pair.containerDir}\u0000${pair.waybillDir}`;
      if (!seen.has(key)) {
        seen.add(key);
        output.push(pair);
      }
    }
  }
  return output;
}

export function ensureActors(db) {
  const actors = [
    ['actor-operator', 'operator', 'operator-demo', 'Оператор Демо', 'O'],
    ['actor-supervisor', 'supervisor', 'supervisor-demo', 'Супервизор Демо', 'S'],
    ['actor-courier', 'courier', 'courier-demo', 'Курьер Демо', 'C'],
  ];
  const now = 0;
  for (const [actorId, username, password, displayName, role] of actors) {
    run(db, `INSERT INTO actor(actorId,username,passwordHash,displayName,role,office) VALUES(?,?,?,?,?,?)
      ON CONFLICT(actorId) DO UPDATE SET username=excluded.username,passwordHash=excluded.passwordHash,displayName=excluded.displayName,role=excluded.role,office=excluded.office`,
      actorId, username, passwordDigest(password), displayName, role, OFFICE);
  }
  return now;
}

export function seedScenario(db, { seed, digest, datasetKey = 'surrogate', scenarioId = 'baseline', streamSequence = 1, resetAnchor = null }) {
  if (datasetKey === 'organizer' && scenarioId !== 'baseline') throw new Error('Organizer data is limited to the baseline scenario');
  const datasetLabel = scenarioId === 'rehearsal' ? 'Учебная приёмка' : datasetLabelFor(datasetKey);
  ensureActors(db);
  const now = millis(DEMO_CLOCK);
  const cutoff = millis(DEMO_CUTOFF);
  const streamId = `stream-${scenarioId}-${String(streamSequence).padStart(3, '0')}`;
  const batchId = `batch-${streamId}`;
  const planId = `plan-${streamId}-v1`;
  const policyId = 'demo-v1';
  run(db, 'UPDATE stream SET active=0 WHERE active=1');
  run(db, `INSERT INTO stream(streamId,scenarioId,datasetKey,datasetLabel,seedDigest,clockAt,createdAt,active) VALUES(?,?,?,?,?,?,?,1)`,
    streamId, scenarioId, datasetKey, datasetLabel, digest, now, now);

  const policy = {
    policyId,
    authority: {
      registration: ['registration', 'supervisor', 'organizer', 'operator'],
      incoming: ['incoming', 'supervisor', 'registration', 'operator'],
    },
    leaseSeconds: 120,
    grossToleranceG: 20,
    releaseMode: 'full-with-approved-partial',
    shelfRule: 'direction-agnostic-reversible',
    version: 1,
  };
  run(db, 'INSERT INTO policy(policyId,streamId,json,digest,createdAt) VALUES(?,?,?,?,?)',
    policyId, streamId, JSON.stringify(policy), digestCanonical(policy), now);

  const rows = seed.shipments.map(shipmentObject);
  for (const row of rows) {
    if (!row.type) throw new Error(`Unmapped shipment origin ${row.origin} for ${row.barcode}; unresolved origins are not routable`);
  }

  const normalizedRows = normalizePlanRows(seed);
  const planDigest = digestCanonical({ version: seed.version, indexExpressions: seed.indexExpressions, rows: normalizedRows.map((row) => row.raw) });
  run(db, `INSERT INTO plan(planId,streamId,digest,sourceDigest,effectiveFrom,effectiveTo,fixture,active,createdAt) VALUES(?,?,?,?,?,?,?,?,?)`,
    planId, streamId, planDigest, digest, 0, null, 1, 1, now);
  for (const row of normalizedRows) {
    run(db, `INSERT INTO plan_row(planId,rowId,office,class,kind,category,grade,method,countriesJson,rangesJson,containerDir,waybillDir,rawJson)
      VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?)`,
      planId, row.rowId, row.office, row.class, row.kind, row.category, row.grade, row.method,
      JSON.stringify(row.countries), JSON.stringify(row.ranges), row.containerDir, row.waybillDir, JSON.stringify(row.raw));
  }

  let rehearsalPlanId = null;
  if (scenarioId === 'rehearsal') {
    rehearsalPlanId = `plan-${streamId}-v2`;
    const extra = {
      rowId: `R${normalizedRows.length + 1}`,
      office: OFFICE,
      class: 'Внутренняя',
      kind: rows.find((row) => row.barcode === demoBarcode(seed.demo[17]))?.kind ?? 'Учебный вид 18',
      category: 'Учебная категория',
      grade: 'Без разряда',
      method: 'Наземный',
      countries: ['643'],
      ranges: [{ lo: 100000, hi: 199999, raw: '100000..199999' }],
      rangeRef: seed.indexExpressions.length,
      containerDir: 'У-1',
      waybillDir: 'Н-1',
      raw: [OFFICE, 'Внутренняя', rows.find((row) => row.barcode === demoBarcode(seed.demo[17]))?.kind ?? 'Учебный вид 18', 'Учебная категория', 'Без разряда', 'Наземный', '643', String(seed.indexExpressions.length), 'У-1', 'Н-1'],
    };
    const rows2 = [...normalizedRows, extra];
    const digest2 = digestCanonical({ version: `${seed.version}-rehearsal-v2`, indexExpressions: [...seed.indexExpressions, '100000..199999'], rows: rows2.map((row) => row.raw) });
    run(db, `INSERT INTO plan(planId,streamId,digest,sourceDigest,effectiveFrom,effectiveTo,fixture,active,createdAt) VALUES(?,?,?,?,?,?,?,?,?)`,
      rehearsalPlanId, streamId, digest2, digest, 0, null, 1, 0, now);
    for (const row of rows2) {
      run(db, `INSERT INTO plan_row(planId,rowId,office,class,kind,category,grade,method,countriesJson,rangesJson,containerDir,waybillDir,rawJson)
        VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?)`,
        rehearsalPlanId, row.rowId, row.office, row.class, row.kind, row.category, row.grade, row.method,
        JSON.stringify(row.countries), JSON.stringify(row.ranges), row.containerDir, row.waybillDir, JSON.stringify(row.raw));
    }
  }

  run(db, 'INSERT INTO batch(batchId,streamId,office,cutoffAt,revision,frozenInputHash,createdAt) VALUES(?,?,?,?,?,?,?)',
    batchId, streamId, OFFICE, cutoff, 1, null, now);

  const demoMap = new Map(seed.demo.map((entry, index) => [demoBarcode(entry), { entry, index, overlay: demoOverlay(entry) }]));
  const itemPostImages = [];
  for (const row of rows) {
    const itemId = `I:${row.barcode}`;
    run(db, `INSERT INTO item(itemId,identifier,organizerRecordId,fixture,kind,category,method,origin,weightG,shortName,createdAt)
      VALUES(?,?,?,?,?,?,?,?,?,?,?)
      ON CONFLICT(itemId) DO NOTHING`,
      itemId, row.barcode, `seed-row-${row.rowIndex + 1}`, datasetKey === 'organizer' ? 0 : 1,
      row.kind, row.category, row.method, row.origin, row.weightG, row.shortName, now);
    const legId = `${streamId}:L:${row.barcode}`;
    const overlay = demoMap.get(row.barcode)?.overlay ?? demoOverlay(null);
    run(db, `INSERT INTO leg(legId,streamId,itemId,type,revision,sourceRecordId,effectiveFrom,receivedAt,fixture,createdAt)
      VALUES(?,?,?,?,?,?,?,?,?,?)`,
      legId, streamId, itemId, row.type, 1, `seed-row-${row.rowIndex + 1}`, 0, 0, datasetKey === 'organizer' ? 0 : 1, now);
    baseFactsFor(db, streamId, legId, row, overlay, now, `seed-row-${row.rowIndex + 1}`, datasetKey === 'organizer');
    itemPostImages.push({ table: 'item', key: itemId, row: { itemId, identifier: row.barcode } });
  }

  for (const [barcode, info] of demoMap.entries()) {
    const itemId = `I:${barcode}`;
    const legId = `${streamId}:L:${barcode}`;
    run(db, `INSERT INTO due(batchId,legId,itemId,enteredAt,reason,sourceFactIds,status,successorLegId) VALUES(?,?,?,?,?,?,?,?)`,
      batchId, legId, itemId, now, 'seeded roster feed', JSON.stringify([]), 'due', null);
    const needsRecovery = String(info.overlay.indexStatus).toLowerCase() !== 'current' || info.index === 17;
    if (needsRecovery) {
      const code = info.index === 17 ? 'NO_MATCH' : String(info.overlay.indexStatus).toLowerCase() === 'stale' ? 'SOURCE_STALE' : 'INDEX_MISSING';
      const holdId = `${streamId}:H:${barcode}`;
      run(db, `INSERT INTO hold(holdId,streamId,batchId,subjectKind,subjectId,code,requiredEvidenceJson,ownerId,dueAt,status,openingEventId,resolutionEventId,basis,createdAt,resolvedAt)
        VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
        holdId, streamId, batchId, 'leg', legId, code,
        JSON.stringify(code === 'NO_MATCH' ? ['verified destinationIndex', 'applicable plan row'] : ['verified current destinationIndex']),
        'actor-supervisor', cutoff - 3600000, 'open', null, null,
        'Учебное исходное удержание из авторизованного набора', now, null);
    }
  }

  const baselineRoutes = computeBinRoutes(seed, rows);
  const needsExtraBin = scenarioId === 'rehearsal' && !baselineRoutes.some(pair => pair.containerDir === 'У-1' && pair.waybillDir === 'Н-1');
  const routes = needsExtraBin ? [...baselineRoutes, { containerDir: 'У-1', waybillDir: 'Н-1' }] : baselineRoutes;
  const binNames = ['B04', 'B07', 'B09'];
  const locations = new Map([
    ['B04', 'стеллаж 2, полка 2'],
    ['B07', 'стеллаж 3, полка 1'],
    ['B09', 'стеллаж 4, полка 1'],
  ]);
  routes.forEach((pair, index) => {
    const name = binNames[index] ?? `B${String(10 + index - binNames.length).padStart(2, '0')}`;
    const binId = `${streamId}:${name}`;
    run(db, `INSERT INTO bin(binId,batchId,token,floorOrder,location,purpose,containerDir,waybillDir,contentType,type,model,number,seal,dimensionsMm,capacityG,tareG,grossG,weightMode,state,revision,allocationEpoch,createdAt)
      VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
      binId, batchId, `BIN-${name}`, index + 1, locations.get(name) ?? `стеллаж 5, полка ${index + 1}`, 'dispatch',
      pair.containerDir, pair.waybillDir, 'Письменная корреспонденция', 'Мешок', 'training-large', name, null,
      JSON.stringify({ l: 600, w: 450, h: 450 }), 12000, 800, null, 'calculated', 'open', 1, 1, now);
  });
  const shelfId = `${streamId}:S01`;
  run(db, `INSERT INTO bin(binId,batchId,token,floorOrder,location,purpose,containerDir,waybillDir,contentType,type,model,number,seal,dimensionsMm,capacityG,tareG,grossG,weightMode,state,revision,allocationEpoch,createdAt)
    VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
    shelfId, batchId, 'SHELF-S01', 900, 'зона временного хранения', 'shelf', null, null, null, 'Полка', 'training-shelf', 'S01', null,
    JSON.stringify({ l: 700, w: 500, h: 500 }), 20000, 0, null, 'calculated', 'open', 1, 1, now);

  insertEvent(db, { streamId }, 'SEED_LOADED', {
    input: { scenarioId, datasetKey, datasetLabel, seedDigest: digest, ...(resetAnchor ? { resetAnchor } : {}) },
    result: { streamId, batchId, planId, rehearsalPlanId, demoCount: seed.demo.length, shipmentCount: rows.length },
    changes: itemPostImages.slice(0, 20),
  }, now, batchId, policyId);

  return { streamId, batchId, planId, rehearsalPlanId, policyId, clockAt: now, cutoffAt: cutoff };
}

export function currentStream(db) {
  return one(db, 'SELECT * FROM stream WHERE active=1 ORDER BY createdAt DESC LIMIT 1');
}

export function nextStreamSequence(db) {
  return one(db, 'SELECT COUNT(*) AS n FROM stream').n + 1;
}
