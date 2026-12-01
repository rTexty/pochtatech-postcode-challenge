import { requireCapability } from '../auth.js';
import { assertSafeMoney, conflictError, parseDecimal, randomId, requireInteger, requireKeys, requireNonEmptyString, validationError } from '../util.js';
import { createProgram } from './planning-programs.js';
import { portfolio } from './planning-scenarios.js';

export const programTool = {
  type:'function', function:{
    name:'prepare.program',
    description:'PREPARE an actionable investment and maintenance program for human review. Select approved interventions using the real budget and crew optimizer. Pass the full user-specified budget in rubles even if the selected interventions cost less.',
    parameters:{type:'object',additionalProperties:false,properties:{
      region:{type:'string'},title:{type:'string'},budgetRubles:{type:'string',description:'The full budget ceiling the user authorized, in RUB. Do not substitute the selected proposals’ cost.'},teams:{type:'integer',minimum:1,maximum:500}
    },required:['region','title','budgetRubles','teams']}
  }
};

export function budgetKopecks(args) {
  if (args.budgetRubles === undefined) return requireInteger(args.budgetK,'budgetK',{min:0});
  if (args.budgetK !== undefined) throw validationError('budget','provide a single currency amount');
  const text=String(args.budgetRubles);
  if (!/^(0|[1-9]\d*)(\.\d{1,2})?$/.test(text)) throw validationError('budgetRubles','expected nonnegative rubles with at most two decimal places');
  const {num,den}=parseDecimal(text,'budgetRubles');
  return assertSafeMoney(Number(num*100n/den));
}

export function prepareProgram(db,user,args,pendingDrafts) {
  requireKeys(args,['region','title','budgetK','budgetRubles','teams']);
  const {region,teams}=args;
  const budgetK=budgetKopecks(args);
  const title=requireNonEmptyString(args.title,'title',200);
  requireCapability(db,user,'planning.write',{region});
  const plan=portfolio(db,user,{region,budgetK,teams,includeDrafts:false});
  if (!plan.feasible || !plan.selected.length) return {ok:true,prepared:false,feasible:plan.feasible,deficits:plan.deficits,selected:0};
  const fields={title,region,budgetK,teams,proposalIds:plan.selected.map(p=>p.proposalId),versions:plan.selected.map(p=>p.version)};
  const existing=pendingDrafts.find(d=>d.target==='investment_program' && JSON.stringify(d.fields)===JSON.stringify(fields));
  const draft=existing ?? {id:randomId('ext'),target:'investment_program',region,fields};
  if (!existing) pendingDrafts.push(draft);
  return {ok:true,prepared:true,extractionId:draft.id,target:draft.target,budgetK:fields.budgetK,teams:fields.teams,proposalIds:fields.proposalIds,totals:plan.totals,requiresConfirmation:true};
}

// The caller owns the confirmation transaction. The ordinary planning command still validates grants, costs, states and reserved capacity.
export function confirmProgram(db,user,fields,ctx) {
  const {versions,...request}=fields;
  for (const [index,id] of request.proposalIds.entries()) {
    if (db.prepare('SELECT version FROM planning_proposals WHERE id=?').get(id)?.version!==versions[index]) throw conflictError('proposalIds','proposal changed; prepare a new program');
  }
  const result=createProgram({db,user,body:{...request,expectedVersion:0,operationId:randomId('adopt')},command:(_keys,authorize,write)=>{
    authorize(user);
    return write(ctx);
  }});
  return {programId:result.entityId,state:result.result.state};
}
