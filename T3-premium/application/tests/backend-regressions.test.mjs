import test from 'node:test';
import assert from 'node:assert/strict';
import { startProduct, loginAs, row, count, assertSuccess, assertError, idempotencyKey } from './independent/harness.mjs';

const post = (session, path, body, key = idempotencyKey('regression')) => session.raw('POST', path, { body, key });
const read = (session, path) => session.raw('GET', path);
const miss = { disposition: 'operator_miss', actualAt: null, evidenceCode: 'fixture_no_arrival' };

async function buyHome(ctx) {
  const home = await loginAs(ctx, 'home-demo');
  const quote = assertSuccess(await home.quoteHome());
  return { home, ...assertSuccess(await home.checkout(quote.id)) };
}

test('operator grant revocation blocks replay and tenant quota edits stay local', async (t) => {
  const ctx = await startProduct(t);
  const prospect = await loginAs(ctx, 'seller-admin');
  const operator = await loginAs(ctx, 'seller-dispatch');
  const ledger = await loginAs(ctx, 'ledger-owner');
  const finance = await loginAs(ctx, 'seller-finance');
  const location = '/api/company/locations/loc-a';
  const change = assertSuccess(await post(prospect, location, { collectionLimit: 0 }));
  assert.equal(change.used, 0);
  assert.equal(change.remaining, 0);
  assert.equal(assertSuccess(await read(prospect, location)).collectionLimit, 0);
  assert.equal(assertSuccess(await read(operator, location)).collectionLimit, 30);

  const key = idempotencyKey('grant');
  const received = { locationId: 'loc-a', sourceRef: 'fixture-return-007', status: 'received' };
  assert.equal((await post(operator, '/api/returns', received, key)).status, 201);
  assert.equal((await post(operator, '/api/returns', received)).status, 200);
  assertError(await post(operator, '/api/returns', { ...received, sourceRef: 'fixture-return-999' }), 404, 'NOT_FOUND');
  assertSuccess(await post(ledger, '/api/company/users/actor-seller-dispatch', { role: 'firm_operator', locationIds: [], enabled: true }));
  assertError(await post(operator, '/api/returns', received, key), 403, 'FORBIDDEN');
  assertError(await post(operator, '/api/returns', received), 403, 'FORBIDDEN');
  assertError(await read(operator, location), 404, 'NOT_FOUND');

  assertSuccess(await post(ledger, '/api/company/users/actor-seller-finance', { role: 'firm_finance', locationIds: [], enabled: false }));
  assertError(await read(finance, '/api/invoices/inv-nov'), 403, 'FORBIDDEN');
  assertError(await read(finance, '/api/reports'), 403, 'FORBIDDEN');
});

test('trigger failure after credit rolls back the settlement and receipt', async (t) => {
  const ctx = await startProduct(t);
  const admin = await loginAs(ctx, 'post-admin');
  const key = idempotencyKey('credit-trigger');
  ctx.db.exec(`CREATE TEMP TRIGGER fail_credit_line BEFORE INSERT ON invoice_line
    WHEN NEW.originId = 'credit-a20'
    BEGIN SELECT RAISE(ABORT, 'regression failure after credit'); END`);
  const path = '/api/windows/win-a20/resolve';
  assertError(await post(admin, path, miss, key), 500, 'INTERNAL');
  assert.equal(count(ctx, 'credit'), 0);
  assert.equal(count(ctx, 'request_receipt', 'idempotencyKey = ?', key), 0);
  assert.equal(row(ctx, "SELECT status FROM reservation WHERE id = 'win-a20'").status, 'booked');
  assert.equal(row(ctx, "SELECT totalKop FROM invoice WHERE id = 'inv-nov'").totalKop, 1928000);
  ctx.db.exec('DROP TRIGGER fail_credit_line');
  const final = await post(admin, path, miss, key);
  assert.equal(assertSuccess(final).invoiceTotalKop, 1878000);
  assert.equal((await post(admin, path, miss)).text, final.text);
  assert.equal(count(ctx, 'credit'), 1);
});

test('scoped tracking and cancellation keep original work unique', async (t) => {
  const ctx = await startProduct(t);
  const { home } = await buyHome(ctx);
  const seller = await loginAs(ctx, 'seller-admin');
  const person = assertSuccess(await read(home, '/api/family/recipients/rcp-self'));
  assert.equal(person.id, 'rcp-self');
  assert.ok(person.parcels.every(({ recipientId }) => recipientId === person.id));
  const path = '/api/family/parcels/parcel-home-1';
  assert.equal(assertSuccess(await read(home, path)).branchId, 'branch-a');
  assertError(await read(home, '/api/family/parcels/not-a-parcel'), 404, 'NOT_FOUND');
  assertError(await read(seller, path), 403, 'FORBIDDEN');
  const body = { slotId: 'slot-h01', parcelId: 'parcel-home-1', locationId: null, jobRef: 'cancel-test', items: null, acceptOverage: false };
  const booking = assertSuccess(await post(home, '/api/windows', body));
  const cancel = `/api/windows/${booking.id}/cancel`;
  const release = assertSuccess(await post(home, cancel, {}));
  assert.equal(release.status, 'released');
  assert.deepEqual(assertSuccess(await post(home, cancel, {})), release);
  assertError(await post(home, '/api/windows', { ...body, jobRef: 'same-parcel-alias' }), 409, 'WINDOW_FINAL');
  assert.equal(count(ctx, 'reservation', "slotId = 'slot-h01' AND status IN ('booked','served','operator_miss','seller_fault')"), 0);
  assert.equal(row(ctx, "SELECT remaining FROM allowance WHERE kind = 'pickup'").remaining, 1);
});

test('changing quota or rates forces a fresh quote and historic book reads remain stable', async (t) => {
  const ctx = await startProduct(t);
  const seller = await loginAs(ctx, 'seller-admin');
  const admin = await loginAs(ctx, 'post-admin');
  const positive = { preset: 'positive' };
  const old = assertSuccess(await seller.quoteBusiness(positive));
  const location = '/api/company/locations/loc-a';
  assertSuccess(await post(seller, location, { collectionLimit: 1 }));
  assertError(await seller.checkout(old.id), 409, 'STALE_QUOTE');
  assert.equal(count(ctx, 'payment'), 1, 'only the seed payment exists');
  assertSuccess(await post(seller, location, { collectionLimit: 30 }));
  const revised = assertSuccess(await post(admin, '/api/admin/catalog', { baseVersion: old.version, effectiveAt: '2026-11-27T07:05:00.000Z',
    changes: [{ rowId: 'row-collection-11-30', amountKop: 93000, source: 'dated regression' }] }));
  const requoted = assertSuccess(await seller.quoteBusiness(positive));
  assert.equal(requoted.version, revised.version);
  assert.equal(requoted.meterKop, 1860000);
  const frozen = assertSuccess(await read(seller, `/api/catalog?version=${old.version}`));
  assert.equal(frozen.priceRows.find(({ id }) => id === 'row-collection-11-30').amountKop, 92000);
});

test('fixture census counts demo activity and masks settlement metrics', async (t) => {
  const ctx = await startProduct(t);
  const { home } = await buyHome(ctx);
  const admin = await loginAs(ctx, 'post-admin');
  const telemetry = assertSuccess(await post(home, '/api/telemetry', { type: 'offer_rendered', subjectId: 'hh-demo' }));
  assert.ok(telemetry.eventId);
  const census = assertSuccess(await read(admin, '/api/admin/funnel?experiment=demo-census'));
  assert.deepEqual([census.assigned, census.exposed, census.started, census.simulatedPays, census.grossBuyers], [4, 1, 1, 1, null]);
});

test('receipt failure rolls back the Home slot and allowance atomically', async (t) => {
  const ctx = await startProduct(t);
  const { home } = await buyHome(ctx);
  const key = idempotencyKey('pickup-trigger');
  ctx.db.exec(`CREATE TEMP TRIGGER fail_pickup_receipt BEFORE INSERT ON request_receipt
    WHEN NEW.resource = '/api/windows'
    BEGIN SELECT RAISE(ABORT, 'regression failure after pickup'); END`);
  const body = { slotId: 'slot-h01', parcelId: 'parcel-home-1', locationId: null, jobRef: 'rollback-pickup', items: null, acceptOverage: false };
  assertError(await post(home, '/api/windows', body, key), 500, 'INTERNAL');
  assert.equal(count(ctx, 'reservation', "plan = 'home'"), 0);
  assert.equal(count(ctx, 'benefit_entry', "kind = 'pickup'"), 0);
  assert.equal(row(ctx, "SELECT remaining FROM allowance WHERE kind = 'pickup'").remaining, 1);
  assert.equal(count(ctx, 'request_receipt', 'idempotencyKey = ?', key), 0);
  ctx.db.exec('DROP TRIGGER fail_pickup_receipt');
  assertSuccess(await post(home, '/api/windows', body, key));
  assert.equal(count(ctx, 'reservation', "plan = 'home'"), 1);
});

test('a January 31 lifecycle clamps February and returns to March 31', async (t) => {
  const ctx = await startProduct(t);
  const admin = await loginAs(ctx, 'post-admin');
  assertSuccess(await admin.advance('2027-01-31T09:00:00.000Z'));
  const { home, subscriptionId } = await buyHome(ctx);
  assertSuccess(await post(home, `/api/sub/${subscriptionId}`, { action: 'pause', length: 1 }));
  assertSuccess(await admin.advance('2027-02-28T09:00:00.000Z'));
  assert.equal(assertSuccess(await read(home, '/api/home')).hasPaidAccess, false);
  assertSuccess(await admin.advance('2027-03-31T09:00:00.000Z'));
  const view = assertSuccess(await read(home, '/api/home'));
  assert.equal(view.period.ordinal, 3);
  assert.equal(view.period.startAt, Date.parse('2027-03-31T09:00:00.000Z'));
  assert.equal(view.payments.length, 2);
  const budget = await post(home, `/api/sub/${subscriptionId}`, { action: 'pause', length: 2 });
  assertError(budget, 409, 'CAP_EXHAUSTED');
});

test('the fifth full-cost Home withdrawal opening waits for the original loss to age out', async (t) => {
  const ctx = await startProduct(t);
  const admin = await loginAs(ctx, 'post-admin');
  const hour = 3600000;
  const fixture = Date.parse('2026-11-27T07:05:00.000Z');
  for (let i = 0; i < 4; i += 1) {
    const at = fixture + 2 * hour * i;
    const parcelId = `budget-parcel-${i}`;
    const slotId = `budget-slot-${i}`;
    ctx.db.prepare("INSERT INTO parcel VALUES (?, 'hh-demo', 'rcp-self', 'arrived', 'branch-a', ?, 7, 0, '[]')").run(parcelId, fixture + 100 * hour);
    ctx.db.prepare("INSERT INTO slot VALUES (?, 'branch-a', ?, ?, 1, 'home', ?)").run(slotId, at + hour, at + 2 * hour, at);
    const { home, subscriptionId } = await buyHome(ctx);
    for (const kind of ['storage', 'packaging']) {
      assertSuccess(await post(home, `/api/benefits/${kind}`, { action: 'redeem', parcelId, jobRef: `${kind}-budget-${i}` }));
    }
    const pickup = assertSuccess(await post(home, '/api/windows', { slotId, parcelId, jobRef: `pickup-budget-${i}`, acceptOverage: false }));
    assertSuccess(await admin.advance(new Date(at + 2 * hour).toISOString()));
    assertSuccess(await post(admin, `/api/windows/${pickup.id}/resolve`, miss));
    assertSuccess(await post(home, `/api/sub/${subscriptionId}`, { action: 'withdraw' }));
  }
  assert.equal(row(ctx, "SELECT sum(amountKop) AS loss FROM subsidy_entry WHERE type = 'realized_loss'").loss, 10000);
  const home = await loginAs(ctx, 'home-demo');
  const tryOpen = async () => home.checkout(assertSuccess(await home.quoteHome()).id);
  assertError(await tryOpen(), 409, 'SUBSIDY_LIMIT');
  assertSuccess(await admin.advance('2027-11-27T09:04:59.999Z'));
  assertError(await tryOpen(), 409, 'SUBSIDY_LIMIT');
  assertSuccess(await admin.advance('2027-11-27T09:05:00.000Z'));
  assertSuccess(await tryOpen());
});

test('the 13th Business miss is capped in its original year and replay remains frozen', async (t) => {
  const ctx = await startProduct(t);
  const owner = await loginAs(ctx, 'seller-admin');
  const admin = await loginAs(ctx, 'post-admin');
  const book = await owner.catalog();
  const quote = assertSuccess(await owner.quoteBusiness({
    version: book.version, locations: [{ locationId: 'loc-a', slotIds: ['slot-b01', 'slot-b04'], itemsPerWindow: 15 }],
    existingContract: 'absent', savedMinutes: 120, hourlyCostKop: 90000, lossPerMissKop: 20000, missBp: 200, comparisonId: 'metered-business'
  }));
  assertSuccess(await owner.checkout(quote.id));
  const initial = assertSuccess(await read(owner, '/api/company')).windows;
  assertSuccess(await admin.advance('2026-12-06T12:00:00.000Z'));
  const first = await post(admin, `/api/windows/${initial[0].id}/resolve`, miss);
  assert.equal(assertSuccess(first).invoiceTotalKop, 40000);
  assertSuccess(await post(admin, `/api/windows/${initial[1].id}/resolve`, miss));
  assert.equal((await post(admin, `/api/windows/${initial[0].id}/resolve`, miss)).text, first.text);
  let delay;
  for (let month = 1; month <= 6; month += 1) {
    assertSuccess(await admin.advance(new Date(Date.UTC(2027, month - 1, 1, 10)).toISOString()));
    const ids = [];
    const n = month === 6 ? 1 : 2;
    for (let i = 0; i < n; i += 1) {
      const at = Date.UTC(2027, month - 1, 3 + i, 7);
      const slotId = `year-cap-${month}-${i}`;
      ctx.db.prepare("INSERT INTO slot VALUES (?, 'branch-a', ?, ?, 1, 'business', ?)").run(slotId, at, at + 3600000, at - 16 * 3600000);
      ids.push(assertSuccess(await post(owner, '/api/windows', {
        slotId, locationId: 'loc-a', jobRef: slotId, items: 15, acceptOverage: false
      })).id);
    }
    if (month === 6) {
      [delay] = ids;
      break;
    }
    assertSuccess(await admin.advance(new Date(Date.UTC(2027, month - 1, 5, 10)).toISOString()));
    for (const id of ids) assert.equal(assertSuccess(await post(admin, `/api/windows/${id}/resolve`, miss)).credit.status, 'posted');
  }
  assertSuccess(await admin.advance('2027-12-02T10:00:00.000Z'));
  const result = assertSuccess(await post(admin, `/api/windows/${delay}/resolve`, miss));
  assert.equal(result.credit.status, 'cap_exhausted');
  assert.equal(result.remainingCredits.contractYear, 0);
  assert.equal(row(ctx, 'SELECT contractYear FROM credit WHERE reservationId = ?', delay).contractYear, 1);
});
