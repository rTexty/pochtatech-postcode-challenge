import { all, get, run } from './db.js';
import { currentPriceBook, priceBookByVersion } from './quotes.js';
import { currentPaidPeriod, firmLocation, firstLiveSubscription, invoiceTotal, latestPeriod, purchasedLocations } from './scopes.js';
import { DAY_MS, badInput, conflict, exactFields, forbidden, iso, notFound, parseIso, randomId, requireBool,
  requireEnum, requireInt, requireString } from './util.js';

export function invoiceView(db, invoiceId, actor) {
  if (!actor?.firmId || !['firm_owner', 'firm_finance'].includes(actor.role)) throw forbidden('Invoice доступен owner/finance только своей фирмы');
  const invoice = get(db, 'SELECT * FROM invoice WHERE id = ? AND firmId = ?', invoiceId, actor.firmId);
  if (!invoice) throw notFound('Invoice не найден');
  const lines = all(db, 'SELECT id, type, locationId, amountKop, originId, priceRowId FROM invoice_line WHERE invoiceId = ? ORDER BY rowid', invoiceId);
  const total = invoiceTotal(db, invoiceId);
  const netDue = total - invoice.wrapperPaidKop;
  return {
    scenarioKey: 'adjudicated-2026-11',
    evidenceClass: 'synthetic',
    evidenceNote: 'Local fixture invoice serialization; monetary lines are executable ledger rows, not tax or payment documents.',
    id: invoice.id,
    periodId: invoice.periodId,
    status: invoice.status,
    unresolvedCount: get(db, "SELECT COUNT(*) AS count FROM reservation WHERE periodId = ? AND ownerId = ? AND plan = 'business' AND status = 'booked'", invoice.periodId, invoice.firmId).count,
    unresolvedEstimateKop: get(db, "SELECT COALESCE(SUM(amountKop),0) AS sum FROM reservation WHERE periodId = ? AND ownerId = ? AND plan = 'business' AND status = 'booked'", invoice.periodId, invoice.firmId).sum,
    lines,
    totalKop: total,
    vatBasis: invoice.vatBasis,
    wrapperPaidKop: invoice.wrapperPaidKop,
    netDueKop: netDue,
    simulatedPayoutKop: invoice.status === 'issued' ? Math.max(0, -netDue) : 0,
    demoLabel: 'Демонстрационный документ · без оплаты и налогового значения'
  };
}

function subscriptionView(subscription) {
  if (!subscription) return null;
  const pending = JSON.parse(subscription.pauseOrdinals);
  return { ...subscription, pauseLength: pending.length || null, pauseStartOrdinal: pending[0] ?? null };
}

export function companyView(db, actor) {
  if (!actor?.firmId || !['firm_owner', 'firm_operator', 'firm_finance'].includes(actor.role)) throw forbidden('Company portal недоступен для этой роли');
  const seat = get(db, 'SELECT * FROM firm_seat WHERE actorId = ? AND enabled = 1', actor.id);
  if (!seat) throw forbidden('Seat disabled');
  const firm = get(db, 'SELECT * FROM firm WHERE id = ?', actor.firmId);
  const subscription = firstLiveSubscription(db, actor.firmId, 'firm', 'business') ?? get(db, `SELECT * FROM subscription WHERE ownerId = ? AND ownerType = 'firm' AND plan = 'business' ORDER BY createdAt DESC LIMIT 1`, actor.firmId);
  let locations = all(db, 'SELECT locationId FROM firm_location WHERE firmId = ? AND authorized = 1 ORDER BY locationId', actor.firmId).map(({ locationId }) => firmLocation(db, actor.firmId, locationId));
  if (actor.role === 'firm_operator') {
    const granted = new Set(all(db, 'SELECT locationId FROM firm_actor_location WHERE firmId = ? AND actorId = ?', actor.firmId, actor.id).map((x) => x.locationId));
    locations = locations.filter((location) => granted.has(location.id));
  }
  const locationIds = locations.map((location) => location.id);
  const windows = locationIds.length ? all(db, `SELECT r.*, s.startAt, s.endAt FROM reservation r JOIN slot s ON s.id = r.slotId WHERE r.ownerId = ? AND r.plan = 'business' AND r.locationId IN (${locationIds.map(() => '?').join(',')}) ORDER BY s.startAt`, actor.firmId, ...locationIds) : [];
  const returnsRows = locationIds.length ? all(db, `SELECT * FROM return_job WHERE firmId = ? AND locationId IN (${locationIds.map(() => '?').join(',')}) ORDER BY updatedAt DESC`, actor.firmId, ...locationIds) : [];
  const invoices = actor.role === 'firm_operator' ? [] : all(db, 'SELECT id, periodId, status, totalKop, issuedAt FROM invoice WHERE firmId = ? ORDER BY rowid DESC', actor.firmId).map((invoice) => ({ ...invoice, ...get(db, "SELECT COUNT(*) AS unresolvedCount, COALESCE(SUM(amountKop),0) AS unresolvedEstimateKop FROM reservation WHERE periodId = ? AND ownerId = ? AND plan = 'business' AND status = 'booked'", invoice.periodId, actor.firmId) }));
  const users = actor.role === 'firm_owner' ? all(db, `SELECT a.id, a.fixtureKey, a.role, fs.enabled, COALESCE(json_group_array(fal.locationId), '[]') AS locationIdsJson FROM actor a JOIN firm_seat fs ON fs.actorId = a.id LEFT JOIN firm_actor_location fal ON fal.actorId = a.id AND fal.firmId = fs.firmId WHERE fs.firmId = ? GROUP BY a.id`, actor.firmId).map((row) => ({ ...row, locationIds: JSON.parse(row.locationIdsJson).filter(Boolean), locationIdsJson: undefined })) : [];
  const visibleWindows = actor.role === 'firm_operator' ? windows.map(({ amountKop, priceRowId, ...window }) => window) : windows;
  const locationIdsPurchased = subscription ? purchasedLocations(db, subscription.id).filter((id) => locationIds.includes(id)) : [];
  const clockAt = get(db, 'SELECT at FROM clock_state WHERE id = 1').at;
  const period = subscription ? currentPaidPeriod(db, subscription.id, clockAt) ?? latestPeriod(db, subscription.id) : null;
  return { firm, subscription: subscriptionView(subscription), period, locations, locationIdsPurchased, users, windows: visibleWindows, returns: returnsRows,
    invoices, currentTermsVersion: currentPriceBook(db, clockAt)?.termsVersion ?? null };
}

export function homeView(db, actor, clockAt) {
  if (!actor?.householdId) throw forbidden('Home portal недоступен для этой роли');
  const subscription = firstLiveSubscription(db, actor.householdId, 'household', 'home') ?? get(db, `SELECT * FROM subscription WHERE ownerId = ? AND ownerType = 'household' AND plan = 'home' ORDER BY createdAt DESC LIMIT 1`, actor.householdId);
  const period = subscription ? currentPaidPeriod(db, subscription.id, clockAt) ?? latestPeriod(db, subscription.id) : null;
  const allowances = period ? all(db, 'SELECT kind, vintageId, status, remaining, costCeilingKop FROM allowance WHERE vintageId = ? ORDER BY kind', period.id) : [];
  const entries = subscription ? all(db, `SELECT b.*, p.ordinal FROM benefit_entry b JOIN period p ON p.id = b.vintageId
    WHERE p.subscriptionId = ? ORDER BY b.effectiveAt, b.rowid`, subscription.id) : [];
  const reversed = new Set(entries.map((row) => row.originalEntryId));
  const history = entries.map((entry) => reversed.has(entry.id) ? { ...entry, status: 'reversed' } : entry);
  const payments = subscription ? all(db, `SELECT pay.* FROM payment pay JOIN period p ON p.id = pay.periodId
    WHERE p.subscriptionId = ? ORDER BY pay.simulatedAt, pay.rowid`, subscription.id) : [];
  const pendingRemedies = all(db, `SELECT h.reservationId, h.periodId, h.amountKop FROM home_remedy_hold h
    JOIN reservation r ON r.id = h.reservationId
    WHERE r.ownerType = 'household' AND r.ownerId = ? AND h.settledAt IS NULL ORDER BY h.openedAt`, actor.householdId);
  const remedyPayouts = all(db, `SELECT h.* FROM home_remedy_payout h JOIN reservation r ON r.id = h.reservationId
    WHERE r.ownerType = 'household' AND r.ownerId = ? ORDER BY h.paidAt, h.reservationId`, actor.householdId);
  const reminder = subscription && ['active','paused','grace'].includes(subscription.status) && subscription.cancelAt === null ? { at: iso(subscription.nextDueAt - 3 * DAY_MS), dueAt: iso(subscription.nextDueAt), text: 'Напоминание за 3 дня до продления Home' } : null;
  return { subscription: subscriptionView(subscription), period, allowances, history, payments, reminder, pendingRemedies, remedyPayouts, hasPaidAccess: Boolean(period && period.vintageStatus === 'open' && period.startAt <= clockAt && clockAt < period.endAt), currentTermsVersion: currentPriceBook(db, clockAt)?.termsVersion ?? null };
}

export function familyView(db, actor) {
  if (!actor?.householdId) throw forbidden('Family portal недоступен для этой роли');
  const recipients = all(db, 'SELECT id, label FROM household_recipient WHERE householdId = ? ORDER BY label', actor.householdId);
  const parcels = all(db, 'SELECT id, recipientId, status, branchId, storageEndsAt, timeline FROM parcel WHERE householdId = ? ORDER BY id', actor.householdId)
    .map((parcel) => ({ ...parcel, timeline: JSON.parse(parcel.timeline) }));
  return { recipients, parcels };
}

export function updateLocationLimit(db, locationId, input, actor) {
  if (actor?.role !== 'firm_owner') throw forbidden('Только owner может менять лимит локации');
  requireInt(input.collectionLimit, 'collectionLimit', 0, 1000);
  exactFields(input, ['collectionLimit']);
  const location = firmLocation(db, actor.firmId, locationId);
  if (!location?.active || location.authorized !== 1) throw notFound('Локация не найдена в области фирмы');
  run(db, `INSERT INTO firm_location_quota VALUES (?, ?, ?) ON CONFLICT(firmId,locationId) DO UPDATE SET collectionLimit = excluded.collectionLimit`, actor.firmId, locationId, input.collectionLimit);
  const at = get(db, 'SELECT at FROM clock_state WHERE id = 1').at;
  const used = get(db, `SELECT COUNT(*) AS count FROM reservation r JOIN period p ON p.id = r.periodId
    WHERE r.locationId = ? AND r.ownerId = ? AND r.plan = 'business' AND r.status != 'released' AND p.startAt <= ? AND p.endAt > ?`, locationId, actor.firmId, at, at).count;
  return { id: locationId, collectionLimit: input.collectionLimit, used, remaining: Math.max(0, input.collectionLimit - used) };
}

export function updateFirmUser(db, actorId, input, owner) {
  if (owner?.role !== 'firm_owner') throw forbidden('Только owner может менять seats');
  exactFields(input, ['role', 'enabled', 'locationIds']);
  const seat = get(db, 'SELECT * FROM firm_seat WHERE actorId = ? AND firmId = ?', actorId, owner.firmId);
  if (!seat) throw notFound('Seat не найден в фирме');
  if (seat.role === 'firm_owner') throw conflict('WINDOW_FINAL', 'Owner seat immutable');
  requireEnum(input.role, 'role', ['firm_operator', 'firm_finance']);
  requireBool(input.enabled, 'enabled');
  if (!Array.isArray(input.locationIds) || new Set(input.locationIds).size !== input.locationIds.length ||
      (input.role === 'firm_finance' && input.locationIds.length)) {
    throw badInput('locationIds must be unique and empty for finance', { field: 'locationIds', rule: 'role_scope' });
  }
  run(db, 'UPDATE firm_seat SET role = ?, enabled = ? WHERE actorId = ?', [input.role, input.enabled ? 1 : 0, actorId]);
  run(db, 'UPDATE actor SET role = ? WHERE id = ?', [input.role, actorId]);
  run(db, 'DELETE FROM firm_actor_location WHERE firmId = ? AND actorId = ?', [owner.firmId, actorId]);
  for (const locationId of input.locationIds) {
    requireString(locationId, 'locationIds', 1, 120);
    const grant = firmLocation(db, owner.firmId, locationId);
    if (!grant?.active || grant.authorized !== 1) throw badInput('location grant outside firm scope', { field: 'locationIds', rule: 'tenant_scope', locationId });
    run(db, 'INSERT INTO firm_actor_location(firmId, actorId, locationId) VALUES (?, ?, ?)', [owner.firmId, actorId, locationId]);
  }
  return { id: actorId, role: input.role, locationIds: input.locationIds, enabled: input.enabled };
}

export function postReturn(db, input, actor, clockAt) {
  if (!actor?.firmId || !['firm_owner', 'firm_operator'].includes(actor.role)) throw forbidden('Returns доступны owner/scoped operator');
  exactFields(input, ['locationId', 'sourceRef', 'status']);
  requireString(input.locationId, 'locationId', 1, 120);
  requireString(input.sourceRef, 'sourceRef', 1, 120, /^fixture-return-[A-Za-z0-9_-]+$/);
  requireEnum(input.status, 'status', ['received', 'reconciled']);
  const grant = firmLocation(db, actor.firmId, input.locationId);
  if (!grant?.active || grant.authorized !== 1) throw forbidden('Локация вне tenant scope');
  if (actor.role === 'firm_operator') {
    const scoped = get(db, 'SELECT * FROM firm_actor_location WHERE firmId = ? AND actorId = ? AND locationId = ?', actor.firmId, actor.id, input.locationId);
    if (!scoped) throw forbidden('Оператор не имеет scoped grant');
  }
  const existing = get(db, 'SELECT * FROM return_job WHERE firmId = ? AND locationId = ? AND sourceRef = ?', actor.firmId, input.locationId, input.sourceRef);
  if (!existing) {
    if (!get(db, 'SELECT 1 FROM return_source WHERE firmId = ? AND locationId = ? AND sourceRef = ?', actor.firmId, input.locationId, input.sourceRef)) throw notFound('Unknown fixture return source');
    if (input.status !== 'received') throw conflict('WINDOW_FINAL', 'reconciled requires prior receipt');
    const id = randomId('ret');
    run(db, 'INSERT INTO return_job(id, firmId, locationId, sourceRef, status, updatedAt) VALUES (?, ?, ?, ?, ?, ?)', [id, actor.firmId, input.locationId, input.sourceRef, 'received', clockAt]);
    return { created: true, id, locationId: input.locationId, sourceRef: input.sourceRef, status: 'received', updatedAt: iso(clockAt) };
  }
  if (existing.status === input.status) return { id: existing.id, locationId: existing.locationId, sourceRef: existing.sourceRef, status: existing.status, updatedAt: iso(existing.updatedAt) };
  if (existing.status === 'received' && input.status === 'reconciled') {
    run(db, 'UPDATE return_job SET status = \'reconciled\', updatedAt = ? WHERE id = ?', [clockAt, existing.id]);
    return { id: existing.id, locationId: existing.locationId, sourceRef: existing.sourceRef, status: 'reconciled', updatedAt: iso(clockAt) };
  }
  throw conflict('WINDOW_FINAL', 'Return transitions are forward-only');
}

export function reportView(db, actor, periodId = null) {
  if (!actor?.firmId || !['firm_owner', 'firm_finance'].includes(actor.role)) throw forbidden('Finance export доступен только owner/finance фирмы');
  const invoices = all(db, `SELECT i.*, p.startAt, p.endAt FROM invoice i JOIN period p ON p.id = i.periodId
    WHERE i.firmId = ? AND (? IS NULL OR i.periodId = ?)`, actor.firmId, periodId, periodId);
  if (periodId && !invoices.length) throw notFound('Period is outside finance scope');
  const windows = all(db, `SELECT r.locationId, 'window' AS kind, r.id AS reference, COALESCE(r.finalizedAt, r.createdAt) AS occurredAt,
    COALESCE(l.amountKop,0) AS amountKop, r.status FROM reservation r
    LEFT JOIN invoice_line l ON l.originType = 'reservation' AND l.originId = r.id
    WHERE r.ownerId = ? AND r.plan = 'business' AND (? IS NULL OR r.periodId = ?)`, actor.firmId, periodId, periodId);
  const ledger = all(db, `SELECT l.locationId, CASE l.type WHEN 'wrapper' THEN 'fee' ELSE 'credit' END AS kind,
    l.originId AS reference, COALESCE(c.createdAt,p.simulatedAt) AS occurredAt, l.amountKop,
    CASE l.type WHEN 'wrapper' THEN 'paid' ELSE 'posted' END AS status FROM invoice_line l JOIN invoice i ON i.id = l.invoiceId
    LEFT JOIN payment p ON l.type = 'wrapper' AND p.id = l.originId LEFT JOIN credit c ON l.type = 'credit' AND c.id = l.originId
    WHERE l.type IN ('wrapper','credit') AND i.firmId = ? AND (? IS NULL OR i.periodId = ?)`, actor.firmId, periodId, periodId);
  const returns = all(db, `SELECT locationId, 'return' AS kind, id AS reference, updatedAt AS occurredAt, 0 AS amountKop, status
    FROM return_job WHERE firmId = ? AND (? IS NULL OR updatedAt >= ? AND updatedAt < ?)`, actor.firmId, periodId, invoices[0]?.startAt ?? null, invoices[0]?.endAt ?? null);
  const detailedRows = [...windows, ...ledger, ...returns].sort((a, b) => a.occurredAt - b.occurredAt || a.reference.localeCompare(b.reference));
  const sum = (kind) => detailedRows.filter((row) => row.kind === kind).reduce((amount, row) => amount + row.amountKop, 0);
  return {
    scenarioKey: 'adjudicated-2026-11',
    evidenceClass: 'synthetic',
    evidenceNote: 'Local fixture finance export; rows derive from executable ledger state and are not external accounting evidence.',
    counts: { windows: windows.length, returns: returns.length, credits: ledger.filter((row) => row.kind === 'credit').length },
    meteredKop: sum('window'), feesKop: sum('fee'), creditsKop: sum('credit'),
    totalKop: sum('window') + sum('fee') + sum('credit'),
    netDueKop: sum('window') + sum('credit'),
    simulatedPayoutKop: invoices.reduce((total, invoice) => total + invoice.simulatedPayoutKop, 0),
    returnsReconciled: returns.filter((row) => row.status === 'reconciled').length,
    rows: detailedRows.map((row) => ({ ...row, occurredAt: iso(row.occurredAt) }))
  };
}

export function publishCatalog(db, input, actor, clockAt) {
  if (actor?.role !== 'post_admin') throw forbidden('Catalog publication доступна только post_admin');
  exactFields(input, ['baseVersion', 'effectiveAt', 'changes']);
  requireString(input.baseVersion, 'baseVersion', 1, 120);
  const base = get(db, 'SELECT * FROM price_book WHERE version = ?', input.baseVersion);
  if (!base) throw notFound('Base price version не найден');
  const current = currentPriceBook(db, clockAt);
  if (!current || current.version !== input.baseVersion) throw conflict('STALE_QUOTE', 'Base version is stale; publish from current book', { currentVersion: current?.version ?? null, baseVersion: input.baseVersion });
  const effectiveAt = parseIso(input.effectiveAt, 'effectiveAt');
  if (!Array.isArray(input.changes) || input.changes.length < 1 || input.changes.length > 100) throw badInput('changes must contain 1–100 rows', { field: 'changes', rule: 'length' });
  const approved = new Set(all(db, 'SELECT id FROM price_row WHERE version = ?', input.baseVersion).map((row) => row.id));
  if (get(db, "SELECT 1 FROM price_book WHERE effectiveAt = ? AND status = 'pending'", effectiveAt)) throw conflict('TERMS_CHANGED', 'A pending book already uses this effective instant');
  if (effectiveAt < current.effectiveAt) throw badInput('Cannot publish before the current effective date', { field: 'effectiveAt', rule: 'effective_order' });
  const version = randomId(`book-${effectiveAt}`);
  const status = effectiveAt <= clockAt ? 'active' : 'pending';
  run(db, 'INSERT INTO price_book(version, effectiveAt, publishedAt, termsVersion, status, actorId) VALUES (?, ?, ?, ?, ?, ?)', [version, effectiveAt, clockAt, `terms-${version}`, status, actor.id]);
  const changes = new Map();
  for (const change of input.changes) {
    if (!change || typeof change !== 'object' || Array.isArray(change)) throw badInput('Expected rate change object', { field: 'changes', rule: 'object' });
    exactFields(change, ['rowId', 'amountKop', 'source', 'effectiveTo']);
    requireString(change.rowId, 'changes[].rowId', 1, 120);
    if (!approved.has(change.rowId)) throw badInput('only approved fixture row IDs may be changed', { field: 'changes[].rowId', rule: 'unknown_row' });
    requireInt(change.amountKop, 'changes[].amountKop', 0, Number.MAX_SAFE_INTEGER);
    requireString(change.source, 'changes[].source', 1, 500);
    if (changes.has(change.rowId)) throw badInput('Duplicate rate change', { field: 'changes[].rowId', rule: 'duplicate' });
    changes.set(change.rowId, change);
  }
  const baseRows = all(db, 'SELECT * FROM price_row WHERE version = ?', input.baseVersion);
  for (const row of baseRows) {
    const change = changes.get(row.id);
    const amount = change ? change.amountKop : row.amountKop;
    const source = change ? change.source : row.source;
    const effectiveTo = change?.effectiveTo === undefined ? row.effectiveTo : change.effectiveTo === null ? null : parseIso(change.effectiveTo, 'changes[].effectiveTo');
    if (effectiveTo !== null && effectiveTo <= row.effectiveFrom) throw badInput('Rate end must follow its start', { field: 'changes[].effectiveTo', rule: 'effective_order' });
    if (['home_fee','home_packaging_discount','home_pickup_reservation_cost','home_remedy','wrapper_first_location','wrapper_additional_location'].includes(row.service) && (amount !== row.amountKop || effectiveTo !== row.effectiveTo)) throw badInput('Published change would alter a fixed demo term', { field: 'changes', rule: 'fixed_policy' });
    if (row.id === 'row-home-storage-cost' && (amount > 1200 || effectiveTo !== row.effectiveTo)) throw badInput('storage cost violates Home funding invariant', { field: 'changes[].amountKop', rule: 'storage_cost_ceiling' });
    if (row.id === 'row-home-remedy' && amount > 600) throw badInput('remedy violates Home funding invariant', { field: 'changes[].amountKop', rule: 'remedy_cost_ceiling' });
    run(db, 'INSERT INTO price_row(id, version, service, source, effectiveFrom, effectiveTo, territory, vatBasis, minItems, maxItems, amountKop, evidence, assumptionClass, scope) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)', [row.id, version, row.service, source, row.effectiveFrom, effectiveTo, row.territory, row.vatBasis, row.minItems, row.maxItems, amount, row.evidence, row.assumptionClass, row.scope]);
  }
  if (status === 'active') {
    run(db, `UPDATE price_book SET status = 'superseded' WHERE version = ?`, [input.baseVersion]);
  }
  return { version, effectiveAt: iso(effectiveAt) };
}

export function catalogView(db, clockAt, version = null) {
  const book = version === null ? currentPriceBook(db, clockAt) : priceBookByVersion(db, version);
  if (!book) throw notFound('Price version not found');
  const rows = book ? all(db, 'SELECT * FROM price_row WHERE version = ? ORDER BY service, minItems', book.version) : [];
  const fixtureBranches = all(db, 'SELECT id, territory, city, coverageStatus, rightsStatus, slackStatus, capacityProvenance FROM branch ORDER BY id');
  const fixtureSlots = all(db, 'SELECT id, branchId, startAt, endAt, capacity, planScope, cutoffAt FROM slot ORDER BY startAt LIMIT 200').map((slot) => ({ ...slot, startAt: iso(slot.startAt), endAt: iso(slot.endAt), cutoffAt: iso(slot.cutoffAt) }));
  return {
    scenarioKey: 'adjudicated-2026-11',
    evidenceClass: 'synthetic',
    evidenceNote: 'Versioned local fixture price book; row-level evidence and assumptionClass fields remain authoritative.',
    version: book?.version ?? null,
    effectiveAt: book ? iso(book.effectiveAt) : null,
    termsVersion: book?.termsVersion ?? null,
    plans: [
      { id: 'home', title: 'Премиум Дом', monthlyFeeKop: 2900, checkout: 'monthly_only', caps: { storageKop: 1200, packagingKop: 200, pickupKop: 200, remedyKop: 600, servicingKop: 300 } },
      { id: 'business', title: 'Премиум Бизнес', wrapperFirstKop: 90000, wrapperAdditionalKop: 45000, meter: 'per collection separately under historical fixture assumptions' }
    ],
    priceRows: rows.map((row) => ({ ...row, effectiveFrom: iso(row.effectiveFrom), effectiveTo: row.effectiveTo === null ? null : iso(row.effectiveTo) })),
    fixtureBranches,
    fixtureSlots
  };
}
