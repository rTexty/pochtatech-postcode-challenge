import assert from 'node:assert/strict';
import test from 'node:test';
import { performanceIndicators } from '../src/energy-performance.js';
import { dataOf, login, mutate, rawRequest, startTestApp } from './helpers.js';

const base={region:'north',resource:'heat',baselineFrom:'2024-01-01',reportFrom:'2025-01-01',months:2,denominator:'area_day'};
function row(quantity, area, unit='Gcal') {
  return {facilityId:'A',unit,quantity,areaM2:area,visitors:10,coverage:{applicable:true,valid:true},sourceRefs:[{kind:'reading',id:'m'}]};
}

test('weighted matched intensities respect leap days, coverage, unit changes and zero denominators',()=>{
  const observations={'2024-01-01':row(310,10),'2024-02-01':row(290,10),'2025-01-01':row(620,20),'2025-02-01':row(560,20)};
  const read = ({periodFrom}) => ({items:observations[periodFrom]?[observations[periodFrom]]:[]});
  const report=()=>performanceIndicators(base,read);
  assert.equal(report().rows[0].baselineIntensity,1);
  assert.equal(report().rows[0].currentIntensity,1);
  assert.equal(report().rows[0].relativeChangePercent,0);
  observations['2025-02-01']=row(0,0);
  assert.equal(report().rows[0].matchedMonths,1);
  assert.equal(report().rows[0].relativeChangePercent,null);
  observations['2025-01-01']=row(20,20,'kWh');
  assert.equal(report().rows[0].matchedMonths,0);
  assert.throws(()=>performanceIndicators({...base,reportFrom:base.baselineFrom},read));
});

test('issued energy-performance CSV preserves its archived digest and coverage',async t=>{
  const {port}=await startTestApp(t,{seedScale:1});
  const regional=await login(port,'regional-n');
  const body={kind:'energy_performance',format:'csv',context:{...base,resource:'electricity',baselineFrom:'2026-10-01',reportFrom:'2026-11-01',months:1}};
  const receipt=dataOf(await mutate(port,regional,'/reports',body));
  const issued=dataOf(await rawRequest(port,'GET','/reports/'+receipt.entityId,regional));
  assert.equal(issued.sha256,receipt.result.sha256);
  assert.ok(issued.manifest.totals.facilities>0);
  assert.equal(issued.manifest.totals.requestedMonths,1);
  assert.equal((await mutate(port,regional,'/reports',{...body,context:{...body.context,region:'south'}})).status,403);
});
