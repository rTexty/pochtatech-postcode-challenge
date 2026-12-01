import { digestCanonical, iso, parseJson, sha256Bytes } from './canonical.js';
import { all, one } from './db.js';
import { currentPlan, evaluateLeg, placementWeight } from './facts.js';

export function parseEvidence(row) {
  return row ? parseJson(row.evidenceJson, {}) : {};
}

export function dueRows(db, batchId) {
  return all(db, `SELECT d.*,i.identifier,l.type,l.revision AS legRevision FROM due d JOIN item i ON i.itemId=d.itemId JOIN leg l ON l.legId=d.legId
    WHERE d.batchId=? ORDER BY d.legId ASC`, batchId);
}

export function ledgerHash(db, batchId) {
  return digestCanonical(dueRows(db, batchId).map((row) => ({
    legId: row.legId,
    itemId: row.itemId,
    enteredAt: row.enteredAt,
    legRevision: row.legRevision,
    sourceFactIds: parseJson(row.sourceFactIds, []).slice().sort(),
    reason: row.reason,
    status: row.status,
    successorLegId: row.successorLegId,
  })));
}

function activePlacements(db, batchId) {
  return all(db, `SELECT p.*,b.token,b.purpose AS binPurpose,b.state AS binState,b.revision AS binRevision,b.tareG,b.capacityG,b.seal AS binSeal,b.grossG AS binGrossG,i.identifier,i.weightG
    FROM placement p JOIN bin b ON b.binId=p.binId JOIN item i ON i.itemId=p.itemId
    WHERE p.batchId=? AND p.active=1 ORDER BY p.binId ASC,p.itemId ASC`, batchId);
}

function latestInventory(db, bin) {
  const rows = all(db, `SELECT * FROM observation WHERE subjectKind='bin' AND subjectId=? AND kind='inventory' ORDER BY at DESC, rowid DESC`, bin.binId);
  return rows.find((row) => parseJson(row.boundRevisionsJson, {}).binRevision === bin.revision) ?? null;
}

export function documentEffectiveCopy(db, doc) {
  if (!doc) return null;
  return one(db, `SELECT c.* FROM copy c JOIN print_attempt pa USING(attemptId) WHERE c.docId=? AND c.disposition='effective' AND pa.mode<>'archive' AND pa.state='accounted' ORDER BY c.createdAt DESC LIMIT 1`, doc.docId);
}

function unresolvedPrintRows(db, streamId) {
  return all(db, `SELECT * FROM print_attempt WHERE streamId=? AND state IN ('requested','claimed','escalated') ORDER BY requestedAt ASC`, streamId);
}

function unaccountedCopies(db, streamId) {
  return all(db, `SELECT * FROM copy WHERE streamId=? AND disposition='unaccounted' ORDER BY createdAt ASC`, streamId);
}

export function releaseScope(db, batch, approval = null) {
  const stream = one(db, 'SELECT * FROM stream WHERE streamId=?', batch.streamId);
  const now = stream.clockAt;
  const ledger = dueRows(db, batch.batchId);
  const history = ledger.filter(row => row.status === 'successor');
  const due = ledger.filter(row => !['candidate', 'storage', 'successor'].includes(row.status));
  const candidates = ledger.filter(row => row.status === 'candidate');
  const controls = ledger.filter(row => row.status === 'storage');
  const placements = activePlacements(db, batch.batchId).map(row => ({ ...row, weightG: placementWeight(db, row, now) }));
  const byItem = new Map(placements.map((row) => [row.itemId, row]));
  const unresolved = [];
  const included = [];
  const excluded = [];
  const approvalEntries = approval ? parseJson(approval.entriesJson, []) : [];
  const approvalItems = new Set(approvalEntries.map((entry) => entry.itemId));
  for (const row of due) {
    const placement = byItem.get(row.itemId);
    const leg = one(db, 'SELECT * FROM leg WHERE legId=? AND streamId=?', row.legId, stream.streamId);
    const bin = placement && one(db, 'SELECT * FROM bin WHERE binId=? AND batchId=?', placement.binId, batch.batchId);
    const committed = row.status === 'due' && placement?.legId === row.legId && placement.mode === 'dispatch' && bin
      && evaluateLeg(db, { stream, batch, leg, now, commitmentBin: bin }).outcome === 'certified';
    if (!committed) {
      unresolved.push({
        itemId: row.itemId,
        legId: row.legId,
        identifier: row.identifier,
        reason: placement?.mode === 'staged' ? 'STAGED' : 'NOT_PLACED',
        placementMode: placement?.mode ?? null,
        binId: placement?.binId ?? null,
        binPurpose: placement?.binPurpose ?? null,
        retainedWitness: placement ? null : retainedInventory(db, batch, row),
        shelfWitness: bin?.purpose === 'shelf' ? shelfInventory(db, bin, placement) : null,
        holds: all(db, `SELECT h.holdId,h.ownerId,h.code,h.dueAt FROM hold h JOIN actor a ON a.actorId=h.ownerId
          WHERE h.batchId=? AND a.office=? AND h.status='open' AND h.subjectId IN (?,?) ORDER BY h.holdId`,
        batch.batchId, batch.office, row.itemId, row.legId),
      });
    }
    if (approvalItems.has(row.itemId)) excluded.push({ ...row, ...approvalEntries.find(entry => entry.itemId === row.itemId) });
    else if (committed) included.push({ ...row, placement });
  }
  return { due, history, candidates, controls, placements, unresolved, included, excluded, approvalEntries };
}

function retainedInventory(db, batch, row) {
  const observation = one(db, `SELECT * FROM observation WHERE streamId=? AND subjectKind='item'
    AND subjectId=? AND kind='retained' ORDER BY rowid DESC LIMIT 1`, batch.streamId, row.itemId);
  const bound = parseJson(observation?.boundRevisionsJson, {});
  const lastPlacement = one(db, 'SELECT placementId FROM placement WHERE batchId=? AND itemId=? ORDER BY rowid DESC LIMIT 1', batch.batchId, row.itemId);
  if (!observation || bound.legId !== row.legId || bound.legRevision !== row.legRevision
    || bound.placementId !== (lastPlacement?.placementId ?? null)) return null;
  return { observationId: observation.observationId, actorId: observation.actorId, location: parseEvidence(observation).location };
}

function shelfInventory(db, bin, placement) {
  const observation = latestInventory(db, bin);
  const evidence = parseEvidence(observation);
  const members = all(db, 'SELECT itemId,actorId FROM placement WHERE binId=? AND active=1 ORDER BY itemId', bin.binId);
  const conflict = one(db, "SELECT 1 FROM hold WHERE batchId=? AND subjectId=? AND code='INVENTORY_MISMATCH' AND status='open'", bin.batchId, bin.binId);
  return !conflict && observation && observation.at >= placement.confirmedAt && members.every(row => row.actorId !== observation.actorId)
    && evidence.binToken === bin.token && digestCanonical([...(evidence.itemIds ?? [])].sort()) === digestCanonical(members.map(row => row.itemId))
    ? observation.observationId : null;
}

export function releaseBins(scope) {
  return [...new Set(scope.included.map(row => row.placement.binId))].sort().map(binId => {
    const placements = scope.included.filter(row => row.placement.binId === binId).map(row => row.placement);
    const allItems = scope.placements.filter(row => row.binId === binId);
    return { binId, placements, exact: allItems.length === placements.length };
  });
}

export function formInputs(db, { stream, batch, now, approval, scope }) {
  const bins = releaseBins(scope).map(({ binId, placements }) => {
    const bin = one(db, 'SELECT * FROM bin WHERE binId=?', binId);
    const label = one(db, "SELECT * FROM document WHERE kind='label' AND subjectId=? AND revision=? AND status='current'", binId, bin.revision);
    return {
      binId, token: bin.token, number: bin.number, seal: bin.seal, waybillDir: bin.waybillDir, containerDir: bin.containerDir,
      labelDocId: label?.docId ?? null, labelRevision: label?.revision ?? null, itemCount: placements.length,
      netG: placements.reduce((sum, row) => sum + (row.weightG ?? 0), 0), grossG: bin.grossG,
      itemIds: placements.map(row => row.itemId).sort(),
    };
  });
  return {
    approvalId: approval?.approvalId ?? null, excludedCount: scope.excluded.length,
    activePlanDigest: currentPlan(db, stream.streamId, now)?.digest ?? null,
    dueDigest: ledgerHash(db, batch.batchId), office: batch.office, datasetLabel: stream.datasetLabel,
    date: iso(now).slice(0, 10), bins, totalItems: bins.reduce((sum, bin) => sum + bin.itemCount, 0),
    totalNetG: bins.reduce((sum, bin) => sum + bin.netG, 0), totalGrossG: bins.reduce((sum, bin) => sum + (bin.grossG ?? 0), 0),
  };
}

export function labelMatches(document, bin, placements) {
  if (!document || document.revision !== bin.revision || document.subjectId !== bin.binId) return false;
  const frozen = parseJson(document.inputsJson, {});
  const items = placements.map(row => ({ itemId: row.itemId, weightG: row.weightG })).sort((a, b) => a.itemId < b.itemId ? -1 : Number(a.itemId > b.itemId));
  return frozen.docId === document.docId && frozen.batchId === bin.batchId && frozen.revision === bin.revision
    && digestCanonical(frozen) === document.inputDigest && sha256Bytes(document.renderBytes) === document.renderHash
    && frozen.bin?.token === bin.token && frozen.bin?.containerDir === bin.containerDir && frozen.bin?.seal === bin.seal
    && frozen.grossG === bin.grossG && digestCanonical(frozen.items ?? []) === digestCanonical(items);
}

export function formMatches(db, document, ctx) {
  const frozen = parseJson(document.inputsJson, {});
  const { docId, schema, batchId, revision, ...inputs } = frozen;
  return docId === document.docId && schema === 1 && batchId === document.batchId && revision === document.revision
    && digestCanonical(frozen) === document.inputDigest && sha256Bytes(document.renderBytes) === document.renderHash
    && digestCanonical(inputs) === digestCanonical(formInputs(db, ctx));
}

export function validatePartialEntries(scope, entries) {
  // The manifest is an exact partition of every unresolved due item at this revision.
  const unresolved = new Map(scope.unresolved.map(item => [item.itemId,item]));
  const seen = new Set();
  const errors = [];
  if (!Array.isArray(entries)) return ['Некорректный манифест'];
  for (const entry of entries) {
    if (!entry || typeof entry !== 'object') { errors.push('Отсутствует строка манифеста'); continue; }
    for (const field of ['itemId','legId','ownerId','reason','location','basis','authorizedBy','authorizedAt']) {
      if (typeof entry[field] !== 'string' || !entry[field].trim()) errors.push('Не заполнено поле '+field);
    }
    const item=unresolved.get(entry.itemId);
    if (!item || seen.has(entry.itemId) || item.legId !== entry.legId) { errors.push('Лишняя, повторная или устаревшая строка'); continue; }
    seen.add(entry.itemId);
    if (!item.holds?.some(h=>h.ownerId===entry.ownerId && h.code===entry.reason && (!entry.holdId || (h.holdId===entry.holdId && iso(h.dueAt)===entry.deadline)))) errors.push('Нет действующего удержания с этим владельцем и причиной');
    const witness = entry.location === 'shelf-observed'
      ? item.binPurpose === 'shelf' && item.shelfWitness
      : !item.placementMode && item.retainedWitness?.actorId !== entry.authorizedBy
        && item.retainedWitness?.location === entry.location && item.retainedWitness?.observationId;
    if (!witness || entry.segregationObservationId !== witness) errors.push('Нет независимого наблюдения хранения вне отправляемой ёмкости');
  }
  if (seen.size!==unresolved.size) errors.push('Манифест не покрывает весь неразрешённый остаток');
  return errors;
}

export function computePickup(db, { stream, batch, now, approval = null }) {
  const scope = releaseScope(db, batch, approval);
  const reasons = [];
  const differences = [];
  const receipt = one(db, 'SELECT * FROM receipt WHERE batchId=?', batch.batchId);
  const openHolds = all(db, `SELECT * FROM hold WHERE batchId=? AND status='open' ORDER BY createdAt ASC`, batch.batchId);
  const pendingActions = all(db, `SELECT * FROM pending_action WHERE batchId=? AND state IN ('pending','uncertain')`, batch.batchId);

  if (receipt) reasons.push({ code: 'BATCH_RELEASED', message: 'Смена уже передана' });
  if (scope.candidates.length) reasons.push({ code: 'ROSTER_UNKNOWN', message: 'Не подтверждена применимость зарегистрированных отправлений', items: scope.candidates.map(row => row.itemId) });
  if (!currentPlan(db, stream.streamId, now)) reasons.push({ code: 'NO_CURRENT_PLAN', message: 'Нет действующего плана' });
  if (!scope.due.length) reasons.push({ code: 'EMPTY_ROSTER', message: 'Нет ни одного отправления в реестре' });
  if (!approval && scope.placements.some(row => row.mode === 'dispatch' && !scope.included.some(included => included.placement.placementId === row.placementId))) {
    reasons.push({ code: 'INVENTORY_MISMATCH', message: 'Есть физические отправления вне подтверждённого реестра' });
  }
  if (!approval && scope.unresolved.length) {
    reasons.push({ code: 'DUE_UNRESOLVED', message: `Не размещены или удержаны ${scope.unresolved.length} отправл.`, items: scope.unresolved.map((row) => row.itemId) });
  }
  if (approval) {
    const entryErrors = validatePartialEntries(scope, parseJson(approval.entriesJson, []));
    for (const error of entryErrors) reasons.push({ code: 'PARTIAL_MANIFEST_INVALID', message: error });
    if (!scope.included.length) reasons.push({ code: 'EMPTY_RELEASE', message: 'Частичная приёмка не может выпускать пустой набор' });
  }
  const excludedItems = new Set(scope.excluded.map((row) => row.itemId));
  for (const hold of openHolds) {
    const isExcluded = scope.excluded.some((row) => row.legId === hold.subjectId || row.itemId === hold.subjectId);
    const isControl = hold.subjectKind === 'leg' && scope.controls.some(row => row.legId === hold.subjectId);
    if (!isExcluded && !isControl) reasons.push({ code: hold.code, message: `Открыто удержание ${hold.holdId}`, holdId: hold.holdId });
  }
  if (pendingActions.length) reasons.push({ code: 'PENDING_PHYSICAL_ACTION', message: 'Есть незавершённое или неопределённое физическое действие', count: pendingActions.length });

  const bins = releaseBins(scope);
  if (!bins.length) reasons.push({ code: 'EMPTY_RELEASE', message: 'Нет непустой исходящей ёмкости' });

  const paper = [];
  const observed = [];
  let expectedTotal = 0;
  let observedTotal = 0;
  for (const { binId, placements: binPlacements, exact } of bins) {
    const bin = one(db, 'SELECT * FROM bin WHERE binId=?', binId);
    if (!exact) reasons.push({ code: 'INVENTORY_MISMATCH', message: 'Есть физические позиции вне выпуска', binId });
    const expectedIds = binPlacements.map((row) => row.itemId).sort();
    expectedTotal += expectedIds.length;
    if (bin.state !== 'closed') {
      reasons.push({ code: 'BIN_OPEN', message: `Ёмкость ${bin.token} не закрыта`, binId });
      differences.push({ code: 'BIN_OPEN', subjectId: binId, expected: 'closed', actual: bin.state, evidenceIds: [] });
    }
    const inventory = latestInventory(db, bin);
    let observedIds = [];
    if (!inventory) {
      reasons.push({ code: 'RECOUNT_REQUIRED', message: `Нет независимого пересчёта текущей ревизии ${bin.token}`, binId });
      differences.push({ code: 'MISSING_INVENTORY', subjectId: binId, expected: expectedIds, actual: [], evidenceIds: [] });
    } else {
      const evidence = parseEvidence(inventory);
      observedIds = [...new Set(evidence.itemIds ?? [])].sort();
      observedTotal += observedIds.length;
      if (JSON.stringify(observedIds) !== JSON.stringify(expectedIds)) {
        reasons.push({ code: 'INVENTORY_MISMATCH', message: `Состав ${bin.token} не совпадает с обязательным реестром`, binId });
        differences.push({ code: 'INVENTORY_MISMATCH', subjectId: binId, expected: expectedIds, actual: observedIds, evidenceIds: [inventory.observationId] });
      }
      const confirmers = new Set(binPlacements.map((row) => row.actorId));
      if (confirmers.has(inventory.actorId)) {
        reasons.push({ code: 'WITNESS_NOT_INDEPENDENT', message: `Пересчёт ${bin.token} выполнен подтверждавшим размещение`, binId });
      }
      if (evidence.fitObserved !== true) {
        reasons.push({ code: 'FIT_NOT_OBSERVED', message: `Не подтверждено физическое закрытие ${bin.token}`, binId });
      }
      if (evidence.binToken !== bin.token || evidence.seal !== bin.seal || evidence.grossG !== bin.grossG) {
        reasons.push({ code: 'INVENTORY_MISMATCH', message: 'Изменились реквизиты закрытой ёмкости', binId });
      }
      const netObserved = Number(evidence.grossG) - bin.tareG;
      const expectedNet = binPlacements.reduce((sum, row) => sum + (row.weightG ?? 0), 0);
      if (!Number.isSafeInteger(netObserved) || netObserved < 0 || netObserved > bin.capacityG) {
        reasons.push({ code: 'OVERWEIGHT_ACTUAL', message: `Фактический вес ${bin.token} вне допустимой массы`, binId });
      } else if (Math.abs(netObserved - expectedNet) > 20) {
        reasons.push({ code: 'WEIGHT_MISMATCH', message: `Вес ${bin.token} отличается более чем на 20 г`, binId });
      }
      observed.push({ binId, token: bin.token, revision: bin.revision, itemIds: observedIds, observationId: inventory.observationId, actorId: inventory.actorId });
    }

    const label = one(db, `SELECT * FROM document WHERE kind='label' AND subjectId=? AND batchId=? AND status='current' ORDER BY revision DESC LIMIT 1`, binId, batch.batchId);
    const labelCopy = documentEffectiveCopy(db, label);
    if (!labelMatches(label, bin, binPlacements)) {
      reasons.push({ code: 'PAPER_MISMATCH', message: `Нет текущего ярлыка для ${bin.token}`, binId });
      differences.push({ code: 'LABEL_MISSING', subjectId: binId, expected: bin.revision, actual: label?.revision ?? null, evidenceIds: [] });
    }
    if (!labelCopy || labelCopy.location !== 'attached' || labelCopy.binToken !== bin.token) {
      reasons.push({ code: 'PAPER_MISMATCH', message: `Нет действующего приложенного ярлыка для ${bin.token}`, binId });
      differences.push({ code: 'LABEL_COPY_MISSING', subjectId: binId, expected: 'attached current label', actual: labelCopy?.location ?? null, evidenceIds: labelCopy ? [labelCopy.observationId] : [] });
    }
    paper.push({ kind: 'label', subjectId: binId, token: bin.token, docId: label?.docId ?? null, revision: label?.revision ?? null, copyId: labelCopy?.copyId ?? null, effective: Boolean(labelCopy) });
  }

  const form = one(db, `SELECT * FROM document WHERE kind='form23a' AND subjectId=? AND batchId=? AND status='current' ORDER BY revision DESC LIMIT 1`, batch.batchId, batch.batchId);
  const formCopy = documentEffectiveCopy(db, form);
  if (!form || !formMatches(db, form, { stream, batch, now, approval, scope })) reasons.push({ code: 'PAPER_MISMATCH', message: 'Не сформирована текущая ф. 23а' });
  if (!formCopy || formCopy.location !== 'pickup') reasons.push({ code: 'PAPER_MISMATCH', message: 'Нет действующей копии ф. 23а на приёмке' });
  paper.push({ kind: 'form23a', subjectId: batch.batchId, docId: form?.docId ?? null, revision: form?.revision ?? null, copyId: formCopy?.copyId ?? null, effective: Boolean(formCopy) });

  const unresolvedPrints = unresolvedPrintRows(db, stream.streamId);
  const copies = unaccountedCopies(db, stream.streamId);
  if (unresolvedPrints.length) reasons.push({ code: 'PRINT_UNCERTAIN', message: 'Есть нерасследованная печатная попытка', count: unresolvedPrints.length });
  if (copies.length) reasons.push({ code: 'PRINT_UNCERTAIN', message: 'Есть неучтённая бумажная копия', count: copies.length });
  for (const copy of copies) {
    differences.push({ code: 'UNACCOUNTED_COPY', subjectId: copy.copyId, expected: 'dispositioned', actual: copy.location, evidenceIds: [copy.observationId] });
  }

  if (now > batch.cutoffAt) reasons.push({ code: 'CUTOFF_PASSED', message: 'Контрольный срок приёмки прошёл' });

  const ready = reasons.length === 0;
  return {
    batchId: batch.batchId,
    revision: batch.revision,
    ready,
    mode: approval ? 'partial' : 'full',
    due: scope.due.map((row) => {
      const active = scope.placements.find((placement) => placement.itemId === row.itemId) ?? null;
      const latest = active ?? one(db, `SELECT p.*,b.token,b.purpose AS binPurpose,b.state AS binState,b.revision AS binRevision,b.tareG,b.capacityG,b.seal AS binSeal,b.grossG AS binGrossG,i.identifier,i.weightG
        FROM placement p JOIN bin b ON b.binId=p.binId JOIN item i ON i.itemId=p.itemId
        WHERE p.batchId=? AND p.itemId=? ORDER BY p.confirmedAt DESC,p.rowid DESC LIMIT 1`, batch.batchId, row.itemId) ?? null;
      const receiptBins = receipt ? parseJson(receipt.binIdsJson, []) : [];
      const receiptApproval = receipt?.approvalId ? one(db, 'SELECT entriesJson FROM partial_approval WHERE approvalId=?', receipt.approvalId) : null;
      const receiptEntries = receiptApproval ? parseJson(receiptApproval.entriesJson, []) : [];
      const releaseDisposition = receipt
        ? (latest && latest.mode === 'dispatch' && receiptBins.includes(latest.binId) ? 'released'
          : receiptEntries.some((entry) => entry.itemId === row.itemId) || excludedItems.has(row.itemId) ? 'excluded-held' : 'not-released')
        : null;
      return { ...row, placement: latest, excluded: excludedItems.has(row.itemId), releaseDisposition };
    }),
    dueHistory: scope.history,
    unresolved: scope.unresolved,
    includedCount: scope.included.length,
    excluded: scope.excluded,
    observed,
    paper,
    differences,
    reasons,
    counts: { expected: scope.included.length, observed: observedTotal, openHolds: openHolds.length, unresolvedPrints: unresolvedPrints.length },
  };
}

export function passportBody(db, { stream, batch, receiptId, actor, registeredName, now, evidenceSeq, evidenceHash, mode, approvalId }) {
  const approval = approvalId ? one(db, 'SELECT * FROM partial_approval WHERE approvalId=? AND batchId=?', approvalId, batch.batchId) : null;
  const scope = releaseScope(db, batch, approval);
  const activePlan = currentPlan(db, stream.streamId, now);
  const bins = [];
  for (const binId of [...new Set(scope.included.map((row) => row.placement.binId))].sort()) {
    const bin = one(db, 'SELECT * FROM bin WHERE binId=?', binId);
    const placements = scope.included.filter((row) => row.placement.binId === binId);
    const label = one(db, `SELECT * FROM document WHERE kind='label' AND subjectId=? AND status='current'`, binId);
    const copy = documentEffectiveCopy(db, label);
    const inventory = latestInventory(db, bin);
    bins.push({
      binId,
      token: bin.token,
      revision: bin.revision,
      containerDir: bin.containerDir,
      waybillDir: bin.waybillDir,
      itemCount: placements.length,
      itemIds: placements.map((row) => row.itemId).sort(),
      labelDocId: label?.docId ?? null,
      labelRevision: label?.revision ?? null,
      labelRenderHash: label?.renderHash ?? null,
      copyId: copy?.copyId ?? null,
      inventoryObservationId: inventory?.observationId ?? null,
    });
  }
  const form = one(db, `SELECT * FROM document WHERE kind='form23a' AND subjectId=? AND status='current'`, batch.batchId);
  const formCopy = documentEffectiveCopy(db, form);
  const openHolds = all(db, `SELECT * FROM hold WHERE batchId=? AND status='open' ORDER BY holdId ASC`, batch.batchId);
  const body = {
    schema: 1,
    office: batch.office,
    batchId: batch.batchId,
    batchRevision: batch.revision,
    cutoffAt: iso(batch.cutoffAt),
    streamId: stream.streamId,
    planId: activePlan.planId,
    planDigest: activePlan.digest,
    policyId: 'demo-v1',
    policyDigest: one(db, 'SELECT digest FROM policy WHERE streamId=? AND policyId=?', stream.streamId, 'demo-v1')?.digest ?? null,
    evidenceSeq,
    evidenceHash,
    due: [...scope.due, ...scope.history].sort((a, b) => a.legId < b.legId ? -1 : Number(a.legId > b.legId)).map((row) => ({
      itemId: row.itemId,
      legId: row.legId,
      disposition: row.status === 'successor' ? 'fulfilled-by-successor'
        : scope.included.some((included) => included.legId === row.legId) ? 'released' : 'excluded-held',
      ...(row.status === 'successor' ? { successorLegId: row.successorLegId } : {}),
      decisionIds: all(db, 'SELECT decisionId FROM decision WHERE batchId=? AND legId=? ORDER BY createdAt ASC, decisionId ASC', batch.batchId, row.legId).map((decision) => decision.decisionId),
      factIds: all(db,"SELECT factId FROM fact WHERE legId=? AND verification='verified' ORDER BY factId",row.legId).map(f=>f.factId),
    })),
    exclusionManifest: scope.approvalEntries,
    partialAuthorization: approval ? { approvalId: approval.approvalId, actorId: approval.actorId, batchRevision: approval.batchRevision,
      planId: approval.planId, ledgerHash: approval.ledgerHash, authorizedAt: iso(approval.createdAt), expiresAt: iso(approval.expiresAt) } : null,
    partialPolicy: approvalId ? one(db,'SELECT * FROM partial_policy WHERE batchId=?',batch.batchId) : null,
    held: openHolds.map((hold) => ({ ...(scope.approvalEntries.find(entry => entry.holdId === hold.holdId) ?? {}), holdId: hold.holdId, subjectId: hold.subjectId, owner: hold.ownerId, reason: hold.code, deadline: iso(hold.dueAt), exclusionAuthorization: approvalId ?? null })),
    bins,
    form23a: form ? { docId: form.docId, revision: form.revision, renderHash: form.renderHash, copyId: formCopy?.copyId ?? null } : null,
    handoff: {
      receiptId,
      actorId: actor.actorId,
      registeredName,
      handedAt: iso(now),
      fixture: true,
      mode,
      approvalId: approvalId ?? null,
    },
  };
  return body;
}
