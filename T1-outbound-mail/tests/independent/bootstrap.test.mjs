import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { PRODUCT_ROOT, bootstrapBlocker, createApp, fixtureRoot, skipReason, startApp } from './harness.mjs';

const seedModule = await import(pathToFileURL(path.join(PRODUCT_ROOT, 'src', 'seed.js')).href);
const { validateSeed } = seedModule;
const { openDatabase } = await import(pathToFileURL(path.join(PRODUCT_ROOT, 'src', 'db.js')).href);

const SHIPMENT_COLUMNS = ['barcode', 'kind', 'weightGrams', 'shortName', 'category', 'method', 'origin'];
const PLAN_COLUMNS = ['office', 'class', 'kind', 'category', 'grade', 'method', 'countries', 'rangeRef', 'containerDirection', 'waybillDirection'];

function minimalSeed() {
  const shipment = ['A-1', 'Учебный вид 1', '10', 'Демо', 'Учебная категория', 'Наземный', 'Приём'];
  return {
    version: 'independent-v1',
    columns: { shipments: [...SHIPMENT_COLUMNS], plan: [...PLAN_COLUMNS] },
    indexExpressions: ['100000..199999'],
    shipments: [shipment],
    plan: [['114000', 'Внутренняя', 'Учебный вид 1', 'Учебная категория', 'Без разряда', 'Наземный', '643', 0, 'У-2', 'Н-2']],
    demo: Array.from({ length: 18 }, () => 'A-1'),
  };
}

function clone(seed) { return structuredClone(seed); }

test('explicitly missing organizer seed fails startup with a diagnostic naming the extract', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'smena-seed-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const root = fixtureRoot(dir);
  await assert.rejects(
    () => createApp({ root, dbPath: path.join(dir, 'db.sqlite'), datasetKey: 'organizer' }),
    /Seed file is missing: .*organizer\.json/i,
  );
});

test('malformed organizer extract fails startup instead of falling back to the surrogate', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'smena-seed-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const root = fixtureRoot(dir);
  fs.writeFileSync(path.join(root, 'data', 'organizer.json'), '{"version": "broken",', 'utf8');
  await assert.rejects(
    () => createApp({ root, dbPath: path.join(dir, 'db.sqlite'), datasetKey: 'organizer' }),
    /not valid JSON/i,
  );
});

test('seed schema rejects duplicate normalized barcodes, unsafe grams, bad ranges and roster drift', () => {
  const base = minimalSeed();
  validateSeed(base);

  const duplicate = clone(base);
  duplicate.shipments.push(['  A-1  ', 'Учебный вид 1', '11', 'Демо', 'Учебная категория', 'Наземный', 'Приём']);
  assert.throws(() => validateSeed(duplicate), /duplicate normalized barcode/);

  const fractional = clone(base);
  fractional.shipments[0][2] = '1.5';
  assert.throws(() => validateSeed(fractional), /safe integer gram string/);

  const unsafe = clone(base);
  unsafe.shipments[0][2] = '9007199254740993';
  assert.throws(() => validateSeed(unsafe), /outside the safe nonnegative integer range/);

  const negative = clone(base);
  negative.shipments[0][2] = '-1';
  assert.throws(() => validateSeed(negative), /must be a safe integer gram string/);

  const reversed = clone(base);
  reversed.indexExpressions = ['200000..100000'];
  assert.throws(() => validateSeed(reversed), /Reversed index range/);

  const rangeRef = clone(base);
  rangeRef.plan[0][7] = 3;
  assert.throws(() => validateSeed(rangeRef), /rangeRef is not a nonnegative in-bounds integer/);

  const shortPlan = clone(base);
  shortPlan.plan[0] = shortPlan.plan[0].slice(0, 9);
  assert.throws(() => validateSeed(shortPlan), /exactly 10 fields/);

  const shortShipment = clone(base);
  shortShipment.shipments[0] = shortShipment.shipments[0].slice(0, 6);
  assert.throws(() => validateSeed(shortShipment), /exactly 7 fields/);

  const demoDrift = clone(base);
  demoDrift.demo = demoDrift.demo.slice(0, 17);
  assert.throws(() => validateSeed(demoDrift), /exactly 18 positions/);

  const orphanDemo = clone(base);
  orphanDemo.demo[3] = 'A-404';
  assert.throws(() => validateSeed(orphanDemo), /does not join exactly to a shipment/);

  const wrongColumns = clone(base);
  wrongColumns.columns.shipments = [...SHIPMENT_COLUMNS].reverse();
  assert.throws(() => validateSeed(wrongColumns), /Shipment columns do not match/);
});

const blocker = await bootstrapBlocker();
const skip = skipReason(blocker);

test('product boots on a fresh database and seeds the 18-position baseline', { skip }, async (t) => {
  const fx = await startApp(t);
  const session = await fx.login('supervisor');
  const shift = await fx.shift(session);
  assert.equal(shift.stream.scenarioId, 'baseline');
  assert.equal(shift.stream.datasetLabel, 'Учебный набор');
  assert.equal(shift.due.length, 18);
  assert.equal(shift.counts.due, 18);
  assert.equal(shift.holds.filter((hold) => hold.status === 'open').length, 3);
  assert.deepEqual(shift.holds.map((hold) => hold.code).sort(), ['INDEX_MISSING', 'NO_MATCH', 'SOURCE_STALE']);
  assert.equal(shift.bins.filter((bin) => bin.purpose === 'dispatch').length, 3);
  assert.equal(shift.bins.filter((bin) => bin.purpose === 'shelf').length, 1);
  assert.equal(shift.clockAt, '2026-11-27T10:00:00.000Z');
  assert.equal(shift.cutoffAt, '2026-11-27T18:00:00.000Z');
  assert.equal(shift.ready, false);
  assert.equal(shift.released, false);
});

if (blocker) {
  test('runtime bootstrap precondition', () => {
    assert.fail(`The product under test cannot start on a fresh database: ${blocker}`);
  });
}


test('fresh bootstrap rolls back a failure after the roster and retries cleanly', async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'smena-seed-rollback-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const root = fixtureRoot(dir);
  const dbPath = path.join(dir, 'rollback.sqlite');
  const original = openDatabase(dbPath);
  original.exec("CREATE TRIGGER synthetic_seed_fault BEFORE INSERT ON bin BEGIN SELECT RAISE(ABORT,'injected seed failure'); END");
  original.close();
  await assert.rejects(createApp({ root, dbPath, datasetKey: 'sample' }), /injected seed failure/);
  const reopened = openDatabase(dbPath);
  for (const table of ['stream', 'batch', 'due', 'event']) {
    assert.equal(reopened.prepare(`SELECT COUNT(*) AS count FROM ${table}`).get().count, 0, table);
  }
  reopened.exec('DROP TRIGGER synthetic_seed_fault');
  reopened.close();
  const app = await createApp({ root, dbPath, datasetKey: 'sample' });
  t.after(() => app.db.close());
  assert.equal(app.db.prepare('SELECT COUNT(*) AS count FROM due').get().count, 18);
  assert.equal(app.db.prepare("SELECT COUNT(*) AS count FROM event WHERE type='SEED_LOADED'").get().count, 1);
});
