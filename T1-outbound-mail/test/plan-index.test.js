import test from 'node:test';
import assert from 'node:assert/strict';
import {DatabaseSync} from 'node:sqlite';
import {migrate} from '../src/db.js';
import {norm} from '../src/routing.js';
import {projectedRows} from '../src/plan-lookup.js';
test('the routing index preserves verbatim rows and all matches after whitespace normalization',()=>{
 const db=new DatabaseSync(':memory:');
 try{migrate(db);db.exec('PRAGMA foreign_keys=OFF');
 const add=db.prepare("INSERT INTO plan_row(planId,rowId,office,kind,category,method,countriesJson,rangesJson,containerDir,waybillDir,rawJson) VALUES('P',?,?,?,?,?,'[]','[]','A','B','[]')");
 add.run('1','114000','Посылка','С уведомлением',' Обычная\u00a0  почта ');add.run('2','114000','Посылка','С уведомлением','Обычная почта');add.run('3','114000','Посылка','С уведомлением','Самолёт');
 const f={office:'114000',kind:' Посылка',category:'С уведомлением',method:'Обычная почта'};
 const all=db.prepare('SELECT * FROM plan_row ORDER BY rowId').all();assert.deepEqual(projectedRows(db,'P',f),all.filter(r=>Object.keys(f).every(k=>norm(r[k])===norm(f[k]))));
 db.prepare("UPDATE plan_row SET method='Самолёт' WHERE rowId='1'").run();assert.deepEqual(projectedRows(db,'P',f).map(r=>r.rowId),['2']);
 }finally{db.close();}
});