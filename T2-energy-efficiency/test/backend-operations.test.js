import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createApp } from '../src/server.js';
import { copyVerifiedDatabase } from '../scripts/database-copy.js';
import { provisionUser } from '../src/provision.js';
import { activeGrants } from '../src/auth.js';
import { fixedClockNow } from '../src/util.js';

test('operational database survives a WAL snapshot and restart with explicit scoped access', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'balance-recover-'));
  t.after(() => rmSync(dir, {recursive:true, force:true}));
  const dbFile = join(dir,'live.db');
  const app = createApp({dbFile, mode:'operational'});
  let restored;
  try {
    assert.equal(app.db.prepare('select count(*) n from facilities').get().n,0);
    assert.ok(Date.now()-Date.parse(fixedClockNow(app.db)) < 10000 && Date.parse(fixedClockNow(app.db)) <= Date.now());
    const expectedTables=['reference_versions','planning_proposals','assistant_runs','collab_participants','field_bookings','inspection_samples','sublease_statements'];
    for (const table of expectedTables) assert.ok(app.db.prepare('SELECT 1 FROM sqlite_schema WHERE name=?').get(table),table);
    const id = provisionUser(app.db, {login:'operator',name:'Operator',role:'operations',region:'east',capabilities:['meter.manage'],password:'correct-long-local-pass'});
    assert.deepEqual(activeGrants(app.db,id).map(x=>x.scope),[{region:'east'}]);
    app.db.prepare('INSERT INTO sessions(id,token_hash,csrf_token,csrf_hash,user_id,created_at,expires_at) VALUES(?,?,?,?,?,?,?)').run('before-disaster','hash','csrf','csrf-hash',id,'2026-01-01','2099-01-01');
    await copyVerifiedDatabase(dbFile, join(dir,'snapshot.db'));
    await assert.rejects(copyVerifiedDatabase(dbFile,join(dir,'snapshot.db')));
    const recovered = join(dir,'restored.db');
    await copyVerifiedDatabase(join(dir,'snapshot.db'),recovered,{restore:true});
    restored = createApp({dbFile:recovered,mode:'operational'});
    assert.ok(restored.db.prepare('SELECT revoked_at FROM sessions WHERE id=?').get('before-disaster').revoked_at);
    assert.equal(app.db.prepare('SELECT revoked_at FROM sessions WHERE id=?').get('before-disaster').revoked_at,null);
    assert.deepEqual(activeGrants(restored.db,id).map(x=>x.capability),['meter.manage']);
    assert.throws(()=>createApp({dbFile:recovered,mode:'demo'}), /operational/);
  } finally { app.db.close(); restored?.db.close(); }
});

import { startTestApp, login, mutate, dataOf } from './helpers.js';
test('register an account scoped to its facility and reject an incompatible meter unit', async t => {
  const {port, app} = await startTestApp(t);
  const scope = JSON.stringify({region:'north'});
  app.db.prepare("insert into grants(id,user_id,capability,scope_json,valid_from,created_at,seq) values('new-account','u-ops-n','account.create',?,'2020-01-01','2020-01-01',1)").run(scope);
  const ops = await login(port,'ops-n');
  const account = dataOf(await mutate(port,ops,'/accounts',{facilityId:'N-03',supplier:'Water Co.',contract:'c-2',resource:'water'})).result.accountId;
  const body = {facilityId:'N-03',accountId:account,resource:'water',register:'main',boundary:'entry',unit:'kWh'};
  assert.equal((await mutate(port,ops,'/meters',body)).status,422);
  assert.equal((await mutate(port,ops,'/meters',{...body,unit:'m3'})).status,200);
});

import { spawnSync } from 'node:child_process';
test('demo reset refuses an operational DB and preserves its operator account',t=>{
  const dir=mkdtempSync(join(tmpdir(),'balance-reset-test-'));
  t.after(()=>rmSync(dir,{recursive:true,force:true}));
  const dbFile=join(dir,'operational.sqlite');
  const app=createApp({dbFile,mode:'operational'});
  provisionUser(app.db,{login:'kept',name:'Kept',role:'employee',region:'west',capabilities:[],password:'test-passphrase-kept'});
  app.db.close();
  const result=spawnSync(process.execPath,['scripts/reset.js'],{env:{...process.env,BALANCE_DB:dbFile,BALANCE_SCALE:'0'},encoding:'utf8'});
  assert.notEqual(result.status,0);
  const kept=createApp({dbFile,mode:'operational'});
  try { assert.equal(kept.db.prepare("SELECT name FROM users WHERE login='kept'").get().name,'Kept'); }
  finally { kept.db.close(); }
});

test('health and readiness return a correlation ID and fail closed on lost storage',async t=>{
  const {app,port}=await startTestApp(t);
  const live=await fetch('http://127.0.0.1:'+port+'/health/live');
  assert.equal((await live.json()).status,'live');
  assert.match(live.headers.get('x-request-id'),/^[0-9a-f-]{36}$/);
  const url='http://127.0.0.1:'+port+'/health/ready';
  assert.equal((await (await fetch(url)).json()).status,'ready');
  app.db.close();
  assert.equal((await fetch(url)).status,503);
});
