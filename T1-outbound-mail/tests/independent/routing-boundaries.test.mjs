import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { PRODUCT_ROOT } from './harness.mjs';

const routing = await import(pathToFileURL(path.join(PRODUCT_ROOT, 'src', 'routing.js')).href);
const canonical = await import(pathToFileURL(path.join(PRODUCT_ROOT, 'src', 'canonical.js')).href);
const { parseIndexExpression, pointInRanges, matchPlanRows, binMatchesPair, pairKey, parseCountries } = routing;
const { canonicalize, digestCanonical } = canonical;

const OFFICE = '114000';
const BASE_ROW = Object.freeze({
  rowId: 'R1', office: OFFICE, class: 'Внутренняя', kind: 'Учебный вид 1', category: 'Учебная категория',
  grade: 'Без разряда', method: 'Наземный', countries: ['643'], ranges: [{ lo: 114000, hi: 114099 }],
  containerDir: 'У-2', waybillDir: 'Н-2',
});
const BASE_FACTS = Object.freeze({
  office: OFFICE, class: 'Внутренняя', kind: 'Учебный вид 1', category: 'Учебная категория',
  grade: 'Без разряда', method: 'Наземный', country: '643', destinationIndex: '114000',
});

test('plan ranges are inclusive at both endpoints and exclusive one point outside', () => {
  const ranges = parseIndexExpression('114000..114099');
  assert.equal(pointInRanges('114000', ranges), true);
  assert.equal(pointInRanges('114099', ranges), true);
  assert.equal(pointInRanges('113999', ranges), false);
  assert.equal(pointInRanges('114100', ranges), false);
  assert.equal(pointInRanges(114000, ranges), true);
  assert.equal(pointInRanges('114000.0', ranges), false);
  assert.equal(pointInRanges(' 114000', ranges), false);
});

test('index expressions accept delimiter whitespace and lists, and reject malformed or reversed terms', () => {
  assert.deepEqual(parseIndexExpression('114000 .. 114099'), [{ lo: 114000, hi: 114099, raw: '114000 .. 114099' }]);
  assert.deepEqual(parseIndexExpression(' 114000 , 114100..114199 '), [
    { lo: 114000, hi: 114000, raw: '114000' },
    { lo: 114100, hi: 114199, raw: '114100..114199' },
  ]);
  for (const bad of ['', ' ', '114000,', ',114000', '114000..', '..114099', '114000..114099..114100', '114100..114000', '11400', '1140000', '0114000', 'abc', '114000-114099']) {
    assert.throws(() => parseIndexExpression(bad), Error, `expected rejection for ${JSON.stringify(bad)}`);
  }
});

test('plan matching normalizes internal whitespace but not identifiers or countries', () => {
  const facts = { ...BASE_FACTS, kind: 'Учебный   вид\t1', category: ' Учебная  категория ' };
  const matched = matchPlanRows([{ ...BASE_ROW, kind: 'Учебный вид 1', category: 'Учебная категория' }], facts);
  assert.equal(matched.pairs.length, 1);
  assert.equal(matched.missing.length, 0);

  const wrongCountry = matchPlanRows([{ ...BASE_ROW, countries: ['643'] }], { ...BASE_FACTS, country: '1643' });
  assert.equal(wrongCountry.pairs.length, 0, 'country 1643 must not match explicit 643');

  const padded = matchPlanRows([{ ...BASE_ROW, countries: parseCountries(' 643 ') }], { ...BASE_FACTS, country: '643' });
  assert.equal(padded.pairs.length, 1, 'country list entries are exact codes after source normalization');
  assert.deepEqual(parseCountries(' 643 , 1643 '), ['643', '1643']);
});

test('reordered plan rows and repeated pairs collapse to the same stable pair set', () => {
  const second = { ...BASE_ROW, rowId: 'R2', containerDir: 'У-3', waybillDir: 'Н-3' };
  const third = { ...BASE_ROW, rowId: 'R3' };
  const forward = matchPlanRows([{ ...BASE_ROW }, second, third], BASE_FACTS);
  const reversed = matchPlanRows([third, second, { ...BASE_ROW }], BASE_FACTS);
  assert.equal(forward.pairs.length, 2, 'repeated identical pairs must not duplicate outputs');
  assert.deepEqual(forward.pairs.map(pairKey), reversed.pairs.map(pairKey));
  assert.deepEqual(forward.pairs.map((pair) => pair.containerDir), ['У-2', 'У-3']);
  assert.deepEqual(forward.pairs[0].rowIds, ['R1', 'R3']);
});

test('a verified index at either endpoint matches the singular pair, and no supporting row is NO_MATCH', () => {
  const atLo = matchPlanRows([{ ...BASE_ROW }], { ...BASE_FACTS, destinationIndex: '114000' });
  assert.equal(atLo.pairs.length, 1);
  const atHi = matchPlanRows([{ ...BASE_ROW }], { ...BASE_FACTS, destinationIndex: '114099' });
  assert.equal(atHi.pairs.length, 1);
  const before = matchPlanRows([{ ...BASE_ROW }], { ...BASE_FACTS, destinationIndex: '113999' });
  const after = matchPlanRows([{ ...BASE_ROW }], { ...BASE_FACTS, destinationIndex: '114100' });
  assert.equal(before.pairs.length, 0);
  assert.equal(after.pairs.length, 0);
  assert.equal(matchPlanRows([], BASE_FACTS).pairs.length, 0);
});

test('blank-country rows stay ambiguity-relevant and never authorize on their own', () => {
  const explicit = { ...BASE_ROW };
  const blank = { ...BASE_ROW, rowId: 'R2', countries: [], containerDir: 'У-4', waybillDir: 'Н-4' };
  const mixed = matchPlanRows([explicit, blank], BASE_FACTS);
  assert.equal(mixed.pairs.length, 2);
  assert.equal(mixed.countryUnproven, true);
  assert.equal(mixed.blankCountryBlocks, true, 'C6 blocks a plausible blank row that changes the explicit pair');

  const blankOnly = matchPlanRows([blank], BASE_FACTS);
  assert.equal(blankOnly.pairs.length, 1);
  assert.equal(blankOnly.countryUnproven, true);
  assert.equal(blankOnly.blankCountryBlocks, true, 'blank-only support cannot authorize dispatch');

  const unknownCountry = matchPlanRows([explicit, blank], { ...BASE_FACTS, country: '' });
  assert.equal(unknownCountry.pairs.length, 2);
  assert.equal(unknownCountry.countryUnproven, true);
});

test('missing required facts are reported and prevent any route projection', () => {
  const missing = matchPlanRows([{ ...BASE_ROW }], { ...BASE_FACTS, destinationIndex: null, office: ' ' });
  assert.deepEqual(missing.missing.sort(), ['destinationIndex', 'office']);
  assert.equal(missing.pairs.length, 0);
  const fiveDigit = matchPlanRows([{ ...BASE_ROW }], { ...BASE_FACTS, destinationIndex: '11400' });
  assert.ok(fiveDigit.missing.includes('destinationIndex'));
});

test('committed plan fields class and grade narrow only when both sides are present', () => {
  const excluded = matchPlanRows([{ ...BASE_ROW, grade: 'Разряд 1' }], BASE_FACTS);
  assert.equal(excluded.pairs.length, 0, 'a differing verified grade removes the row');
  const emptyRowGrade = matchPlanRows([{ ...BASE_ROW, grade: '' }], BASE_FACTS);
  assert.equal(emptyRowGrade.pairs.length, 1, 'an absent row grade imposes no predicate');
  const absentFactClass = matchPlanRows([{ ...BASE_ROW, class: 'Международная' }], { ...BASE_FACTS, class: '' });
  assert.equal(absentFactClass.pairs.length, 1, 'an unverified/absent class does not narrow');
});

test('physical bin pair comparison ignores whitespace but not direction text', () => {
  const pair = { containerDir: 'У-2', waybillDir: 'Н-2' };
  assert.equal(binMatchesPair({ containerDir: ' У-2 ', waybillDir: 'Н-2  ' }, pair), true);
  assert.equal(binMatchesPair({ containerDir: 'У-3', waybillDir: 'Н-2' }, pair), false);
  assert.equal(binMatchesPair({ containerDir: 'У-2', waybillDir: 'Н-3' }, pair), false);
});

test('canonical business encoding is order-stable, integer-only and digest-collision resistant', () => {
  assert.equal(canonicalize({ b: 1, a: { d: 2, c: [3, { e: 4 }] } }), '{"a":{"c":[3,{"e":4}],"d":2},"b":1}');
  assert.equal(digestCanonical({ b: 1, a: 2 }), digestCanonical({ a: 2, b: 1 }));
  assert.notEqual(digestCanonical({ a: 1 }), digestCanonical({ a: 2 }));
  assert.throws(() => canonicalize({ grams: 1.5 }), /safe integer/);
  assert.throws(() => canonicalize({ grams: Number.MAX_SAFE_INTEGER + 2 }), /safe integer/);
  assert.throws(() => canonicalize({ grams: Number.NaN }), /safe integer/);
  assert.equal(canonicalize({ omitted: undefined, kept: null }), '{"kept":null}');
});
