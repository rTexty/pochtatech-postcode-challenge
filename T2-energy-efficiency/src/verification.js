import { pairedVerification } from './domain.js';
import { parseJson } from './db.js';

export function verificationForWork(db, work) {
  const record = db.prepare('SELECT * FROM verification_protocols WHERE work_id=?').get(work.id);
  const protocol = parseJson(record?.protocol_json, null);
  if (!protocol) return { protocol: null, result: insufficient('approved measurement protocol missing') };
  const [source] = db.prepare("SELECT * FROM evidence WHERE id=? AND parent_kind='work' AND parent_id=?").all(record.evidence_id, work.id);
  const observations = parseJson(record.observations_json, []);
  const missing = [];
  if (!source?.reviewed_by || !protocol.approvedAt || protocol.approvedAt >= protocol.postFrom) missing.push('protocol was not approved before post measurements');
  if (new Set([protocol.treatedMeterId, protocol.controlMeterId]).size !== 2 || !protocol.controlMeterId) missing.push('independent matched control required');
  if (observations.length < 12) missing.push('fewer than 12 independent matched pairs');
  const ids = new Set();
  let prior = null;
  const monthsApart = (a, b) => (Number(b.slice(0, 4)) - Number(a.slice(0, 4))) * 12 + Number(b.slice(5)) - Number(a.slice(5));
  for (const [index, pair] of observations.entries()) {
    const { pre, post } = pair;
    if (!/^\d{4}-(0[1-9]|1[0-2])$/.test(pre?.month) || !/^\d{4}-(0[1-9]|1[0-2])$/.test(post?.month) ||
        pre.month < protocol.preFrom || pre.month >= protocol.preTo || post.month < protocol.postFrom || post.month >= protocol.postTo ||
        monthsApart(pre.month, post.month) !== 12 || (prior && (prior.pre.month >= pre.month || prior.post.month >= post.month))) {
      missing.push(`pair ${index + 1}: overlapping or unmatched observation windows`);
    }
    for (const sample of [pre, post]) {
      if (!sample?.id || ids.has(sample.id) || sample.treatedMeterId !== protocol.treatedMeterId ||
          sample.controlMeterId !== protocol.controlMeterId || sample.service < protocol.serviceMinimum ||
          ![sample.control, sample.treated, sample.service, sample.exposure].every(Number.isFinite) ||
          sample.treated < 0 || sample.control < 0 || sample.exposure <= 0) missing.push(`pair ${index + 1}: unsupported source or service`);
      ids.add(sample?.id);
    }
    if (pre?.exposure !== post?.exposure) missing.push(`pair ${index + 1}: unmatched exposure`);
    prior = pair;
  }
  if (protocol.tariffOnly) missing.push('tariff-only intervention has zero credited physical units');
  if (protocol.confounded || protocol.dependent) missing.push('known confound or suspected dependence');
  if (missing.length) return { protocol, result: insufficient(...missing) };

  const baseline = observations.reduce((sum, pair) => sum + pair.pre.treated, 0) / observations.length;
  if (!(baseline > 0)) return { protocol, result: insufficient('positive treated baseline required') };
  const pairs = observations.map(({ pre, post }) => ({
    month: post.month, baseline, effectPercent: 100 * ((post.treated - post.control) - (pre.treated - pre.control)) / baseline,
  }));
  return { protocol, result: { ...pairedVerification(pairs, protocol.materialityPercent), evidenceId: source.id,
    observationIds: observations.flatMap(({ pre, post }) => [pre.id, post.id]), unit: protocol.unit } };
}

function insufficient(...missing) {
  return { ...pairedVerification([], 9), missing };
}
