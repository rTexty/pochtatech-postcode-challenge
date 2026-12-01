import { parseJson } from './db.js';
import { allocateAmount, priceTieredQuantity } from './domain.js';
import { conflictError, forbiddenError, nowIso, parseDecimal, randomId, requireIsoDate, requireKeys, requireNonEmptyString, validationError } from './util.js';

function validateDefinition(kind, terms) {
  if (kind === 'rights') {
    requireKeys(terms, ['boundary', 'lease', 'payers']);
    requireNonEmptyString(terms.boundary, 'terms.boundary');
    if (!['fixed', 'variable'].includes(terms.lease) || !Array.isArray(terms.payers) || !terms.payers.length) throw validationError('terms', 'lease and payer shares required');
    const entries = terms.payers.map((payer) => {
      requireKeys(payer, ['payer', 'share', 'canAdjust', 'canPost', 'canSwitch', 'canRepair']);
      if (!['post', 'landlord'].includes(payer.payer) || ['canAdjust', 'canPost', 'canSwitch', 'canRepair'].some((key) => typeof payer[key] !== 'boolean')) {
        throw validationError('terms.payers', 'payer and authority flags required');
      }
      return [payer.payer, payer.share];
    });
    if (new Map(entries).size !== entries.length) throw validationError('terms.payers', 'duplicate payer');
    allocateAmount(0, Object.fromEntries(entries));
    return;
  }
  if (kind !== 'tariff') throw validationError('kind', 'expected tariff or rights');
  requireKeys(terms, ['menuId', 'category', 'unit', 'energy', 'fixedK', 'demand', 'vat', 'eligibility']);
  for (const key of ['menuId', 'category', 'unit']) requireNonEmptyString(terms[key], `terms.${key}`);
  if (!['slice', 'billing_period'].includes(terms.energy?.accumulation) || !Array.isArray(terms.energy?.registers) || !terms.energy.registers.length) {
    throw validationError('terms.energy', 'explicit accumulation and registers required');
  }
  const registers = new Set();
  for (const register of terms.energy.registers) {
    requireNonEmptyString(register.register, 'terms.energy.register');
    if (registers.has(register.register)) throw validationError('terms.energy.register', 'duplicate register');
    registers.add(register.register);
    if (!Array.isArray(register.tiers) || register.tiers.at(-1)?.through !== null) throw validationError('terms.energy.tiers', 'final open tier required');
    priceTieredQuantity('0', register.tiers);
  }
  if (parseDecimal(terms.fixedK, 'terms.fixedK').num < 0n || !['inclusive', 'exclusive'].includes(terms.vat?.mode)) throw validationError('terms', 'fixed charge and supported tax basis required');
  const vat = parseDecimal(terms.vat.rate, 'terms.vat.rate');
  if (vat.num < 0n || vat.num > vat.den || !terms.vat.taxableGroup) throw validationError('terms.vat', 'tax rate and group required');
  if (terms.demand !== null || terms.eligibility !== null) throw validationError('terms', 'live publishing of demand and zone eligibility requires a supported determinant');
}

export function draftTerms(db, ctx, user, account, body) {
  if (body.expectedVersion !== 0) throw conflictError('expectedVersion', 'create uses version zero');
  requireIsoDate(body.effectiveFrom, 'effectiveFrom');
  if (body.effectiveTo && requireIsoDate(body.effectiveTo, 'effectiveTo') <= body.effectiveFrom) throw validationError('effectiveTo', 'must follow start');
  requireNonEmptyString(body.reason, 'reason');
  validateDefinition(body.kind, body.terms);
  if (!Array.isArray(body.evidenceIds) || !body.evidenceIds.length || !body.evidenceIds.every((id) =>
    db.prepare("SELECT id FROM evidence WHERE id=? AND parent_kind='account' AND parent_id=?").get(id, account.id))) {
    throw validationError('evidenceIds', 'dated account terms evidence required');
  }
  const version = db.prepare('SELECT COALESCE(MAX(version),0)+1 AS version FROM terms_versions WHERE account_id=? AND kind=?').get(account.id, body.kind).version;
  const id = randomId('terms');
  db.prepare(`INSERT INTO terms_versions(id,account_id,kind,version,effective_from,effective_to,evidence_json,terms_json,reason,state,actor_id,created_at,seq)
    VALUES(?,?,?,?,?,?,?,?,?,'draft',?,?,?)`).run(id, account.id, body.kind, version, body.effectiveFrom, body.effectiveTo ?? null,
    JSON.stringify(body.evidenceIds), JSON.stringify(body.terms), body.reason, user.id, nowIso(), ctx.seq);
  ctx.emit({ type: 'entity.created', entityId: id, entityVersion: version, actorId: user.id, grant: 'terms.write', scope: { accountId: account.id }, payload: { kind: body.kind } });
  return { entityId: id, version, result: { draftId: id, state: 'draft' } };
}

export function publishTerms(db, ctx, user, account, body) {
  const draft = db.prepare('SELECT * FROM terms_versions WHERE id=? AND account_id=?').get(body.draftId, account.id);
  if (!draft || draft.state !== 'draft' || draft.version !== body.expectedVersion) throw conflictError('draftId', 'pending terms version required');
  if (draft.actor_id === user.id) throw forbiddenError('independent reviewer required');
  const terms = parseJson(draft.terms_json, {});
  validateDefinition(draft.kind, terms);
  const overlap = db.prepare(`SELECT * FROM terms_versions WHERE account_id=? AND kind=? AND state='published'
    AND effective_from<? AND (effective_to IS NULL OR effective_to>?)`)
    .all(account.id, draft.kind, draft.effective_to ?? '9999-12-31', draft.effective_from);
  if (overlap.some((row) => draft.kind === 'rights' || !parseJson(row.terms_json, {}).compareOnly)) throw conflictError('effectiveFrom', 'overlap with active terms');
  for (const id of parseJson(draft.evidence_json, [])) {
    db.prepare('UPDATE evidence SET reviewed_by=COALESCE(reviewed_by,?), reviewed_at=COALESCE(reviewed_at,?) WHERE id=?').run(user.id, nowIso(), id);
  }
  db.prepare("UPDATE terms_versions SET state='published', approver_id=?, seq=? WHERE id=?").run(user.id, ctx.seq, draft.id);
  ctx.emit({ type: 'terms.published', entityId: draft.id, entityVersion: draft.version, actorId: user.id, grant: 'terms.publish', scope: { accountId: account.id }, payload: { evidenceIds: parseJson(draft.evidence_json, []) } });
  return { entityId: draft.id, version: draft.version, result: { termsVersionId: draft.id, state: 'published' } };
}
