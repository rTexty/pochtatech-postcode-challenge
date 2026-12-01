import crypto from 'node:crypto';
import { commandTx, getMeta, parseJson, readTx } from '../db.js';
import { hasCapability, requireCapability } from '../auth.js';
import { caseComparison, snapshotCase } from '../case-evidence.js';
import {
  adjustmentAction,
  approveAdjustment,
  assertExpectedVersion,
  createAdjustment,
  financeScope,
  lineContext,
  postAdjustment,
  validateEvidenceUpload,
} from '../services.js';
import { allocateInvoiceAmounts, replayInvoice } from '../domain.js';
import { verificationForWork } from '../verification.js';
import {
  canonicalize,
  clampLimit,
  conflictError,
  decodeCursor,
  exactMoneySum,
  forbiddenError,
  malformedError,
  notFoundError,
  nowIso,
  randomId,
  requireInteger,
  requireKeys,
  requireNonEmptyString,
  sha256,
  stableStringify,
  validationError,
} from '../util.js';

const CASE_READ_CAPABILITIES = ['case.manage', 'case.refer', 'triage.read', 'explain.read'];
const PARTICIPANT_KINDS = new Set(['contractor', 'landlord', 'payer', 'other']);
const PARTICIPANT_OPS = new Set(['view', 'submit']);
const LINK_ROLES = new Set(['contractor', 'observer']);
const EXTERNAL_EVIDENCE_KINDS = new Set(['completion_photo', 'act', 'report', 'document', 'site_photo', 'other']);
const PAYERS = new Set(['post', 'landlord']);
const TOKEN_PATTERN = /^[A-Za-z0-9_-]{43}$/;
const DEFAULT_TTL_HOURS = 24 * 14;
const MAX_TTL_HOURS = 24 * 90;
const INTERNAL_OPERATIONS = new Set([
  'index', 'room', 'invite', 'revoke', 'link-work', 'review-submission', 'decide-link',
  'reopen', 'decision-prepare', 'decision-approve', 'decision-post',
  'decision-dispute', 'decision-resume', 'reconcile',
]);
const EXTERNAL_OPERATIONS = new Set(['external-view', 'external-submit']);
const REOPENABLE = new Set(['closed', 'abandoned']);

export function migrate(db) {
  db.exec(`
CREATE TABLE IF NOT EXISTS collab_participants (
  id TEXT PRIMARY KEY,
  case_id TEXT NOT NULL REFERENCES cases(id),
  work_id TEXT REFERENCES work(id),
  kind TEXT NOT NULL,
  label TEXT NOT NULL,
  token_id TEXT NOT NULL UNIQUE,
  token_hash TEXT NOT NULL UNIQUE,
  scope_json TEXT NOT NULL,
  invited_by TEXT NOT NULL REFERENCES users(id),
  expires_at TEXT NOT NULL,
  revoked_at TEXT,
  revoked_by TEXT REFERENCES users(id),
  revoke_reason TEXT,
  last_used_at TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  version INTEGER NOT NULL,
  seq INTEGER NOT NULL
) STRICT;
CREATE INDEX IF NOT EXISTS collab_participants_case ON collab_participants(case_id, seq);

CREATE TABLE IF NOT EXISTS collab_submissions (
  id TEXT PRIMARY KEY,
  participant_id TEXT NOT NULL REFERENCES collab_participants(id),
  case_id TEXT NOT NULL REFERENCES cases(id),
  work_id TEXT REFERENCES work(id),
  evidence_id TEXT NOT NULL REFERENCES evidence(id),
  note TEXT,
  created_at TEXT NOT NULL,
  seq INTEGER NOT NULL
) STRICT;
CREATE INDEX IF NOT EXISTS collab_submissions_case ON collab_submissions(case_id, seq);
CREATE INDEX IF NOT EXISTS collab_submissions_evidence ON collab_submissions(evidence_id);

CREATE TABLE IF NOT EXISTS collab_links (
  id TEXT PRIMARY KEY,
  case_id TEXT NOT NULL REFERENCES cases(id),
  work_id TEXT NOT NULL REFERENCES work(id),
  participant_id TEXT REFERENCES collab_participants(id),
  role TEXT NOT NULL,
  status TEXT NOT NULL,
  decided_by TEXT REFERENCES users(id),
  decided_at TEXT,
  decision_note TEXT,
  created_by TEXT NOT NULL REFERENCES users(id),
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  version INTEGER NOT NULL,
  seq INTEGER NOT NULL
) STRICT;
CREATE INDEX IF NOT EXISTS collab_links_case ON collab_links(case_id, seq);
CREATE INDEX IF NOT EXISTS collab_links_work ON collab_links(work_id);
CREATE UNIQUE INDEX IF NOT EXISTS collab_links_unique ON collab_links(case_id, work_id, COALESCE(participant_id,''));

CREATE TABLE IF NOT EXISTS collab_decisions (
  id TEXT PRIMARY KEY,
  case_id TEXT NOT NULL REFERENCES cases(id),
  adjustment_id TEXT NOT NULL REFERENCES adjustments(id),
  invoice_line_id TEXT NOT NULL,
  payer TEXT NOT NULL,
  amount_k INTEGER NOT NULL,
  reason TEXT NOT NULL,
  state TEXT NOT NULL,
  prepared_by TEXT NOT NULL REFERENCES users(id),
  version INTEGER NOT NULL,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  seq INTEGER NOT NULL
) STRICT;
CREATE INDEX IF NOT EXISTS collab_decisions_case ON collab_decisions(case_id, seq);
CREATE INDEX IF NOT EXISTS collab_decisions_adjustment ON collab_decisions(adjustment_id);

CREATE TABLE IF NOT EXISTS collab_reconciliations (
  id TEXT PRIMARY KEY,
  case_id TEXT NOT NULL REFERENCES cases(id),
  state TEXT NOT NULL,
  result_json TEXT NOT NULL,
  triggered_by TEXT NOT NULL REFERENCES users(id),
  created_at TEXT NOT NULL,
  seq INTEGER NOT NULL
) STRICT;
CREATE INDEX IF NOT EXISTS collab_reconciliations_case ON collab_reconciliations(case_id, seq);

CREATE TABLE IF NOT EXISTS collab_reviews (
  id TEXT PRIMARY KEY,
  case_id TEXT NOT NULL REFERENCES cases(id),
  evidence_id TEXT NOT NULL REFERENCES evidence(id),
  submission_id TEXT REFERENCES collab_submissions(id),
  verdict TEXT NOT NULL,
  reviewer_id TEXT NOT NULL REFERENCES users(id),
  note TEXT,
  created_at TEXT NOT NULL,
  seq INTEGER NOT NULL
) STRICT;
CREATE INDEX IF NOT EXISTS collab_reviews_case ON collab_reviews(case_id, seq);
CREATE INDEX IF NOT EXISTS collab_reviews_evidence ON collab_reviews(evidence_id);
`);
}

function abortedError() {
  const error = new Error('request aborted');
  error.status = 499;
  error.code = 'request_aborted';
  return error;
}

function caseRow(db, caseId) {
  return db.prepare(`SELECT c.*, f.region AS facility_region
    FROM cases c JOIN facilities f ON f.id=c.facility_id WHERE c.id=?`).get(caseId);
}

function caseScope(item) {
  return {
    region: item.facility_region,
    facilityId: item.facility_id,
    accountId: item.account_id,
    resource: item.resource,
  };
}

function mayReadCase(db, user, item) {
  const scope = caseScope(item);
  return CASE_READ_CAPABILITIES.some((capability) => hasCapability(db, user.id, capability, scope));
}

function requireCase(db, user, caseId) {
  const item = caseRow(db, caseId);
  if (!item || !mayReadCase(db, user, item)) throw notFoundError('unknown or out-of-scope case');
  return { item, scope: caseScope(item) };
}

function requireCaseManager(db, user, caseId) {
  const { item, scope } = requireCase(db, user, caseId);
  requireCapability(db, user, 'case.manage', scope);
  return { item, scope };
}

function participantStatus(row, at = nowIso()) {
  if (row.revoked_at) return 'revoked';
  if (row.expires_at <= at) return 'expired';
  return 'active';
}

function participantScope(row) {
  const scope = parseJson(row.scope_json, {});
  return {
    ops: Array.isArray(scope.ops)
      ? [...new Set(scope.ops.filter((op) => PARTICIPANT_OPS.has(op)))]
      : ['view', 'submit'],
    workId: scope.workId || null,
    settlement: scope.settlement === true,
    payer: PAYERS.has(scope.payer) ? scope.payer : null,
  };
}

function participantView(row) {
  return {
    id: row.id,
    caseId: row.case_id,
    workId: row.work_id,
    kind: row.kind,
    label: row.label,
    tokenId: row.token_id,
    scope: participantScope(row),
    status: participantStatus(row),
    invitedBy: row.invited_by,
    expiresAt: row.expires_at,
    revokedAt: row.revoked_at,
    revokedBy: row.revoked_by,
    revokeReason: row.revoke_reason,
    lastUsedAt: row.last_used_at,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    version: row.version,
  };
}

function submissionView(db, row) {
  const evidence = db.prepare('SELECT id,kind,date,file_name,mime,digest,reviewed_by,reviewed_at,created_at FROM evidence WHERE id=?').get(row.evidence_id);
  const participant = db.prepare('SELECT id,label,kind FROM collab_participants WHERE id=?').get(row.participant_id);
  const review = db.prepare('SELECT id,verdict,reviewer_id,note,created_at FROM collab_reviews WHERE evidence_id=? ORDER BY seq DESC LIMIT 1').get(row.evidence_id);
  return {
    id: row.id,
    participantId: row.participant_id,
    participantLabel: participant?.label ?? null,
    participantKind: participant?.kind ?? null,
    caseId: row.case_id,
    workId: row.work_id,
    evidenceId: row.evidence_id,
    note: row.note,
    evidence: evidence ? {
      kind: evidence.kind,
      date: evidence.date,
      fileName: evidence.file_name,
      mime: evidence.mime,
      digest: evidence.digest,
      reviewedBy: evidence.reviewed_by,
      reviewedAt: evidence.reviewed_at,
      createdAt: evidence.created_at,
    } : null,
    review: review ? { id: review.id, verdict: review.verdict, reviewerId: review.reviewer_id, note: review.note, createdAt: review.created_at } : null,
    createdAt: row.created_at,
  };
}

function workVerificationView(db, work) {
  const stored = db.prepare('SELECT id,state,effect_mean,lower,upper,materiality,reason,created_at FROM verifications WHERE work_id=? ORDER BY seq DESC LIMIT 1').get(work.id);
  if (stored) {
    return {
      id: stored.id,
      state: stored.state,
      effectMeanPercent: stored.effect_mean,
      lowerPercent: stored.lower,
      upperPercent: stored.upper,
      materialityPercent: stored.materiality,
      reason: stored.reason,
      createdAt: stored.created_at,
      recorded: true,
    };
  }
  try {
    const { protocol, result } = verificationForWork(db, work);
    if (!result?.state) return null;
    return {
      state: result.state,
      effectMeanPercent: result.effectMeanPercent ?? null,
      lowerPercent: result.lowerPercent ?? null,
      upperPercent: result.upperPercent ?? null,
      materialityPercent: protocol?.materialityPercent ?? null,
      reason: result.missing?.length ? result.missing.join('; ') : null,
      recorded: false,
    };
  } catch {
    return null;
  }
}

function linkView(db, row) {
  const work = db.prepare('SELECT id,state,scheduled_at,due_at,version FROM work WHERE id=?').get(row.work_id);
  const participant = row.participant_id
    ? db.prepare('SELECT * FROM collab_participants WHERE id=?').get(row.participant_id)
    : null;
  const verification = work ? workVerificationView(db, work) : null;
  return {
    id: row.id,
    caseId: row.case_id,
    workId: row.work_id,
    work: work ? { id: work.id, state: work.state, scheduledAt: work.scheduled_at, dueAt: work.due_at, version: work.version } : null,
    participantId: row.participant_id,
    participant: participant ? { id: participant.id, label: participant.label, kind: participant.kind, status: participantStatus(participant) } : null,
    role: row.role,
    status: row.status,
    decisionNote: row.decision_note,
    decidedBy: row.decided_by,
    decidedAt: row.decided_at,
    verification,
    version: row.version,
    createdAt: row.created_at,
  };
}

function decisionView(db, row) {
  const adjustment = db.prepare('SELECT id,state,version,maker_id,case_id FROM adjustments WHERE id=?').get(row.adjustment_id);
  return {
    id: row.id,
    caseId: row.case_id,
    adjustmentId: row.adjustment_id,
    adjustmentState: adjustment?.state ?? null,
    adjustmentVersion: adjustment?.version ?? null,
    invoiceLineId: row.invoice_line_id,
    payer: row.payer,
    amountK: row.amount_k,
    reason: row.reason,
    state: row.state,
    preparedBy: row.prepared_by,
    version: row.version,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

function caseWorkRows(db, item) {
  const linked = db.prepare('SELECT work_id FROM collab_links WHERE case_id=?').all(item.id).map((row) => row.work_id);
  const ids = [...new Set(linked)];
  const native = db.prepare('SELECT * FROM work WHERE case_id=?').all(item.id);
  const extra = ids.length
    ? db.prepare(`SELECT * FROM work WHERE facility_id=? AND id IN (${ids.map(() => '?').join(',')})`).all(item.facility_id, ...ids)
    : [];
  const seen = new Set();
  return [...native, ...extra].filter((row) => {
    if (seen.has(row.id)) return false;
    seen.add(row.id);
    return true;
  }).map((row) => {
    const verification = workVerificationView(db, row);
    const links = db.prepare('SELECT id,participant_id,role,status FROM collab_links WHERE case_id=? AND work_id=?').all(item.id, row.id);
    return {
      id: row.id,
      version: row.version,
      typeVersionId: row.type_version_id,
      state: row.state,
      scheduledAt: row.scheduled_at,
      dueAt: row.due_at,
      minutes: row.minutes,
      skill: row.skill,
      teamId: row.team_id,
      assigneeId: row.assignee_id,
      caseId: row.case_id,
      mandatoryReason: row.mandatory_reason,
      verification,
      links: links.map((link) => ({ id: link.id, participantId: link.participant_id, role: link.role, status: link.status })),
    };
  });
}

function latestRevision(db, caseId) {
  const row = db.prepare('SELECT snapshot_json FROM case_revisions WHERE case_id=? ORDER BY seq DESC, version DESC LIMIT 1').get(caseId);
  return row ? parseJson(row.snapshot_json, null) : null;
}

const SAFE_TIMELINE_TYPES = new Set([
  'case.transitioned', 'case.assigned', 'collab.participant.invited', 'collab.participant.revoked',
  'collab.evidence.submitted', 'collab.evidence.reviewed', 'collab.work.linked',
  'collab.intervention.assigned', 'collab.intervention.reviewed', 'collab.case.reopened',
  'collab.decision.prepared', 'collab.decision.approved', 'collab.decision.posted',
  'collab.decision.disputed', 'collab.decision.resumed', 'collab.reconciliation.recorded',
  'work.transitioned', 'work.verified',
]);

function timelineFor(db, entityIds, { external = false, limit = 200 } = {}) {
  if (!entityIds.length) return [];
  const capped = entityIds.slice(0, 400);
  const rows = db.prepare(`SELECT id,seq,ordinal,at,type,entity_id,entity_version,actor_id,grant,operation_id,scope_json,payload_json
    FROM events WHERE entity_id IN (${capped.map(() => '?').join(',')}) ORDER BY seq DESC, ordinal DESC LIMIT ?`)
    .all(...capped, limit);
  return rows.filter((row) => SAFE_TIMELINE_TYPES.has(row.type)).map((row) => {
    const base = {
      id: row.id,
      seq: row.seq,
      at: row.at,
      type: row.type,
      entityId: row.entity_id,
      entityVersion: row.entity_version,
      actorId: external ? null : row.actor_id,
    };
    if (external) return base;
    const payload = parseJson(row.payload_json, {});
    const safe = {};
    for (const key of ['action', 'from', 'to', 'reason', 'state', 'verdict', 'workId', 'evidenceId', 'kind', 'disposition']) {
      if (Object.hasOwn(payload, key)) safe[key] = payload[key];
    }
    return { ...base, payload: safe };
  });
}

function roomEntityIds(db, item) {
  const ids = [item.id];
  for (const row of db.prepare('SELECT id FROM collab_participants WHERE case_id=?').all(item.id)) ids.push(row.id);
  for (const row of db.prepare('SELECT id FROM collab_submissions WHERE case_id=?').all(item.id)) ids.push(row.id);
  for (const row of db.prepare('SELECT id FROM collab_links WHERE case_id=?').all(item.id)) ids.push(row.id);
  for (const row of db.prepare('SELECT id FROM collab_decisions WHERE case_id=?').all(item.id)) ids.push(row.id);
  for (const row of db.prepare('SELECT id FROM collab_reviews WHERE case_id=?').all(item.id)) ids.push(row.id);
  for (const row of db.prepare('SELECT id FROM collab_reconciliations WHERE case_id=?').all(item.id)) ids.push(row.id);
  for (const row of db.prepare('SELECT id FROM work WHERE case_id=?').all(item.id)) ids.push(row.id);
  for (const row of db.prepare('SELECT work_id FROM collab_links WHERE case_id=?').all(item.id)) ids.push(row.work_id);
  return [...new Set(ids)];
}

function computeAllowedActions(db, user, item, scope, counts) {
  const actions = [];
  const canManage = hasCapability(db, user.id, 'case.manage', scope);
  if (canManage) {
    actions.push('invite', 'link-work', 'review-submission', 'decide-link', 'reconcile');
    if (REOPENABLE.has(item.status)) actions.push('reopen');
  }
  if (counts.pendingSubmissions > 0 && canManage) actions.push('review-submission');
  if (PAYERS.has(item.payer) && item.status === 'approved' && item.disposition === 'adjust') {
    for (const [action, capability] of [
      ['decision-prepare', 'finance.propose'],
      ['decision-approve', 'finance.approve'],
      ['decision-post', 'finance.post'],
    ]) {
      const lineScope = { accountId: item.account_id, facilityId: item.facility_id, region: scope.region, resource: item.resource, payer: item.payer };
      if (hasCapability(db, user.id, capability, lineScope)) actions.push(action);
    }
  }
  if (['proposed', 'approved', 'disputed'].includes(item.status) || counts.openDecisions > 0) {
    const lineScope = { accountId: item.account_id, facilityId: item.facility_id, region: scope.region, resource: item.resource, payer: item.payer };
    if (hasCapability(db, user.id, 'finance.approve', lineScope)) actions.push('decision-dispute', 'decision-resume');
  }
  return [...new Set(actions)];
}

function roomData(db, user, caseId) {
  const { item, scope } = requireCase(db, user, caseId);
  const revision = latestRevision(db, item.id);
  const participants = db.prepare('SELECT * FROM collab_participants WHERE case_id=? ORDER BY seq').all(item.id).map(participantView);
  const submissions = db.prepare('SELECT * FROM collab_submissions WHERE case_id=? ORDER BY seq DESC').all(item.id).map((row) => submissionView(db, row));
  const links = db.prepare('SELECT * FROM collab_links WHERE case_id=? ORDER BY seq').all(item.id).map((row) => linkView(db, row));
  const decisions = db.prepare('SELECT * FROM collab_decisions WHERE case_id=? ORDER BY seq').all(item.id).map((row) => decisionView(db, row));
  const reconciliations = db.prepare('SELECT id,state,result_json,triggered_by,created_at,seq FROM collab_reconciliations WHERE case_id=? ORDER BY seq DESC LIMIT 10').all(item.id)
    .map((row) => ({ id: row.id, state: row.state, result: parseJson(row.result_json, {}), triggeredBy: row.triggered_by, createdAt: row.created_at }));
  const reviews = db.prepare('SELECT * FROM collab_reviews WHERE case_id=? ORDER BY seq DESC LIMIT 50').all(item.id)
    .map((row) => ({ id: row.id, evidenceId: row.evidence_id, submissionId: row.submission_id, verdict: row.verdict, reviewerId: row.reviewer_id, note: row.note, createdAt: row.created_at }));
  const pendingSubmissions = submissions.filter((row) => !row.review).length;
  const openDecisions = decisions.filter((row) => ['proposed', 'approved', 'disputed'].includes(row.state)).length;
  const counts = { pendingSubmissions, openDecisions, participants: participants.filter((row) => row.status === 'active').length, links: links.length };
  return {
    case: {
      id: item.id,
      version: item.version,
      facilityId: item.facility_id,
      accountId: item.account_id,
      invoiceId: item.invoice_id,
      compareInvoiceId: item.compare_invoice_id,
      resource: item.resource,
      periodFrom: item.period_from,
      periodTo: item.period_to,
      status: item.status,
      disposition: item.disposition,
      payer: item.payer,
      deltaK: item.delta_k,
      buckets: parseJson(item.buckets_json, []),
      candidates: parseJson(item.candidates_json, []),
      ownerId: item.owner_id,
      dueAt: item.due_at,
      createdAt: item.created_at,
      updatedAt: item.updated_at,
      comparison: safeComparison(db, item, revision?.evidenceIds || []),
      physicalQuantity: revision?.physicalQuantity ?? null,
      gates: revision?.gates || [],
    },
    work: caseWorkRows(db, item),
    participants,
    submissions,
    links,
    decisions,
    reconciliations,
    reviews,
    counts,
    allowedActions: computeAllowedActions(db, user, item, scope, counts),
    timeline: timelineFor(db, roomEntityIds(db, item)),
  };
}

function indexData(db, user, body) {
  requireKeys(body, ['status', 'facilityId', 'resource', 'payer', 'limit', 'cursor']);
  const regionReadable = CASE_READ_CAPABILITIES.some((capability) => hasCapability(db, user.id, capability, { region: user.region }));
  if (!regionReadable) throw forbiddenError('missing grant: case read capability');
  const filters = {
    status: body.status || null,
    facilityId: body.facilityId || null,
    resource: body.resource || null,
    payer: body.payer || null,
  };
  if (filters.status && typeof filters.status !== 'string') throw validationError('status', 'expected string');
  if (filters.payer && !PAYERS.has(filters.payer) && filters.payer !== 'unknown') throw validationError('payer', 'expected post, landlord or unknown');
  const limit = clampLimit(body.limit, 50, 200);
  const revision = Number(getMeta(db, 'commitSeq', '0'));
  const binding = sha256(stableStringify({ userId: user.id, filters, revision }));
  const cursor = decodeCursor(body.cursor);
  if (cursor && cursor.binding !== binding) throw malformedError('cursor scope or revision changed');
  const offset = cursor?.offset || 0;

  const clauses = ['f.region = ?'];
  const params = [user.region];
  if (filters.status) { clauses.push('c.status = ?'); params.push(filters.status); }
  if (filters.facilityId) { clauses.push('c.facility_id = ?'); params.push(filters.facilityId); }
  if (filters.resource) { clauses.push('c.resource = ?'); params.push(filters.resource); }
  if (filters.payer) { clauses.push('c.payer = ?'); params.push(filters.payer); }

  const rows = db.prepare(`SELECT c.*, f.region AS facility_region FROM cases c JOIN facilities f ON f.id=c.facility_id
    WHERE ${clauses.join(' AND ')} ORDER BY c.seq DESC, c.id`).all(...params);

  const items = rows.filter((row) => mayReadCase(db, user, row)).map((row) => {
    const scope = caseScope(row);
    const participants = db.prepare(`SELECT COUNT(*) AS n FROM collab_participants WHERE case_id=? AND revoked_at IS NULL AND expires_at>?`).get(row.id, nowIso()).n;
    const pending = db.prepare(`SELECT COUNT(*) AS n FROM collab_submissions s WHERE s.case_id=? AND NOT EXISTS (SELECT 1 FROM collab_reviews r WHERE r.evidence_id=s.evidence_id)`).get(row.id).n;
    const links = db.prepare('SELECT COUNT(*) AS n FROM collab_links WHERE case_id=?').get(row.id).n;
    const latestDecision = db.prepare('SELECT state FROM collab_decisions WHERE case_id=? ORDER BY seq DESC LIMIT 1').get(row.id)?.state ?? null;
    const workStates = db.prepare(`SELECT state, COUNT(*) AS n FROM work WHERE (case_id=? OR id IN (SELECT work_id FROM collab_links WHERE case_id=?)) GROUP BY state`).all(row.id, row.id);
    return {
      id: row.id,
      version: row.version,
      facilityId: row.facility_id,
      accountId: row.account_id,
      resource: row.resource,
      periodFrom: row.period_from,
      periodTo: row.period_to,
      status: row.status,
      disposition: row.disposition,
      payer: row.payer,
      deltaK: row.delta_k,
      ownerId: row.owner_id,
      dueAt: row.due_at,
      updatedAt: row.updated_at,
      collaboration: {
        activeParticipants: participants,
        pendingSubmissions: pending,
        links,
        latestDecision: latestDecision,
        workStates: Object.fromEntries(workStates.map((entry) => [entry.state, entry.n])),
      },
      canManage: hasCapability(db, user.id, 'case.manage', scope),
    };
  });

  const page = items.slice(offset, offset + limit);
  const nextOffset = offset + limit;
  return {
    items: page,
    nextCursor: nextOffset < items.length ? Buffer.from(JSON.stringify({ offset: nextOffset, binding })).toString('base64url') : null,
    total: items.length,
    filters,
    revision,
  };
}

function requireParticipantForCase(db, participantId, caseId) {
  const row = db.prepare('SELECT * FROM collab_participants WHERE id=? AND case_id=?').get(participantId, caseId);
  if (!row) throw notFoundError('unknown participant for this case');
  return row;
}

function workLinkedToCase(db, caseId, workId) {
  const work = db.prepare('SELECT * FROM work WHERE id=?').get(workId);
  if (!work) throw notFoundError('unknown work');
  const caseItem = caseRow(db, caseId);
  if (work.facility_id !== caseItem.facility_id) throw validationError('workId', 'work belongs to another facility');
  const linked = work.case_id === caseId || db.prepare('SELECT 1 FROM collab_links WHERE case_id=? AND work_id=?').get(caseId, workId);
  if (!linked) throw validationError('workId', 'work is not linked to this case');
  return work;
}

function inviteScope(body) {
  const scope = body.scope && typeof body.scope === 'object' && !Array.isArray(body.scope) ? body.scope : {};
  const ops = scope.ops === undefined ? ['view', 'submit'] : scope.ops;
  if (!Array.isArray(ops) || !ops.length || ops.some((op) => !PARTICIPANT_OPS.has(op))) {
    throw validationError('scope.ops', 'expected non-empty subset of view, submit');
  }
  const workId = scope.workId === undefined || scope.workId === null ? null : requireNonEmptyString(scope.workId, 'scope.workId', 120);
  const settlement = scope.settlement === true;
  const payer = scope.payer === undefined || scope.payer === null ? null : scope.payer;
  if (settlement && !PAYERS.has(payer)) throw validationError('scope.payer', 'settlement scope requires payer post or landlord');
  if (payer && !PAYERS.has(payer)) throw validationError('scope.payer', 'expected post or landlord');
  if (!settlement && payer) throw validationError('scope.payer', 'payer requires settlement scope');
  return { ops: [...new Set(ops)], workId, settlement, payer };
}

function externalToken(body) {
  const token = requireNonEmptyString(body.token, 'token', 128);
  if (!TOKEN_PATTERN.test(token)) throw notFoundError('unknown or expired invitation');
  return { token, tokenHash: sha256(token) };
}

function assertParticipantActive(row) {
  if (!row) throw notFoundError('unknown or expired invitation');
  if (row.revoked_at) {
    const error = new Error('invitation revoked');
    error.status = 410;
    error.code = 'invitation_revoked';
    throw error;
  }
  if (row.expires_at <= nowIso()) {
    const error = new Error('invitation expired');
    error.status = 410;
    error.code = 'invitation_expired';
    throw error;
  }
}

function externalTx(db, body, operation, allowed, worker) {
  const { tokenHash } = externalToken(body);
  const probe = db.prepare('SELECT id FROM collab_participants WHERE token_hash=?').get(tokenHash);
  if (!probe) throw notFoundError('unknown or expired invitation');
  const semantic = { ...body };
  delete semantic.token;
  const fingerprint = sha256(stableStringify({ target: `collaboration/${operation}`, body: canonicalize(semantic), tokenHash }));
  const operationId = typeof body.operationId === 'string' && body.operationId
    ? `cx-${probe.id}-${body.operationId}` : null;
  const externalOp = operation === 'external-submit' ? 'submit' : 'view';
  return commandTx(db, {
    operationId,
    fingerprint,
    actorId: `ext:${probe.id}`,
    authorize() {
      const live = db.prepare('SELECT * FROM collab_participants WHERE id=?').get(probe.id);
      assertParticipantActive(live);
      const scope = participantScope(live);
      if (!scope.ops.includes(externalOp)) throw forbiddenError('operation outside invitation scope');
      if (operation === 'external-submit' && scope.workId && body.workId !== scope.workId) {
        throw forbiddenError('submission outside invitation scope');
      }
    },
  }, (ctx) => {
    const participant = db.prepare('SELECT * FROM collab_participants WHERE id=?').get(probe.id);
    return worker(ctx, participant);
  });
}

function externalCaseView(db, participant) {
  const item = caseRow(db, participant.case_id);
  if (!item) throw notFoundError('unknown or expired invitation');
  const scope = participantScope(participant);
  const workRows = caseWorkRows(db, item).filter((row) => !scope.workId || row.id === scope.workId);
  const scopedSubmissions = db.prepare('SELECT * FROM collab_submissions WHERE case_id=? ORDER BY seq DESC').all(item.id)
    .filter((row) => !scope.workId || row.work_id === scope.workId || row.participant_id === participant.id);
  const submissions = scopedSubmissions.map((row) => submissionView(db, row));
  const links = db.prepare('SELECT * FROM collab_links WHERE case_id=? ORDER BY seq').all(item.id)
    .filter((row) => !scope.workId || row.work_id === scope.workId)
    .map((row) => linkView(db, row));
  const entityIds = [item.id, ...workRows.map((row) => row.id),
    ...scopedSubmissions.map((row) => row.id), participant.id];
  const financial = scope.settlement || ['landlord', 'payer'].includes(participant.kind);
  const view = {
    participant: {
      id: participant.id,
      tokenId: participant.token_id,
      kind: participant.kind,
      label: participant.label,
      workId: participant.work_id,
      scope,
      expiresAt: participant.expires_at,
    },
    case: {
      id: item.id,
      facilityId: item.facility_id,
      resource: item.resource,
      periodFrom: item.period_from,
      periodTo: item.period_to,
      status: item.status,
      payer: item.payer,
      dueAt: item.due_at,
      ...(financial ? { deltaK: item.delta_k, buckets: parseJson(item.buckets_json, []) } : {}),
    },
    work: workRows.map((row) => ({
      id: row.id,
      state: row.state,
      scheduledAt: row.scheduled_at,
      dueAt: row.due_at,
      verification: row.verification ? { state: row.verification.state } : null,
      links: row.links,
    })),
    submissions: submissions.map((row) => ({
      id: row.id,
      participantId: row.participantId,
      participantLabel: row.participantLabel,
      workId: row.workId,
      evidenceId: row.evidenceId,
      note: row.note,
      evidence: row.evidence,
      review: row.review,
      createdAt: row.createdAt,
    })),
    links,
    attention: attentionState(workRows),
    timeline: timelineFor(db, [...new Set(entityIds)], { external: true, limit: 100 }),
    allowedActions: scope.ops.includes('submit') ? ['submit'] : [],
  };
  if (scope.settlement && scope.payer && item.invoice_id) {
    view.settlement = settlementPackage(db, item, scope.payer);
  }
  return view;
}

function attentionState(workRows) {
  const states = workRows.map((row) => row.verification?.state).filter(Boolean);
  if (states.includes('confirmed')) return 'verification_confirmed';
  if (states.includes('insufficient') || states.includes('effect_size_not_confirmed')) return 'verification_insufficient';
  if (workRows.some((row) => ['awaiting_verification', 'in_progress', 'scheduled', 'acknowledged'].includes(row.state))) return 'in_progress';
  if (workRows.length) return 'awaiting_work';
  return 'no_linked_work';
}

function settlementPackage(db, item, payer) {
  try {
    const replay = replayInvoice(db, item.invoice_id);
    const allocated = allocateInvoiceAmounts(db, item.invoice_id, replay);
    if (!allocated.rights) return { payer, available: false, reason: 'no signed payer rights' };
    const compare = item.compare_invoice_id ? replayInvoice(db, item.compare_invoice_id) : null;
    const compareAllocated = compare ? allocateInvoiceAmounts(db, item.compare_invoice_id, compare) : null;
    return {
      payer,
      available: replay.reproductionState === 'replayed',
      billedShareK: allocated.billed[payer] ?? 0,
      replayedShareK: allocated.replayed?.[payer] ?? null,
      claimK: allocated.replayed?.[payer] != null ? exactMoneySum([allocated.billed[payer] ?? 0, -(allocated.replayed[payer] ?? 0)]) : null,
      priorBilledShareK: compareAllocated?.billed[payer] ?? null,
      priorReplayedShareK: compareAllocated?.replayed?.[payer] ?? null,
      rightsId: allocated.rights.id,
      rightsVersion: allocated.rights.version,
    };
  } catch {
    return { payer, available: false, reason: 'replay unavailable' };
  }
}

function safeComparison(db, item, evidenceIds = []) {
  if (!item.compare_invoice_id) return null;
  try {
    return caseComparison(db, item, item.compare_invoice_id, evidenceIds);
  } catch {
    return null;
  }
}

function reconcileCase(db, item) {
  const revision = latestRevision(db, item.id);
  const evidenceIds = revision?.evidenceIds || [];
  const comparison = safeComparison(db, item, evidenceIds) ||
    { deltaK: null, buckets: [], physicalQuantity: null, payer: 'unknown' };
  const buckets = comparison.buckets || parseJson(item.buckets_json, []);
  const bucketMap = Object.fromEntries(buckets.map((bucket) => [bucket.key, bucket.amountK ?? bucket.amount_k ?? null]));

  const caseEntries = item.invoice_id
    ? db.prepare(`SELECT e.id, e.payer, e.amount_k, e.adjustment_id, e.posted_at,
        COALESCE(a.case_id, cd.case_id) AS adjustment_case_id
        FROM entries e JOIN invoice_lines l ON l.id=e.invoice_line_id JOIN invoices i ON i.id=l.invoice_id
        LEFT JOIN adjustments a ON a.id=e.adjustment_id
        LEFT JOIN (SELECT adjustment_id, MIN(case_id) AS case_id FROM collab_decisions GROUP BY adjustment_id) cd ON cd.adjustment_id=e.adjustment_id
        WHERE i.account_id=? AND i.period_from=? AND i.period_to=? ORDER BY e.seq`)
        .all(item.account_id, item.period_from, item.period_to)
    : [];
  const seenEntries = new Set(caseEntries.map((row) => row.id));
  const decisionEntries = db.prepare(`SELECT e.id, e.payer, e.amount_k, e.adjustment_id, e.posted_at, ? AS adjustment_case_id
      FROM entries e JOIN collab_decisions cd ON cd.adjustment_id=e.adjustment_id
      WHERE cd.case_id=?`).all(item.id, item.id)
    .filter((row) => !seenEntries.has(row.id));
  const entries = [...caseEntries, ...decisionEntries];
  const payerEntries = {};
  for (const entry of entries) {
    const key = entry.payer;
    payerEntries[key] = payerEntries[key] || { count: 0, sumK: 0, entries: [] };
    payerEntries[key].count += 1;
    payerEntries[key].sumK = exactMoneySum([payerEntries[key].sumK, entry.amount_k]);
    payerEntries[key].entries.push({ id: entry.id, amountK: entry.amount_k, adjustmentId: entry.adjustment_id, adjustmentCaseId: entry.adjustment_case_id, postedAt: entry.posted_at });
  }

  const adjustments = db.prepare(`SELECT id,state,amount_k,payer,maker_id,version FROM adjustments
    WHERE case_id=? OR id IN (SELECT adjustment_id FROM collab_decisions WHERE case_id=?) ORDER BY seq`).all(item.id, item.id);
  const work = caseWorkRows(db, item).map((row) => ({
    id: row.id,
    state: row.state,
    verification: row.verification ? { state: row.verification.state, effectMeanPercent: row.verification.effectMeanPercent } : null,
    links: row.links,
  }));
  const participants = db.prepare('SELECT COUNT(*) AS n FROM collab_participants WHERE case_id=? AND revoked_at IS NULL AND expires_at>?').get(item.id, nowIso()).n;
  const pendingSubmissions = db.prepare(`SELECT COUNT(*) AS n FROM collab_submissions s WHERE s.case_id=? AND NOT EXISTS (SELECT 1 FROM collab_reviews r WHERE r.evidence_id=s.evidence_id)`).get(item.id).n;

  const discrepancies = [];
  const unresolved = bucketMap.unresolved ?? null;
  if (unresolved !== null && unresolved !== 0) discrepancies.push({ code: 'unresolved_amount', detail: `unresolved bucket holds ${unresolved} kopecks`, refs: { caseId: item.id } });
  for (const [payer, group] of Object.entries(payerEntries)) {
    const foreign = group.entries.filter((entry) => entry.adjustmentCaseId !== item.id);
    if (foreign.length) discrepancies.push({ code: 'entries_outside_case', detail: `${foreign.length} posted entries for ${payer} are not linked to this case`, refs: { payer, entryIds: foreign.map((entry) => entry.id) } });
  }
  for (const adjustment of adjustments) {
    if (adjustment.state === 'approved') discrepancies.push({ code: 'approved_unposted', detail: `adjustment ${adjustment.id} approved but not posted`, refs: { adjustmentId: adjustment.id } });
    if (adjustment.state === 'proposed' && item.status === 'closed') discrepancies.push({ code: 'proposed_on_closed_case', detail: `adjustment ${adjustment.id} still proposed on a closed case`, refs: { adjustmentId: adjustment.id } });
  }
  const confirmed = work.filter((row) => row.verification?.state === 'confirmed');
  const insufficient = work.filter((row) => row.verification && !['confirmed'].includes(row.verification.state));
  if (item.disposition === 'physical' && item.status === 'approved' && !confirmed.length) {
    discrepancies.push({ code: 'physical_approval_without_confirmation', detail: 'case approved for physical work but no linked verification is confirmed', refs: { caseId: item.id } });
  }
  if (insufficient.length) discrepancies.push({ code: 'verification_not_confirmed', detail: `${insufficient.length} linked work items lack confirmed verification`, refs: { workIds: insufficient.map((row) => row.id) } });
  if (pendingSubmissions > 0) discrepancies.push({ code: 'pending_external_review', detail: `${pendingSubmissions} external submissions await review`, refs: { caseId: item.id } });

  return {
    caseId: item.id,
    state: discrepancies.length ? 'discrepancies' : 'consistent',
    buckets: bucketMap,
    deltaK: comparison.deltaK ?? item.delta_k,
    physicalQuantity: comparison.physicalQuantity ?? revision?.physicalQuantity ?? null,
    payer: comparison.payer ?? item.payer,
    payerEntries,
    adjustments: adjustments.map((row) => ({ id: row.id, state: row.state, amountK: row.amount_k, payer: row.payer, makerId: row.maker_id, version: row.version })),
    work,
    participants,
    pendingSubmissions,
    discrepancies,
    evaluatedAt: nowIso(),
    revision: Number(getMeta(db, 'commitSeq', '0')),
  };
}

async function runInternal({ db, user, operation, body, command, refresh, signal }) {
  if (signal?.aborted) throw abortedError();
  const actor = refresh ? refresh() : user;

  if (operation === 'index') return readTx(db, () => indexData(db, actor, body || {}));
  if (operation === 'room') {
    requireKeys(body || {}, ['caseId']);
    return readTx(db, () => roomData(db, actor, requireNonEmptyString(body.caseId, 'caseId', 120)));
  }

  if (operation === 'invite') {
    return command(['caseId', 'kind', 'label', 'workId', 'scope', 'ttlHours'], (live) => {
      const { item, scope } = requireCaseManager(db, live, body.caseId);
      return { scope, item };
    }, (ctx) => {
      const { item, scope } = requireCaseManager(db, user, body.caseId);
      assertExpectedVersion(item, body.expectedVersion);
      const kind = requireNonEmptyString(body.kind, 'kind', 40);
      if (!PARTICIPANT_KINDS.has(kind)) throw validationError('kind', 'expected contractor, landlord, payer or other');
      const label = requireNonEmptyString(body.label, 'label', 160);
      const scoped = inviteScope(body);
      if (body.workId && scoped.workId && body.workId !== scoped.workId) {
        throw validationError('workId', 'workId conflicts with scope.workId');
      }
      const workId = body.workId ?? scoped.workId;
      if (workId) requireNonEmptyString(workId, 'workId', 120);
      const ttlHours = body.ttlHours === undefined ? DEFAULT_TTL_HOURS : requireInteger(body.ttlHours, 'ttlHours', { min: 1, max: MAX_TTL_HOURS });
      const linkedWork = workId ? workLinkedToCase(db, item.id, workId) : null;
      const token = crypto.randomBytes(32).toString('base64url');
      const id = randomId('cpart');
      const tokenId = randomId('tok');
      const expiresAt = new Date(Date.now() + ttlHours * 3600 * 1000).toISOString();
      const now = nowIso();
      const storedScope = { ops: scoped.ops, workId: workId || null, settlement: scoped.settlement, payer: scoped.payer };
      db.prepare(`INSERT INTO collab_participants(id,case_id,work_id,kind,label,token_id,token_hash,scope_json,invited_by,expires_at,created_at,updated_at,version,seq)
        VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?)`)
        .run(id, item.id, linkedWork?.id || null, kind, label, tokenId, sha256(token), JSON.stringify(storedScope), user.id, expiresAt, now, now, 1, ctx.seq);
      if (linkedWork && !db.prepare('SELECT 1 FROM collab_links WHERE case_id=? AND work_id=? AND participant_id=?').get(item.id, linkedWork.id, id)) {
        db.prepare(`INSERT INTO collab_links(id,case_id,work_id,participant_id,role,status,created_by,created_at,updated_at,version,seq)
          VALUES(?,?,?,?,?,?,?,?,?,?,?)`)
          .run(randomId('clink'), item.id, linkedWork.id, id, 'contractor', 'assigned', user.id, now, now, 1, ctx.seq);
        ctx.emit({ type: 'collab.intervention.assigned', entityId: item.id, entityVersion: item.version, actorId: user.id, grant: 'case.manage', scope, payload: { linkWorkId: linkedWork.id, participantId: id, role: 'contractor' } });
      }
      ctx.emit({ type: 'collab.participant.invited', entityId: id, entityVersion: 1, actorId: user.id, grant: 'case.manage', scope, payload: { caseId: item.id, tokenId, kind, label, workId: linkedWork?.id || null, expiresAt } });
      return {
        entityId: id,
        version: 1,
        result: {
          participantId: id,
          tokenId,
          token,
          kind,
          label,
          caseId: item.id,
          workId: linkedWork?.id || null,
          scope: storedScope,
          expiresAt,
          note: 'token is returned once and stored only as a SHA-256 hash',
        },
      };
    });
  }

  if (operation === 'revoke') {
    return command(['participantId', 'reason'], (live) => {
      const participant = db.prepare('SELECT * FROM collab_participants WHERE id=?').get(body.participantId);
      if (!participant) throw notFoundError('unknown participant');
      const { scope } = requireCaseManager(db, live, participant.case_id);
      return { scope, participant };
    }, (ctx) => {
      const participant = db.prepare('SELECT * FROM collab_participants WHERE id=?').get(requireNonEmptyString(body.participantId, 'participantId', 120));
      if (!participant) throw notFoundError('unknown participant');
      const { item, scope } = requireCaseManager(db, user, participant.case_id);
      assertExpectedVersion(participant, body.expectedVersion);
      if (participant.revoked_at) throw conflictError('participantId', 'participant already revoked');
      const reason = requireNonEmptyString(body.reason, 'reason', 500);
      db.prepare('UPDATE collab_participants SET revoked_at=?, revoked_by=?, revoke_reason=?, updated_at=?, version=version+1 WHERE id=?')
        .run(nowIso(), user.id, reason, nowIso(), participant.id);
      ctx.emit({ type: 'collab.participant.revoked', entityId: participant.id, entityVersion: participant.version + 1, actorId: user.id, grant: 'case.manage', scope, payload: { caseId: item.id, tokenId: participant.token_id, reason } });
      return { entityId: participant.id, version: participant.version + 1, result: { participantId: participant.id, status: 'revoked' } };
    });
  }

  if (operation === 'link-work') {
    return command(['caseId', 'workId', 'participantId', 'role'], (live) => {
      const { scope } = requireCaseManager(db, live, body.caseId);
      return { scope };
    }, (ctx) => {
      const { item, scope } = requireCaseManager(db, user, body.caseId);
      assertExpectedVersion(item, body.expectedVersion);
      const workId = requireNonEmptyString(body.workId, 'workId', 120);
      const work = db.prepare('SELECT * FROM work WHERE id=?').get(workId);
      if (!work || work.facility_id !== item.facility_id) throw validationError('workId', 'work must belong to the case facility');
      if (work.case_id && work.case_id !== item.id) throw conflictError('workId', 'work is already linked to another case');
      const participantId = body.participantId ? requireNonEmptyString(body.participantId, 'participantId', 120) : null;
      const participant = participantId ? requireParticipantForCase(db, participantId, item.id) : null;
      if (participant && participantStatus(participant) !== 'active') throw conflictError('participantId', 'participant is not active');
      const role = body.role === undefined ? (participant ? 'contractor' : 'observer') : requireNonEmptyString(body.role, 'role', 40);
      if (!LINK_ROLES.has(role)) throw validationError('role', 'expected contractor or observer');
      const existing = db.prepare('SELECT * FROM collab_links WHERE case_id=? AND work_id=? AND COALESCE(participant_id,\'\')=COALESCE(?,\'\')').get(item.id, workId, participantId);
      if (existing) throw conflictError('workId', 'link already exists');
      const id = randomId('clink');
      const now = nowIso();
      db.prepare(`INSERT INTO collab_links(id,case_id,work_id,participant_id,role,status,created_by,created_at,updated_at,version,seq)
        VALUES(?,?,?,?,?,?,?,?,?,?,?)`)
        .run(id, item.id, workId, participantId, role, 'assigned', user.id, now, now, 1, ctx.seq);
      ctx.emit({ type: participant ? 'collab.intervention.assigned' : 'collab.work.linked', entityId: id, entityVersion: 1, actorId: user.id, grant: 'case.manage', scope, payload: { caseId: item.id, workId, participantId, role } });
      return { entityId: id, version: 1, result: { linkId: id, caseId: item.id, workId, participantId, role, status: 'assigned' } };
    });
  }

  if (operation === 'review-submission') {
    return command(['evidenceId', 'verdict', 'note'], (live) => {
      const submission = db.prepare('SELECT * FROM collab_submissions WHERE evidence_id=?').get(body.evidenceId);
      if (!submission) throw notFoundError('unknown submission');
      const { scope } = requireCaseManager(db, live, submission.case_id);
      return { scope, submission };
    }, (ctx) => {
      const evidenceId = requireNonEmptyString(body.evidenceId, 'evidenceId', 120);
      const submission = db.prepare('SELECT * FROM collab_submissions WHERE evidence_id=?').get(evidenceId);
      if (!submission) throw notFoundError('unknown submission');
      const { item, scope } = requireCaseManager(db, user, submission.case_id);
      const verdict = requireNonEmptyString(body.verdict, 'verdict', 20);
      if (!['accept', 'reject'].includes(verdict)) throw validationError('verdict', 'expected accept or reject');
      const note = body.note === undefined || body.note === null ? null : requireNonEmptyString(body.note, 'note', 1000);
      const evidence = db.prepare('SELECT * FROM evidence WHERE id=?').get(evidenceId);
      if (!evidence) throw notFoundError('unknown evidence');
      if (verdict === 'accept') {
        if (evidence.reviewed_by) throw conflictError('evidenceId', 'evidence already reviewed');
        db.prepare('UPDATE evidence SET reviewed_by=?, reviewed_at=? WHERE id=?').run(user.id, nowIso(), evidenceId);
      }
      const id = randomId('crev');
      const now = nowIso();
      db.prepare(`INSERT INTO collab_reviews(id,case_id,evidence_id,submission_id,verdict,reviewer_id,note,created_at,seq)
        VALUES(?,?,?,?,?,?,?,?,?)`)
        .run(id, item.id, evidenceId, submission.id, verdict, user.id, note, now, ctx.seq);
      ctx.emit({ type: 'collab.evidence.reviewed', entityId: id, entityVersion: 1, actorId: user.id, grant: 'case.manage', scope, payload: { caseId: item.id, evidenceId, submissionId: submission.id, verdict, note } });
      return { entityId: id, version: 1, result: { reviewId: id, evidenceId, verdict, caseId: item.id } };
    });
  }

  if (operation === 'decide-link') {
    return command(['linkId', 'verdict', 'note'], (live) => {
      const link = db.prepare('SELECT * FROM collab_links WHERE id=?').get(body.linkId);
      if (!link) throw notFoundError('unknown link');
      const { scope } = requireCaseManager(db, live, link.case_id);
      return { scope, link };
    }, (ctx) => {
      const link = db.prepare('SELECT * FROM collab_links WHERE id=?').get(requireNonEmptyString(body.linkId, 'linkId', 120));
      if (!link) throw notFoundError('unknown link');
      const { item, scope } = requireCaseManager(db, user, link.case_id);
      assertExpectedVersion(link, body.expectedVersion);
      const verdict = requireNonEmptyString(body.verdict, 'verdict', 20);
      if (!['accept', 'reject'].includes(verdict)) throw validationError('verdict', 'expected accept or reject');
      const note = body.note === undefined || body.note === null ? null : requireNonEmptyString(body.note, 'note', 1000);
      if (['accepted', 'rejected'].includes(link.status)) throw conflictError('linkId', `link already ${link.status}`);
      const status = verdict === 'accept' ? 'accepted' : 'rejected';
      db.prepare('UPDATE collab_links SET status=?, decided_by=?, decided_at=?, decision_note=?, updated_at=?, version=version+1 WHERE id=?')
        .run(status, user.id, nowIso(), note, nowIso(), link.id);
      ctx.emit({ type: 'collab.intervention.reviewed', entityId: link.id, entityVersion: link.version + 1, actorId: user.id, grant: 'case.manage', scope, payload: { caseId: item.id, workId: link.work_id, participantId: link.participant_id, verdict, note } });
      return { entityId: link.id, version: link.version + 1, result: { linkId: link.id, status, caseId: item.id } };
    });
  }

  if (operation === 'reopen') {
    return command(['caseId', 'reason'], (live) => {
      const { scope } = requireCaseManager(db, live, body.caseId);
      return { scope };
    }, (ctx) => {
      const { item, scope } = requireCaseManager(db, user, body.caseId);
      assertExpectedVersion(item, body.expectedVersion);
      if (!REOPENABLE.has(item.status)) throw conflictError('status', `case in ${item.status} cannot be reopened`);
      const reason = requireNonEmptyString(body.reason, 'reason', 1000);
      const from = item.status;
      db.prepare(`UPDATE cases SET status='triage', disposition=NULL, version=version+1, updated_at=? WHERE id=?`).run(nowIso(), item.id);
      snapshotCase(db, item.id, ctx.at, ctx.seq);
      ctx.emit({ type: 'case.transitioned', entityId: item.id, entityVersion: item.version + 1, actorId: user.id, grant: 'case.manage', scope, payload: { action: 'reopen', from, to: 'triage', reason, evidenceIds: [], disposition: null, gates: [] } });
      ctx.emit({ type: 'collab.case.reopened', entityId: item.id, entityVersion: item.version + 1, actorId: user.id, grant: 'case.manage', scope, payload: { caseId: item.id, from, to: 'triage', reason } });
      return { entityId: item.id, version: item.version + 1, result: { caseId: item.id, status: 'triage', from } };
    });
  }

  if (operation === 'decision-prepare') {
    return command(['caseId', 'invoiceLineId', 'payer', 'amountK', 'evidenceIds', 'reason', 'reversesEntryId'], (live) => {
      const line = lineContext(db, body.invoiceLineId);
      requireCapability(db, live, 'finance.propose', financeScope(line, body.payer));
      const item = caseRow(db, body.caseId);
      if (!item || item.invoice_id!==line.invoice_id || item.account_id!==line.account_id) throw notFoundError('invoice line outside case');
      requireCapability(db, live, 'accounts.read', financeScope(line, body.payer));
    }, (ctx) => {
      const item = caseRow(db, body.caseId);
      if (!item) throw notFoundError('unknown case');
      assertExpectedVersion(item, body.expectedVersion);
      const created = createAdjustment(db, ctx, user, {
        caseId: item.id,
        invoiceLineId: body.invoiceLineId,
        payer: body.payer,
        amountK: body.amountK,
        evidenceIds: body.evidenceIds || [],
        reason: body.reason,
        reversesEntryId: body.reversesEntryId || null,
      });
      const adjustmentId = created.entityId;
      const line = lineContext(db, body.invoiceLineId);
      const scope = financeScope(line, body.payer);
      const id = randomId('cdec');
      const now = nowIso();
      db.prepare(`INSERT INTO collab_decisions(id,case_id,adjustment_id,invoice_line_id,payer,amount_k,reason,state,prepared_by,version,created_at,updated_at,seq)
        VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?)`)
        .run(id, item.id, adjustmentId, body.invoiceLineId, body.payer, body.amountK, body.reason, 'proposed', user.id, 1, now, now, ctx.seq);
      ctx.emit({ type: 'collab.decision.prepared', entityId: id, entityVersion: 1, actorId: user.id, grant: 'finance.propose', scope, payload: { caseId: item.id, adjustmentId, decisionId: id } });
      return { entityId: id, version: 1, result: { decisionId: id, adjustmentId, caseId: item.id, state: 'proposed' } };
    });
  }

  if (['decision-approve', 'decision-post', 'decision-dispute', 'decision-resume'].includes(operation)) {
    const capability = { 'decision-approve': 'finance.approve', 'decision-post': 'finance.post', 'decision-dispute': 'finance.approve', 'decision-resume': 'finance.approve' }[operation];
    return command(
      operation === 'decision-post' ? ['decisionId', 'approvalId', 'settlementEvidenceId', 'documentLineKey'] : ['decisionId', 'evidenceIds', 'reason'],
      (live) => {
        const decision = db.prepare('SELECT * FROM collab_decisions WHERE id=?').get(body.decisionId);
        if (!decision) throw notFoundError('unknown decision');
        const adjustment = db.prepare('SELECT * FROM adjustments WHERE id=?').get(decision.adjustment_id);
        const line = lineContext(db, adjustment.invoice_line_id);
        requireCapability(db, live, capability, financeScope(line, adjustment.payer));
        return { decision, adjustment, line };
      },
      (ctx) => {
        const decision = db.prepare('SELECT * FROM collab_decisions WHERE id=?').get(requireNonEmptyString(body.decisionId, 'decisionId', 120));
        if (!decision) throw notFoundError('unknown decision');
        const adjustment = db.prepare('SELECT * FROM adjustments WHERE id=?').get(decision.adjustment_id);
        if (!adjustment) throw notFoundError('unknown adjustment');
        const line = lineContext(db, adjustment.invoice_line_id);
        const scope = financeScope(line, adjustment.payer);
        assertExpectedVersion(decision, body.expectedVersion);
        const now = nowIso();
        const touch = (state) => {
          db.prepare('UPDATE collab_decisions SET state=?, updated_at=?, version=version+1 WHERE id=?').run(state, now, decision.id);
        };

        if (operation === 'decision-approve') {
          if (decision.state !== 'proposed') throw conflictError('state', `decision in ${decision.state} cannot be approved`);
          const approved = approveAdjustment(db, ctx, user, adjustment.id, {
            evidenceIds: body.evidenceIds || [],
            reason: body.reason || null,
            expectedVersion: adjustment.version,
          });
          touch('approved');
          ctx.emit({ type: 'collab.decision.approved', entityId: decision.id, entityVersion: decision.version + 1, actorId: user.id, grant: capability, scope, payload: { caseId: decision.case_id, adjustmentId: adjustment.id, approvalId: approved.result.approvalId } });
          return { entityId: decision.id, version: decision.version + 1, result: { decisionId: decision.id, adjustmentId: adjustment.id, state: 'approved', approvalId: approved.result.approvalId } };
        }
        if (operation === 'decision-post') {
          if (decision.state !== 'approved') throw conflictError('state', `decision in ${decision.state} cannot be posted`);
          const posted = postAdjustment(db, ctx, user, adjustment.id, {
            approvalId: body.approvalId,
            settlementEvidenceId: body.settlementEvidenceId,
            documentLineKey: body.documentLineKey,
            expectedVersion: adjustment.version,
          });
          touch('posted');
          ctx.emit({ type: 'collab.decision.posted', entityId: decision.id, entityVersion: decision.version + 1, actorId: user.id, grant: capability, scope, payload: { caseId: decision.case_id, adjustmentId: adjustment.id, entryId: posted.result.entryId } });
          return { entityId: decision.id, version: decision.version + 1, result: { decisionId: decision.id, adjustmentId: adjustment.id, state: 'posted', entryId: posted.result.entryId, amountK: posted.result.amountK } };
        }
        const action = operation === 'decision-dispute' ? 'dispute' : 'resume';
        const expectedDecisionState = action === 'dispute' ? ['proposed', 'approved'] : ['disputed'];
        const mappedState = action === 'dispute' ? 'disputed' : 'proposed';
        if (!expectedDecisionState.includes(decision.state)) throw conflictError('state', `decision in ${decision.state} cannot ${action}`);
        adjustmentAction(db, ctx, user, adjustment.id, {
          action,
          reason: requireNonEmptyString(body.reason, 'reason', 1000),
          evidenceIds: body.evidenceIds || [],
          expectedVersion: adjustment.version,
        });
        touch(mappedState);
        ctx.emit({ type: `collab.decision.${action === 'dispute' ? 'disputed' : 'resumed'}`, entityId: decision.id, entityVersion: decision.version + 1, actorId: user.id, grant: capability, scope, payload: { caseId: decision.case_id, adjustmentId: adjustment.id } });
        return { entityId: decision.id, version: decision.version + 1, result: { decisionId: decision.id, adjustmentId: adjustment.id, state: mappedState } };
      },
    );
  }

  if (operation === 'reconcile') {
    return command(['caseId'], (live) => {
      const { scope } = requireCase(db, live, body.caseId);
      const allowed = hasCapability(db, live.id, 'case.manage', scope) || hasCapability(db, live.id, 'triage.read', scope);
      if (!allowed) throw forbiddenError('missing grant: case.manage or triage.read');
      return { scope };
    }, (ctx) => {
      const { item, scope } = requireCase(db, user, body.caseId);
      const result = reconcileCase(db, item);
      const id = randomId('crec');
      const now = nowIso();
      db.prepare(`INSERT INTO collab_reconciliations(id,case_id,state,result_json,triggered_by,created_at,seq)
        VALUES(?,?,?,?,?,?,?)`)
        .run(id, item.id, result.state, JSON.stringify(result), user.id, now, ctx.seq);
      ctx.emit({ type: 'collab.reconciliation.recorded', entityId: id, entityVersion: 1, actorId: user.id, grant: 'case.manage', scope, payload: { caseId: item.id, state: result.state, discrepancyCount: result.discrepancies.length } });
      return { entityId: id, version: 1, result: { reconciliationId: id, ...result } };
    });
  }

  throw notFoundError('unknown collaboration operation');
}

async function runExternal({ db, operation, body, signal }) {
  if (signal?.aborted) throw abortedError();
  if (operation === 'external-view') {
    requireKeys(body || {}, ['token', 'operationId']);
    return externalTx(db, body, operation, null, (ctx, participant) => {
      db.prepare('UPDATE collab_participants SET last_used_at=? WHERE id=?').run(nowIso(), participant.id);
      const view = externalCaseView(db, participant);
      return { entityId: participant.id, version: participant.version, result: view };
    });
  }
  if (operation === 'external-submit') {
    requireKeys(body || {}, ['token', 'operationId', 'kind', 'fileName', 'mime', 'base64', 'note', 'workId']);
    if (typeof body.operationId !== 'string' || !body.operationId) throw validationError('operationId', 'required for idempotent submission');
    return externalTx(db, body, operation, null, (ctx, participant) => {
      const item = caseRow(db, participant.case_id);
      if (!item) throw notFoundError('unknown or expired invitation');
      const scope = participantScope(participant);
      const kind = requireNonEmptyString(body.kind, 'kind', 80);
      if (!EXTERNAL_EVIDENCE_KINDS.has(kind)) throw validationError('kind', 'unsupported external evidence kind');
      const workId = body.workId ? requireNonEmptyString(body.workId, 'workId', 120) : null;
      if (scope.workId && workId !== scope.workId) throw forbiddenError('submission outside invitation scope');
      if (workId) workLinkedToCase(db, item.id, workId);
      const note = body.note === undefined || body.note === null ? null : requireNonEmptyString(body.note, 'note', 1000);
      const parentKind = workId ? 'work' : 'case';
      const parentId = workId || item.id;
      const upload = validateEvidenceUpload(db, {
        parentKind,
        parentId,
        kind,
        date: ctx.at.slice(0, 10),
        fileName: body.fileName,
        mime: body.mime,
        base64: body.base64,
        claims: [],
      });
      const evidenceId = randomId('ev');
      const now = nowIso();
      db.prepare(`INSERT INTO evidence(id,parent_kind,parent_id,kind,date,file_name,mime,bytes,digest,signer,document_ref,scope_json,claims_json,reviewed_by,reviewed_at,created_at)
        VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`)
        .run(evidenceId, parentKind, parentId, kind, ctx.at.slice(0, 10), body.fileName, body.mime, upload.bytes,
          sha256(upload.bytes), participant.label, null, JSON.stringify(upload.scope), '[]', null, null, now);
      const submissionId = randomId('csub');
      db.prepare(`INSERT INTO collab_submissions(id,participant_id,case_id,work_id,evidence_id,note,created_at,seq)
        VALUES(?,?,?,?,?,?,?,?)`)
        .run(submissionId, participant.id, item.id, workId, evidenceId, note, now, ctx.seq);
      if (workId) {
        db.prepare(`UPDATE collab_links SET status='reported', updated_at=?, version=version+1
          WHERE case_id=? AND work_id=? AND participant_id=? AND status='assigned'`)
          .run(now, item.id, workId, participant.id);
      }
      ctx.emit({
        type: 'collab.evidence.submitted', entityId: submissionId, entityVersion: 1,
        actorId: `ext:${participant.id}`, grant: 'collaboration.external', scope: caseScope(item),
        payload: { caseId: item.id, workId, evidenceId, kind, participantId: participant.id },
      });
      return {
        entityId: submissionId,
        version: 1,
        result: { submissionId, evidenceId, caseId: item.id, workId, kind, digest: sha256(upload.bytes), state: 'pending_review' },
      };
    });
  }
  throw notFoundError('unknown collaboration operation');
}

export async function run({ db, user, operation, body = {}, command, refresh, signal }) {
  if (signal?.aborted) throw abortedError();
  if (user === null || user === undefined) {
    if (!EXTERNAL_OPERATIONS.has(operation)) throw notFoundError('unknown collaboration operation');
    return runExternal({ db, operation, body, signal });
  }
  if (!INTERNAL_OPERATIONS.has(operation)) throw notFoundError('unknown collaboration operation');
  return runInternal({ db, user, operation, body, command, refresh, signal });
}
