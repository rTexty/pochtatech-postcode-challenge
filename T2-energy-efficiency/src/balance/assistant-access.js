import { activeGrants } from '../auth.js';
import { forbiddenError, notFoundError, sha256, stableStringify } from '../util.js';

const pending = new WeakMap();
export function migrateAssistantAccess(db) {
  db.exec('CREATE TABLE IF NOT EXISTS assistant_access(entity_id TEXT PRIMARY KEY,actor_id TEXT NOT NULL,grants_digest TEXT NOT NULL) STRICT');
}

function grantDigest(db,id) {
  const grants = activeGrants(db,id).map(row=>stableStringify([row.capability,row.scope])).sort();
  return sha256(stableStringify(grants));
}

// Conversations and inference outputs can combine facts from many independently scoped tools.
export async function scopedAssistant(service, request) {
  const {db,user,operation,body,command,refresh} = request;
  if (operation==='tools' || operation==='status') return service.run(request);
  const before = grantDigest(db,user.id);
  const visible = id => Boolean(db.prepare('SELECT 1 FROM assistant_access WHERE entity_id=? AND actor_id=? AND grants_digest=?').get(id,user.id,before));
  const requireVisible = id => {
    if (!visible(id)) throw notFoundError('unknown or out-of-scope assistant record');
  };
  if (body.conversationId) requireVisible(body.conversationId);
  if (body.runId) requireVisible(body.runId);
  if (body.extractionId) requireVisible(body.extractionId);
  const checkAccess = live => {
    if (live.id!==user.id || grantDigest(db,live.id)!==before) throw forbiddenError('access changed during inference');
  };
  if (operation==='runs' || operation==='extractions') {
    const result=await service.run(request);
    if (!result.items) return result;
    const items=result.items.filter(row=>visible(row.id));
    return {...result,items,total:items.length};
  }
  const compute=operation==='extract' || operation==='chat';
  if (compute && typeof body.operationId==='string') {
    const prior = db.prepare('SELECT entity_id,actor_id FROM operations WHERE operation_id=?').get(body.operationId);
    if (prior) {
      if (prior.actor_id!==user.id) throw forbiddenError('operation belongs to another actor');
      requireVisible(prior.entity_id);
      return command(Object.keys(body).filter(k=>!['expectedVersion','operationId'].includes(k)),checkAccess,()=>{throw Error('inference replay lost its receipt');});
    }
  }
  const active=pending.get(db) ?? 0;
  if (compute && active>=2) throw Object.assign(Error('inference capacity is occupied'),{code:'inference_busy',status:429});
  if (compute) pending.set(db,active+1);
  try {
    return await service.run({...request,refresh:()=>{const live=refresh();checkAccess(live);return live;},
      command:(keys,authorize,write)=>command(keys,live=>{checkAccess(live);authorize(live);},ctx=>{
        const receipt=write(ctx);
        const ids=[receipt.entityId,receipt.result?.conversationId,...(receipt.result?.drafts ?? []).map(d=>d.extractionId)].filter(Boolean);
        const insert=db.prepare('INSERT OR IGNORE INTO assistant_access VALUES(?,?,?)');
        for (const id of ids) insert.run(id,user.id,before);
        return receipt;
      })});
  } finally {
    if (compute) pending.set(db,pending.get(db)-1);
  }
}
