import { allocateAmount, payerShares, replayInvoice } from './domain.js';
import { parseJson } from './db.js';
import { decimalToString, exactMoneySum, mulDecimal, parseDecimal, roundHalfUp, stableStringify, subDecimal, validationError } from './util.js';

export function caseComparison(db, item, compareId, evidenceIds = []) {
  const keys = ['physical', 'price', 'reading_error', 'other_payer', 'unresolved'];
  const buckets = (amounts) => keys.map((key, index) => ({ key, amountK: amounts[index], lines: [] }));
  if (!compareId) return { deltaK: null, buckets: buckets([0, 0, 0, 0, null]), physicalQuantity: null, payer: 'unknown' };
  const before = replayInvoice(db, compareId);
  const after = replayInvoice(db, item.invoice_id);
  if (before.accountId !== after.accountId || before.periodTo > after.periodFrom) throw validationError('compareInvoiceId', 'preceding invoice for the same account required');
  const deltaK = exactMoneySum([after.billedK, -before.billedK]);
  const prior = payerShares(db, after.accountId, before.periodFrom, { through: before.periodTo });
  const current = payerShares(db, after.accountId, after.periodFrom, { through: after.periodTo });
  const matchedRights = prior && current && stableStringify(prior.shares) === stableStringify(current.shares);
  const evidence = evidenceIds.map((id) => db.prepare('SELECT * FROM evidence WHERE id=?').get(id));
  const admittedFlow = evidence.some((row) => row?.parent_kind === 'case' && row.parent_id === item.id && row.kind === 'flow_evidence' && row.reviewed_by);
  const terms = current && db.prepare('SELECT evidence_json FROM terms_versions WHERE id=?').get(current.id);
  const payerEvidence = matchedRights && parseJson(terms.evidence_json, []).some((id) => evidenceIds.includes(id));
  const left = before.lines[0];
  const right = after.lines[0];
  const comparable = before.reproductionState === 'replayed' && after.reproductionState === 'replayed' &&
    before.lines.length === 1 && after.lines.length === 1 && left.lineKey === right.lineKey && left.unit === right.unit &&
    ![before, after].some((invoice) => invoice.vatK || invoice.fixedK || invoice.demandK);
  const physicalQuantity = comparable ? decimalToString(subDecimal(parseDecimal(right.quantity), parseDecimal(left.quantity))) : null;
  const unsupported = { deltaK, buckets: buckets([0, 0, 0, 0, deltaK]), physicalQuantity, payer: 'unknown' };
  if (!comparable || !matchedRights || (Object.hasOwn(current.shares, 'landlord') && (!admittedFlow || !payerEvidence))) return unsupported;

  const rates = (line) => [...new Set(line.intervalParts.flatMap((part) => part.tierParts.map((tier) => tier.rateK)))];
  const oldRates = rates(left), newRates = rates(right);
  if (oldRates.length !== 1 || newRates.length !== 1) return unsupported;
  const oldRate = parseDecimal(oldRates[0]), newRate = parseDecimal(newRates[0]);
  const replay = (rate, quantity) => roundHalfUp(mulDecimal(rate, parseDecimal(quantity)));
  const cross = replay(oldRate, right.quantity);
  const physical = exactMoneySum([cross, -left.replayedK]);
  const price = exactMoneySum([right.replayedK, -cross]);
  const errorIds = new Set(evidence.filter((row) => row?.kind === 'reading_error' && row.parent_kind === 'case' && row.parent_id === item.id && row.reviewed_by).map((row) => row.id));
  const readingError = errorIds.size ? exactMoneySum([
    replay(newRate, right.supplierQuantity), -right.replayedK, -replay(oldRate, left.supplierQuantity), left.replayedK,
  ]) : 0;
  const allocated = [physical, price, readingError].map((amount) => allocateAmount(amount, current.shares));
  const other = exactMoneySum(allocated.map((parts) => parts.landlord ?? 0));
  const residual = exactMoneySum([deltaK, -physical, -price, -readingError]);
  return { deltaK, physicalQuantity, payer: current.shares.landlord === '1' ? 'landlord' : 'post',
    buckets: buckets([...allocated.map((parts) => parts.post ?? 0), other, residual]) };
}

export const caseActions = {
  new: ['triage', 'assign'],
  triage: ['assign', 'request_evidence', 'propose', 'escalate', 'abandon'],
  evidence_requested: ['assign', 'attach_evidence', 'escalate', 'abandon'],
  evidenced: ['assign', 'propose', 'request_evidence', 'attach_evidence', 'escalate', 'abandon'],
  decision_pending: ['assign', 'approve', 'escalate', 'abandon'],
  approved: ['assign', 'close', 'refer'],
  posted: ['close'],
  declined: ['close', 'refer'],
};

export function caseRecommendation(db, item) {
  if (item.payer === 'landlord') return { eligibility: 'landlord_referral', grossK: 0, costK: null, netK: null, projectedQuantity: null };
  const clause = payerShares(db, item.account_id, item.period_from, { through: item.period_to });
  const plan = db.prepare("SELECT * FROM evidence WHERE parent_kind='case' AND parent_id=? AND kind='counterfactual_plan' AND reviewed_by IS NOT NULL").get(item.id);
  if (item.payer !== 'post' || clause?.lease !== 'variable' || !clause.terms.payers.some((payer) => payer.payer === 'post' && payer.canRepair) || !plan) return null;
  const [assumptions] = parseJson(plan.claims_json, []);
  if (!assumptions?.serviceParity || !assumptions.qualified || !assumptions.safetyEligible || !assumptions.capacityAvailable ||
      assumptions.periodFrom !== item.period_from || assumptions.periodTo !== item.period_to) return null;
  const invoice = replayInvoice(db, item.invoice_id);
  const line = invoice.lines[0];
  if (invoice.reproductionState !== 'replayed' || invoice.lines.length !== 1 || !line ||
      invoice.vatK || invoice.fixedK || invoice.demandK || assumptions.unit !== line.unit) return null;
  const rates = [...new Set(line.intervalParts.flatMap((interval) => interval.tierParts.map((tier) => tier.rateK)))];
  if (rates.length !== 1 || line.intervalParts.length !== 1) return null;
  const projected = subDecimal(parseDecimal(line.quantity), parseDecimal(assumptions.counterfactualQuantity));
  const grossK = roundHalfUp(mulDecimal(projected, parseDecimal(rates[0])));
  const costK = assumptions.incrementalCostK;
  if (projected.num <= 0n || !Number.isSafeInteger(costK) || costK < 0) return null;
  const netK = exactMoneySum([grossK, -costK]);
  return { eligibility: netK > 0 ? 'propose_physical' : 'decline', grossK, costK, netK,
    projectedQuantity: decimalToString(projected), unit: line.unit, physicalSavingsConfirmed: false,
    sourceRefs: [...line.sourceRefs, { kind: 'terms', id: clause.id, version: clause.version, evidenceId: null },
      { kind: 'evidence', id: plan.id, version: 1, evidenceId: plan.id }] };
}

export function snapshotCase(db, id, at, seq, evidenceIds = [], gates = []) {
  const item = db.prepare('SELECT * FROM cases WHERE id=?').get(id);
  const comparison = caseComparison(db, item, item.compare_invoice_id, evidenceIds);
  db.prepare('INSERT INTO case_revisions(case_id,version,as_of,seq,snapshot_json) VALUES(?,?,?,?,?)').run(
    item.id, item.version, at, seq, JSON.stringify({ ...item, snapshotRevision: seq, evidenceIds, gates, physicalQuantity: comparison.physicalQuantity }));
}

export function caseAt(db, id, asOf) {
  const history = db.prepare('SELECT snapshot_json FROM case_revisions WHERE case_id=? AND as_of<=? ORDER BY seq DESC,version DESC LIMIT 1')
    .get(id, asOf);
  return history ? parseJson(history.snapshot_json, null) : null;
}
