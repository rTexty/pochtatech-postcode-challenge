import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { runInNewContext } from 'node:vm';
import { assertSuccess, homeQuoteInput, idempotencyKey, loginAs, startProduct } from './independent/harness.mjs';

const script = readFileSync(new URL('../public/app.js', import.meta.url), 'utf8');
const client = runInNewContext(script + '\n({ quote, modelSummary, homeInput, rub });', {
  document: { querySelector: () => null, querySelectorAll: () => [] }
});

async function post(session, route, body) {
  return assertSuccess(await session.raw('POST', '/api/' + route, { body, key: idempotencyKey('calendar') }));
}

function clustered(values) {
  const input = homeQuoteInput({ mode: 'cluster' });
  return { ...input, avoidedCostKopByJob: Object.fromEntries(values.map((value, i) => ['storage-' + (i + 1), value])) };
}

test('PF-01 selects the same least-cost allocation after swapping calendar rows', async t => {
  const home = await loginAs(await startProduct(t), 'home-demo');
  const a = await post(home, 'quotes/home', clustered([5000, 9000, 9500, 9500]));
  const b = await post(home, 'quotes/home', clustered([9000, 5000, 9500, 9500]));
  assert.deepEqual(a.periods, b.periods);
  const input = clustered([5000, 9000, 9500, 9500]);
  const renamed = await post(home, 'quotes/home', {
    ...input,
    jobs: input.jobs.map(job => ({ ...job, jobRef: 'renamed-' + job.jobRef })).reverse(),
    avoidedCostKopByJob: Object.fromEntries(Object.entries(input.avoidedCostKopByJob)
      .map(([key, value]) => ['renamed-' + key, value]))
  });
  assert.deepEqual(renamed.periods, a.periods);
  assert.equal(renamed.outcome, a.outcome);
  assert.deepEqual([a.outcome, b.outcome, a.buyerNetKop, b.buyerNetKop], ['decline', 'decline', -25100, -25100]);
  assert.deepEqual([a.periods[1].ordinaryGeneralizedKop, a.periods[1].subscribedGeneralizedKop], [65111, 58311]);
  assert.match(client.quote(a), /по вашему календарю.*Данные о фактическом спросе отсутствуют/);
});

test('PF-02 keeps all affected month totals unknown and preserves other months', async t => {
  const home = await loginAs(await startProduct(t), 'home-demo');
  for (const values of [[null, 9500, 9500, 9500], [9500, 9500, 9500, null]]) {
    const quote = await post(home, 'quotes/home', clustered(values));
    const [first, affected] = quote.periods;
    assert.equal(quote.outcome, 'conditional');
    assert.deepEqual([quote.buyerNetKop, quote.comparator.baselineKop, quote.evidence.spreadGeneralizedKop], [null, null, null]);
    assert.deepEqual([affected.ordinaryGeneralizedKop, affected.subscribedGeneralizedKop, affected.buyerBenefitKop, affected.buyerNetKop],
      [null, null, null, null]);
    assert.deepEqual([first.ordinaryGeneralizedKop, first.subscribedGeneralizedKop, first.buyerNetKop], [31311, 34211, -2900]);
    const html = client.quote(quote);
    assert.match(html, /Выгода клиента после платы<\/span><b>Нет оценки/);
    assert.ok(html.includes('Скидка на упаковку · учтённая часть выгоды</span><b>' + client.rub(200)));
    assert.match(html, /<tr><td>2<\/td><td>[^<]+<\/td><td>Нет оценки<\/td><td>Нет оценки<\/td><td>Нет оценки<\/td><\/tr>/);
  }
});

test('Home maximizes per-use marginal savings across co-dated jobs and leaves free alternatives alone', async t => {
  const home = await loginAs(await startProduct(t), 'home-demo');
  const fields = new Map([
    ['months', '2'], ['comparatorId', 'ordinary-final-basket'], ['branch', 'branch-a'],
    ['period0', '1'], ['storage-1-quantity', '100'], ['storage-1-avoided', '10'],
    ['period1', '1'], ['storage-2-quantity', '1'], ['storage-2-avoided', '70'],
    ['period2', '1'], ['storage-3-quantity', '1'], ['storage-3-avoided', '0'],
    ['packaging-1-period', 'storage'], ['packaging-1-quantity', '1'],
    ...[1, 2, 3].map(i => ['storage-' + i + '-rate', 'row-home-service-storage']),
    ['packaging-1-rate', 'row-home-service-packaging']
  ]);
  const catalog = await home.catalog();
  const input = client.homeInput(fields, { clockAt: homeQuoteInput().startAt }, catalog);
  const quote = await post(home, 'quotes/home', input);
  assert.equal(quote.outcome, 'buy');
  assert.equal(quote.buyerNetKop, 1400);
  assert.deepEqual(quote.inputSummary.benefitJobs.map(job => [job.kind, job.period, job.benefitKop]),
    [['packaging', 1, 200], ['storage', 1, 7000]]);
  assert.equal(quote.periods[0].ordinaryGeneralizedKop, 107200);
  assert.equal(quote.periods[0].subscribedGeneralizedKop, 102900);
  const covered = await post(home, 'quotes/home', { ...input, comparatorId: 'existing-equivalent' });
  assert.equal(covered.outcome, 'decline');
  assert.equal(covered.buyerNetKop, -5800);
  fields.set('period1', '2');
  const dated = await post(home, 'quotes/home', client.homeInput(fields, { clockAt: input.startAt }, catalog));
  assert.equal(dated.buyerNetKop, 2400);
  assert.deepEqual(dated.periods.map(month => month.buyerBenefitKop), [1200, 7000]);
  fields.set('period0', '2');
  const movedTogether = await post(home, 'quotes/home', client.homeInput(fields, { clockAt: input.startAt }, catalog));
  assert.deepEqual(movedTogether.periods.map(month => month.buyerBenefitKop), [0, 7200]);
  fields.set('packaging-1-period', '1');
  const separate = await post(home, 'quotes/home', client.homeInput(fields, { clockAt: input.startAt }, catalog));
  assert.deepEqual(separate.periods.map(month => month.buyerBenefitKop), [200, 7000]);
});

test('Home purchase gate is strict with two competing storage occasions in one month', async t => {
  const home = await loginAs(await startProduct(t), 'home-demo');
  const base = homeQuoteInput({ months: 1 });
  const jobs = base.jobs.filter(job => job.service === 'storage').slice(0, 2)
    .map(job => ({ ...job, period: 1 }));
  for (const [second, decision, net] of [[2900, 'decline', 0], [2901, 'buy', 1], [null, 'conditional', null]]) {
    const quote = await post(home, 'quotes/home', { ...base, jobs, avoidedCostKopByJob: {
      'storage-1': 1000, 'storage-2': second
    } });
    assert.equal(quote.outcome, decision);
    assert.equal(quote.buyerNetKop, net);
    assert.equal(quote.operatorNetKop, 400);
  }
});

for (const correlation of ['independent', 'depot']) {
  test('Annual ' + correlation + ' credits distinguish zero portfolio, remaining liability and contract face', async t => {
    const admin = await loginAs(await startProduct(t), 'post-admin');
    const basis = { units: 0, firmCount: 0, locationCount: 0, correlation,
      windowsPerFirm: 2, missBp: 10000, remainingPeriodCredits: 0, remainingYearCredits: 1, depotFirms: 0, depotMisses: 2 };
    const zero = await post(admin, 'admin/model', basis);
    const portfolio = zero.model.annualPortfolioCreditProjection;
    assert.deepEqual([portfolio?.expectedKop, portfolio?.worstKop, portfolio?.remainingMaximumKop, portfolio?.contractualMaximumKop], [0, 0, 0, 0]);
    const zeroHtml = client.modelSummary(zero);
    const annualPanel = zeroHtml.split('Годовая оценка · весь портфель</h3>')[1]?.split('<h3>')[0];
    assert.ok(annualPanel);
    assert.ok(annualPanel.includes('Ожидаемая дополнительная компенсация</span><b>' + client.rub(0)));
    assert.ok(annualPanel.includes('Наибольшая дополнительная выплата по сценарию</span><b>' + client.rub(0)));
    assert.equal(zeroHtml.includes('Справочный расчёт · одна компания'), correlation === 'independent');
    assert.equal(zero.profitKop, -50000000);

    const nonzero = await post(admin, 'admin/model', { ...basis, units: 1000, firmCount: 3, locationCount: 3,
      depotFirms: 2 });
    const annual = nonzero.model.annualPortfolioCreditProjection;
    const projected = correlation === 'independent' ? 150000 : 100000;
    assert.deepEqual([annual.expectedKop, annual.worstKop, annual.remainingMaximumKop, annual.contractualMaximumKop],
      [projected, projected, 150000, 1800000]);
    const html = client.modelSummary(nonzero);
    assert.ok(html.includes('Договорный максимум по остатку годового лимита</span><b>' + client.rub(150000)));
    assert.ok(html.includes('Договорный максимум за полный год</span><b>' + client.rub(1800000)));
  });
}
