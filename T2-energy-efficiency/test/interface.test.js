import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';
import { branchPayload, evidencePayload, createMutation, scopedGrant, riderRows, typedValues } from '../public/interface-data.js';
import { branchCard } from '../public/facilities.js';
import { meterPanel } from '../public/operations.js';
import { startTestApp, login, rawRequest, dataOf, mutate } from './helpers.js';

test('ambiguous responses retry the exact operation, while definitive refusals release it', async () => {
  const calls = [];
  const send = createMutation(async (path, { body }) => {
    calls.push(body);
    if (calls.length === 1) throw new TypeError('network');
    if (calls.length === 3) throw Object.assign(new Error('invalid'), { status: 422 });
    return { result: true };
  }, () => String(calls.length));
  await assert.rejects(send('/work', { x: 1 }, 2));
  await send('/work', { x: 1 }, 3);
  assert.deepEqual(calls[0], calls[1]);
  await assert.rejects(send('/work', { x: 2 }, 2));
  await send('/work', { x: 2 }, 2);
  assert.notEqual(calls[2].operationId, calls[3].operationId);
  assert.equal(scopedGrant({capabilities:[{capability:'accounts.read',scope:{accounts:['P1'],payer:'post'}}]}, 'accounts.read', {accountId:'P1',payer:'landlord'}), false);
  assert.deepEqual(typedValues([{id:'n',scalar:'number'},{id:'b',scalar:'boolean'}],{'custom-n':'0','custom-b':'false'}), {n:0,b:false});
});

test('facility adapter pins a typed draft, actual photograph and scoped publication', async t => {
  const { port } = await startTestApp(t);
  const [manager, regional, south, it] = await Promise.all(['manager-n','regional-n','employee-s','it-n'].map(id => login(port,id)));
  const draft = dataOf(await mutate(port,it,'/config',{kind:'branch',key:'parcel-point',label:'Пункт выдачи',effectiveFrom:'2026-12-01',effectiveTo:null,definition:{target:'branch',type:'object',fields:[]},reason:'Проверка интерфейса'}));
  const path = '/config/'+draft.entityId+'/action';
  const preview = dataOf(await mutate(port,it,path,{action:'preview',previewHash:null,reason:null},draft.version));
  const version = dataOf(await mutate(port,it,path,{action:'publish',previewHash:preview.result.previewHash,reason:null},draft.version));
  const values = {region:'north',name:'Пункт выдачи',address:'ул. Лесная, 9',climateBand:'Dfb',areaM2:'100',floors:'1',
    typeVersionId:version.entityId,effectiveFrom:'2026-12-05',effectiveTo:'',timeZone:'Europe/Moscow',responsibleIds:'u-employee-n',reason:'Новый объект',
    'mon-from':'09:00','mon-to':'18:00'};
  const created = dataOf(await mutate(port,manager,'/branches',branchPayload(values)));
  const id = created.entityId;
  const bytes = await readFile(new URL('../public/assets/branch.jpg', import.meta.url));
  const payload = await evidencePayload(new File([bytes],'photo.jpg',{type:'image/jpeg'}),{parentKind:'branch',parentId:id,kind:'branch_photo',date:'2026-12-05'});
  const photo = dataOf(await mutate(port,manager,'/evidence',payload));
  const edit = dataOf(await mutate(port,manager,`/branches/${id}/version`,{...branchPayload(values,photo.entityId),draftId:created.result.draftId},created.version));
  await mutate(port,regional,`/branches/${id}/publish`,{draftId:edit.result.draftId},edit.version).then(dataOf);
  const card = dataOf(await rawRequest(port,'GET',`/branches/${id}`,manager));
  assert.equal(card.current.photo_id,photo.entityId);
  assert.equal(card.current.approver_id,'u-regional-n');
  assert.equal(card.versions.length,2);
  assert.ok(dataOf(await rawRequest(port,'GET','/branches?region=north&type=parcel-point',manager)).items.some(row=>row.id===id));
  assert.equal((await rawRequest(port,'GET',`/evidence/${photo.entityId}/download`,south)).status,404);
});

test('rider displays server denominators independently of the nine settlement rows', async t => {
  const { port } = await startTestApp(t);
  const regional = await login(port,'poster-n'), employee = await login(port,'employee-n');
  const packet = dataOf(await rawRequest(port,'GET','/settlement-groups/F2-SHARED',regional));
  const rider = riderRows(packet);
  assert.deepEqual([rider.reviewedCount,rider.collectibleCount,rider.grossK,rider.averagePerReviewedK,rider.averagePerCollectibleK,rider.cases.length], [2,1,10000,5000,10000,2]);
  assert.equal(packet.rows.length,9);
  assert.ok((await rawRequest(port,'GET','/settlement-groups/F2-SHARED',employee)).status>=400);
});

test('meter installation and two witnessed segments keep history, and work photo is independently reviewed', async t => {
  const {port} = await startTestApp(t);
  const [ops,employee,manager] = await Promise.all(['ops-n','employee-n','manager-n'].map(id=>login(port,id)));
  const {entityId:meterId} = dataOf(await mutate(port,ops,'/meters',{
    facilityId:'N-03',accountId:null,resource:'gas',register:'main',unit:'m3',boundary:'branch',verificationDue:'2027-01-01'
  }));
  const path = '/meters/'+meterId;
  const from = '2026-12-07T09:00:00.000Z';
  const first = dataOf(await mutate(port,ops,path+'/segments',{from:'2026-12-01T00:00:00.000Z',to:null,factor:'1',rolloverModulus:null},1));
  const witness = async (kind,value) => {
    const file = new File(['%PDF-1.4\nSigned synthetic test declaration'],'act.pdf',{type:'application/pdf'});
    const payload = await evidencePayload(file,{parentKind:'meter',parentId:meterId,kind,date:from.slice(0,10),signer:'Тестовый поверитель',documentRef:kind,
      claims:[{kind,meterId,register:'main',unit:'m3',observedAt:from,value}]});
    return dataOf(await mutate(port,ops,'/evidence',payload)).entityId;
  };
  const closingEvidenceId = await witness('meter_closing','10'), openingEvidenceId = await witness('meter_opening','0');
  const replacement = dataOf(await mutate(port,ops,path+'/segments',{from,to:null,factor:'2',rolloverModulus:null,closingEvidenceId,openingEvidenceId},first.version));
  assert.equal(replacement.version,3);
  assert.equal(dataOf(await rawRequest(port,'GET','/evidence/'+closingEvidenceId,ops)).reviewedBy,'u-ops-n');
  const work = '/work/work-cleaning-1';
  const bytes = await readFile(new URL('../public/assets/branch.jpg', import.meta.url));
  const photo = await evidencePayload(new File([bytes],'completed.jpg',{type:'image/jpeg'}),{
    parentKind:'work',parentId:'work-cleaning-1',kind:'completion_photo',date:'2026-12-05'
  });
  const evidence = dataOf(await mutate(port,employee,'/evidence',photo));
  const acknowledged = dataOf(await mutate(port,employee,work+'/action',{action:'acknowledge',reason:'Получено',evidenceIds:[]},1));
  const completed = dataOf(await mutate(port,employee,work+'/action',{action:'complete',reason:'Выполнено',evidenceIds:[evidence.entityId]},acknowledged.version));
  assert.equal((await mutate(port,employee,work+'/action',{action:'review',reason:'Проверено',evidenceIds:[]},completed.version)).status,403);
  dataOf(await mutate(port,manager,work+'/action',{action:'review',reason:'Проверено',evidenceIds:[]},completed.version));
  const card = dataOf(await rawRequest(port,'GET',work,manager));
  assert.equal(card.state,'reviewed');
  assert.deepEqual(card.journal.map(r=>r.actor_id),['u-employee-n','u-employee-n','u-manager-n']);
  assert.deepEqual(card.journal[1].evidenceIds,[evidence.entityId]);
});

test('typed equipment values are validated and remain filterable after type retirement', async t => {
  const {port}=await startTestApp(t);
  const it=await login(port,'it-n');
  const fields=[{id:'note',key:'note',label:'Доступ',scalar:'text'},{id:'capacity',key:'capacity',label:'Лимит',scalar:'number'},
    {id:'review',key:'review',label:'Ревизия',scalar:'date'},{id:'landlord',key:'landlord',label:'Доступ арендодателя',scalar:'boolean'}];
  const draft=dataOf(await mutate(port,it,'/config',{kind:'equipment',key:'typed-submeter',label:'Субучётчик с полями',
    effectiveFrom:'2026-12-05',effectiveTo:null,definition:{target:'equipment',type:'object',fields},reason:'Типизированная карточка'}));
  const action='/config/'+draft.entityId+'/action';
  const preview=dataOf(await mutate(port,it,action,{action:'preview'},draft.version));
  const published=dataOf(await mutate(port,it,action,{action:'publish',previewHash:preview.result.previewHash},draft.version));
  const path='/equipment';
  const valid=typedValues(fields,{'custom-note':'Ключ у смены','custom-capacity':'0','custom-review':'2027-02-01','custom-landlord':'false'});
  const body={facilityId:'N-03',typeVersionId:published.entityId,customValues:valid};
  assert.equal((await mutate(port,it,path,{...body,customValues:{...valid,review:'2027-02-30',landlord:'false'}})).status,422);
  const item=dataOf(await mutate(port,it,path,body));
  dataOf(await mutate(port,it,'/config/'+published.entityId+'/action',{action:'retire',reason:'Новая редакция'},published.version));
  const list=dataOf(await rawRequest(port,'GET',path+'?field=landlord:eq:false',it));
  assert.deepEqual(list.items.find(row=>row.id===item.entityId)?.customValues,valid);
});

test('facility view renders scoped editing controls and keeps the navigation filter', async t => {
  const {port}=await startTestApp(t);
  const [manager,employee]=await Promise.all(['manager-n','employee-n'].map(id=>login(port,id)));
  const previous=globalThis.document, previousCss=globalThis.CSS;
  globalThis.document={querySelector:()=>null};
  globalThis.CSS={escape:String};
  t.after(()=>{globalThis.document=previous;globalThis.CSS=previousCss;});
  const render=async actor=>{
    let page='';
    const ui={
      api:async path=>dataOf(await rawRequest(port,'GET',path,actor)), params:new URLSearchParams({return:'region=north&type=parcel-point'}),
      esc:String, field:()=>'', table:()=>'', dt:String, context:()=>'', statusBadge:String, bindForm:()=>{},
      has:(cap,scope)=>scopedGrant(actor.session,cap,scope),
      setPage:async html=>{page=html;}
    };
    await branchCard(ui,'N-03',meterPanel);
    return page;
  };
  const managerPage=await render(manager), employeePage=await render(employee);
  assert.match(managerPage,/name="photo"/);
  assert.match(managerPage,/\/branches\?region=north&type=parcel-point/);
  assert.match(managerPage,/\/api\/evidence\/ev-branch-photo-n03\/download/);
  assert.doesNotMatch(employeePage,/name="photo"|id="visitorForm"|id="meterInstall"/);
  assert.match(employeePage,/Счётчики и применимость ресурсов/);
});

test('reconstructed product shell is deliberately mounted at /re without replacing the legacy fallback', async (t) => {
  const { port } = await startTestApp(t);
  const response = await fetch(`http://127.0.0.1:${port}/re/`);
  assert.equal(response.status, 200);
  const html = await response.text();
  assert.match(html, /<div id="root"><\/div>/);
  assert.match(html, /\/re\/assets\/app\.js/);
  assert.doesNotMatch(html, /boot-login/);
});
