const text = (form, key) => String(form.get(key) ?? '').trim();

export const inspectionFacts = [
  ['queueStopped', 'Очередь печати остановлена или пуста'],
  ['printContextClosed', 'Контекст печати закрыт'],
  ['inspectedTray', 'Лоток осмотрен'],
  ['inspectedDestination', 'Место назначения осмотрено'],
  ['inspectedJobOutput', 'Выход задания печати проверен'],
];

function requiredText(form, key, message) {
  const value = text(form, key);
  if (!value) throw new Error(message);
  return value;
}

function paperCopy(form) {
  const pageNumbers = text(form, 'pageNumbers').split(',').map(page => Number(page.trim()));
  if (pageNumbers.some(page => !Number.isSafeInteger(page) || page <= 0)
    || new Set(pageNumbers).size !== pageNumbers.length) {
    throw new Error('Укажите уникальные положительные номера страниц через запятую');
  }
  const observedRevision = text(form, 'observedRevision');
  const revision = observedRevision ? Number(observedRevision) : null;
  if (revision !== null && (!Number.isSafeInteger(revision) || revision < 1)) {
    throw new Error('Укажите положительный целый номер ревизии на бумаге');
  }
  const location = requiredText(form, 'location', 'Укажите место каждой копии');
  return {
    observedAttemptId: text(form, 'observedAttemptId') || null,
    observedDocId: text(form, 'observedDocId') || null,
    observedRevision: revision,
    location,
    pageNumbers,
    binToken: location === 'attached' ? text(form, 'binToken') || null : null,
  };
}

export function paperObservation(attemptId, form, copies) {
  const facts = Object.fromEntries(inspectionFacts.map(([key]) => {
    const answer = form.get(key);
    if (answer !== 'true' && answer !== 'false') throw new Error('Дайте ответ по каждому пункту осмотра');
    return [key, answer === 'true'];
  }));
  const basis = requiredText(form, 'basis', 'Укажите основание осмотра');
  return { kind: 'paper', subjectId: attemptId, evidence: { attemptId, copies: copies.map(paperCopy), ...facts, basis } };
}

export function paperDisposition(attemptId, form) {
  const disposition = requiredText(form, 'disposition', 'Выберите решение по бумаге');
  const observationIds = form.getAll('observationId');
  if (!observationIds.length) throw new Error('Выберите наблюдения этой попытки');
  return {
    attemptId, disposition, observationIds,
    copyId: disposition === 'no_output' ? null : text(form, 'copyId') || null,
    basis: requiredText(form, 'basis', 'Укажите основание решения'),
  };
}

export function paperHistory(events, attemptId, claimedAt) {
  const claim = claimedAt && events.find(event => event.type === 'PRINT_CLAIMED'
    && event.payload.result.attemptId === attemptId);
  return events.filter(event => {
    const args = event.payload.input?.args;
    return event.type === 'OBSERVED' && args?.kind === 'paper' && args.subjectId === attemptId
      && (!claim || event.seq > claim.seq);
  }).map(event => ({
    id: event.payload.result.observationId,
    actorId: event.actorId,
    evidence: event.payload.input.args.evidence,
  }));
}

export function pendingCue(shift, events, actorId) {
  const decision = shift.pendingDecision;
  if (!decision) return null;
  const original = events.find(event => ['SCAN_RECORDED', 'DECISION_RECORDED'].includes(event.type)
    && event.payload.result.decision?.decisionId === decision.decisionId);
  const item = original?.payload.result.item;
  const activeCustodyHold = shift.holds.some(hold => hold.status === 'open'
    && hold.code === 'CUSTODY_UNRESOLVED' && hold.subjectId === item?.itemId);
  const bin = shift.bins.find(row => row.binId === decision.chosenBinId);
  const boundBin = decision.dependencies.binRevisions.find(row => row.binId === decision.chosenBinId);
  return {
    decision,
    item,
    original,
    outcome: decision.purpose === 'dispatch' ? 'certified' : 'stage_offer',
    canConfirm: original?.actorId === actorId
      && ['dispatch', 'stage'].includes(decision.purpose)
      && !activeCustodyHold && bin?.state === 'open' && bin.revision === boundBin?.revision
      && decision.state === 'live' && Date.parse(shift.clockAt) < Date.parse(decision.leaseUntil),
  };
}

export function scannerEnter(event, input) {
  return event.key === 'Enter' && event.target !== input;
}

export function retainedObservation(row, form) {
  return { kind: 'retained', subjectId: row.itemId, evidence: {
    legId: row.legId,
    location: requiredText(form, 'location', 'Укажите наблюдаемое место хранения'),
    basis: requiredText(form, 'basis', 'Укажите основание наблюдения'),
  } };
}

export function partialEntries(rows, basis, actorId) {
  return rows.flatMap(row => {
    const hold = row.holds?.[0];
    const retained = row.retainedWitness;
    const shelf = row.shelfWitness;
    if (!hold || (!shelf && (!retained || retained.actorId === actorId))) return [];
    return [{
      itemId: row.itemId, legId: row.legId, holdId: hold.holdId, ownerId: hold.ownerId, reason: hold.code,
      basis, location: shelf ? 'shelf-observed' : retained.location,
      segregationObservationId: shelf || retained.observationId,
    }];
  });
}

export function binUpdate(form, existing) {
  const model = text(form, 'model');
  const purpose = model === 'training-shelf' ? 'shelf' : 'dispatch';
  return {
    binId: existing?.binId ?? null,
    floorOrder: existing?.floorOrder ?? 50,
    location: text(form, 'location'), token: text(form, 'token'), model, purpose,
    containerDir: purpose === 'shelf' ? null : text(form, 'containerDir'),
    waybillDir: purpose === 'shelf' ? null : text(form, 'waybillDir'),
    contentType: existing ? existing.contentType : 'Письменная корреспонденция',
    type: existing ? existing.type : 'Мешок',
    number: text(form, 'number'),
    seal: existing?.seal ?? null,
    grossG: existing?.grossG ?? null,
    weightMode: existing?.weightMode ?? 'calculated',
  };
}

export function reopenBin(binId, form) {
  return { binId, reason: requiredText(form, 'reason', 'Укажите причину вскрытия') };
}

export function searchParams(form) {
  const params = new URLSearchParams();
  for (const field of ['q', 'destination', 'kind', 'from', 'to']) {
    const value = text(form, field);
    if (value) params.set(field, value);
  }
  return params;
}
