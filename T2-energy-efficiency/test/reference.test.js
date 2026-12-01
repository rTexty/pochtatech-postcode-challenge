import assert from 'node:assert/strict';
import test from 'node:test';
import { commandTx, openDatabase } from '../src/db.js';
import { seedIfNeeded } from '../src/seed.js';
import { migrate, run } from '../src/balance/reference.js';
import { canonicalize, operationFingerprint, requireMutationEnvelope } from '../src/util.js';

function fixture() {
  const db = openDatabase(':memory:');
  migrate(db);
  seedIfNeeded(db, process.cwd(), { scale: 0 });
  return db;
}

let operationCounter = 0;
function nextOperation(prefix = 'op') {
  operationCounter += 1;
  return `${prefix}-${operationCounter}`;
}

// Mirrors the lead's binding of the existing command helper: envelope check,
// stable fingerprint and the real atomic commandTx, with a live authorize pass.
function session(db, login) {
  const user = db.prepare('SELECT * FROM users WHERE login=?').get(login);
  assert.ok(user, `missing fixture user ${login}`);
  let current = null;
  const command = (allowedKeys, authorizeUser, worker) => {
    requireMutationEnvelope(current.body, allowedKeys);
    const fingerprint = operationFingerprint(`reference/${current.operation}`, canonicalize(current.body));
    return commandTx(db, {
      operationId: current.body.operationId,
      fingerprint,
      actorId: user.id,
      authorize: () => authorizeUser(user),
    }, worker);
  };
  const call = async (operation, body = {}) => {
    current = { operation, body };
    return run({ db, user, operation, body, command, refresh: () => user });
  };
  call.user = user;
  call.db = db;
  return call;
}

function fieldBody(overrides = {}) {
  return {
    operationId: nextOperation('draft'),
    expectedVersion: 0,
    key: 'self_service_24_7',
    kind: 'field',
    label: 'Круглосуточный тамбур самообслуживания',
    definition: { target: 'facility', scalar: 'boolean', role: 'COHORT_STRATIFIER', constraints: {}, roleParams: {} },
    effectiveFrom: '2026-12-06',
    reason: 'new branch format',
    ...overrides,
  };
}

async function draftAndPublish(call, body, { previewBody = {}, publishBody = {} } = {}) {
  const draft = await call('draft', body);
  const preview = await call('preview', { draftId: draft.result.draftId, ...previewBody });
  assert.equal(preview.valid, true, JSON.stringify(preview.errors));
  const publish = await call('publish', {
    operationId: nextOperation('pub'),
    expectedVersion: draft.version,
    draftId: draft.result.draftId,
    previewHash: preview.previewHash,
    ...publishBody,
  });
  return { draft, preview, publish };
}

function counts(db) {
  return {
    seq: Number(db.prepare("SELECT value FROM meta WHERE key='commitSeq'").get().value),
    versions: db.prepare('SELECT COUNT(*) AS n FROM reference_versions').get().n,
    drafts: db.prepare('SELECT COUNT(*) AS n FROM reference_drafts').get().n,
    assignments: db.prepare('SELECT COUNT(*) AS n FROM reference_assignments').get().n,
    evaluations: db.prepare('SELECT COUNT(*) AS n FROM reference_evaluations').get().n,
  };
}

test('typed draft is versioned, validated and invisible until publication', async () => {
  const db = fixture();
  const it = session(db, 'it-n');
  const draft = await it('draft', fieldBody());
  assert.equal(draft.result.version, 1);
  assert.equal(draft.result.state, 'draft');
  assert.equal(draft.result.definition.role, 'COHORT_STRATIFIER');

  const catalog = await it('catalog', {});
  assert.equal(catalog.items.length, 0);
  assert.ok(catalog.roles.some((role) => role.role === 'COHORT_STRATIFIER'));
  assert.ok(catalog.units.some((unit) => unit.unit === 'kWh' && unit.dimension === 'L^2*M^1*T^-2'));
  assert.deepEqual(catalog.builtIns.map((item) => item.key).sort(), ['area_m2', 'floors']);

  const history = await it('history', {});
  assert.equal(history.versions.length, 0);
  assert.equal(history.drafts.length, 1);
  assert.equal(history.drafts[0].definition.role, 'COHORT_STRATIFIER');
});

test('preview evaluates real facility cohorts without mutating authoritative state', async () => {
  const db = fixture();
  const it = session(db, 'it-n');
  const draft = await it('draft', fieldBody());
  const before = counts(db);
  const overrides = [
    ...['COH-A', 'COH-B', 'COH-C', 'COH-D', 'N-03', 'N-05'].map((id) => ({ targetKind: 'facility', targetId: id, key: 'self_service_24_7', value: true })),
    ...['N-14', 'N-A', 'N-B', 'N-FIN', 'N-H1', 'N-H2', 'N-TWIN'].map((id) => ({ targetKind: 'facility', targetId: id, key: 'self_service_24_7', value: false })),
  ];
  const preview = await it('preview', { draftId: draft.result.draftId, overrides });
  assert.equal(preview.valid, true);
  assert.equal(preview.previewHash.length, 64);
  assert.deepEqual(preview.after.cohorts.map((cohort) => [cohort.key, cohort.size]).sort(),
    [['self_service_24_7=false', 7], ['self_service_24_7=true', 6]]);
  assert.equal(preview.impact.cohortMigration.length, 13);
  assert.equal(preview.invariants.coverage.fullCoverage, true);
  assert.deepEqual(preview.invariants.targetCoverage,
    { kind: 'facility', evaluated: 13, total: 13, fullCoverage: true });
  assert.equal(preview.invariants.cohortMinimumSatisfied, true);
  assert.equal(preview.invariants.historicalPublicationDigest.length, 64);
  assert.deepEqual(counts(db), before, 'preview must not write drafts, versions, assignments or evaluations');
  const impact = await it('impact', { draftId: draft.result.draftId, overrides });
  assert.equal(impact.valid, true);
  assert.equal(impact.impact.cohortMigration.length, 13);
  assert.equal(impact.impact.cohortsAfter.length, 2);
});

test('publication requires a fresh preview hash and closes an overlapping predecessor', async () => {
  const db = fixture();
  const it = session(db, 'it-n');
  const draft = await it('draft', fieldBody());
  const preview = await it('preview', { draftId: draft.result.draftId });
  await assert.rejects(
    it('publish', { operationId: nextOperation('pub'), expectedVersion: 1, draftId: draft.result.draftId, previewHash: 'f'.repeat(64) }),
    (error) => error.status === 409 && error.details.field === 'previewHash',
  );
  const published = await it('publish', { operationId: nextOperation('pub'), expectedVersion: 1,
    draftId: draft.result.draftId, previewHash: preview.previewHash });
  assert.equal(published.result.state, 'published');
  assert.equal(published.result.key, 'self_service_24_7');

  const catalog = await it('catalog', { asOf: '2026-12-06' });
  assert.equal(catalog.items.length, 1);
  assert.equal(catalog.items[0].versionId, published.result.versionId);
  await assert.rejects(
    it('publish', { operationId: nextOperation('pub'), expectedVersion: 1, draftId: draft.result.draftId, previewHash: preview.previewHash }),
    (error) => error.status === 409,
  );

  const draft2 = await it('draft', fieldBody({
    operationId: nextOperation('draft'), key: 'self_service_24_7', effectiveFrom: '2027-01-01',
    definition: { target: 'facility', scalar: 'boolean', role: 'NONE', constraints: {}, roleParams: {} },
  }));
  assert.equal(draft2.result.version, 2);
  const preview2 = await it('preview', { draftId: draft2.result.draftId });
  assert.equal(preview2.valid, true, JSON.stringify(preview2.errors));
  await assert.rejects(
    it('publish', { operationId: nextOperation('pub'), expectedVersion: 2, draftId: draft2.result.draftId, previewHash: preview2.previewHash }),
    (error) => error.status === 409 && error.details.field === 'predecessorId',
  );
  const published2 = await it('publish', { operationId: nextOperation('pub'), expectedVersion: 2,
    draftId: draft2.result.draftId, previewHash: preview2.previewHash, predecessorId: published.result.versionId });
  assert.equal(published2.result.predecessorId, published.result.versionId);

  const history = await it('history', {});
  const first = history.versions.find((row) => row.id === published.result.versionId);
  assert.equal(first.successorId, published2.result.versionId);
  assert.equal(first.effectiveTo, '2027-01-01');
});

test('historical as-of evaluation reproduces the catalog and issued reports stay immutable', async () => {
  const db = fixture();
  const it = session(db, 'it-n');
  const manager = session(db, 'manager-n');
  const first = await draftAndPublish(it, fieldBody());
  const assignment = await manager('assign', { operationId: nextOperation('asg'), expectedVersion: 0,
    targetKind: 'facility', targetId: 'N-03', key: 'self_service_24_7',
    versionId: first.publish.result.versionId, value: true, effectiveFrom: '2026-12-06', reason: 'verified vestibule' });
  assert.equal(assignment.result.value, true);

  const draft2 = await it('draft', fieldBody({
    operationId: nextOperation('draft'), effectiveFrom: '2027-01-01',
    definition: { target: 'facility', scalar: 'boolean', role: 'NONE', constraints: {}, roleParams: {} },
  }));
  const preview2 = await it('preview', { draftId: draft2.result.draftId });
  const second = await it('publish', { operationId: nextOperation('pub'), expectedVersion: draft2.version,
    draftId: draft2.result.draftId, previewHash: preview2.previewHash, predecessorId: first.publish.result.versionId });

  const before = await manager('evaluate', { asOf: '2026-12-20', limit: 50 });
  const after = await manager('evaluate', { asOf: '2027-02-01', limit: 50 });
  const replay = await manager('evaluate', { asOf: '2026-12-20', limit: 50 });
  assert.equal(before.digest, replay.digest, 'as-of evaluation must be deterministic');
  assert.notEqual(before.digest, after.digest);
  assert.equal(before.catalog.find((item) => item.key === 'self_service_24_7').version, 1);
  assert.equal(after.catalog.find((item) => item.key === 'self_service_24_7').version, 2);
  assert.equal(before.facilities.find((facility) => facility.id === 'N-03').cohortKey, 'self_service_24_7=true');
  assert.equal(after.facilities.find((facility) => facility.id === 'N-03').cohortKey, null);

  const snapshot = await it('snapshot', { operationId: nextOperation('snap'), expectedVersion: 0, asOf: '2026-12-20' });
  assert.equal(snapshot.result.digest, before.digest);
  const report = await it('report', { evaluationId: snapshot.result.evaluationId });
  assert.equal(report.verified, true);
  assert.equal(report.digest, before.digest);
  const bounded = await it('snapshot', { operationId: nextOperation('snap'), expectedVersion: 0, asOf: '2026-12-20', limit: 5 });
  const boundedReport = await it('report', { evaluationId: bounded.result.evaluationId });
  assert.equal(boundedReport.verified, true);
  assert.equal(boundedReport.manifest.limit, 5);

  assert.throws(() => db.prepare("UPDATE reference_versions SET label='tampered' WHERE id=?").run(second.result.versionId),
    /immutable/);
  assert.throws(() => db.prepare("UPDATE reference_evaluations SET digest='tampered' WHERE id=?").run(snapshot.result.evaluationId),
    /immutable/);
});

test('archiving preserves earlier as-of evaluation and removes future applicability', async () => {
  const db = fixture();
  const it = session(db, 'it-n');
  const first = await draftAndPublish(it, fieldBody());
  await it('archive', { operationId: nextOperation('arc'), expectedVersion: 1,
    versionId: first.publish.result.versionId, effectiveFrom: '2027-03-01', reason: 'format retired' });
  const catalogBefore = await it('catalog', { asOf: '2027-02-01' });
  assert.equal(catalogBefore.items.length, 1);
  const catalogAfter = await it('catalog', { asOf: '2027-04-01' });
  assert.equal(catalogAfter.items.length, 0);
  const history = await it('history', {});
  assert.equal(history.versions[0].archivedReason, 'format retired');
  assert.equal(history.versions[0].effectiveTo, '2027-03-01');
});

test('numeric roles carry exact units: 0.45 kW becomes 324 kWh per month', async () => {
  const db = fixture();
  const it = session(db, 'it-n');
  const manager = session(db, 'manager-n');
  const subtenant = await draftAndPublish(it, {
    operationId: nextOperation('draft'), expectedVersion: 0, key: 'subtenant_kw', kind: 'field',
    label: 'Мощность модуля арендатора', effectiveFrom: '2026-12-06', reason: 'equipment field',
    definition: { target: 'equipment', scalar: 'number', unit: 'kW', role: 'SUBTENANT_KW_LOAD',
      constraints: { min: '0' }, roleParams: { hoursPerMonth: 720 } },
  });
  const derived = await draftAndPublish(it, {
    operationId: nextOperation('draft'), expectedVersion: 0, key: 'subtenant_monthly_kwh', kind: 'derived',
    label: 'Базовая нагрузка, кВт·ч/мес', effectiveFrom: '2026-12-06', reason: 'derived load',
    definition: { target: 'equipment', scalar: 'number', unit: 'kWh', role: 'NONE', constraints: {}, roleParams: {},
      expression: { op: 'mul', args: [
        { op: 'field', key: 'subtenant_kw' },
        { op: 'const', value: '720', unit: 'h' },
      ] } },
  });
  assert.equal(derived.preview.valid, true);

  db.prepare(`INSERT INTO equipment(id,facility_id,type_version_id,custom_values_json,version,created_at,seq)
    VALUES('eq-module','N-03','cv-equipment-submeter-1','{}',1,'2026-12-06T00:00:00.000Z',1)`).run();
  const assignment = await it('assign', { operationId: nextOperation('asg'), expectedVersion: 0,
    targetKind: 'equipment', targetId: 'eq-module', key: 'subtenant_kw',
    versionId: subtenant.publish.result.versionId, value: '0.45', unit: 'kW',
    effectiveFrom: '2026-12-06', reason: 'partner module nameplate' });
  assert.equal(assignment.result.value, '0.45');
  assert.equal(assignment.result.unit, 'kW');

  const evaluation = await manager('evaluate', { asOf: '2026-12-06', limit: 50 });
  const equipment = evaluation.equipment.find((item) => item.id === 'eq-module');
  assert.equal(equipment.roles.subtenants[0].baseLoadKw, '0.45');
  assert.equal(equipment.roles.subtenants[0].monthlyKwh, '324');
  assert.equal(equipment.roles.derived.subtenant_monthly_kwh.value, '324');
  assert.equal(equipment.values.subtenant_monthly_kwh.unit, 'kWh');

  await assert.rejects(it('assign', { operationId: nextOperation('asg'), expectedVersion: 0,
    targetKind: 'equipment', targetId: 'eq-module', key: 'subtenant_kw',
    versionId: subtenant.publish.result.versionId, value: '0.5', unit: 'm2',
    effectiveFrom: '2026-12-07', reason: 'wrong unit' }),
  (error) => error.status === 422 && error.details.field === 'unit');
});

test('a zero denominator yields an explicit no-basis state, never Infinity or NaN', async () => {
  const db = fixture();
  const it = session(db, 'it-n');
  const manager = session(db, 'manager-n');
  const base = await draftAndPublish(it, {
    operationId: nextOperation('draft'), expectedVersion: 0, key: 'weight_base', kind: 'field',
    label: 'База нормирования', effectiveFrom: '2026-12-06', reason: 'denominator',
    definition: { target: 'facility', scalar: 'number', unit: 'person', role: 'SPECIFIC_DENOMINATOR',
      constraints: { min: '0' }, roleParams: {} },
  });
  await manager('assign', { operationId: nextOperation('asg'), expectedVersion: 0,
    targetKind: 'facility', targetId: 'N-05', key: 'weight_base',
    versionId: base.publish.result.versionId, value: '0', effectiveFrom: '2026-12-06', reason: 'closed lobby' });
  const evaluation = await manager('evaluate', { asOf: '2026-12-06', limit: 50 });
  const facility = evaluation.facilities.find((item) => item.id === 'N-05');
  assert.deepEqual(facility.roles.denominators[0],
    { key: 'weight_base', status: 'no_basis', reason: 'zero denominator' });
  assert.ok(!JSON.stringify(evaluation).includes('Infinity'));
  assert.ok(!JSON.stringify(evaluation).includes('NaN'));
  assert.ok(evaluation.warnings.some((warning) => warning.code === 'no_basis' && warning.targetId === 'N-05'));
});

test('cohort invariants block degenerate publication and text stratifiers require an enumeration', async () => {
  const db = fixture();
  const it = session(db, 'it-n');
  await assert.rejects(it('draft', fieldBody({
    operationId: nextOperation('draft'), key: 'contract_number', kind: 'field', label: 'Номер договора',
    definition: { target: 'facility', scalar: 'text', role: 'COHORT_STRATIFIER', constraints: {}, roleParams: {} },
  })), (error) => error.status === 422 && error.details.field === 'definition.constraints.allowedValues');

  const draft = await it('draft', fieldBody({
    operationId: nextOperation('draft'), key: 'format_class', kind: 'field', label: 'Класс формата',
    definition: { target: 'facility', scalar: 'text', role: 'COHORT_STRATIFIER',
      constraints: { allowedValues: ['urban', 'rural'] }, roleParams: {} },
  }));
  const preview = await it('preview', { draftId: draft.result.draftId, overrides: [
    { targetKind: 'facility', targetId: 'N-03', key: 'format_class', value: 'urban' },
    { targetKind: 'facility', targetId: 'N-05', key: 'format_class', value: 'rural' },
  ] });
  assert.equal(preview.valid, false);
  assert.ok(preview.errors.some((error) => error.code === 'cohort_below_minimum'));
  assert.equal(preview.previewHash, null);
  await assert.rejects(it('publish', { operationId: nextOperation('pub'), expectedVersion: draft.version,
    draftId: draft.result.draftId, previewHash: 'a'.repeat(64) }),
  (error) => error.status === 422 || error.status === 409);
});

test('the definition language is closed: no JavaScript, unknown fields, cyclic or oversized expressions', async () => {
  const db = fixture();
  const it = session(db, 'it-n');
  const base = { expectedVersion: 0, kind: 'derived', label: 'Unsafe', effectiveFrom: '2026-12-06', reason: 'probe' };
  const cases = [
    { key: 'unsafe_op', definition: { target: 'facility', scalar: 'number', unit: 'kWh', role: 'NONE',
      constraints: {}, roleParams: {}, expression: { op: 'eval', code: 'process.exit(1)' } } },
    { key: 'unknown_field', definition: { target: 'facility', scalar: 'number', unit: 'kWh', role: 'NONE',
      constraints: {}, roleParams: {}, expression: { op: 'field', key: 'toString' } } },
    { key: 'zero_div', definition: { target: 'facility', scalar: 'number', unit: 'ratio', role: 'NONE',
      constraints: {}, roleParams: {}, expression: { op: 'div', args: [
        { op: 'const', value: '1', unit: 'ratio' }, { op: 'const', value: '0', unit: 'ratio' } ] } } },
    { key: 'bad_units', definition: { target: 'facility', scalar: 'number', unit: 'kWh', role: 'NONE',
      constraints: {}, roleParams: {}, expression: { op: 'add', args: [
        { op: 'const', value: '1', unit: 'kW' }, { op: 'const', value: '1', unit: 'm2' } ] } } },
  ];
  for (const probe of cases) {
    const body = { operationId: nextOperation('draft'), ...base, ...probe };
    await assert.rejects(it('draft', body), (error) => error.status === 422, probe.key);
  }
  const deep = { op: 'neg', arg: null };
  let cursor = deep;
  for (let i = 0; i < 40; i += 1) {
    cursor.arg = { op: 'neg', arg: null };
    cursor = cursor.arg;
  }
  cursor.arg = { op: 'const', value: '1', unit: 'ratio' };
  await assert.rejects(it('draft', { operationId: nextOperation('draft'), ...base, key: 'too_deep',
    definition: { target: 'facility', scalar: 'number', unit: 'ratio', role: 'NONE', constraints: {}, roleParams: {}, expression: deep } }),
  (error) => error.status === 422);
  // Wrong declared dimension is caught even for a built-in reference.
  await assert.rejects(it('draft', { operationId: nextOperation('draft'), ...base, key: 'area_ratio',
    definition: { target: 'facility', scalar: 'number', unit: 'kWh', role: 'NONE', constraints: {}, roleParams: {},
      expression: { op: 'field', key: 'area_m2' } } }), (error) => error.status === 422);
  // A valid expression over a built-in resolves and type-checks.
  const draft = await it('draft', { operationId: nextOperation('draft'), ...base, key: 'area_doubled',
    definition: { target: 'facility', scalar: 'number', unit: 'm2', role: 'NONE', constraints: {}, roleParams: {},
      expression: { op: 'mul', args: [{ op: 'field', key: 'area_m2' }, { op: 'const', value: '2', unit: 'ratio' }] } } });
  assert.equal(draft.result.key, 'area_doubled');
});

test('scopes isolate regions and write capabilities', async () => {
  const db = fixture();
  const it = session(db, 'it-n');
  const manager = session(db, 'manager-n');
  const employee = session(db, 'employee-n');
  const south = session(db, 'employee-s');
  const draft = await it('draft', fieldBody());
  const preview = await it('preview', { draftId: draft.result.draftId });
  const published = await it('publish', { operationId: nextOperation('pub'), expectedVersion: 1,
    draftId: draft.result.draftId, previewHash: preview.previewHash });

  await assert.rejects(manager('draft', fieldBody({ operationId: nextOperation('draft'), key: 'other_field' })),
    (error) => error.status === 403);
  await assert.rejects(manager('preview', { draftId: draft.result.draftId }), (error) => error.status === 403);
  await assert.rejects(south('preview', { draftId: draft.result.draftId }), (error) => error.status === 404);
  await assert.rejects(south('assign', { operationId: nextOperation('asg'), expectedVersion: 0,
    targetKind: 'facility', targetId: 'N-03', key: 'self_service_24_7',
    versionId: published.result.versionId, value: true, effectiveFrom: '2026-12-06', reason: 'foreign' }),
  (error) => error.status === 404);
  await assert.rejects(employee('assign', { operationId: nextOperation('asg'), expectedVersion: 0,
    targetKind: 'facility', targetId: 'N-03', key: 'self_service_24_7',
    versionId: published.result.versionId, value: true, effectiveFrom: '2026-12-06', reason: 'no grant' }),
  (error) => error.status === 403);

  const southCatalog = await south('catalog', {});
  assert.equal(southCatalog.region, 'south');
  assert.equal(southCatalog.items.length, 0);
  const southEvaluation = await south('evaluate', { asOf: '2026-12-06', limit: 50 });
  assert.deepEqual(southEvaluation.facilities.map((facility) => facility.id), ['S-01']);

  await manager('assign', { operationId: nextOperation('asg'), expectedVersion: 0,
    targetKind: 'facility', targetId: 'N-03', key: 'self_service_24_7',
    versionId: published.result.versionId, value: true, effectiveFrom: '2026-12-06', reason: 'allowed' });
  const employeeEvaluation = await employee('evaluate', { asOf: '2026-12-06', limit: 50 });
  assert.deepEqual(employeeEvaluation.facilities.map((facility) => facility.id), ['N-03']);
  const limited = await employee('evaluate', { asOf: '2026-12-06', limit: 1 });
  assert.deepEqual(limited.facilities.map((facility) => facility.id), ['N-03'],
    'facility scope is applied before the page slice');
  const managerEvaluation = await manager('evaluate', { asOf: '2026-12-06', limit: 50 });
  assert.equal(managerEvaluation.facilities.length, 13);
});

test('assignments are typed, non-overlapping and replay-safe', async () => {
  const db = fixture();
  const it = session(db, 'it-n');
  const manager = session(db, 'manager-n');
  const first = await draftAndPublish(it, fieldBody());
  const body = { expectedVersion: 0, targetKind: 'facility', targetId: 'N-03', key: 'self_service_24_7',
    versionId: first.publish.result.versionId, value: true, effectiveFrom: '2026-12-06', reason: 'verified' };
  const operationId = nextOperation('asg');
  const created = await manager('assign', { operationId, ...body });
  const replay = await manager('assign', { operationId, ...body });
  assert.deepEqual(replay, created, 'identical replay must return the same receipt');
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM reference_assignments').get().n, 1);
  await assert.rejects(manager('assign', { operationId, ...body, value: false }),
    (error) => error.status === 409 && error.code === 'idempotency_conflict');
  await assert.rejects(manager('assign', { operationId: nextOperation('asg'), ...body, effectiveFrom: '2026-12-07' }),
    (error) => error.status === 409 && error.details.field === 'effectiveFrom');
  await assert.rejects(manager('assign', { operationId: nextOperation('asg'), ...body,
    effectiveFrom: '2026-12-07', value: 'true' }),
  (error) => error.status === 422 && error.details.field === 'value');
  const listed = await manager('assignments', { targetKind: 'facility', targetId: 'N-03', asOf: '2026-12-06' });
  assert.equal(listed.items.length, 1);
  assert.equal(listed.items[0].value, true);
  assert.equal(listed.items[0].definition.role, 'COHORT_STRATIFIER');
});

test('a second version can be published without rewriting earlier issued evaluations', async () => {
  const db = fixture();
  const it = session(db, 'it-n');
  const first = await draftAndPublish(it, fieldBody());
  const before = await it('snapshot', { operationId: nextOperation('snap'), expectedVersion: 0, asOf: '2026-12-06' });
  const draft2 = await it('draft', fieldBody({
    operationId: nextOperation('draft'), effectiveFrom: '2027-01-01',
    definition: { target: 'facility', scalar: 'boolean', role: 'NONE', constraints: {}, roleParams: {} },
  }));
  const preview2 = await it('preview', { draftId: draft2.result.draftId });
  await it('publish', { operationId: nextOperation('pub'), expectedVersion: 2,
    draftId: draft2.result.draftId, previewHash: preview2.previewHash, predecessorId: first.publish.result.versionId });
  const report = await it('report', { evaluationId: before.result.evaluationId });
  assert.equal(report.verified, true);
  const original = await it('catalog', { asOf: '2026-12-06' });
  assert.equal(original.items[0].versionId, first.publish.result.versionId);
  assert.equal(original.items[0].definition.role, 'COHORT_STRATIFIER');
});

test('unknown operations and unknown drafts are explicit not-found errors', async () => {
  const db = fixture();
  const it = session(db, 'it-n');
  await assert.rejects(it('no_such_operation', {}), (error) => error.status === 404);
  const catalog = await it('catalog', { asOf: null, revision: null });
  assert.equal(catalog.asOf, '2026-12-05');
  assert.equal(catalog.revision, Number(db.prepare("SELECT value FROM meta WHERE key='commitSeq'").get().value));
  await assert.rejects(it('preview', { draftId: 'rfd-missing' }), (error) => error.status === 404);
  await assert.rejects(it('publish', { operationId: nextOperation('pub'), expectedVersion: 1,
    draftId: 'rfd-missing', previewHash: 'a'.repeat(64) }), (error) => error.status === 404);
});

test('rounding is unit-aware and conditional expressions stay typed', async () => {
  const db = fixture();
  const it = session(db, 'it-n');
  const manager = session(db, 'manager-n');
  const energy = await draftAndPublish(it, {
    operationId: nextOperation('draft'), expectedVersion: 0, key: 'energy_kwh', kind: 'field',
    label: 'Расход', effectiveFrom: '2026-12-06', reason: 'measured energy',
    definition: { target: 'facility', scalar: 'number', unit: 'kWh', role: 'NONE', constraints: { min: '0' }, roleParams: {} },
  });
  const rounded = await draftAndPublish(it, {
    operationId: nextOperation('draft'), expectedVersion: 0, key: 'energy_rounded', kind: 'derived',
    label: 'Расход, округлённый до копеек шкалы', effectiveFrom: '2026-12-06', reason: 'display rounding',
    definition: { target: 'facility', scalar: 'number', unit: 'kWh', role: 'NONE', constraints: {}, roleParams: {},
      expression: { op: 'round', arg: { op: 'field', key: 'energy_kwh' }, digits: 2, unit: 'kWh' } },
  });
  assert.equal(rounded.preview.valid, true, JSON.stringify(rounded.preview.errors));
  await manager('assign', { operationId: nextOperation('asg'), expectedVersion: 0,
    targetKind: 'facility', targetId: 'N-03', key: 'energy_kwh',
    versionId: energy.publish.result.versionId, value: '1234.5678', effectiveFrom: '2026-12-06', reason: 'meter' });
  const evaluation = await manager('evaluate', { asOf: '2026-12-06', limit: 50 });
  const facility = evaluation.facilities.find((item) => item.id === 'N-03');
  assert.equal(facility.values.energy_rounded.value, '1234.57');
  assert.equal(facility.values.energy_rounded.unit, 'kWh');
  // The comparison must use the same dimension; a ratio comparison is refused.
  await assert.rejects(it('draft', {
    operationId: nextOperation('draft'), expectedVersion: 0, key: 'bad_compare', kind: 'derived',
    label: 'bad', effectiveFrom: '2026-12-06', reason: 'probe',
    definition: { target: 'facility', scalar: 'boolean', role: 'NONE', constraints: {}, roleParams: {},
      expression: { op: 'cmp', cmp: 'gt', args: [
        { op: 'field', key: 'energy_kwh' }, { op: 'const', value: '1', unit: 'ratio' } ] } },
  }), (error) => error.status === 422);
});

test('HTTP wiring enforces session, CSRF and regional scope through the real route', async (t) => {
  const { startTestApp, login, mutate, rawRequest } = await import('./helpers.js');
  const { port } = await startTestApp(t, { seedScale: 0 });
  const it = await login(port, 'it-n');
  const manager = await login(port, 'manager-n');
  const south = await login(port, 'employee-s');

  const draft = await mutate(port, it, '/balance/reference/draft', {
    key: 'self_service_24_7', kind: 'field', label: 'Круглосуточный тамбур',
    definition: { target: 'facility', scalar: 'boolean', role: 'COHORT_STRATIFIER', constraints: {}, roleParams: {} },
    effectiveFrom: '2026-12-06', reason: 'new format',
  });
  assert.equal(draft.status, 200);
  const draftId = draft.payload.data.result.draftId;

  const preview = await rawRequest(port, 'POST', '/balance/reference/preview', {
    cookie: it.cookie, csrf: it.csrf, body: { draftId },
  });
  assert.equal(preview.status, 200);
  assert.equal(preview.payload.data.valid, true);

  const publish = await mutate(port, it, '/balance/reference/publish', {
    draftId, previewHash: preview.payload.data.previewHash,
  }, 1);
  assert.equal(publish.status, 200);
  const versionId = publish.payload.data.result.versionId;

  const assign = await mutate(port, manager, '/balance/reference/assign', {
    targetKind: 'facility', targetId: 'N-03', key: 'self_service_24_7',
    versionId, value: true, effectiveFrom: '2026-12-06', reason: 'verified vestibule',
  });
  assert.equal(assign.status, 200);

  const evaluation = await rawRequest(port, 'POST', '/balance/reference/evaluate', {
    cookie: manager.cookie, csrf: manager.csrf, body: { asOf: '2026-12-06', limit: 50 },
  });
  assert.equal(evaluation.status, 200);
  assert.equal(evaluation.payload.data.facilities.find((facility) => facility.id === 'N-03').cohortKey, 'self_service_24_7=true');

  const missingCsrf = await rawRequest(port, 'POST', '/balance/reference/catalog', { cookie: it.cookie, body: {} });
  assert.equal(missingCsrf.status, 403);
  const southCatalog = await rawRequest(port, 'POST', '/balance/reference/catalog', {
    cookie: south.cookie, csrf: south.csrf, body: {},
  });
  assert.equal(southCatalog.status, 200);
  assert.equal(southCatalog.payload.data.region, 'south');
  assert.equal(southCatalog.payload.data.items.length, 0);
  const southDraft = await mutate(port, south, '/balance/reference/draft', {
    key: 'south_field', kind: 'field', label: 'x',
    definition: { target: 'facility', scalar: 'boolean', role: 'NONE', constraints: {}, roleParams: {} },
    effectiveFrom: '2026-12-06', reason: 'no grant',
  });
  assert.equal(southDraft.status, 403);
});

test('a published key cannot silently move between facility and equipment targets', async () => {
  const db = fixture();
  const it = session(db, 'it-n');
  await draftAndPublish(it, fieldBody());
  await assert.rejects(it('draft', fieldBody({
    operationId: nextOperation('draft'), effectiveFrom: '2027-01-01',
    definition: { target: 'equipment', scalar: 'boolean', role: 'NONE', constraints: {}, roleParams: {} },
  })), (error) => error.status === 422 && error.details.field === 'definition.target');
});

test('a prior-revision snapshot survives a later facility publication with an earlier effective date', async () => {
  const db = fixture();
  const it = session(db, 'it-n');
  const manager = session(db, 'manager-n');
  const snapshot = await it('snapshot', { operationId: nextOperation('snap'), expectedVersion: 0, asOf: '2026-12-06' });
  const revision = snapshot.result.revision;
  const issued = await it('report', { evaluationId: snapshot.result.evaluationId });
  assert.equal(issued.result.facilities.find((facility) => facility.id === 'N-03').areaM2, '200');

  const prior = db.prepare("SELECT * FROM facility_versions WHERE facility_id='N-03' AND version=2").get();
  const nextSeq = revision + 10;
  db.exec('BEGIN IMMEDIATE');
  db.prepare(`INSERT INTO facility_versions(id,facility_id,version,name,climate_band,type_version_id,address,area_m2,floors,hours_json,time_zone,responsible_json,photo_id,effective_from,effective_to,state,reason,actor_id,approver_id,custom_values_json,created_at,seq,supersedes_version)
    VALUES('fv-N-03-3','N-03',3,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`)
    .run(prior.name, prior.climate_band, prior.type_version_id, prior.address, '999', prior.floors, prior.hours_json,
      prior.time_zone, prior.responsible_json, prior.photo_id, '2026-06-01', null, 'published', 'later area revision',
      prior.actor_id, 'u-regional-n', prior.custom_values_json, '2026-12-20T00:00:00.000Z', nextSeq, 2);
  db.prepare("UPDATE facility_versions SET effective_to='2026-06-01' WHERE id=?").run(prior.id);
  db.prepare("INSERT INTO facility_version_publications(version_id,previous_id,seq) VALUES('fv-N-03-3',?,?)").run(prior.id, nextSeq);
  db.prepare("UPDATE meta SET value=? WHERE key='commitSeq'").run(String(nextSeq));
  db.exec('COMMIT');

  const report = await it('report', { evaluationId: snapshot.result.evaluationId });
  assert.equal(report.verified, true, 'report must reproduce the pre-publication revision');
  assert.equal(report.result.facilities.find((facility) => facility.id === 'N-03').areaM2, '200');
  assert.equal(report.result.coverage.fullCoverage, true);

  const current = await manager('evaluate', { asOf: '2026-12-06', limit: 50 });
  assert.equal(current.facilities.find((facility) => facility.id === 'N-03').areaM2, '999');
  assert.notEqual(current.digest, snapshot.result.digest);
});

// A region larger than any page still publishes: aggregates cover every
// facility exactly, the response stays bounded, and publication replays the
// same evaluation.
function bulkRegion(db, size) {
  db.exec('BEGIN IMMEDIATE');
  const insertF = db.prepare('INSERT INTO facilities(id,region,type_key,status,current_version,created_at,created_seq) VALUES(?,?,?,?,?,?,?)');
  const insertV = db.prepare(`INSERT INTO facility_versions(id,facility_id,version,name,climate_band,type_version_id,address,area_m2,floors,hours_json,time_zone,responsible_json,photo_id,effective_from,effective_to,state,reason,actor_id,approver_id,custom_values_json,created_at,seq,supersedes_version)
    VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`);
  const ids = [];
  for (let i = 1; i <= size; i += 1) {
    const id = `T-${String(i).padStart(4, '0')}`;
    ids.push(id);
    insertF.run(id, 'north', 'post-office', 'active', 1, '2026-01-01T00:00:00.000Z', 1);
    insertV.run(`fv-${id}`, id, 1, id, 'Dfb', 'cv-branch-post-1', 'address', '100', 1, '{}', 'Europe/Moscow',
      '[]', null, '2026-01-01', null, 'published', 'bulk', 'u-manager-n', 'u-regional-n', '{}',
      '2026-01-01T00:00:00.000Z', 1, null);
  }
  db.exec('COMMIT');
  return ids;
}

test('a network-scale region publishes with exact aggregates and a bounded response', async () => {
  const db = fixture();
  const it = session(db, 'it-n');
  const manager = session(db, 'manager-n');
  const inserted = bulkRegion(db, 2200);
  const total = 13 + inserted.length;

  const draft = await it('draft', fieldBody({ key: 'bulk_class', definition: {
    target: 'facility', scalar: 'boolean', role: 'COHORT_STRATIFIER', constraints: {}, roleParams: {} } }));
  const overrides = inserted.slice(0, 1800).map((id) => ({ targetKind: 'facility', targetId: id,
    key: 'bulk_class', value: true }));
  const preview = await it('preview', { draftId: draft.result.draftId, limit: 25, overrides });
  assert.equal(preview.valid, true, JSON.stringify(preview.errors));
  assert.ok(!preview.errors.some((error) => error.code === 'coverage_incomplete'),
    'a region larger than the page must not be refused for being large');

  // Complete aggregate over the whole region, independent of the page size.
  assert.equal(preview.invariants.coverage.facilitiesTotal, total);
  assert.equal(preview.invariants.coverage.facilitiesAggregated, total);
  assert.equal(preview.invariants.coverage.fullCoverage, true);
  assert.deepEqual(preview.invariants.targetCoverage,
    { kind: 'facility', evaluated: total, total, fullCoverage: true });
  assert.equal(preview.invariants.publishable, true);

  // Bounded response: exact sizes, capped member samples, capped migration list.
  assert.equal(preview.invariants.coverage.facilitiesListed, 25);
  const cohort = preview.after.cohorts.find((item) => item.key === 'bulk_class=true');
  assert.equal(cohort.size, 1800);
  assert.equal(cohort.facilityIds.length, 200);
  assert.equal(cohort.membersTruncated, true);
  assert.deepEqual(preview.impact.changedValues, {});
  const unset = preview.after.cohorts.find((item) => item.key === 'bulk_class=∅');
  assert.equal(unset.size, total - 1800, 'unset facilities form an explicit empty cohort, not a silent one');
  // Every facility moves out of "no cohort", so the migration total is exact
  // while the listed migration sample stays capped.
  assert.equal(preview.impact.cohortMigrationTotal, total);
  assert.equal(preview.impact.cohortMigration.length, 200);
  const bytes = JSON.stringify(preview).length;
  assert.ok(bytes < 200000, `preview payload must stay bounded, got ${bytes} bytes`);

  const clean = await it('preview', { draftId: draft.result.draftId });
  assert.equal(clean.valid, true, JSON.stringify(clean.errors));
  const published = await it('publish', { operationId: nextOperation('pub'), expectedVersion: draft.version,
    draftId: draft.result.draftId, previewHash: clean.previewHash });
  assert.equal(published.result.state, 'published');

  const wide = await manager('evaluate', { asOf: '2026-12-06', limit: 1000 });
  const narrow = await manager('evaluate', { asOf: '2026-12-06', limit: 5 });
  assert.equal(wide.facilities.length, 1000);
  assert.equal(narrow.facilities.length, 5);
  assert.equal(wide.coverage.facilitiesTotal, total);
  assert.equal(wide.coverage.facilitiesAggregated, total);
  assert.equal(wide.coverage.fullCoverage, true);
  assert.equal(wide.digest, narrow.digest, 'the digest describes the aggregate, not the page');
  assert.equal(wide.totals.facilitiesTruncated, true);

  const snapshot = await it('snapshot', { operationId: nextOperation('snap'), expectedVersion: 0, asOf: '2026-12-06', limit: 3 });
  const report = await it('report', { evaluationId: snapshot.result.evaluationId });
  assert.equal(report.verified, true);
  assert.equal(report.manifest.facilityCount, total);
});

test('publication replays the previewed scope: a subset preview hash cannot publish', async () => {
  const db = fixture();
  const it = session(db, 'it-n');
  const draft = await it('draft', fieldBody({
    key: 'vestibule_notes', definition: { target: 'facility', scalar: 'text', role: 'NONE',
      constraints: { maxLength: 40 }, roleParams: {} } }));
  const subset = await it('preview', { draftId: draft.result.draftId, facilityIds: ['N-03'] });
  assert.equal(subset.valid, true);
  assert.deepEqual(subset.invariants.evaluatedScope, ['N-03']);
  assert.equal(subset.invariants.publishable, false);
  assert.equal(subset.invariants.coverage.facilitiesTotal, 1);
  await assert.rejects(it('publish', { operationId: nextOperation('pub'), expectedVersion: draft.version,
    draftId: draft.result.draftId, previewHash: subset.previewHash }),
  (error) => error.status === 409 && error.details.field === 'previewHash');

  const full = await it('preview', { draftId: draft.result.draftId });
  assert.equal(full.invariants.publishable, true);
  const published = await it('publish', { operationId: nextOperation('pub'), expectedVersion: draft.version,
    draftId: draft.result.draftId, previewHash: full.previewHash });
  assert.equal(published.result.state, 'published');
  assert.equal(db.prepare("SELECT COUNT(*) AS n FROM reference_versions").get().n, 1);
});
