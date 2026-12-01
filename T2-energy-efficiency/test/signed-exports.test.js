import test from 'node:test';
import assert from 'node:assert/strict';
import {csvEscape,makeXlsx,readStoreZip} from '../src/util.js';
test('signed integer amounts retain their value and strings remain inert',()=>{
 assert.equal(csvEscape(-1050),'-1050');assert.equal(csvEscape('=1+2'),"'=1+2");
 const cols=[{label:'amountK',value:'n'}],z=readStoreZip(makeXlsx([{n:-1050},{n:1000000000000001}],cols,{annotations:['asOf=2026-11-27']}));
 const data=z.get('xl/worksheets/sheet1.xml').toString();
 assert.match(data,/<v>-1050<\/v>/);assert.match(data,/>1000000000000001</);
 assert.doesNotMatch(data,/asOf=|integer-text/);assert.match(z.get('xl/worksheets/sheet2.xml').toString(),/asOf=2026-11-27/);
});
