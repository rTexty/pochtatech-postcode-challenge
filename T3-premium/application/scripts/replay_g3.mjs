import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { decide } from '../src/policy.js';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

export function replayG3({ writeEvidence = false } = {}) {
  const casesPath = path.join(root, 'fixtures/g3/cases.json');
  const cases = JSON.parse(fs.readFileSync(casesPath, 'utf8'));
  const comparable = ['offer', 'buyer_net', 'operator_net', 'ceiling', 'floor'];
  let comparisons = 0;
  const mismatches = [];
  for (const testCase of cases) {
    for (const [arm, expected] of Object.entries(testCase.truth?.arms ?? {})) {
      const actual = decide(testCase.obs, arm);
      comparisons += 1;
      for (const key of comparable) {
        if (actual[key] !== expected[key]) mismatches.push({ id: testCase.id, arm, key, expected: expected[key], actual: actual[key] });
      }
    }
  }
  const summarize = (kind, observedArm) => {
    const segment = cases.filter(({ obs }) => obs.kind === kind);
    let offers = 0;
    let viable = 0;
    let sameTermsParity = true;
    for (const { obs } of segment) {
      const observed = decide(obs, observedArm);
      const matched = decide(obs, 'matched');
      const diagnostic = decide(obs, 'diagnostic');
      if (observed.offer) offers += 1;
      if (diagnostic.corridor_empty === false && (kind === 'household' || diagnostic.rights && diagnostic.capacity)) viable += 1;
      sameTermsParity &&= comparable.every((key) => observed[key] === matched[key]);
    }
    return { cases: segment.length, offers, viable, sameTermsParity };
  };
  const household = summarize('household', 'menu');
  const seller = summarize('seller', 'seller');
  const diagnosticAt = (id) => decide(cases.find((entry) => entry.id === id)?.obs, 'diagnostic');
  const audit = diagnosticAt('ep-s-seller-increasing-slope-00-660b0fc2');
  const summary = {
    cases: cases.length,
    householdCases: household.cases,
    sellerCases: seller.cases,
    offeredHousehold: household.offers,
    offeredSeller: seller.offers,
    viableHousehold: household.viable,
    viableSeller: seller.viable,
    comparisons,
    mismatches: mismatches.length,
    sameTermsParity: household.sameTermsParity && seller.sameTermsParity,
    anchors: {
      increasingSlope: { minEvents: audit.min_events, minEventsAtFee: audit.min_events_at_fee },
      freeEquivalent: diagnosticAt('ep-s-seller-free-equivalent-00-1e042a1a').offer,
      noRights: diagnosticAt('ep-s-seller-no-rights-00-38616dd2').offer,
      noCapacity: diagnosticAt('ep-s-seller-no-capacity-00-93d7142b').offer,
      unsignedPartnerZero: diagnosticAt('ep-h-household-unsigned-partner-zero-00-1fe34a26').offer
    }
  };
  if (writeEvidence) {
    fs.mkdirSync(path.join(root, 'evidence'), { recursive: true });
    fs.writeFileSync(path.join(root, 'evidence/g3-replay.json'), `${JSON.stringify({ summary, mismatches }, null, 2)}\n`);
  }
  return { summary, mismatches };
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const result = replayG3({ writeEvidence: true });
  console.log(JSON.stringify(result.summary, null, 2));
  if (result.mismatches.length || !result.summary.sameTermsParity) process.exitCode = 1;
}
