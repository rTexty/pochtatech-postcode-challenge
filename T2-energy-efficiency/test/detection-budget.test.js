import test from 'node:test';
import assert from 'node:assert/strict';
import {detectableChange} from '../public/detection-budget.js';
test('power changes with variance and available independent periods',()=>{
 assert.equal(detectableChange(8,12,12).toFixed(1),'9.1');
 assert.equal(detectableChange(8,6,12).toFixed(1),'11.2');
 assert.equal(detectableChange(20,12,12).toFixed(1),'22.9');
 for (const x of [[0,12,12],[8,0,12],[8,6.5,12],[Infinity,12,12]])assert.throws(()=>detectableChange(...x));
});