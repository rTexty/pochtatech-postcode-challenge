import { requireCapability } from '../auth.js';
import { allocateAmount, allocateInvoiceAmounts, replayInvoice } from '../domain.js';
import { conflictError, forbiddenError, notFoundError, randomId, requireKeys, requireNonEmptyString, sha256, stableStringify, validationError } from '../util.js';

export function migrate(db) {
  db.exec(`CREATE TABLE IF NOT EXISTS sublease_statements (
    id TEXT PRIMARY KEY, invoice_id TEXT NOT NULL REFERENCES invoices(id), payer TEXT NOT NULL,
    document_id TEXT NOT NULL REFERENCES evidence(id), snapshot TEXT NOT NULL, version INTEGER NOT NULL,
    state TEXT NOT NULL, maker TEXT NOT NULL REFERENCES users(id), checker TEXT REFERENCES users(id),
    poster TEXT REFERENCES users(id), UNIQUE(invoice_id,payer)) STRICT`);
}
function invoiceScope(db,invoiceId,payer) {
  if (!['post','landlord'].includes(payer)) throw validationError('payer','unsupported supplier invoice payer');
  const row=db.prepare(`SELECT i.*,a.resource,a.facility_id,f.region FROM invoices i JOIN accounts a ON a.id=i.account_id
    JOIN facilities f ON f.id=a.facility_id WHERE i.id=?`).get(requireNonEmptyString(invoiceId,'invoiceId'));
  if (!row) throw notFoundError('unknown invoice');
  return {region:row.region,facilityId:row.facility_id,resource:row.resource,accountId:row.account_id,payer};
}
function calculate(db,body,scope) {
  const doc=db.prepare("SELECT digest,signer,document_ref FROM evidence WHERE id=? AND parent_kind='account' AND parent_id=? AND kind='sublease' AND mime='application/pdf'").get(requireNonEmptyString(body.documentId,'documentId'),scope.accountId);
  if (!doc?.signer || !doc.document_ref) throw validationError('documentId','signed sublease document required on invoice account');
  if (!body.shares || typeof body.shares!=='object' || Array.isArray(body.shares)) throw validationError('shares','expected named decimal fractions');
  const pairs=Object.entries(body.shares);
  if (pairs.length<2 || pairs.length>32 || !Object.hasOwn(body.shares,'retained') ||
    pairs.some(([key,v])=>! /^(retained|tenant_[a-z0-9]{1,40})$/.test(key) || typeof v!=='string' || !/^([01]|0\.\d{1,9}|1\.0{1,9})$/.test(v))) throw validationError('shares','supply retained and named tenant shares totaling one');
  const replay=replayInvoice(db,body.invoiceId);
  const allocation=allocateInvoiceAmounts(db,body.invoiceId,replay);
  const baseK=allocation.billed[body.payer];
  if (!Number.isSafeInteger(baseK)) throw validationError('payer','no published allocation for invoice period');
  return {invoiceId:body.invoiceId,payer:body.payer,baseK,amountsK:allocateAmount(baseK,body.shares),shares:body.shares,
    rightsId:allocation.rights.id,rightsVersion:allocation.rights.version,documentId:body.documentId,documentDigest:doc.digest,
    contract:doc.document_ref,basis:'billed_share',classification:'contractual_cost_allocation'};
}
export async function run({db,user,operation,body,command}) {
  const fresh=['preview','draft'].includes(operation);
  if (!fresh && !['amend','return','approve','record','statement'].includes(operation)) throw notFoundError('unknown allocation operation');
  const keys=['invoiceId','payer','documentId','shares'];
  const row=fresh?null:db.prepare('SELECT * FROM sublease_statements WHERE id=?').get(requireNonEmptyString(body.id,'id'));
  if (!fresh && !row) throw notFoundError('unknown statement');
  const scope=invoiceScope(db,row?.invoice_id ?? body.invoiceId,row?.payer ?? body.payer);
  const capability={draft:'finance.propose',amend:'finance.propose',return:'finance.approve',approve:'finance.approve',record:'finance.post'}[operation];
  const authorize=actor=>{
    requireCapability(db,actor,'accounts.read',scope);
    requireCapability(db,actor,'evidence.read',scope);
    if (capability) requireCapability(db,actor,capability,scope);
  };
  authorize(user);
  if (operation==='preview') {requireKeys(body,keys);return calculate(db,body,scope);}
  if (operation==='statement') {requireKeys(body,['id']);return {...row,snapshot:JSON.parse(row.snapshot)};}
  return command(fresh?keys:operation==='amend'?['id','documentId','shares','reason']:operation==='return'?['id','reason']:['id'],authorize,ctx=>{
    let id=row?.id, result;
    if (fresh) {
      if (body.expectedVersion!==0) throw conflictError('expectedVersion','new statement requires zero');
      if (db.prepare('SELECT 1 FROM sublease_statements WHERE invoice_id=? AND payer=?').get(body.invoiceId,body.payer)) throw conflictError('invoiceId','payer has a statement');
      result=calculate(db,body,scope);
      id=randomId('substatement');
      db.prepare("INSERT INTO sublease_statements VALUES(?,?,?,?,?,1,'draft',?,NULL,NULL)").run(id,body.invoiceId,body.payer,body.documentId,JSON.stringify(result),user.id);
    } else {
      const live=db.prepare('SELECT * FROM sublease_statements WHERE id=?').get(id);
      if (operation==='amend' || operation==='return') {
        if (live.version!==body.expectedVersion || live.state!==(operation==='amend'?'draft':'approved')) throw conflictError('state','stale draft or approval');
        const reason=requireNonEmptyString(body.reason,'reason',500);
        if (operation==='amend' && live.maker!==user.id || operation==='return' && live.checker!==user.id) throw forbiddenError('original maker or checker required');
        const previous=JSON.parse(live.snapshot);
        const updated=operation==='amend' ? calculate(db,{...body,invoiceId:live.invoice_id,payer:live.payer},scope) : previous;
        db.prepare("UPDATE sublease_statements SET document_id=?,snapshot=?,version=version+1,checker=NULL,state='draft' WHERE id=?").run(updated.documentId,JSON.stringify(updated),id);
        ctx.emit({type:'suballocation.'+operation,entityId:id,entityVersion:live.version+1,actorId:user.id,scope,payload:{previous,reason}});
        return {entityId:id,version:live.version+1,result:updated};
      }
      const reviewing=operation==='approve';
      if (live.version!==body.expectedVersion || live.state!==(reviewing?'draft':'approved')) throw conflictError('state','stale or ineligible statement');
      if (user.id===live.maker || user.id===live.checker) throw forbiddenError('independent employee required');
      const pinned=JSON.parse(live.snapshot);
      const replay=calculate(db,pinned,scope);
      if (stableStringify(replay)!==stableStringify(pinned)) throw conflictError('snapshot','allocation inputs changed');
      const state=reviewing?'approved':'recorded';
      db.prepare(`UPDATE sublease_statements SET state=?,version=version+1,${reviewing?'checker':'poster'}=? WHERE id=?`).run(state,user.id,id);
      result={state,statementDigest:sha256(live.snapshot)};
    }
    const version=body.expectedVersion+1;
    ctx.emit({type:'suballocation.'+operation,entityId:id,entityVersion:version,actorId:user.id,scope,payload:{invoiceId:row?.invoice_id ?? body.invoiceId}});
    return {entityId:id,version,result};
  });
}
