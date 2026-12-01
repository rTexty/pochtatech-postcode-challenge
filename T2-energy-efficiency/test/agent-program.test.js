import test from 'node:test';
import assert from 'node:assert/strict';
import { startTestApp,login,mutate,dataOf } from './helpers.js';
import { prepareProgram, confirmProgram, budgetKopecks } from '../src/balance/agent-program.js';
import { commandTx } from '../src/db.js';

test('approved candidates become a real scoped program only after confirmation, and a changed proposal blocks adoption',async t=>{
  const {port,app}=await startTestApp(t);
  const auth=await login(port,'regional-n');
  const user=app.db.prepare("SELECT * FROM users WHERE login='regional-n'").get();
  const proposal=dataOf(await mutate(port,auth,'/balance/planning/proposal-create',{region:'north',resource:'water',facilityId:'N-A',measure:'repair',
    capexK:40000,baselineAnnualK:200000,promisedEffectPercent:'20',teamMinutes:40,state:'approved'}));
  const queue=[];
  const args={region:'north',title:'North maintenance program',budgetK:50000,teams:1};
  const staged=prepareProgram(app.db,user,args,queue);
  assert.equal(staged.prepared,true);
  assert.deepEqual(queue[0].fields.proposalIds,[proposal.entityId]);
  assert.equal(app.db.prepare('SELECT count(*) n FROM planning_programs').get().n,0);
  const adopt=fields=>commandTx(app.db,{},ctx=>{const result=confirmProgram(app.db,user,fields,ctx);return {entityId:result.programId,version:1,result};});
  assert.throws(()=>adopt({...queue[0].fields,versions:[99]}),/changed/);
  const program=adopt(queue[0].fields);
  assert.equal(app.db.prepare('SELECT state FROM planning_programs WHERE id=?').get(program.result.programId).state,'planned');
  assert.equal(app.db.prepare('SELECT count(*) n FROM planning_releases').get().n,0);
  assert.equal(prepareProgram(app.db,user,args,queue).prepared,false);
});

test('an explicitly denominated budget preserves kopecks',()=>{
  assert.equal(budgetKopecks({budgetRubles:'500000.35'}),50000035);
  assert.throws(()=>budgetKopecks({budgetRubles:'1.234'}));
  assert.throws(()=>budgetKopecks({budgetRubles:'1',budgetK:1}));
});
