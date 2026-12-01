import { hasCapability, requireCapability } from '../auth.js';
import { conflictError, notFoundError, randomId, requireInteger, requireIsoDate, requireIsoInstant, requireKeys, requireNonEmptyString, sha256, stableStringify, validationError } from '../util.js';

export function migrate(db) {
  db.exec(`CREATE TABLE IF NOT EXISTS field_passports (
    facility_id TEXT NOT NULL REFERENCES facilities(id), version INTEGER NOT NULL, effective_at TEXT NOT NULL,
    mode TEXT NOT NULL, ready_by TEXT NOT NULL, owner_id TEXT NOT NULL REFERENCES users(id), source TEXT NOT NULL,
    needs_json TEXT NOT NULL, work_json TEXT NOT NULL, seq INTEGER NOT NULL,
    PRIMARY KEY(facility_id,version), UNIQUE(facility_id,effective_at)) STRICT;
    CREATE TABLE IF NOT EXISTS field_trips(id TEXT PRIMARY KEY,region TEXT NOT NULL,team TEXT NOT NULL,
    manifest TEXT NOT NULL,actor_id TEXT NOT NULL REFERENCES users(id),seq INTEGER NOT NULL) STRICT;
    CREATE TABLE IF NOT EXISTS field_bookings(trip_id TEXT NOT NULL REFERENCES field_trips(id),
    work_id TEXT NOT NULL REFERENCES work(id), resource TEXT NOT NULL,start_at TEXT NOT NULL,end_at TEXT NOT NULL,
    PRIMARY KEY(trip_id,work_id,resource)) STRICT;
    CREATE TABLE IF NOT EXISTS field_certificates (
      region TEXT NOT NULL, resource TEXT NOT NULL, version INTEGER NOT NULL, valid_from TEXT NOT NULL, valid_until TEXT NOT NULL,
      evidence_id TEXT NOT NULL REFERENCES evidence(id), actor_id TEXT NOT NULL REFERENCES users(id), seq INTEGER NOT NULL,
      PRIMARY KEY(region,resource,version)) STRICT;
    CREATE INDEX IF NOT EXISTS field_resource_time ON field_bookings(resource,start_at,end_at);`);
}

function readiness(db,passport,asOf) {
  const works=workView(db,JSON.parse(passport.work_json),passport.facility_id);
  const pendingWork=works.filter(w=>!['closed','verified'].includes(w.state)).map(w=>w.id);
  return {facilityId:passport.facility_id,version:passport.version,mode:passport.mode,ownerId:passport.owner_id,
    readyBy:passport.ready_by,requiredResources:JSON.parse(passport.needs_json),pendingWork,
    readiness:pendingWork.length ? (passport.ready_by<asOf.slice(0,10) ? 'overdue' : 'work_pending') : (works.length ? 'work_verified' : 'no_verification')};
}

function strings(values,key,max=80) {
  if (!Array.isArray(values) || values.length>max) throw validationError(key,'expected bounded list');
  return [...new Set(values.map(v=>requireNonEmptyString(v,key,160)))];
}
function passport(db,facility,at) {
  return db.prepare('SELECT * FROM field_passports WHERE facility_id=? AND effective_at<=? ORDER BY effective_at DESC LIMIT 1').get(facility,at);
}
function workView(db,ids,facility) {
  return ids.map(id=>{
    const w=db.prepare('SELECT id,version,state,due_at FROM work WHERE id=? AND facility_id=?').get(id,facility);
    if (!w) throw notFoundError('work outside facility');
    return w;
  });
}
const passKeys=['facilityId','effectiveAt','mode','readyBy','ownerId','source','requiredResources','workIds'];
function savePassport(db,user,body,ctx) {
  const at=requireIsoInstant(body.effectiveAt,'effectiveAt');
  const ready=requireIsoDate(body.readyBy,'readyBy');
  const mode=body.mode;
  if (!['open','restricted','conserved','reopening'].includes(mode)) throw validationError('mode','invalid operating mode');
  const source=requireNonEmptyString(body.source,'source',1000);
  if (!db.prepare('SELECT id FROM users WHERE id=? AND region=?').get(body.ownerId,user.region)) throw notFoundError('unknown responsible employee');
  const resources=strings(body.requiredResources,'requiredResources');
  const work=strings(body.workIds,'workIds');
  workView(db,work,body.facilityId);
  const current=db.prepare('SELECT version,effective_at FROM field_passports WHERE facility_id=? ORDER BY version DESC LIMIT 1').get(body.facilityId);
  if ((current?.version ?? 0)!==body.expectedVersion || (current && at<=current.effective_at)) throw conflictError('expectedVersion','stale or overlapping operating mode');
  const version=body.expectedVersion+1;
  db.prepare('INSERT INTO field_passports VALUES(?,?,?,?,?,?,?,?,?,?)').run(body.facilityId,version,at,mode,ready,body.ownerId,source,JSON.stringify(resources),JSON.stringify(work),ctx.seq);
  ctx.emit({type:'facility.mode.changed',entityId:body.facilityId,entityVersion:version,actorId:user.id,scope:{region:user.region,facilityId:body.facilityId},payload:{mode,effectiveAt:at}});
  return {entityId:body.facilityId,version,result:{mode,effectiveAt:at,requiredResources:resources,workIds:work}};
}

const certificateKeys=['resource','facilityId','evidenceId','validFrom','validUntil'];
function certify(db,user,body,ctx) {
  const resource=requireNonEmptyString(body.resource,'resource',160);
  const from=requireIsoInstant(body.validFrom,'validFrom'), until=requireIsoInstant(body.validUntil,'validUntil');
  if (until<=from) throw validationError('validUntil','certificate validity must extend beyond its start');
  const scope={region:user.region,facilityId:requireNonEmptyString(body.facilityId,'facilityId')};
  requireCapability(db,user,'evidence.read',scope);
  const evidence=db.prepare(`SELECT e.id,e.digest FROM evidence e JOIN facilities f ON f.id=e.parent_id
    WHERE e.id=? AND e.parent_kind='branch' AND e.parent_id=? AND f.region=? AND e.mime='application/pdf'
    AND e.kind='instrument_calibration' AND e.signer IS NOT NULL AND e.document_ref IS NOT NULL`)
    .get(requireNonEmptyString(body.evidenceId,'evidenceId'),scope.facilityId,user.region);
  if (!evidence) throw validationError('evidenceId','signed instrument calibration document required for this branch');
  const current=db.prepare('SELECT MAX(version) v FROM field_certificates WHERE region=? AND resource=?').get(user.region,resource).v ?? 0;
  if (current!==body.expectedVersion) throw conflictError('expectedVersion','instrument certificate changed');
  const version=current+1;
  db.prepare('INSERT INTO field_certificates VALUES(?,?,?,?,?,?,?,?)').run(user.region,resource,version,from,until,evidence.id,user.id,ctx.seq);
  ctx.emit({type:'instrument.certified',entityId:resource,entityVersion:version,actorId:user.id,scope,payload:{from,until,evidenceId:evidence.id,digest:evidence.digest}});
  return {entityId:resource,version,result:{validFrom:from,validUntil:until,evidenceId:evidence.id}};
}

const routeKeys=['team','skills','resources','stops','travel','startAt','endAt'];
// Dynamic programming over the supplied, fixed appointment windows. Edges need a supplied travel time.
function itinerary(db,user,body) {
  const team=requireNonEmptyString(body.team,'team',120);
  const skills=strings(body.skills,'skills'), resources=strings(body.resources,'resources');
  const start=requireIsoInstant(body.startAt,'startAt'),end=requireIsoInstant(body.endAt,'endAt');
  if (end<=start) throw validationError('endAt','must follow start');
  if (!Array.isArray(body.stops)||body.stops.length>80||!body.stops.length) throw validationError('stops','expected 1 to 80 stops');
  if (!Array.isArray(body.travel)||body.travel.length>6400) throw validationError('travel','expected time matrix');
  const edges=new Map();
  for (const leg of body.travel) {
    requireKeys(leg,['from','to','minutes']);
    const key=JSON.stringify([requireNonEmptyString(leg.from,'from'),requireNonEmptyString(leg.to,'to')]);
    if (edges.has(key)) throw validationError('travel','duplicate link');
    edges.set(key,requireInteger(leg.minutes,'minutes',{min:0,max:1440}));
  }
  const skipped=[], stops=[], seen=new Set();
  for (const input of body.stops) {
    requireKeys(input,['workId','resourceIds','access','accessFrom','accessTo']);
    const id=requireNonEmptyString(input.workId,'workId');
    if (seen.has(id)) throw validationError('workId','duplicate stop');
    seen.add(id);
    const w=db.prepare('SELECT w.*,f.region FROM work w JOIN facilities f ON f.id=w.facility_id WHERE w.id=? AND f.region=?').get(id,user.region);
    if (!w) throw notFoundError('unknown work');
    requireCapability(db,user,'work.schedule',{region:user.region,facilityId:w.facility_id});
    const from=requireIsoInstant(input.accessFrom,'accessFrom'),to=requireIsoInstant(input.accessTo,'accessTo');
    if (from>=to || typeof input.access!=='boolean') throw validationError('access','invalid access window');
    const scheduled=requireIsoInstant(w.scheduled_at,'scheduled_at');
    const finish=new Date(Date.parse(scheduled)+w.minutes*60000).toISOString();
    const needed=strings(input.resourceIds,'resourceIds',20);
    const mode=passport(db,w.facility_id,scheduled);
    const certificates=needed.map(resource=>db.prepare(`SELECT resource,version,valid_from AS validFrom,valid_until AS validUntil,
      evidence_id AS evidenceId FROM field_certificates WHERE region=? AND resource=? ORDER BY version DESC LIMIT 1`).get(user.region,resource)).filter(Boolean);
    const occupied=['team:'+team,...needed.map(r=>'equipment:'+r)].some(r=>db.prepare('SELECT 1 FROM field_bookings WHERE resource=? AND start_at<? AND end_at>?').get(r,finish,scheduled));
    const booked=db.prepare('SELECT 1 FROM field_bookings WHERE work_id=? AND start_at=?').get(id,scheduled);
    const reason= !['planned','acknowledged'].includes(w.state) || booked ? 'work_unavailable' :
      !input.access || scheduled<from || finish>to ? 'access_unavailable' :
      scheduled<start || finish>end || finish>w.due_at ? 'outside_shift_or_deadline' :
      w.team_id!==team || !skills.includes(w.skill) ? 'team_or_skill' :
      certificates.some(c=>c.validFrom>scheduled || c.validUntil<finish) ? 'calibration_expired' :
      occupied || needed.some(r=>!resources.includes(r)) ? 'resource_unavailable' : null;
    if (reason) skipped.push({workId:id,reason});
    else stops.push({workId:id,facilityId:w.facility_id,version:w.version,passportVersion:mode?.version ?? 0,scheduled,finish,needed,certificates,mandatory:Boolean(w.mandatory_reason)});
  }
  stops.sort((a,b)=>a.scheduled.localeCompare(b.scheduled)||a.workId.localeCompare(b.workId));
  const incumbent=db.prepare(`SELECT scheduled_at,minutes,id FROM work WHERE team_id=? AND state IN ('planned','acknowledged','scheduled')
    AND scheduled_at<?`).all(team,end).map(w=>({start:Date.parse(w.scheduled_at),end:Date.parse(w.scheduled_at)+w.minutes*60000}));
  const reservedTravel=db.prepare('SELECT start_at,end_at FROM field_bookings WHERE resource=? AND start_at<? AND end_at>?')
    .all('travel-team:'+team,end,start).map(r=>({start:Date.parse(r.start_at),end:Date.parse(r.end_at)}));
  const blocked=incumbent.concat(reservedTravel);
  const paths=[];
  const best={score:0,ids:[]};
  for (let i=0;i<stops.length;i++) {
    const cur=stops[i];
    let prev={score:0,ids:[]};
    for (let j=0;j<i;j++) {
      const last=stops[j], minutes=last.facilityId===cur.facilityId ? 0 : edges.get(JSON.stringify([last.facilityId,cur.facilityId]));
      if (minutes===undefined) continue;
      const arrive=Date.parse(cur.scheduled),depart=arrive-minutes*60000;
      const overlapsTravel=minutes>0 && blocked.some(slot=>slot.start<arrive && slot.end>depart);
      if (!overlapsTravel && Date.parse(last.finish)<=depart && paths[j].score>prev.score) prev=paths[j];
    }
    const route={score:prev.score+(cur.mandatory ? stops.length+1 : 1),ids:[...prev.ids,i]};
    paths.push(route);
    if (route.score>best.score) Object.assign(best,route);
  }
  const selected=best.ids.map(i=>stops[i]);
  stops.forEach((s,i)=>{if (!best.ids.includes(i)) skipped.push({workId:s.workId,reason:'time_or_travel_conflict'});});
  const legs=selected.slice(1).flatMap((stop,index)=>{
    const prior=selected[index];
    if (prior.facilityId===stop.facilityId) return [];
    const minutes=edges.get(JSON.stringify([prior.facilityId,stop.facilityId]));
    return [{from:prior.facilityId,to:stop.facilityId,workId:stop.workId,endAt:stop.scheduled,startAt:new Date(Date.parse(stop.scheduled)-minutes*60000).toISOString(),minutes}];
  });
  const plan={team,selected,skipped,legs,travel:body.travel,startAt:start,endAt:end};
  return {...plan,digest:sha256(stableStringify(plan))};
}

export async function run({db,user,operation,body,command}) {
  const regional=actor=>requireCapability(db,actor,'work.schedule',{region:actor.region});
  if (operation==='campaign') {
    requireKeys(body,['asOf','region','limit','after']);
    const asOf=requireIsoInstant(body.asOf,'asOf'), region=requireNonEmptyString(body.region,'region',80);
    const limit=requireInteger(body.limit ?? 100,'limit',{min:1,max:500});
    const after=body.after===undefined ? '' : requireNonEmptyString(body.after,'after',160);
    requireCapability(db,user,'work.schedule',{region});
    const rows=db.prepare(`SELECT p.* FROM field_passports p JOIN facilities f ON f.id=p.facility_id
      WHERE f.region=? AND p.facility_id>? AND p.effective_at<=? AND NOT EXISTS(
        SELECT 1 FROM field_passports newer WHERE newer.facility_id=p.facility_id AND newer.version>p.version AND newer.effective_at<=?)
      ORDER BY p.facility_id`).iterate(region,after,asOf,asOf);
    const items=[];
    for (const row of rows) {
      if (!hasCapability(db,user.id,'branch.read',{region,facilityId:row.facility_id})) continue;
      if (items.length===limit) return {items,nextAfter:items.at(-1).facilityId,asOf};
      items.push(readiness(db,row,asOf));
    }
    return {items,nextAfter:null,asOf};
  }
  if (['passport','mode'].includes(operation)) {
    const facility=requireNonEmptyString(body.facilityId,'facilityId');
    const authorize=actor=>{
      if (!db.prepare('SELECT id FROM facilities WHERE region=? AND id=?').get(actor.region,facility)) throw notFoundError('unknown facility');
      requireCapability(db,actor,operation==='mode'?'branch.edit':'branch.read',{region:actor.region,facilityId:facility});
    };
    authorize(user);
    if (operation==='mode') return command(passKeys,authorize,ctx=>savePassport(db,user,body,ctx));
    requireKeys(body,['facilityId','asOf']);
    const row=passport(db,facility,requireIsoInstant(body.asOf,'asOf'));
    return row ? {...row,...readiness(db,row,body.asOf),requiredResources:JSON.parse(row.needs_json),work:workView(db,JSON.parse(row.work_json),facility)} : null;
  }
  regional(user);
  if (operation==='certify') return command(certificateKeys,regional,ctx=>certify(db,user,body,ctx));
  if (operation==='preview') { requireKeys(body,routeKeys); return itinerary(db,user,body); }
  if (operation==='book') return command([...routeKeys,'digest'],regional,ctx=>{
    const plan=itinerary(db,user,body);
    if (!plan.selected.length || plan.digest!==body.digest || body.expectedVersion!==0) throw conflictError('digest','refresh trip preview');
    const id=randomId('trip');
    db.prepare('INSERT INTO field_trips VALUES(?,?,?,?,?,?)').run(id,user.region,plan.team,JSON.stringify(plan),user.id,ctx.seq);
    const save=db.prepare('INSERT INTO field_bookings VALUES(?,?,?,?,?)');
    for (const stop of plan.selected) {
      for (const resource of ['team:'+plan.team,...stop.needed.map(r=>'equipment:'+r)]) save.run(id,stop.workId,resource,stop.scheduled,stop.finish);
    }
    for (const leg of plan.legs) if (leg.minutes) save.run(id,leg.workId,'travel-team:'+plan.team,leg.startAt,leg.endAt);
    ctx.emit({type:'trip.booked',entityId:id,entityVersion:1,actorId:user.id,scope:{region:user.region},payload:{workIds:plan.selected.map(s=>s.workId)}});
    return {entityId:id,version:1,result:plan};
  });
  if (operation==='release') return command(['id','reason'],regional,ctx=>{
    const id=requireNonEmptyString(body.id,'id'),reason=requireNonEmptyString(body.reason,'reason',500);
    if (!db.prepare('SELECT 1 FROM field_trips WHERE id=? AND region=?').get(id,user.region)) throw notFoundError('unknown trip');
    if (body.expectedVersion!==1 || !db.prepare('SELECT 1 FROM field_bookings WHERE trip_id=?').get(id)) throw conflictError('expectedVersion','trip already released');
    db.prepare('DELETE FROM field_bookings WHERE trip_id=?').run(id);
    ctx.emit({type:'trip.released',entityId:id,entityVersion:2,actorId:user.id,scope:{region:user.region},payload:{reason}});
    return {entityId:id,version:2,result:{released:true}};
  });
  if (operation==='trip') {
    requireKeys(body,['id']);
    const trip=db.prepare('SELECT * FROM field_trips WHERE id=? AND region=?').get(requireNonEmptyString(body.id,'id'),user.region);
    if (!trip) throw notFoundError('unknown trip');
    const manifest=JSON.parse(trip.manifest);
    return {id:trip.id,booked:Boolean(db.prepare('SELECT 1 FROM field_bookings WHERE trip_id=?').get(trip.id)),...manifest,selected:manifest.selected.map(s=>({...s,current:workView(db,[s.workId],s.facilityId)[0],
      modeChanged:(passport(db,s.facilityId,s.scheduled)?.version ?? 0)!==s.passportVersion}))};
  }
  throw notFoundError('unknown field operation');
}
