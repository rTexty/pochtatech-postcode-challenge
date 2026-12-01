import {test} from 'node:test';
import assert from 'node:assert/strict';
import {pendingFinanceCommand} from '../public/finance-desk.js';

test('financial retry retains business operation and pinned revision after an ambiguous acknowledgement', async () => {
 const records = new Map();
 const store = {getItem:key=>records.get(key) ?? null, setItem:(key,value)=>records.set(key,value),removeItem:key=>records.delete(key)};
 const calls = [];
 const api = async (path, options) => {
   calls.push([path, options.body]);
   if (calls.length === 1) throw Error('response lost after commit');
   return {entityId:'adjustment-1'};
 };
 const payload = {evidenceIds:['signed-source'],reason:'проводка по документу'};
 await assert.rejects(pendingFinanceCommand(api,'/adjustments/one/approve',payload,1,store),/response lost/);
 assert.equal(records.size,1);
 assert.deepEqual(await pendingFinanceCommand(api,'/adjustments/one/approve',payload,2,store),{entityId:'adjustment-1'});
 assert.deepEqual(calls[0],calls[1]);
 assert.equal(records.size,0);
 await pendingFinanceCommand(api,'/adjustments/two/approve',payload,1,store);
 assert.notEqual(calls[2][1].operationId,calls[0][1].operationId);
});
