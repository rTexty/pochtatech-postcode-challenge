import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import test from 'node:test';
import {openDatabase,immediateTransaction} from '../src/db.js';
import {seedScenario,demoOverlay} from '../src/seed.js';
import {executeCommand} from '../src/commands.js';

const source=JSON.parse(readFileSync(new URL('../data/surrogate.json',import.meta.url)));
function start(seed=source,key='surrogate'){
 const db=openDatabase(':memory:');
 try {const stream=immediateTransaction(db,()=>seedScenario(db,{seed,digest:'seed-receipt',datasetKey:key}));return {db,stream};}
 catch(e){db.close();throw e;}
}
function plan(seed){
 const {db,stream}=start(seed);
 try{return db.prepare('SELECT digest FROM plan WHERE planId=?').get(stream.planId).digest;}finally{db.close();}
}
test('A consumed postcode range changes the certified plan digest',()=>{
 const changed={...source,indexExpressions:source.indexExpressions.map((x,i)=>i===0?'100001..199999':x)};
 assert.notEqual(plan(source),plan(changed));
});
test('An intake file without explicit status still honors its labelled synthetic missing/stale scenarios',()=>{
 assert.equal(demoOverlay({fixtureIndex:'100001',scenario:'missing_index'}).indexStatus,'missing');
 assert.equal(demoOverlay({fixtureIndex:'100002',scenario:'stale_authority'}).indexStatus,'stale');
});
test('Simulated actors and operational events retain fixture provenance when the lookup source is an organizer workbook',()=>{
 const {db,stream}=start(source,'organizer');
 try{
  const actor=db.prepare("SELECT * FROM actor WHERE role='O'").get();
  const res=executeCommand(db,actor,{type:'scan',batchId:stream.batchId,commandId:'11111111-1111-4111-8111-111111111111',args:{mode:'wedge',identifier:source.demo[0].barcode}});
  assert.equal(res.status,200,JSON.stringify(res.body));
  const event=db.prepare("SELECT fixture FROM event WHERE type='SCAN_RECORDED'").get();
  assert.equal(event.fixture,1,'Worksheet origin changes no event/device/authority provenance');
  const leg=stream.streamId+':L:'+source.demo[0].barcode;
  for(const field of ['identifier','kind','category','method','weightG']){
    assert.equal(db.prepare('SELECT fixture FROM fact WHERE legId=? AND field=?').get(leg,field).fixture,0,field);
  }
  for(const field of ['country','grade','class','active','dimensionsMm','destinationIndex']){
    assert.equal(db.prepare('SELECT fixture FROM fact WHERE legId=? AND field=?').get(leg,field).fixture,1,field);
  }
 }finally{db.close();}
});
