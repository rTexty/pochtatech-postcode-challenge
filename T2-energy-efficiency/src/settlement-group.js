import {getMeta,setMeta} from './db.js';
import {requireCapability} from './auth.js';
import {allocateInvoiceAmounts,replayInvoice} from './domain.js';
import {exactMoneySum,notFoundError} from './util.js';

const riderExamples = [
  { id: 'C01-collectible', apparentK: 10000, collectible: true },
  { id: 'C01-excluded', apparentK: 10000, collectible: false },
];

function riderComparisonFor(group) {
  if (group !== 'F2-SHARED') return null;
  const collectible = riderExamples.filter((example) => example.collectible);
  const grossK = exactMoneySum(collectible.map((example) => example.apparentK));
  return { reviewedCount: riderExamples.length, collectibleCount: collectible.length, grossK,
    averagePerReviewedK: grossK / riderExamples.length, averagePerCollectibleK: grossK / collectible.length,
    sourceId: 'T2-C01', basis: 'synthetic_rider_comparison' };
}

export const packetColumns=['kind','id','accountId','payer','billedShareK','replayedShareK','claimK','settledK','costK','netK','evidence'].map(key=>({label:key,value:key}));

export function initializeSettlementGroup(db){
 if(getMeta(db,'packet-2026-11-27',null)==='1')return;
 db.exec('SAVEPOINT initialize_packet');
 try {
 db.exec('CREATE TABLE IF NOT EXISTS settlement_group_members (group_id TEXT NOT NULL, invoice_id TEXT NOT NULL REFERENCES invoices(id), PRIMARY KEY(group_id,invoice_id))');
 if(getMeta(db,'runtimeMode')==='operational'){
  setMeta(db,'packet-2026-11-27','1');db.exec('RELEASE initialize_packet');return;
 }
 // This dated packet and its access grants belong to the domestic F2 demonstration.
 const enroll=db.prepare('INSERT OR IGNORE INTO settlement_group_members(group_id,invoice_id) SELECT ?,id FROM invoices WHERE id=?');
 for(const n of [1,2,3,4])enroll.run('F2-SHARED','inv-P'+n+'-202611');
 const scope=JSON.stringify({region:'north',accounts:['P1','P2','P3','P4']});
 const allow=db.prepare("INSERT OR IGNORE INTO grants(id,user_id,capability,scope_json,valid_from,valid_to,revoked_at,revoked_reason,created_by,created_at,seq) SELECT ?,id,?,?,'2026-01-01T00:00:00Z',NULL,NULL,NULL,'seed','2026-01-01T00:00:00Z',2 FROM users WHERE id=?");
 for(const user of ['u-maker-n','u-checker-n','u-poster-n','u-poster2-n']){
  allow.run('packet-read-'+user,'finance.packet.read',scope,user);
 }
 for(const user of ['u-poster-n','u-poster2-n'])allow.run('packet-export-'+user,'finance.packet.export',scope,user);
 setMeta(db,'packet-2026-11-27','1');db.exec('RELEASE initialize_packet');
 }catch(error){db.exec('ROLLBACK TO initialize_packet');db.exec('RELEASE initialize_packet');throw error;}
}

export function authorizePacket(db,user,group,exporting=false){
 const invoices=db.prepare('SELECT i.*,a.facility_id,a.resource,f.region FROM settlement_group_members g JOIN invoices i ON i.id=g.invoice_id JOIN accounts a ON a.id=i.account_id JOIN facilities f ON f.id=a.facility_id WHERE g.group_id=? ORDER BY i.account_id,i.id').all(group);
 if(!invoices.length)throw notFoundError('unknown settlement group');
 for(const invoice of invoices)for(const payer of ['post','landlord']){
  const scope={region:invoice.region,facilityId:invoice.facility_id,resource:invoice.resource,accountId:invoice.account_id,payer};
  requireCapability(db,user,'accounts.read',scope);
  requireCapability(db,user,'finance.packet.read',scope);
  if(exporting)requireCapability(db,user,'finance.packet.export',scope);
 }
 return invoices;
}

export function settlementPacket(db,user,group,exporting=false){
 const invoices=authorizePacket(db,user,group,exporting);
 const rows=[];
 for(const inv of invoices){
  const replay=replayInvoice(db,inv.id);
  const rights=allocateInvoiceAmounts(db,inv.id,replay);
  const entries=db.prepare('SELECT e.payer,e.amount_k,e.evidence_id FROM entries e JOIN invoice_lines l ON l.id=e.invoice_line_id WHERE l.invoice_id=? ORDER BY e.id').all(inv.id);
  for(const payer of ['post','landlord']){
   const payerEntries=entries.filter(e=>e.payer===payer);
   const settledK=exactMoneySum(payerEntries.map((e) => e.amount_k));
   const billedShareK=rights.rights?(rights.billed[payer]??0):null;
   const replayedShareK=rights.rights&&replay.reproductionState==='replayed'?(rights.replayed[payer]??0):null;
   // Invoice groups are disjoint in this fixture. Attach account-period costs exactly once.
   const first=invoices.find(x=>x.account_id===inv.account_id&&x.period_from===inv.period_from&&x.period_to===inv.period_to);
   const costs=first.id===inv.id?db.prepare('SELECT amount_k,evidence_id FROM costs WHERE account_id=? AND period_from=? AND period_to=? AND payer=? AND group_key IS NULL ORDER BY id').all(inv.account_id,inv.period_from,inv.period_to,payer):[];
   const costK=exactMoneySum(costs.map((c) => c.amount_k));
   rows.push({kind:'account',id:inv.id+':'+payer,accountId:inv.account_id,payer,billedShareK,replayedShareK,claimK:replayedShareK===null?null:exactMoneySum([billedShareK,-replayedShareK]),settledK,costK,netK:exactMoneySum([settledK,-costK]),evidence:[inv.id,rights.rights?.id,...payerEntries.map(e=>e.evidence_id),...costs.map(c=>c.evidence_id)].filter(Boolean).join('|')});
  }
 }
 const groupCosts=db.prepare('SELECT * FROM costs WHERE group_key=? ORDER BY id').all(group);
 for(const cost of groupCosts)rows.push({kind:'shared_cost',id:cost.id,accountId:'',payer:cost.payer,billedShareK:null,replayedShareK:null,claimK:null,settledK:0,costK:cost.amount_k,netK:-cost.amount_k,evidence:cost.evidence_id});
 const sum=k=>exactMoneySum(rows.map((row) => row[k] ?? 0));
 return {group,rows,riderComparison:riderComparisonFor(group),totals:{accountCount:new Set(invoices.map(i=>i.account_id)).size,sharedCostK:exactMoneySum(groupCosts.map((c) => c.amount_k)),settledK:sum('settledK'),costK:sum('costK'),netK:sum('netK')},unit:'kopeck',provenance:'synthetic signed examples'};
}
