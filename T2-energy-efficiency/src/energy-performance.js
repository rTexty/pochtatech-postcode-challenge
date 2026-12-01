import { requireInteger, requireIsoDate, requireKeys, sha256, validationError } from './util.js';

function month(start, offset) {
  const date = new Date(start);
  date.setUTCMonth(date.getUTCMonth() + offset);
  return date.toISOString().slice(0,10);
}

function observations(read, region, resource, from, to, denominator) {
  const days = (Date.parse(to)-Date.parse(from))/86400000;
  const {items} = read({region, resource, periodFrom:from, periodTo:to, compareFrom:from, compareTo:to, all:'1'});
  return new Map(items.map(row=>{
    const exposure = denominator === 'area_day' ? row.areaM2 * days : row.visitors;
    const quantity = row.quantity === null ? null : Number(row.quantity);
    const valid = row.coverage.applicable && row.coverage.valid && Number.isFinite(quantity) && quantity >= 0 && exposure > 0;
    return [row.facilityId, {quantity, exposure, valid, unit:row.unit, refs:row.sourceRefs.map(ref=>[ref.kind,ref.id,ref.version])}];
  }));
}

export function performanceIndicators(context, read) {
  requireKeys(context,['region','resource','baselineFrom','reportFrom','months','denominator']);
  const {region, resource, baselineFrom, reportFrom, denominator} = context;
  const months = requireInteger(context.months,'months',{min:1,max:12});
  if (!['water','heat','electricity','gas'].includes(resource) || !['area_day','visitor'].includes(denominator)) throw validationError('context','unknown resource or denominator');
  for (const start of [baselineFrom, reportFrom]) {
    requireIsoDate(start,'period');
    if (!start.endsWith('-01')) throw validationError('period','use the first day of a calendar month');
  }
  if (month(baselineFrom,months)>reportFrom) throw validationError('period','baseline must precede reporting period');
  const facilities = new Map();
  for (let i=0;i<months;i++) {
    const a=month(baselineFrom,i), b=month(reportFrom,i);
    const baseline=observations(read,region,resource,a,month(a,1),denominator);
    const current=observations(read,region,resource,b,month(b,1),denominator);
    for (const id of new Set([...baseline.keys(),...current.keys()])) {
      const left=baseline.get(id), right=current.get(id);
      const row=facilities.get(id) ?? {matchedMonths:0,unit:null,baselineUse:0,currentUse:0,baselineExposure:0,currentExposure:0,digests:[]};
      facilities.set(id,row);
      if (!left?.valid || !right?.valid || !left.unit || left.unit!==right.unit || row.unit && left.unit!==row.unit) continue;
      row.unit=left.unit;
      row.matchedMonths++;
      row.baselineUse+=left.quantity;
      row.currentUse+=right.quantity;
      row.baselineExposure+=left.exposure;
      row.currentExposure+=right.exposure;
      row.digests.push(sha256(JSON.stringify([a,b,left,right])));
    }
  }
  const rows=Array.from(facilities,([facilityId,r])=>{
    const complete=r.matchedMonths===months;
    const baselineIntensity=complete ? r.baselineUse/r.baselineExposure : null;
    const currentIntensity=complete ? r.currentUse/r.currentExposure : null;
    const relativeChangePercent=complete && baselineIntensity>0 ? (currentIntensity/baselineIntensity-1)*100 : null;
    return {facilityId,resource,baselineFrom,reportFrom,months,denominator,unit:r.unit,matchedMonths:r.matchedMonths,
      baselineIntensity,currentIntensity,relativeChangePercent,sourceDigest:sha256(JSON.stringify(r.digests))};
  }).sort((a,b)=>a.facilityId.localeCompare(b.facilityId));
  return {rows,totals:{facilities:rows.length,requestedMonths:months,completeFacilities:rows.filter(r=>r.matchedMonths===months).length}};
}
