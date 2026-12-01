import { randomInt } from 'node:crypto';
import { requireCapability } from '../auth.js';
import { assertSafeMoney, conflictError, notFoundError, randomId, requireBoolean, requireInteger, requireKeys, requireNonEmptyString, validationError } from '../util.js';

// Hypergeometric mass relative to its mode avoids factorial overflow and underflow in the denominator.
function tail(N, K, n, x, upper) {
  const lo = Math.max(0,n-N+K), hi = Math.min(n,K);
  const mode = Math.max(lo,Math.min(hi,Math.floor((n+1)*(K+1)/(N+2))));
  const included = i => upper ? i >= x : i <= x;
  let total = 1, sum = Number(included(mode)), mass = 1;
  for (let i=mode;i<hi;i++) {
    mass *= (K-i)*(n-i)/((i+1)*(N-K-n+i+1));
    total += mass;
    if (included(i+1)) sum += mass;
  }
  mass = 1;
  for (let i=mode;i>lo;i--) {
    mass *= i*(N-K-n+i)/((K-i+1)*(n-i+1));
    total += mass;
    if (included(i-1)) sum += mass;
  }
  return sum/total;
}

export function finitePopulationInterval(N,n,x) {
  requireInteger(N,'population',{min:0,max:10000000});
  requireInteger(n,'sample',{min:0,max:Math.min(N,500)});
  requireInteger(x,'positive',{min:0,max:n});
  function firstAtLeast(k) {
    let a = k, b = N-n+k;
    while (a<b) {
      const mid = Math.floor((a+b)/2);
      if (tail(N,mid,n,k,true)>=0.025) b=mid;
      else a=mid+1;
    }
    return a;
  }
  return [firstAtLeast(x),N-firstAtLeast(n-x)];
}

export function migrate(db) {
  db.exec(`CREATE TABLE IF NOT EXISTS inspection_samples (
    id TEXT PRIMARY KEY, region TEXT NOT NULL, population INTEGER NOT NULL, visit_k INTEGER NOT NULL,
    budget_k INTEGER NOT NULL, seq INTEGER NOT NULL, actor_id TEXT NOT NULL REFERENCES users(id)) STRICT;
    CREATE TABLE IF NOT EXISTS inspection_assignments (
    sample_id TEXT NOT NULL REFERENCES inspection_samples(id), case_id TEXT NOT NULL REFERENCES cases(id),
    observed INTEGER CHECK(observed IN(0,1)), evidence_id TEXT REFERENCES evidence(id), actor_id TEXT REFERENCES users(id),
    PRIMARY KEY(sample_id,case_id)) STRICT`);
}

function summary(db, id, region) {
  const sample = db.prepare('SELECT * FROM inspection_samples WHERE id=? AND region=?').get(id,region);
  if (!sample) throw notFoundError('unknown inspection sample');
  const assignments = db.prepare('SELECT * FROM inspection_assignments WHERE sample_id=? ORDER BY case_id').all(id);
  const n = assignments.length, positives = assignments.filter(r=>r.observed===1).length;
  const pending = assignments.filter(r=>r.observed===null).length;
  return {sample,assignments,pending,positiveCount:positives,inclusionProbability:sample.population ? n/sample.population : null,
    reservedK:n*sample.visit_k,remainingK:sample.budget_k-n*sample.visit_k,
    positiveCountInterval95:[finitePopulationInterval(sample.population,n,positives)[0],finitePopulationInterval(sample.population,n,positives+pending)[1]],
    frame:'declined cases in the region at the selection revision',revision:sample.seq};
}
export async function run({db,user,operation,body,command}) {
  const region = user.region;
  const authorize = actor => requireCapability(db,actor,'case.manage',{region});
  authorize(user);
  if (operation==='result') {
    requireKeys(body,['sampleId']);
    return summary(db,requireNonEmptyString(body.sampleId,'sampleId'),region);
  }
  if (operation==='sweep') {
    requireKeys(body,['sampleId','valuePerPositiveK','displacedPerVisitK']);
    const {sample,assignments,positiveCount,pending,positiveCountInterval95} = summary(db,requireNonEmptyString(body.sampleId,'sampleId'),region);
    const benefit = requireInteger(body.valuePerPositiveK,'valuePerPositiveK',{min:0});
    const displaced = requireInteger(body.displacedPerVisitK,'displacedPerVisitK',{min:0});
    const remainingVisits = sample.population-assignments.length;
    const costK = assertSafeMoney(Number(BigInt(remainingVisits)*(BigInt(sample.visit_k)+BigInt(displaced))));
    const remainingPositiveRange = [Math.max(0,positiveCountInterval95[0]-positiveCount-pending),
      Math.min(remainingVisits,positiveCountInterval95[1]-positiveCount)];
    return {remainingVisits,remainingPositiveRange,costK,valuePerPositiveK:benefit,displacedPerVisitK:displaced,
      netRangeK:remainingPositiveRange.map(k=>assertSafeMoney(Number(BigInt(k)*BigInt(benefit)-BigInt(costK)))),
      basis:'hypothetical sweep of unsampled cases at declared uniform finding benefit and displaced-work cost'};
  }
  if (operation==='draw') return command(['budgetK','visitK','limit'],authorize,ctx=>{
    if (body.expectedVersion!==0) throw conflictError('expectedVersion','new sample requires zero');
    const budget = requireInteger(body.budgetK,'budgetK',{min:0});
    const visit = requireInteger(body.visitK,'visitK',{min:1});
    const limit = requireInteger(body.limit,'limit',{min:0,max:500});
    const frame = db.prepare("SELECT c.id FROM cases c JOIN facilities f ON f.id=c.facility_id WHERE f.region=? AND c.status='declined' ORDER BY c.id").all(region);
    const id = randomId('sample'), n = Math.min(frame.length,limit,Math.floor(budget/visit));
    db.prepare('INSERT INTO inspection_samples VALUES(?,?,?,?,?,?,?)').run(id,region,frame.length,visit,budget,ctx.seq,user.id);
    const enroll = db.prepare('INSERT INTO inspection_assignments(sample_id,case_id) VALUES(?,?)');
    for (let i=0;i<n;i++) {
      const j = randomInt(i,frame.length);
      [frame[i],frame[j]] = [frame[j],frame[i]];
      enroll.run(id,frame[i].id);
    }
    ctx.emit({type:'inspection.drawn',entityId:id,entityVersion:1,actorId:user.id,scope:{region},payload:{n,population:frame.length}});
    return {entityId:id,version:1,result:summary(db,id,region)};
  });
  if (operation==='observe') return command(['sampleId','caseId','positive','evidenceId'],authorize,ctx=>{
    const {sample,assignments,pending} = summary(db,requireNonEmptyString(body.sampleId,'sampleId'),region);
    const version = 1+assignments.length-pending;
    if (body.expectedVersion!==version) throw conflictError('expectedVersion','stale inspection sample');
    const item = assignments.find(r=>r.case_id===body.caseId);
    if (!item || item.observed!==null) throw conflictError('caseId','no pending assignment');
    requireBoolean(body.positive,'positive');
    requireNonEmptyString(body.evidenceId,'evidenceId');
    if (!db.prepare("SELECT id FROM evidence WHERE parent_kind='case' AND parent_id=? AND id=?").get(item.case_id,body.evidenceId)) throw validationError('evidenceId','case evidence required');
    db.prepare('UPDATE inspection_assignments SET observed=?,evidence_id=?,actor_id=? WHERE sample_id=? AND case_id=?').run(Number(body.positive),body.evidenceId,user.id,sample.id,item.case_id);
    ctx.emit({type:'inspection.observed',entityId:sample.id,entityVersion:version+1,actorId:user.id,scope:{region},payload:{caseId:item.case_id,evidenceId:body.evidenceId}});
    return {entityId:sample.id,version:version+1,result:summary(db,sample.id,region)};
  });
  throw notFoundError('unknown inspection operation');
}
