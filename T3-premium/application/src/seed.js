import { get, run, tx } from './db.js';
import { utcFromMoscow, iso } from './util.js';

export const FIXTURE_CLOCK_MS = Date.parse('2026-11-27T07:05:00.000Z');
export const PRICE_VERSION = 'book-2026-11-demo';
export const TERMS_VERSION = 'terms-2026-11-demo';
export const WAITLIST_UNITS = ['wl-synthetic-001', 'wl-synthetic-002', 'wl-synthetic-003', 'wl-synthetic-004', 'wl-synthetic-005', 'wl-synthetic-006'];

const collectionEvidence = 'Observed 2026-11-27 live Russian Post courier collection table: 920 RUB excluding VAT per eligible collection for 11-30 consignments; separate EMS pallet row also 920. Linked order 157-п returned 404 and an older indexed rendering showed 800, so the actual effective date, Moscow contract or address applicability unverified and VAT treatment beyond exclusion unproved; fixture territory/date are illustrative. https://info.pochta.ru/support/corporate-services/courier-sbor';
const collectionScope = 'Illustrative prior-day courier collection row for the fixture city, per collection excluding VAT; contract, address, capacity and historical date applicability unverified.';
const staleCollectionEvidence = 'Order 157-п dated 2026-06-10, effective 2026-06-25; Russian Post courier collection table; per collection excluding VAT; fixture coverage only. https://info.pochta.ru/support/corporate-services/courier-sbor';
const staleCollectionScope = 'Prior-day contracted courier collection in covered fixture city, per collection excluding VAT.';
const previousCollectionEvidence = 'Observed live Russian Post courier collection table; order 157-п link currently unavailable; historical effective date, Moscow contract and applicability unverified; per collection excluding VAT; fixture coverage only. https://info.pochta.ru/support/corporate-services/courier-sbor';
const previousCollectionScope = 'Historical prior-day courier collection row in the fixture city, per collection excluding VAT; contract and address applicability unverified.';

function insert(db, sql, params) {
  run(db, sql, ...params);
}

export function seedDatabase(db) {
  const seeded = get(db, "SELECT value FROM meta WHERE key = 'seedVersion'");
  if (seeded?.value === '1') {
    seedOperationalFixtures(db);
    tx(db, () => addJourneyFixtures(db));
    return false;
  }
  tx(db, () => {
    insert(db, 'INSERT INTO clock_state(id, at) VALUES (1, ?)', [FIXTURE_CLOCK_MS]);
    insert(db, 'INSERT INTO meta(key, value) VALUES (?, ?)', ['seedVersion', '1']);
    insert(db, 'INSERT INTO meta(key, value) VALUES (?, ?)', ['demoProvenance', 'Synthetic local fixture. No real contacts, cards, payments or production postal integration.']);
    insert(db, 'INSERT INTO meta(key, value) VALUES (?, ?)', ['waitlistUnits', JSON.stringify(WAITLIST_UNITS)]);

    const epoch = Date.parse('2026-01-31T09:00:00.000Z');
    insert(db, 'INSERT INTO household(id, displayKey, quotaEpochStart) VALUES (?, ?, ?)', ['hh-demo', 'Семья Демо', epoch]);
    insert(db, 'INSERT INTO firm(id, displayKey, contractFlag, verificationRef, quotaEpochStart) VALUES (?, ?, ?, ?, ?)', ['firm-prospect', 'Три Склада', 'absent', 'fixture-rights-pr-01', epoch]);
    insert(db, 'INSERT INTO firm(id, displayKey, contractFlag, verificationRef, quotaEpochStart) VALUES (?, ?, ?, ?, ?)', ['firm-ledger', 'Северный шкаф', 'absent', 'fixture-rights-lg-01', epoch]);
    insert(db, 'INSERT INTO firm(id, displayKey, contractFlag, verificationRef, quotaEpochStart) VALUES (?, ?, ?, ?, ?)', ['firm-other', 'Чужой продавец', 'covered', 'fixture-rights-other-01', epoch]);

    const actors = [
      ['actor-home', 'home-demo', 'household', 'hh-demo', null, 'Демо-домохозяйство'],
      ['actor-seller-admin', 'seller-admin', 'firm_owner', null, 'firm-prospect', 'Владелец «Три Склада»'],
      ['actor-seller-dispatch', 'seller-dispatch', 'firm_operator', null, 'firm-ledger', 'Оператор отгрузки'],
      ['actor-seller-finance', 'seller-finance', 'firm_finance', null, 'firm-ledger', 'Финансы продавца'],
      ['actor-post-admin', 'post-admin', 'post_admin', null, null, 'Администратор Почты'],
      ['actor-other-seller', 'other-seller', 'firm_owner', null, 'firm-other', 'Чужой владелец']
    ];
    for (const row of actors) insert(db, 'INSERT INTO actor(id, fixtureKey, role, householdId, firmId, displayLabel) VALUES (?, ?, ?, ?, ?, ?)', row);
    const seats = [
      ['actor-seller-admin', 'firm-prospect', 'firm_owner', 1],
      ['actor-seller-dispatch', 'firm-ledger', 'firm_operator', 1],
      ['actor-seller-finance', 'firm-ledger', 'firm_finance', 1],
      ['actor-other-seller', 'firm-other', 'firm_owner', 1]
    ];
    for (const row of seats) insert(db, 'INSERT INTO firm_seat(actorId, firmId, role, enabled) VALUES (?, ?, ?, ?)', row);

    const branchRows = [
      ['branch-a', 'fixture-moscow', 'Москва (синтетическая зона)', 'verified', 'verified', 'verified', 'synthetic branch survey 2026-11-20', Date.parse('2026-01-01T00:00:00.000Z'), null],
      ['branch-b', 'fixture-moscow', 'Москва (синтетическая зона)', 'verified', 'verified', 'verified', 'synthetic branch survey 2026-11-20', Date.parse('2026-01-01T00:00:00.000Z'), null],
      ['branch-c', 'fixture-moscow', 'Москва (синтетическая зона)', 'verified', 'verified', 'verified', 'synthetic branch survey 2026-11-20', Date.parse('2026-01-01T00:00:00.000Z'), null],
      ['branch-unknown', 'fixture-moscow', 'Москва (синтетическая зона)', 'verified', 'unknown', 'unknown', 'rights and slack intentionally unknown', Date.parse('2026-01-01T00:00:00.000Z'), null],
      ['branch-full', 'fixture-moscow', 'Москва (синтетическая зона)', 'verified', 'verified', 'full', 'synthetic capacity closed', Date.parse('2026-01-01T00:00:00.000Z'), null],
      ['branch-unsupported', 'fixture-other-city', 'Неподдерживаемый город', 'unsupported', 'denied', 'unknown', 'outside demo scope', Date.parse('2026-01-01T00:00:00.000Z'), null]
    ];
    for (const row of branchRows) insert(db, 'INSERT INTO branch(id, territory, city, coverageStatus, rightsStatus, slackStatus, capacityProvenance, validFrom, validTo) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)', row);

    const locations = [
      ['loc-a', 'branch-a', 'Склад А · приёмка', 1, 30, TERMS_VERSION],
      ['loc-b', 'branch-b', 'Склад Б · кросс-док', 1, 30, TERMS_VERSION],
      ['loc-c', 'branch-c', 'Склад В · возвраты', 1, 30, TERMS_VERSION],
      ['loc-unknown', 'branch-unknown', 'Точка с непроверенными правами', 1, 30, TERMS_VERSION],
      ['loc-full', 'branch-full', 'Переполненная точка', 1, 30, TERMS_VERSION],
      ['loc-unsupported', 'branch-unsupported', 'Точка вне демо', 1, 30, TERMS_VERSION]
    ];
    for (const row of locations) insert(db, 'INSERT INTO location(id, branchId, label, active, collectionLimit, termsVersion) VALUES (?, ?, ?, ?, ?, ?)', row);
    for (const firmId of ['firm-prospect', 'firm-ledger']) {
      for (const locationId of ['loc-a', 'loc-b', 'loc-c', 'loc-unknown', 'loc-full']) {
        insert(db, 'INSERT INTO firm_location(firmId, locationId, authorized) VALUES (?, ?, 1)', [firmId, locationId]);
      }
    }
    insert(db, 'INSERT INTO firm_location(firmId, locationId, authorized) VALUES (?, ?, 1)', ['firm-other', 'loc-a']);
    insert(db, 'INSERT INTO firm_actor_location(firmId, actorId, locationId) VALUES (?, ?, ?)', ['firm-ledger', 'actor-seller-dispatch', 'loc-a']);

    insert(db, 'INSERT INTO household_recipient(id, householdId, label) VALUES (?, ?, ?)', ['rcp-self', 'hh-demo', 'Анна · основной получатель']);
    insert(db, 'INSERT INTO household_recipient(id, householdId, label) VALUES (?, ?, ?)', ['rcp-mother', 'hh-demo', 'Мама']);
    insert(db, 'INSERT INTO household_recipient(id, householdId, label) VALUES (?, ?, ?)', ['rcp-son', 'hh-demo', 'Сын']);
    const timeline1 = JSON.stringify([
      { at: '2026-11-20T09:00:00.000Z', status: 'accepted', label: 'Принято в отделении' },
      { at: '2026-11-24T10:30:00.000Z', status: 'arrived', label: 'Прибыло в место вручения' }
    ]);
    const timeline2 = JSON.stringify([
      { at: '2026-11-22T12:00:00.000Z', status: 'in_transit', label: 'В пути' }
    ]);
    insert(db, 'INSERT INTO parcel(id, householdId, recipientId, status, branchId, storageEndsAt, eligibleExtensionDays, undoAvailable, timeline) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)', ['parcel-home-1', 'hh-demo', 'rcp-self', 'arrived', 'branch-a', utcFromMoscow(2026, 12, 5, 18), 7, 1, timeline1]);
    insert(db, 'INSERT INTO parcel(id, householdId, recipientId, status, branchId, storageEndsAt, eligibleExtensionDays, undoAvailable, timeline) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)', ['parcel-home-2', 'hh-demo', 'rcp-mother', 'in_transit', 'branch-b', utcFromMoscow(2026, 12, 9, 18), 7, 0, timeline2]);
    insert(db, 'INSERT INTO parcel(id, householdId, recipientId, status, branchId, storageEndsAt, eligibleExtensionDays, undoAvailable, timeline) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)', ['parcel-home-3', 'hh-demo', 'rcp-son', 'arrived', 'branch-c', utcFromMoscow(2026, 12, 5, 18), 7, 0, timeline1]);

    insert(db, 'INSERT INTO price_book(version, effectiveAt, publishedAt, termsVersion, status, actorId) VALUES (?, ?, ?, ?, ?, ?)', [PRICE_VERSION, Date.parse('2026-06-25T00:00:00.000Z'), Date.parse('2026-11-20T09:00:00.000Z'), TERMS_VERSION, 'active', 'actor-post-admin']);
    const rows = [
      ['row-home-fee', 'home_fee', 'Demo product policy', 2900, 0, 0, 'design', 'Recurring Home membership monthly fee. Checkout is monthly only.'],
      ['row-home-storage-cost', 'home_storage_cost', 'Demo bounded fulfillment policy', 1200, 0, 7, 'design', 'Maximum internal storage cost per eligible extension, capped at seven days.'],
      ['row-home-packaging', 'home_packaging_discount', 'Demo bounded fulfillment policy', 200, 1, 1, 'design', 'Funded packaging discount per eligible packaging occasion.'],
      ['row-home-pickup-cost', 'home_pickup_reservation_cost', 'Demo bounded fulfillment policy', 200, 1, 1, 'design', 'Internal reservation cost ceiling for one pickup.'],
      ['row-home-remedy', 'home_remedy', 'Demo service remedy policy', 600, 1, 1, 'design', 'Automatic simulated remedy for an eligible missed reserved pickup.'],
      ['row-home-service-storage', 'storage', 'Synthetic household service fixture', 9500, 1, 1000, 'synthetic', 'Generalized avoided storage/time occasion used only in the labeled final basket.'],
      ['row-home-service-packaging', 'packaging', 'Synthetic household service fixture', 200, 1, 1000, 'synthetic', 'Packaging comparison for the final basket.'],
      ['row-home-service-pickup', 'pickup', 'Synthetic household service fixture', 0, 1, 1000, 'synthetic', 'Pickup reservation has zero base buyer value in the final quote.'],
      ['row-postage-31311', 'parcel', 'Historical E4 scenario anchor', 31311, 1, 1000, 'assumption', 'One historical parcel postage amount; no live tariff extrapolation.'],
      ['row-postage-51277', 'parcel', 'Historical E4 scenario anchor', 51277, 1, 1000, 'assumption', 'One historical parcel postage amount; no live tariff extrapolation.'],
      ['row-wrapper-first', 'wrapper_first_location', 'Fictional dated Premium Business plan', 90000, 1, 1, 'design', 'Wrapper fee for first active firm location per month.'],
      ['row-wrapper-additional', 'wrapper_additional_location', 'Fictional dated Premium Business plan', 45000, 1, 1, 'design', 'Wrapper fee for each additional active firm location per month.'],
      ['row-collection-1-10', 'collection', collectionEvidence, 51000, 1, 10, 'assumption', collectionScope],
      ['row-collection-11-30', 'collection', collectionEvidence, 92000, 11, 30, 'assumption', collectionScope]
    ];
    for (const [id, service, source, amountKop, minItems, maxItems, assumptionClass, scope] of rows) {
      insert(db, 'INSERT INTO price_row(id, version, service, source, effectiveFrom, effectiveTo, territory, vatBasis, minItems, maxItems, amountKop, evidence, assumptionClass, scope) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)', [id, PRICE_VERSION, service, source, Date.parse('2026-06-25T00:00:00.000Z'), null, service.startsWith('wrapper') || service === 'collection' ? 'fixture-moscow' : 'fixture-home', 'excluding_vat_demo_basis', minItems, maxItems, amountKop, service === 'collection' ? collectionEvidence : source, assumptionClass, scope]);
    }

    function addSlot(id, branchId, y, m, d, h1, h2, capacity, planScope) {
      const startAt = utcFromMoscow(y, m, d, h1);
      const endAt = utcFromMoscow(y, m, d, h2);
      const cutoffAt = utcFromMoscow(y, m, d - 1, 18);
      insert(db, 'INSERT INTO slot(id, branchId, startAt, endAt, capacity, planScope, cutoffAt) VALUES (?, ?, ?, ?, ?, ?, ?)', [id, branchId, startAt, endAt, capacity, planScope, cutoffAt]);
    }

    const branches = ['branch-a', 'branch-b', 'branch-c'];
    for (let i = 1; i <= 20; i += 1) {
      const day = i <= 10 ? i : i + 2;
      addSlot(`slot-b${String(i).padStart(2, '0')}`, branches[(i - 1) % 3], 2026, 12, day, 9 + (i % 4), 10 + (i % 4), 1, 'business');
    }
    addSlot('slot-h01', 'branch-a', 2026, 12, 3, 12, 13, 1, 'home');
    addSlot('slot-h02', 'branch-b', 2026, 12, 8, 15, 16, 1, 'home');
    addSlot('slot-full-01', 'branch-full', 2026, 12, 4, 10, 11, 0, 'business');
    addSlot('slot-unknown-01', 'branch-unknown', 2026, 12, 4, 12, 13, 1, 'business');


    for (let i = 1; i <= 19; i += 1) {
      const day = 2 + i;
      addSlot(`slot-a${String(i).padStart(2, '0')}`, branches[(i - 1) % 3], 2026, 11, day, 9, 10, 1, 'business');
    }
    addSlot('slot-a20', 'branch-a', 2026, 11, 27, 9, 10, 1, 'business');

    insert(db, 'INSERT INTO subscription(id, ownerId, ownerType, plan, version, status, originalAnniversaryDay, startAt, nextDueAt, cancelAt, pauseLength, pauseStartOrdinal, pauseOrdinals, recurringConsent, createdAt, updatedAt) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)', ['sub-ledger', 'firm-ledger', 'firm', 'business', PRICE_VERSION, 'active', 1, utcFromMoscow(2026, 11, 1, 0), utcFromMoscow(2026, 12, 1, 0), null, null, null, '[]', 1, utcFromMoscow(2026, 11, 1, 0), utcFromMoscow(2026, 11, 1, 0)]);
    insert(db, 'INSERT INTO period(id, subscriptionId, ordinal, contractYear, dueAt, startAt, endAt, feeKop, paidAt, vintageStatus) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)', ['per-ledger-nov', 'sub-ledger', 1, 1, utcFromMoscow(2026, 11, 1, 0), utcFromMoscow(2026, 11, 1, 0), utcFromMoscow(2026, 12, 1, 0), 180000, utcFromMoscow(2026, 11, 1, 0, 1), 'open']);
    insert(db, 'INSERT INTO payment(id, periodId, kind, amountKop, originalPaymentId, simulatedAt) VALUES (?, ?, ?, ?, ?, ?)', ['pay-ledger-nov', 'per-ledger-nov', 'charge', 180000, null, utcFromMoscow(2026, 11, 1, 0, 1)]);
    insert(db, 'INSERT INTO invoice(id, firmId, periodId, status, version, issuedAt, totalKop, vatBasis, wrapperPaidKop, simulatedPayoutKop) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)', ['inv-nov', 'firm-ledger', 'per-ledger-nov', 'draft', PRICE_VERSION, null, 1928000, 'excluding_vat_demo_basis', 180000, 0]);
    insert(db, 'INSERT INTO invoice_line(id, invoiceId, type, locationId, amountKop, originType, originId, priceRowId) VALUES (?, ?, ?, ?, ?, ?, ?, ?)', ['line-inv-nov-wrapper', 'inv-nov', 'wrapper', null, 180000, 'payment', 'pay-ledger-nov', 'row-wrapper-first']);

    for (let i = 1; i <= 19; i += 1) {
      const id = `win-a${String(i).padStart(2, '0')}`;
      const slotId = `slot-a${String(i).padStart(2, '0')}`;
      const slot = get(db, 'SELECT startAt FROM slot WHERE id = ?', slotId);
      const locationId = ['loc-a', 'loc-b', 'loc-c'][(i - 1) % 3];
      insert(db, 'INSERT INTO reservation(id, slotId, plan, ownerType, ownerId, subscriptionId, periodId, vintageId, jobRef, parcelId, locationId, items, priceRowId, amountKop, acceptOverage, status, actualAt, disposition, evidenceCode, createdAt, finalizedAt) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)', [id, slotId, 'business', 'firm', 'firm-ledger', 'sub-ledger', 'per-ledger-nov', null, `ledger-job-${i}`, null, locationId, 15, 'row-collection-11-30', 92000, 0, 'served', slot.startAt + 20 * 60000, 'served', 'fixture_served', slot.startAt - 86400000, slot.startAt + 20 * 60000]);
      insert(db, 'INSERT INTO invoice_line(id, invoiceId, type, locationId, amountKop, originType, originId, priceRowId) VALUES (?, ?, ?, ?, ?, ?, ?, ?)', [`line-${id}`, 'inv-nov', 'meter', locationId, 92000, 'reservation', id, 'row-collection-11-30']);
    }
    const slotA20 = get(db, 'SELECT startAt FROM slot WHERE id = ?', 'slot-a20');
    insert(db, 'INSERT INTO reservation(id, slotId, plan, ownerType, ownerId, subscriptionId, periodId, vintageId, jobRef, parcelId, locationId, items, priceRowId, amountKop, acceptOverage, status, actualAt, disposition, evidenceCode, createdAt, finalizedAt) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)', ['win-a20', 'slot-a20', 'business', 'firm', 'firm-ledger', 'sub-ledger', 'per-ledger-nov', null, 'ledger-job-20', null, 'loc-a', 15, 'row-collection-11-30', 92000, 0, 'booked', null, null, null, slotA20.startAt - 86400000, null]);

    insert(db, 'INSERT INTO return_job(id, firmId, locationId, sourceRef, status, updatedAt) VALUES (?, ?, ?, ?, ?, ?)', ['ret-seed-1', 'firm-ledger', 'loc-a', 'fixture-return-001', 'received', FIXTURE_CLOCK_MS - 86400000]);

    seedFunnelFixtures(db);
    addOperationalFixtures(db);
    addJourneyFixtures(db);
  });
  return true;
}

function addJourneyFixtures(db) {
  run(db, 'INSERT OR IGNORE INTO slot(id, branchId, startAt, endAt, capacity, planScope, cutoffAt) VALUES (?, ?, ?, ?, ?, ?, ?)',
    'slot-journey-flex', 'branch-a', utcFromMoscow(2026, 11, 29, 12), utcFromMoscow(2026, 11, 29, 13),
    3, 'business', utcFromMoscow(2026, 11, 28, 18));
  run(db, "INSERT OR IGNORE INTO household(id, displayKey, quotaEpochStart) VALUES ('hh-journey-guest', 'Демо · приглашённый', ?)", FIXTURE_CLOCK_MS);
  run(db, "INSERT OR IGNORE INTO actor(id, fixtureKey, role, householdId, firmId, displayLabel) VALUES ('actor-journey-guest', 'home-guest', 'household', 'hh-journey-guest', NULL, 'Демо · приглашённый')");
}

function seedOperationalFixtures(db) {
  if (!get(db, "SELECT 1 FROM meta WHERE key = 'operational-fixtures-v1'")) tx(db, () => addOperationalFixtures(db));
  correctCollectionProvenance(db);
}

function correctCollectionProvenance(db) {
  for (const id of ['row-collection-1-10', 'row-collection-11-30']) {
    run(db, `UPDATE price_row SET source = ?, evidence = ?, assumptionClass = 'assumption', scope = ?
      WHERE id = ? AND version = ? AND service = 'collection'
        AND (assumptionClass = 'verified' OR source IN (?, ?) OR evidence IN (?, ?) OR scope IN (?, ?))`,
      collectionEvidence, collectionEvidence, collectionScope, id, PRICE_VERSION, staleCollectionEvidence, previousCollectionEvidence, staleCollectionEvidence, previousCollectionEvidence, staleCollectionScope, previousCollectionScope);
  }
}

function addOperationalFixtures(db) {
  run(db, "INSERT OR IGNORE INTO actor VALUES ('actor-ledger-owner','ledger-owner','firm_owner',NULL,'firm-ledger','Владелец «Северный шкаф»')");
  run(db, "INSERT OR IGNORE INTO firm_seat VALUES ('actor-ledger-owner','firm-ledger','firm_owner',1)");
  run(db, "INSERT OR IGNORE INTO owner_quota_epoch VALUES ('firm-ledger','firm',?)", utcFromMoscow(2026, 11, 1));
  run(db, "INSERT OR IGNORE INTO subscription_location SELECT DISTINCT subscriptionId,locationId FROM reservation WHERE subscriptionId = 'sub-ledger'");
  for (const [firm, location, source] of [
    ['firm-ledger', 'loc-a', 'fixture-return-001'], ['firm-ledger', 'loc-a', 'fixture-return-007'],
    ['firm-prospect', 'loc-a', 'fixture-return-007']
  ]) run(db, 'INSERT OR IGNORE INTO return_source VALUES (?, ?, ?)', firm, location, source);
  for (const unit of ['hh-demo', 'firm-prospect', 'firm-ledger', 'firm-other']) {
    run(db, "INSERT OR IGNORE INTO assignment VALUES ('demo-census',?,'demo','offer',10000,?,'demo')", unit, FIXTURE_CLOCK_MS);
  }
  run(db, "INSERT OR IGNORE INTO meta VALUES ('operational-fixtures-v1','1')");
}

function insertEvent(db, { eventId, type, occurredAt, source = 'historical_fixture', unitId, assignmentId, arm = 'offer', cycle = 'cycle-1', subjectId, occurrenceKey, data = {} }) {
  insert(db, 'INSERT INTO event(eventId, type, version, occurredAt, recordedAt, source, actorId, unitId, assignmentId, arm, cycle, serviceClass, locationClass, subjectId, occurrenceKey, dataJson) VALUES (?, ?, 1, ?, ?, ?, NULL, ?, ?, ?, ?, NULL, NULL, ?, ?, ?)', [eventId, type, occurredAt, occurredAt, source, unitId, assignmentId, arm, cycle, subjectId, occurrenceKey, JSON.stringify(data)]);
}

function seedFunnelFixtures(db) {
  const day0 = Date.parse('2026-01-01T00:00:00.000Z');
  const day = (n) => day0 + n * 86400000;
  const experimentId = 'g3-reconstructed-six';
  for (const unit of ['A', 'B', 'C', 'D', 'E', 'F']) {
    insert(db, 'INSERT INTO assignment(experimentId, unitId, cycle, arm, probability, assignedAt, source) VALUES (?, ?, ?, ?, ?, ?, ?)', [experimentId, `six-${unit}`, 'cycle-1', 'offer', 5000, day(0), 'historical_fixture']);
  }
  const ev = [];
  for (const unit of ['A', 'B', 'C', 'D', 'E']) {
    ev.push({ eventId: `six-${unit}-render`, type: 'offer_rendered', occurredAt: day(1), unitId: `six-${unit}`, subjectId: `six-${unit}`, occurrenceKey: 'render-1' });
  }
  for (const unit of ['A', 'B', 'C', 'D']) {
    ev.push({ eventId: `six-${unit}-start`, type: 'checkout_started', occurredAt: day(1), unitId: `six-${unit}`, subjectId: `six-${unit}`, occurrenceKey: 'start-1' });
  }
  ev.push(
    { eventId: 'six-A-pay-1', type: 'payment_settled', occurredAt: day(2), unitId: 'six-A', subjectId: 'pay-six-A-1', occurrenceKey: 'settle-1', data: { paymentId: 'pay-six-A-1', amountKop: 2900, firstPayment: true } },
    { eventId: 'six-A-pay-duplicate-transport', type: 'payment_settled', occurredAt: day(2), unitId: 'six-A', subjectId: 'pay-six-A-1', occurrenceKey: 'settle-1-duplicate-transport', data: { paymentId: 'pay-six-A-1', amountKop: 2900, firstPayment: true, duplicateTransport: true } },
    { eventId: 'six-A-activate', type: 'benefit_activated', occurredAt: day(3), unitId: 'six-A', subjectId: 'benefit-six-A-storage', occurrenceKey: 'activate-1' },
    { eventId: 'six-A-redeem', type: 'benefit_redeemed', occurredAt: day(4), unitId: 'six-A', subjectId: 'benefit-six-A-storage', occurrenceKey: 'redeem-1' },
    { eventId: 'six-A-renew', type: 'renewal_settled', occurredAt: day(39), unitId: 'six-A', subjectId: 'renewal-six-A-1', occurrenceKey: 'renewal-1', data: { paymentId: 'pay-six-A-2', firstPaymentId: 'pay-six-A-1', dueDay: 32 } },
    { eventId: 'six-B-pay', type: 'payment_settled', occurredAt: day(3), unitId: 'six-B', subjectId: 'pay-six-B-1', occurrenceKey: 'settle-1', data: { paymentId: 'pay-six-B-1', amountKop: 2900, firstPayment: true } },
    { eventId: 'six-B-refund', type: 'refund_settled', occurredAt: day(5), unitId: 'six-B', subjectId: 'refund-six-B-1', occurrenceKey: 'refund-1', data: { paymentId: 'pay-six-B-1', amountKop: 2900, fullRefund: true } },
    { eventId: 'six-B-cancel', type: 'cancel_requested', occurredAt: day(6), unitId: 'six-B', subjectId: 'sub-six-B', occurrenceKey: 'cancel-1' },
    { eventId: 'six-C-pay', type: 'payment_settled', occurredAt: day(4), unitId: 'six-C', subjectId: 'pay-six-C-1', occurrenceKey: 'settle-1', data: { paymentId: 'pay-six-C-1', amountKop: 2900, firstPayment: true } },
    { eventId: 'six-C-renew-late', type: 'renewal_settled', occurredAt: day(42), unitId: 'six-C', subjectId: 'renewal-six-C-1', occurrenceKey: 'renewal-1', data: { paymentId: 'pay-six-C-2', firstPaymentId: 'pay-six-C-1', dueDay: 34 } },
    { eventId: 'six-F-failed-invite', type: 'invite_failed', occurredAt: day(1), unitId: 'six-F', subjectId: 'invite-six-F', occurrenceKey: 'failed-1', data: { reasonCode: 'synthetic_nondelivery' } }
  );
  for (const event of ev) insertEvent(db, { ...event, assignmentId: `${experimentId}:${event.unitId}:cycle-1`, cycle: 'cycle-1' });

  const one = 'g3-raw-one-buyer';
  insert(db, 'INSERT INTO assignment(experimentId, unitId, cycle, arm, probability, assignedAt, source) VALUES (?, ?, ?, ?, ?, ?, ?)', [one, 'raw-X', 'cycle-1', 'offer', 5000, day(0), 'historical_fixture']);
  for (const event of [
    { eventId: 'raw-X-render', type: 'offer_rendered', occurredAt: day(1), unitId: 'raw-X', subjectId: 'raw-X', occurrenceKey: 'render-1' },
    { eventId: 'raw-X-pay', type: 'payment_settled', occurredAt: day(1), unitId: 'raw-X', subjectId: 'pay-raw-X-1', occurrenceKey: 'settle-1', data: { paymentId: 'pay-raw-X-1', firstPayment: true } },
    { eventId: 'raw-X-pay-dup', type: 'payment_settled', occurredAt: day(1), unitId: 'raw-X', subjectId: 'pay-raw-X-1', occurrenceKey: 'settle-duplicate-transport', data: { paymentId: 'pay-raw-X-1', firstPayment: true, duplicateTransport: true } },
    { eventId: 'raw-X-renew', type: 'renewal_settled', occurredAt: day(40), unitId: 'raw-X', subjectId: 'renewal-raw-X-1', occurrenceKey: 'renewal-1', data: { firstPaymentId: 'pay-raw-X-1', dueDay: 31 } }
  ]) insertEvent(db, { ...event, assignmentId: `${one}:raw-X:cycle-1`, cycle: 'cycle-1' });

  const missing = 'g3-raw-missing-render';
  for (const unit of ['miss-X', 'miss-Y']) {
    insert(db, 'INSERT INTO assignment(experimentId, unitId, cycle, arm, probability, assignedAt, source) VALUES (?, ?, ?, ?, ?, ?, ?)', [missing, unit, 'cycle-1', 'offer', 5000, day(0), 'historical_fixture']);
  }
  for (const event of [
    { eventId: 'miss-X-render', type: 'offer_rendered', occurredAt: day(1), unitId: 'miss-X', subjectId: 'miss-X', occurrenceKey: 'render-1' },
    { eventId: 'miss-X-pay', type: 'payment_settled', occurredAt: day(1), unitId: 'miss-X', subjectId: 'pay-miss-X-1', occurrenceKey: 'settle-1', data: { paymentId: 'pay-miss-X-1', firstPayment: true } },
    { eventId: 'miss-Y-pay', type: 'payment_settled', occurredAt: day(1), unitId: 'miss-Y', subjectId: 'pay-miss-Y-1', occurrenceKey: 'settle-1', data: { paymentId: 'pay-miss-Y-1', firstPayment: true } }
  ]) insertEvent(db, { ...event, assignmentId: `${missing}:${event.unitId}:cycle-1`, cycle: 'cycle-1' });
}

export function seedInfo() {
  return {
    clockAt: iso(FIXTURE_CLOCK_MS),
    priceVersion: PRICE_VERSION,
    termsVersion: TERMS_VERSION,
    waitlistUnits: WAITLIST_UNITS
  };
}
