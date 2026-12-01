// Model-visible operations are a closed list. Every invocation goes through the ordinary scoped read service.
const id={type:'string',minLength:1,maxLength:160};
const resource={type:'string',enum:['water','heat','electricity','gas']};
const date={type:'string',format:'date'};
const integer={type:'integer'};
const contracts=[
  ['intelligence.twin','Inspect the current operational facility twin, readings, open work and data gaps.',{facilityId:id},['facilityId']],
  ['intelligence.baseline','Read measured historical values, weather coverage and visible peer baseline.',{facilityId:id,resource},['facilityId','resource']],
  ['intelligence.compare','Compare 2–5 facilities for one resource and billed period using source records.',{facilityIds:{type:'array',items:id,minItems:2,maxItems:5},resource,periodFrom:date,periodTo:date},['facilityIds','resource','periodFrom','periodTo']],
  ['intelligence.risk','Inspect regional winter continuity risks. Findings are investigation hypotheses.',{region:id},['region']],
  ['planning.mpi','Find verification deadlines for registered meters with transparent penalty assumptions.',{region:id,asOf:date,penaltyPerDayK:integer},['region','asOf']],
  ['planning.ladder','Compare measurement frequencies with assumed percentage effect and variation.',{effectPercent:{type:'number'},cvPercent:{type:'number'},baselineMonths:integer,postMonths:integer},['effectPercent','cvPercent','baselineMonths','postMonths']],
  ['reference.preview','Preview the network effect of a staged semantic field without publishing it.',{draftId:id,asOf:date},['draftId']],
];
export const analysisTools=contracts.map(([name,description,properties,required])=>({
  type:'function',function:{name,description,parameters:{type:'object',additionalProperties:false,properties,required}},
}));
export const analysisRoutes=new Set(contracts.map(([name])=>name.replace('.','/')));
