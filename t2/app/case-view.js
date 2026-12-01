import { ids } from './interface-data.js';
import { sourceRefs } from './network-view.js';

const buckets = {physical:'Физическое потребление',price:'Цена',reading_error:'Ошибка показаний',other_payer:'Доля другого плательщика',unresolved:'Требует подтверждения'};
const actions = {triage:'Взять в работу',request_evidence:'Запросить доказательства',attach_evidence:'Приложить доказательства',propose:'Предложить решение',approve:'Утвердить решение',escalate:'Эскалировать',abandon:'Закрыть без решения',refer:'Передать арендодателю',close:'Закрыть'};

export function caseFacts(ui,data) {
  const {esc,money,table} = ui;
  const physical = data.physicalQuantity;
  return `<section class="card"><h2>Из чего сложилось изменение</h2>
    <p>Изменение начислений ${money(data.deltaK)} · физическое изменение ${physical==null?'н/д':esc(physical+' '+({water:'м³',gas:'м³',electricity:'кВт·ч',heat:'Гкал'}[data.resource]??''))}</p>
    ${table([{label:'Компонент',value:r=>esc(buckets[r.key]??r.key)},{label:'Сумма',value:r=>money(r.amountK)},
      {label:'Источники',value:r=>sourceRefs(ui,r.lines?.flatMap(x=>x.sourceRefs??[])??r.sourceRefs)}],data.buckets)}
    <p>Источники расчёта · ${sourceRefs(ui,data.sourceRefs)}</p></section>`;
}

export async function casePage(ui,id) {
  const {api,esc,field,table,money,dt} = ui;
  const route = '/cases/'+encodeURIComponent(id), c = await api(route);
  const options = (c.allowedActions??[]).map(a=>[a,actions[a]??a]);
  const referralId = ui.params.get('referral');
  const referral = referralId ? await api(route+'/referrals/'+encodeURIComponent(referralId)) : null;
  await ui.setPage(`<div class="pagehead"><div><h1>Дело ${esc(id)}</h1><p>${esc(c.facilityId)} · ${esc(c.periodFrom)} — ${esc(c.periodTo)}</p></div><a class="btn" href="/triage" data-nav>К очереди</a></div>
    ${ui.context([['Статус',({evidenced:'есть доказательства',evidence_requested:'запрошены доказательства',decision_pending:'ожидает решения',approved:'утверждено',triage:'в работе',new:'новое'})[c.status]??c.status],['Плательщик',({post:'Почта России',landlord:'Арендодатель',shared:'Доли плательщиков'})[c.payer]??'Требует проверки'],['Версия',c.version]])}
    ${caseFacts(ui,c)}
    <section class="card space-before"><h2>Гипотезы и основания</h2>
    ${table([{label:'Гипотеза',key:'label'},{label:'Сумма под проверкой',value:r=>money(r.stakeK)},{label:'Статус',value:r=>({possible:'возможна',confirmed:'подтверждена',rejected:'отклонена'})[r.status]??r.status},
      {label:'Источники',value:r=>sourceRefs(ui,r.sourceRefs)}],c.candidates)}
    ${c.nextAction?`<p>${esc(c.nextAction.label)} · ${money(c.nextAction.costK)}</p>`:''}
    ${c.recommendation?`<h3>Допустимое следующее решение</h3>
      <p>${({landlord_referral:'Передать арендодателю',propose_physical:'Предложить физическую работу',decline:'Отклонить'})[c.recommendation.eligibility]??'Требует проверки'}</p>
      <p>Ожидаемый результат ${money(c.recommendation.grossK)} · затраты ${money(c.recommendation.costK)} · после затрат ${money(c.recommendation.netK)}. Допущения · ${sourceRefs(ui,c.recommendation.sourceRefs)}</p>`:''}
    ${table([{label:'Проверка',key:'key'},{label:'Результат',value:r=>r.allowed?'Пройдена':'Требует подтверждения'},
      {label:'Основания',value:r=>esc([r.invoiceLineId,r.evidenceId,r.rightsId,r.reason].filter(Boolean).join(' · '))}],c.gates,'Проверки ещё не зафиксированы')}
    </section>
    ${referral?`<section class="card space-before"><h2>Пакет для арендодателя</h2>
      <p>${esc(referral.id)} · получатель ${esc(referral.recipientId)} · сумма ${money(referral.amountK)}</p>
      <p>${esc(referral.actorId)} · ${dt(referral.createdAt)} · <a href="/api/evidence/${encodeURIComponent(referral.evidenceId)}/download">Скачать пункт договора</a></p>
      <button class="btn" type="button" id="printReferral">Распечатать</button></section>`:''}
    ${options.length?`<section class="card space-before"><h2>Действие по делу</h2><form id="caseAction"><div class="row">
      ${field('Действие','action',options[0][0],{type:'select',options})}
      ${field('Решение','disposition',c.disposition??'',{type:'select',options:[['','Выберите решение'],['adjust','Корректировка'],['tariff','Смена тарифа'],['physical','Физическая работа'],['decline','Отклонение']]})}
      ${field('ID доказательств через запятую','evidenceIds')}${field('ID предыдущего счёта (при добавлении доказательств)','compareInvoiceId',c.compareInvoiceId??'')}${field('ID проверенной работы','workId')}
      ${field('ID получателя для передачи','recipientId')}${field('Причина','reason','',{required:true})}</div>
      <button class="btn primary">Записать действие</button></form></section>`:''}`);
  document.querySelector('#printReferral')?.addEventListener('click',()=>window.print());
  ui.bindForm('#caseAction',async v=>{
    const receipt = await ui.mutate(route+'/action',{action:v.action,reason:v.reason,evidenceIds:ids(v.evidenceIds),
      disposition:v.action==='propose'?v.disposition||null:null,recipientId:v.recipientId||null,workId:v.workId||null,compareInvoiceId:v.action==='attach_evidence'?v.compareInvoiceId||null:null},c.version);
    if(receipt.result.referralId)ui.navTo(route+'?'+new URLSearchParams({referral:receipt.result.referralId}));
    else ui.refresh('Действие записано',receipt);
  });
}

export async function triagePage(ui) {
  const {table,esc,dt,money} = ui;
  const data = await ui.api('/triage');
  const detailedColumns = data.items.some(r=>r.nextCheckCostK!=null) ? [
    {label:'Изменение',value:r=>money(r.deltaK)},{label:'Стоимость проверки',value:r=>money(r.nextCheckCostK)},
    {label:'Чистый результат за час бригады',value:r=>r.score==null?'н/д':money(Math.round(r.score))},
  ] : [];
  await ui.setPage(`<div class="pagehead"><div><h1>Приоритеты региона</h1><p>Сроки обязательных работ и состояние дел</p></div></div>
    <section class="card"><h2>Обязательные работы</h2>${table([
      {label:'Работа',value:r=>`<a href="/work/${encodeURIComponent(r.workId)}" data-nav>${esc(r.workId)}</a>`},
      {label:'Отделение',key:'facilityId'},{label:'Срок',value:r=>dt(r.dueAt)},{label:'Основание',key:'reason'}],data.mandatory)}</section>
    <section class="card space-before"><h2>Дела и допустимые проверки</h2>${table([
      {label:'Дело',value:r=>r.canOpen?`<a href="/cases/${encodeURIComponent(r.caseId)}" data-nav>${esc(r.caseId)}</a>`:esc(r.caseId)},
      {label:'Отделение',key:'facilityId'},{label:'Статус',value:r=>ui.statusBadge(r.status)},...detailedColumns],data.items)}</section>`);
}
