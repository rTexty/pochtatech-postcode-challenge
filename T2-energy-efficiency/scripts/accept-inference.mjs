// Exercise the real configured Ollama instance using known synthetic media in an isolated training DB.
import assert from 'node:assert/strict';
import { readFileSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createApp } from '../src/server.js';
import { dataOf, login, mutate, rawRequest } from '../test/helpers.js';

const dir=mkdtempSync(join(tmpdir(),'balance-inference-'));
const app=createApp({dbFile:join(dir,'proof.sqlite'),mode:'demo',seedScale:0});
const mode=process.argv[2] ?? 'all';
assert.ok(['all','chat','image','voice','invoice'].includes(mode));
try {
  await new Promise(resolve=>app.server.listen(0,'127.0.0.1',resolve));
  const port=app.server.address().port, ops=await login(port,'ops-n');
  const call=(name,body,version=0)=>mutate(port,ops,'/balance/assistant/'+name,body,version).then(dataOf);
  const read=(path)=>rawRequest(port,'GET',path,ops).then(dataOf);
  const file=(name,mime)=>({fileName:name,mime,base64:readFileSync(new URL('../data/acceptance/'+name,import.meta.url)).toString('base64')});
  const print=(label,proof)=>console.log(JSON.stringify({label,...proof}));
  if (mode==='all' || mode==='image') {
    const image=await call('extract',{target:'meter_reading',meterId:'m-n03-water',observedAt:'2026-12-01T10:00:00Z',media:file('register.png','image/png')});
    print('meter-image',{model:image.result.model,fields:image.result.fields,warnings:image.result.warnings,usage:image.result.usage});
    assert.equal(Number(image.result.fields.value),1204);
    const record=await call('confirm',{extractionId:image.entityId,corrections:{value:'1204',unit:'m3',register:'main',observedAt:'2026-12-01T10:00:00Z'}},1);
    const readings=await read('/meters/m-n03-water/readings');
    assert.ok(readings.items.some(row=>row.id===record.result.readingId));
    assert.ok(record.result.evidenceId);
    print('confirmed-image',{readingId:record.result.readingId,evidenceId:record.result.evidenceId,status:record.result.readingStatus});
  }
  if (mode==='all' || mode==='voice') {
    const voice=await call('extract',{target:'inspection_note',facilityId:'N-03',media:file('inspection.wav','audio/wav')});
    print('inspection-audio',{model:voice.result.model,fields:voice.result.fields,warnings:voice.result.warnings,usage:voice.result.usage});
    const facts=JSON.stringify(voice.result.fields);
    assert.match(facts,/belt|рем[неёя]/i);
    assert.match(facts,/pump|насос/i);
    const record=await call('confirm',{extractionId:voice.entityId,corrections:{summary:'Pump 7 has a loose belt. The gauge indicates 2 bar.'}},1);
    assert.equal(record.result.status,'confirmed');
    const stored=app.db.prepare('SELECT length(bytes) n FROM assistant_media WHERE id=?').get(voice.result.mediaId);
    assert.equal(stored.n,readFileSync(new URL('../data/acceptance/inspection.wav',import.meta.url)).length);
    assert.equal((await read('/evidence/'+record.result.evidenceId)).kind,'inspection_note');
    const original=await rawRequest(port,'GET','/evidence/'+record.result.sourceEvidenceId+'/download',ops);
    assert.deepEqual(original.payload,readFileSync(new URL('../data/acceptance/inspection.wav',import.meta.url)));
    const note=await rawRequest(port,'GET','/evidence/'+record.result.evidenceId+'/download',ops);
    assert.equal(note.payload.summary,'Pump 7 has a loose belt. The gauge indicates 2 bar.');
    print('confirmed-voice',{originalBytes:stored.n,status:record.result.status,evidenceId:record.result.evidenceId});
  }
  if (mode==='all' || mode==='invoice') {
    // This isolated fixture assigns its operations clerk the supplier account being verified.
    app.db.prepare('INSERT INTO grants(id,user_id,capability,scope_json,valid_from,created_at,seq) VALUES(?,?,?,?,?,?,0)')
      .run('invoice-acceptance','u-ops-n','accounts.read',JSON.stringify({region:'north',accountId:'ACC-TWIN-W'}),'2025-01-01','2025-01-01');
    const clerk=ops;
    const invoiceCall=call;
    const receipt=await invoiceCall('extract',{target:'invoice_document',accountId:'ACC-TWIN-W',media:file('invoice.pdf','application/pdf')});
    assert.equal(receipt.result.coverage,'pdf_first_page_image');
    print('supplier-invoice',{model:receipt.result.model,fields:receipt.result.fields,warnings:receipt.result.warnings,usage:receipt.result.usage});
    assert.match(receipt.result.fields.invoiceNumber ?? '',/WATER-801/i);
    assert.equal(receipt.result.fields.lines[0]?.quantity,'10');
    if (receipt.result.fields.lines[0].amountK===null) assert.ok(receipt.result.warnings.some(w=>w.code==='amount_unparsed'));
    const record=await invoiceCall('confirm',{extractionId:receipt.entityId,corrections:{currency:'RUB',supplier:'North Water',invoiceNumber:'WATER-801',periodFrom:'2026-11-01',periodTo:'2026-12-01',lines:[{quantity:'10',label:'water supply',unit:'m3',amountK:12550}]}},1);
    assert.equal(record.result.state,'received');
    const invoices=await rawRequest(port,'GET','/accounts/ACC-TWIN-W/invoices',clerk).then(dataOf);
    assert.ok((invoices.items ?? invoices).some(row=>row.id===record.result.invoiceId || row.invoiceId===record.result.invoiceId));
    print('confirmed-invoice',{invoiceId:record.result.invoiceId,evidenceId:record.result.evidenceId,billedK:12550});
  }
  if (mode==='all' || mode==='chat') {
    const manager=await login(port,'regional-n');
    const post=(path,body,version=0)=>mutate(port,manager,'/balance/'+path,body,version).then(dataOf);
    const sample=await post('planning/proposal-create',{region:'north',facilityId:'N-03',resource:'water',measure:'repair',
      capexK:400000,baselineAnnualK:2000000,promisedEffectPercent:'20',teamMinutes:40,state:'approved'});
    let chat=await post('assistant/chat',{message:'For the north region compare actual repairs under a 500000 ruble budget with one available crew. Check the N-03 facility and the investment portfolio. Then prepare a named investment program based on the approved interventions so I can confirm it. Explain the expected benefits and what remains uncertain.'});
    const tools=new Set(chat.result.tools);
    print('management-request',{model:chat.result.model,status:chat.result.status,tools:chat.result.tools,drafts:chat.result.drafts,usage:chat.result.usage});
    let draft=chat.result.drafts.find(item=>item.target==='investment_program');
    if (!draft) {
      chat=await post('assistant/chat',{conversationId:chat.result.conversationId,message:'Please stage the investment program now for my confirmation. Its title is North water repairs, region north, budget 500000 rubles, one crew. Use the program preparation tool.'},chat.result.conversationVersion);
      for (const tool of chat.result.tools) tools.add(tool);
      draft=chat.result.drafts.find(item=>item.target==='investment_program');
      print('management-follow-up',{model:chat.result.model,tools:chat.result.tools,drafts:chat.result.drafts,usage:chat.result.usage});
    }
    assert.ok(draft,'a real optimizer-backed proposal is required');
    const inspect=d=>rawRequest(port,'POST','/balance/assistant/extractions',{...manager,body:{extractionId:d.extractionId}}).then(dataOf);
    let detail=await inspect(draft);
    if(detail.fields.budgetK!==50000000 || detail.fields.teams!==1) {
      print('human-review-requested-revision',{budgetK:detail.fields.budgetK,teams:detail.fields.teams});
      await post('assistant/reject',{extractionId:draft.extractionId,reason:'Use my full approved 500000 RUB ceiling and one crew.'},detail.version);
      chat=await post('assistant/chat',{conversationId:chat.result.conversationId,message:'I reject that proposed budget. Prepare a new North water repairs program with budgetRubles exactly "500000", teams 1 and region north. My authorized budget is the full ceiling, even though the work costs less.'},chat.result.conversationVersion);
      draft=chat.result.drafts.find(item=>item.target==='investment_program');
      assert.ok(draft);
      detail=await inspect(draft);
    }
    assert.equal(detail.fields.budgetK,50000000);
    assert.equal(detail.fields.teams,1);
    assert.ok(tools.has('facility.summary') && tools.has('planning.portfolio') && tools.has('prepare.program'));
    assert.equal(app.db.prepare('SELECT count(*) n FROM planning_programs').get().n,0);
    const committed=await post('assistant/confirm',{extractionId:draft.extractionId},1);
    const program=await rawRequest(port,'POST','/balance/planning/program-get',{...manager,body:{programId:committed.result.programId}}).then(dataOf);
    assert.equal(program.state,'planned');
    assert.equal(program.budgetK,50000000);
    assert.ok(program.proposals.some(p=>p.proposalId===sample.entityId));
    assert.equal(program.releases.length,0);
    print('confirmed-agent-action',{programId:program.programId,budgetK:program.budgetK,state:program.state,selected:program.proposals.length,releases:program.releases.length});
  }
} finally {
  await new Promise(resolve=>app.server.close(resolve));
  app.db.close();rmSync(dir,{recursive:true,force:true});
}
