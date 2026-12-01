import test from 'node:test';
import assert from 'node:assert/strict';
import { allocateAmount, compareCapacity, compareNightTariff, constructedCheckBoundary, decomposition, f3Value, pairedVerification, priceTieredQuantity } from '../src/domain.js';
import { replayG3 } from '../src/g3.js';
import { productRootFrom } from '../src/assets.js';
import { makeXlsx, mulDecimal, parseDecimal, readStoreZip, roundHalfUp, toCsv } from '../src/util.js';

const root = productRootFrom(new URL('../src/assets.js', import.meta.url).href);

test('signed half-up kopeck rounding includes negatives', () => {
  assert.equal(roundHalfUp(mulDecimal(parseDecimal('1.005'), parseDecimal('100'))), 101);
  assert.equal(roundHalfUp(mulDecimal(parseDecimal('-1.005'), parseDecimal('100'))), -101);
  assert.equal(roundHalfUp(mulDecimal(parseDecimal('1.004'), parseDecimal('100'))), 100);
  assert.equal(roundHalfUp(mulDecimal(parseDecimal('-1.004'), parseDecimal('100'))), -100);
});

test('largest remainder allocation is exact and deterministic by payer id', () => {
  assert.deepEqual(allocateAmount(100, { post: '0.5', landlord: '0.5' }), { landlord: 50, post: 50 });
  assert.deepEqual(allocateAmount(101, { post: '0.5', landlord: '0.5' }), { landlord: 51, post: 50 });
  assert.deepEqual(allocateAmount(-101, { post: '0.5', landlord: '0.5' }), { landlord: -51, post: -50 });
  const split = allocateAmount(61000, { post: '0.75', landlord: '0.25' });
  assert.equal(split.post + split.landlord, 61000);
  assert.equal(split.post, 45750);
});

test('tiered reproduction uses exact rational intermediates', () => {
  const out = priceTieredQuantity('100', [{ through: 60, rateK: '500' }, { through: null, rateK: '550' }]);
  assert.equal(out.roundedK, 52000);
  assert.deepEqual(out.parts.map((p) => [p.quantity, p.amountK]), [['60', 30000], ['40', 22000]]);
});

test('tariff lab reproduces documented day/night and capacity examples', () => {
  const night = compareNightTariff({ nightShare: '0.12062', flatRate: '0.975', dayRate: '1.15', nightRate: '0.65' });
  assert.equal(night.breakEvenShare, '0.35');
  assert.ok(Math.abs(night.relativePercent - 11.763) < 0.01);
  for (const [hours, verdict] of [[1799, 'loses'], [1800, 'tie'], [3291, 'wins'], [9000, 'wins']]) {
    const cap = compareCapacity({ capacityRate: '300', energySpread: '2', billedKw: '1', annualKwh: String(hours) });
    assert.equal(Math.round(cap.annualHours), hours);
    assert.equal(cap.verdict, verdict);
  }
});

test('delta buckets sum exactly to billed delta', () => {
  const buckets = decomposition({ billedDeltaK: 300000, physicalK: 100000, priceK: 150000, readingErrorK: 20000, shares: { post: '0.75', landlord: '0.25' } });
  assert.equal(buckets.sum, 300000);
  assert.equal(buckets.other_payer, 67500);
});

test('verification enforces paired evidence, independence and strict materiality endpoint', () => {
  const pairs = [-16, -15, -14, -13, -12, -11, -11, -10, -9, -8, -7, -6].map((effectPercent, i) => ({ month: `2026-${String(i + 1).padStart(2, '0')}`, effectPercent, baseline: 100 }));
  const result = pairedVerification(pairs, 9);
  assert.equal(result.state, 'effect_size_not_confirmed');
  assert.equal(pairedVerification(pairs, 8).state, 'confirmed');
  assert.ok(result.upperPercent < 0);
  assert.equal(pairedVerification(pairs.slice(0, 11), 9).state, 'insufficient');
  assert.equal(pairedVerification(pairs.map((p, i) => ({ ...p, month: 'same' })), 9).state, 'insufficient');
  assert.equal(pairedVerification(pairs, 9, { dependent: true }).state, 'insufficient');
});

test('F3 decision values match documented expected values', () => {
  const half = f3Value({ probability: 0.5 });
  assert.equal(half.dispatchEVK, 10000);
  assert.equal(half.reconcileEVK, 130000);
  const seven = f3Value({ probability: 0.7 });
  assert.equal(seven.dispatchEVK, 70000);
  assert.equal(seven.reconcileEVK, 70000);
  assert.equal(seven.perfectInformationGrossEVK, 196000);
  assert.equal(seven.perfectInformationIncrementK, 126000);
  assert.deepEqual(['0.19','0.20','0.21'].map((p) => constructedCheckBoundary(p)), [
    { valueK: -100, breakEven: 0.2, positive: false, tie: false },
    { valueK: 0, breakEven: 0.2, positive: false, tie: true },
    { valueK: 100, breakEven: 0.2, positive: true, tie: false },
  ]);
});

test('CSV uses BOM, CRLF and formula-prefix protection after control whitespace', () => {
  const csv = toCsv([{ amountK: -1050, note: '  =2+2' }], [{ label: 'amountK', value: 'amountK' }, { label: 'note', value: 'note' }]);
  assert.equal(csv.charCodeAt(0), 0xFEFF);
  assert.ok(csv.includes('\r\n'));
  assert.ok(csv.includes("'  =2+2"));
  assert.ok(csv.includes('-1050'));
});

test('XLSX keeps exact safe integer kopecks numeric and annotates oversized integer text', () => {
  const xlsx = makeXlsx([{ a: -1050, b: 9007199254740991 }], [{ label: 'a', value: 'a' }, { label: 'b', value: 'b' }]);
  const files = readStoreZip(xlsx);
  const sheet = files.get('xl/worksheets/sheet1.xml').toString('utf8');
  assert.ok(sheet.includes('<v>-1050</v>'));
  assert.match(sheet, /r="B2" t="inlineStr"><is><t[^>]*>9007199254740991<\/t>/);
  assert.doesNotMatch(sheet, /integer-text=B2/);
  const notes = files.get('xl/worksheets/sheet2.xml').toString('utf8');
  assert.match(notes, /integer-text=B2/);
  assert.equal(xlsx.subarray(0, 2).toString('latin1'), 'PK');
});

test('G3 primary archival replay matches binding aggregate ledger', () => {
  const replay = replayG3(root, 'primary');
  assert.equal(replay.totals.packets, 40);
  assert.equal(replay.totals.lines, 158);
  assert.equal(replay.totals.signedK, 1956047);
  assert.equal(replay.totals.enrolledCostK, 256450);
  assert.equal(replay.totals.modeledNetK, 1699597);
  assert.equal(replay.totals.legacyFutureK, 4107420);
  assert.equal(replay.totals.supportedFutureK, 3447420);
  assert.equal(replay.totals.suppressedK, 660000);
  assert.equal(replay.totals.suppressedCount, 4);
  for (const packet of ['T2-63a13c-022', 'T2-63a13c-023', 'T2-63a13c-024', 'T2-63a13c-025']) {
    const row = replay.rows.find((item) => item.packetId === packet && item.rowIndex === 3);
    assert.equal(row.legacyFutureK, 165000);
    assert.equal(row.futureOpportunityK, null);
    assert.notEqual(row.status, 'credit');
  }
});

test('G3 reserve archival replay and adversarial ledger rows match binding contract', () => {
  const replay = replayG3(root, 'reserve');
  assert.equal(replay.totals.signedK, 1944775);
  assert.equal(replay.totals.enrolledCostK, 248430);
  assert.equal(replay.totals.modeledNetK, 1696345);
  const row = replay.rows.find((item) => item.packetId === 'T2-9f2cd1-035' && item.rowIndex === 0);
  assert.equal(row.signedAdjustmentK, 36940);
  assert.equal(row.futureOpportunityK, 76400);
});
