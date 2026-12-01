import { createMutation, evidencePayload, scopedGrant, ids } from './interface-data.js';
import { branchList, branchCard } from './facilities.js';
import { meterPanel, workPage } from './operations.js';
import { configPage } from './directories.js';
import { termsDesk, grantsPanel } from './terms-desk.js';
import { networkPage, sourceRefs } from './network-view.js';
import { casePage, triagePage } from './case-view.js';
import {addAccountingFacts} from './explanation-amounts.js';
import {detectionPlanner} from './detection-budget.js';
import {financialControls} from './finance-desk.js';
import { financialHistory } from './finance-history.js';
window.__balanceModuleStarted=true;
const resourceNames={electricity:'Электричество',power:'Электричество',water:'Вода',heat:'Тепло',gas:'Газ'};
const payerNames={post:'Почта России',landlord:'Арендодатель',unknown:'Требует проверки'};
function enhanceBalance(){
 const main=document.getElementById('main');if(!main)return;
 const shell=main.querySelector('.pagehead');if(shell&&!shell.querySelector('.module-tag')){const mark=document.createElement('span');mark.className='module-tag';mark.textContent='Баланс / '+(state.session?.region==='south'?'Южная сеть':'Северная сеть');shell.prepend(mark);}
 if((state.route==='/triage'||state.route.startsWith('/cases/'))&&has('explain.read')){
  const card=document.createElement('section');card.className='card decision-card';card.innerHTML=`<h2>Разбор по доказательствам</h2><p>Укажите отделение. Расчётный модуль покажет подтверждённые сведения, оставшиеся вопросы и стоимость следующей проверки.</p><form id="explainCase"><label>Отделение<select name="facilityId"><option value="N-B">Отделение Б · рост расхода воды</option><option value="N-A">Отделение А · изменение тарифа</option><option value="N-14">Отделение 14 · сведения для сравнения отсутствуют</option><option value="N-TWIN">Отделение · Почта оплачивает переменный расход</option></select></label>${field('Срез, UTC','asOf','2026-12-05T09:00:00.000Z')}${field('Ресурс','resource','water',{type:'select',options:Object.entries(resourceNames).filter(([key])=>key!=='power')})}${field('Период с','periodFrom','2026-11-01',{type:'date',required:true})}${field('Период до','periodTo','2026-12-01',{type:'date',required:true})}<button class="btn primary">Получить объяснение</button></form><div id="explainResult" role="status"></div>`;
  const head=main.querySelector('.contextbar')??main.querySelector('.pagehead');head?.after(card);
  bindForm('#explainCase',async v=>{
   const body={...v,asOf:v.asOf||null,intent:'bill_increase'};
   const a=await api('/explain',{method:'POST',body:envelope(body)});const lack=a.state==='insufficient';
   const refs=sourceRefs(ui(),a.available);
   $('#explainResult').innerHTML=`<h3>${lack?'Недостаточно доказательств':'Доказательства по делу'}</h3><p>${lack?'Причину и сумму экономии определить нельзя. Запросите сопоставимые показания и действующие условия оплаты.':'Плательщик: '+esc(payerNames[a.payer]??a.payer)+'. Следующее действие: '+esc(a.nextAction?.label)+'.'}</p>${a.check?'<p>Стоимость следующей проверки '+money(a.check.costK)+'</p>':''}<small>Детерминированное объяснение · источники: ${refs||'записей нет'}</small>`;
   addAccountingFacts($('#explainResult'),a);
   const unit={water:'м³',gas:'м³',electricity:'кВт·ч',heat:'Гкал'}[v.resource];
   if(!lack) $('#explainResult').insertAdjacentHTML('beforeend',`<p>Физическое изменение ${a.physicalQuantity==null?'н/д':esc(a.physicalQuantity+' '+unit)} · ревизия ${esc(a.revision??'н/д')}</p>`);
   const invoice = a.available?.find(r=>r.kind==='invoice');
   if(lack&&invoice&&has('case.manage')){
    $('#explainResult').insertAdjacentHTML('beforeend','<form id="explainedCaseCreate"><button class="btn">Создать дело по найденному счёту</button></form>');
    bindForm('#explainedCaseCreate',async()=>{
     const receipt=await mutate('/cases',{invoiceId:invoice.id,compareInvoiceId:null,ownerId:state.session.userId,dueAt:null});
     navTo('/cases/'+encodeURIComponent(receipt.result.caseId));
    });
   }
  });
 }
 if(state.route==='/finance'&&has('finance.packet.read')){
  const card=document.createElement('section');card.className='card settlement-card';card.innerHTML=`<h2>Одна сверка — четыре лицевых счёта</h2><p>Проверить применимость общего документа, доли плательщиков и отдельные поправки к договору.</p><button class="btn" id="compareAccounts">Сопоставить счета</button><div id="cohortResults" role="status"></div>`;
  main.querySelector('.footer-note')?.before(card);

 }
 if((state.route==='/tariffs'&&has('accounts.read'))||(state.route.startsWith('/work/')&&has('work.verify')))detectionPlanner(main);
 if(state.route==='/finance')financialControls({main,session:state.session,api,mutate,showError});

}

const state={session:null,route:location.pathname,params:new URLSearchParams(location.search),flash:null};
const routes=[
 ['/today','Сегодня','Alt+1'],['/network','Сеть','Alt+2'],['/branches','Отделения','Alt+3'],['/finance','Финансы','Alt+4'],['/triage','Дела','Alt+5'],['/work','Работы','Alt+6'],['/tariffs','Тарифы','Alt+7'],['/evidence-replay','Архивный расчёт','Alt+8'],['/config','Справочники','Alt+9'],['/audit','Аудит','Alt+0']
];
const $=(sel,root=document)=>root.querySelector(sel);
const esc=(v)=>String(v??'').replace(/[&<>"']/g,c=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));
const nd='<span class="muted">н/д</span>';
function money(k){if(!Number.isFinite(k))return nd;const sign=k<0?'−':'';const a=Math.abs(k);return `<span class="nowrap">${sign}${Math.floor(a/100).toLocaleString('ru-RU')},${String(a%100).padStart(2,'0')} ₽</span>`}
function num(v,d=2){if(v===null||v===undefined||Number.isNaN(Number(v)))return nd;return Number(v).toLocaleString('ru-RU',{maximumFractionDigits:d})}
function dt(v){if(!v)return nd;try{return new Date(v).toLocaleString('ru-RU',{dateStyle:'short',timeStyle:'short'})}catch{return esc(v)}}
function badge(text,cls='blue'){return `<span class="badge ${cls}">${esc(text)}</span>`}
function statusBadge(s){const m={accepted:['принято','ok'],acknowledged:['получение подтверждено','ok'],reviewed:['проверено','ok'],retired:['снято с действия','warn'],superseded:['заменено','blue'],verification_insufficient:['данных для проверки недостаточно','warn'],confirmed:['эффект подтверждён','ok'],referred:['передано арендодателю','blue'],held:['удержано','warn'],corrected:['исправлено','blue'],posted:['проведено','ok'],approved:['одобрено','ok'],proposed:['предложено','warn'],disputed:['спор','bad'],planned:['запланировано','blue'],completed:['выполнено','ok'],awaiting_verification:['ждёт проверки','warn'],verified:['подтверждено','ok'],evidence_requested:['запрошены доказательства','warn'],evidenced:['есть доказательства','blue'],decision_pending:['решение','warn'],draft:['черновик','warn'],published:['опубликовано','ok'],active:['активно','ok'],replayed:['восстановлено','ok']};return badge(m[s]?.[0]||s,m[s]?.[1]||'blue')}
async function api(path,{method='GET',body,csrf=true}={}){const headers={};if(body!==undefined)headers['content-type']='application/json';if(csrf&&state.session?.csrfToken)headers['x-csrf-token']=state.session.csrfToken;const res=await fetch(`/api${path}`,{method,headers,body:body===undefined?undefined:JSON.stringify(body),credentials:'same-origin'});const type=res.headers.get('content-type')||'';if(!type.includes('json')){if(!res.ok)throw Object.assign(new Error(`HTTP ${res.status}`),{status:res.status});return res.blob()}const payload=await res.json();if(!res.ok){const e=new Error(payload.error?.message||`HTTP ${res.status}`);e.payload=payload.error;e.status=res.status;throw e}return payload.data}
function envelope(extra={},expectedVersion=0){return {operationId:`ui-${crypto.randomUUID()}`,expectedVersion,...extra}}
const mutate = createMutation(api);
const uploads = new WeakMap();
async function upload(file,metadata){
 const key = JSON.stringify(metadata);
 const receipts = uploads.get(file) ?? new Map();
 if (!receipts.has(key)) {
  const receipt = await mutate('/evidence',await evidencePayload(file,metadata));
  receipts.set(key,receipt.result.evidenceId);
  uploads.set(file,receipts);
 }
 return receipts.get(key);
}
function refresh(message, receipt, route){
 if(route) {
  history.replaceState(null,'',route);
  state.params=new URLSearchParams(location.search);
 }
 state.flash = {ok:[message,receipt.entityId,'версия '+receipt.version, ...(receipt.eventIds??[])].join(' · ')};
 return boot().finally(()=>window.dispatchEvent(new Event('balance-app-booted')));
}
const has = (cap,scope) => scopedGrant(state.session,cap,scope);
function ui(){
 return {api,mutate,upload,refresh,field,table,esc,money,num,dt,statusBadge,context,has,session:state.session,
   params:state.params,bindForm,setPage,navTo,showError};
}
function sessionRegion(session){
 return session.region ?? session.capabilities?.find(grant=>grant.scope?.region)?.scope.region ??
   (session.login.endsWith('-s')?'south':'north');
}
function landing(session){
 if(session.landing==='/network'){
  if(scopedGrant(session,'triage.read')&&!scopedGrant(session,'network.read'))return '/triage';
  if(scopedGrant(session,'workload.read')&&!scopedGrant(session,'network.read'))return '/work';
 }
 return session.landing||'/today';
}
function notice(){return state.flash?(state.flash.err?`<div class="error"><b>Ошибка.</b> ${esc(state.flash.err)}</div>`:`<div class="success">${esc(state.flash.ok)}</div>`):''}
function context(items){return `<div class="contextbar">${items.map(([k,v])=>`<span class="chip">${esc(k)} <b>${esc(v)}</b></span>`).join('')}<span class="chip">Происхождение <b>учебный набор</b></span></div>`}
function table(cols,rows,empty='Нет строк'){if(!rows?.length)return `<div class="empty">${esc(empty)}</div>`;return `<div class="tablewrap"><table><thead><tr>${cols.map(c=>`<th class="${c.num?'num':''}">${esc(c.label)}</th>`).join('')}</tr></thead><tbody>${rows.map(r=>`<tr>${cols.map(c=>`<td class="${c.num?'num':''}">${typeof c.value==='function'?c.value(r):esc(r[c.key]??'—')}</td>`).join('')}</tr>`).join('')}</tbody></table></div>`}
function field(label,key,value='',opts={}){const type=opts.type||'text';const hint=opts.hint?`<span>${esc(opts.hint)}</span>`:'';if(type==='textarea')return `<label>${esc(label)}<textarea name="${esc(key)}" ${opts.required?'required':''}>${esc(value)}</textarea>${hint}</label>`;if(type==='select')return `<label>${esc(label)}<select name="${esc(key)}" ${opts.required?'required':''}>${opts.options.map(o=>`<option value="${esc(o[0])}" ${o[0]===value?'selected':''}>${esc(o[1])}</option>`).join('')}</select>${hint}</label>`;return `<label>${esc(label)}<input name="${esc(key)}" type="${type}" value="${esc(value)}" ${opts.required?'required':''} ${opts.step?`step="${opts.step}"`:''}>${hint}</label>`}
function formData(form,button){const data=new FormData(form);if(button?.name)data.set(button.name,button.value);return Object.fromEntries(data.entries())}
function bindForm(sel,handler){
 const form=$(sel);
 if(!form)return;
 let busy=false;
 form.addEventListener('submit',async ev=>{
  ev.preventDefault();
  if(busy)return;
  const button=ev.submitter??$('button[type=submit],button:not([type])',form);
  const values=formData(form,button);
  busy=true;
  if(button)button.disabled=true;
  try{await handler(values,form)}catch(e){showError(e)}finally{busy=false;if(button)button.disabled=false}
 });
}
function showError(e){const main=$('#main')||$('#app');let alert=main.querySelector('[role=alert]');if(!alert){alert=document.createElement('div');alert.className='error';alert.setAttribute('role','alert');main.prepend(alert);}const details=e.payload?.details?.fields?.map(f=>f.field+' — '+f.reason).join(' · ');alert.textContent=[e.payload?.message||e.message,details].filter(Boolean).join(' · ');}
function flash(ok){state.flash={ok};return boot()}
function navTo(path){history.pushState(null,'',path);state.route=location.pathname;state.params=new URLSearchParams(location.search);state.flash=null;return boot().then(()=>$('#main')?.focus())}
window.addEventListener('popstate',()=>{state.route=location.pathname;state.params=new URLSearchParams(location.search);boot()});
document.addEventListener('click',ev=>{const a=ev.target.closest('a[data-nav]');if(a&&!ev.defaultPrevented&&ev.button===0&&!ev.ctrlKey&&!ev.metaKey&&!ev.shiftKey&&!ev.altKey){ev.preventDefault();navTo(a.getAttribute('href'))}});
function shell(content){const nav=routes.map(([p,l,k],i)=>`<a href="${p}" data-nav ${state.route===p?'aria-current="page"':''}>${esc(l)}<kbd>${i+1}</kbd></a>`).join('');return `<header class="topline"><div class="brand">Баланс</div><span class="synthetic">Синтетические данные</span><div class="userbox">${esc(state.session?.login||'')} · <button class="btn ghost small" id="logout">Выйти</button></div></header><div class="layout"><nav aria-label="Основные разделы">${nav}</nav><main id="main" tabindex="-1">${notice()}${content}<p class="footer-note">Локальная демонстрационная система. Все суммы в интерфейсе — рубли, в API и экспорте — целые копейки. Горячие клавиши: <span class="kbd">Alt+1…0</span> разделы, <span class="kbd">Ctrl+K</span> команды, <span class="kbd">Ctrl+Enter</span> отправить форму.</p></main></div><div class="command" id="command"><div><input id="commandInput" placeholder="Перейти: сеть, дела, тарифы…" aria-label="Командная палитра"><div id="commandList">${routes.map(([p,l])=>`<a href="${p}" data-nav>${esc(l)}</a>`).join('')}</div></div></div>`}
function render(){const root=$('#app');if(!state.session)return renderLogin();root.innerHTML=shell(currentContent);bindGlobal()}
let currentContent='';
async function setPage(content){currentContent=content;render();enhanceBalance()}
function bindGlobal(){$('#logout')?.addEventListener('click',async()=>{try{await api('/session',{method:'DELETE'})}catch{}state.session=null;mutate.clear();renderLogin()});document.onkeydown=(ev)=>{if(ev.ctrlKey&&ev.key.toLowerCase()==='k'){ev.preventDefault();$('#command')?.classList.add('open');$('#commandInput')?.focus()}if(ev.key==='Escape')$('#command')?.classList.remove('open');if(ev.altKey&&/^[0-9]$/.test(ev.key)){const i=ev.key==='0'?9:Number(ev.key)-1;if(routes[i]){ev.preventDefault();navTo(routes[i][0])}}};document.querySelectorAll('form').forEach(f=>f.addEventListener('keydown',ev=>{if(ev.ctrlKey&&ev.key==='Enter'){ev.preventDefault();f.requestSubmit()}}))}
const SESSION_STALL_MS=5000;
let bootSequence=0;
function currentRoute(){return location.pathname+location.search}
function renderSessionProgress(stalled=false){
 const route=currentRoute();
 $('#app').innerHTML=`<header class="topline"><span class="balance-mark" aria-hidden="true">▥</span><div class="brand">Баланс</div><span class="synthetic">Учебная сеть</span></header><main id="main" class="entry-shell"><section class="entry-form"><h1>Проверяется локальная сессия</h1><p>Модуль приложения запущен и проверяет /api/session. Текущий адрес сохранён: <code>${esc(route)}</code>.</p><div class="${stalled?'error':'success'}" role="status">${stalled?'Проверка занимает больше времени, чем обычно. Ответ ещё не получен; это не подтверждение анонимности и не ошибка учётных данных.':'Запрос выполняется. Обычно проверка занимает меньше нескольких секунд.'}</div>${stalled?`<p>Можно повторить проверку без потери адреса. Если первый ответ придёт позже, он не заменит более новый результат.</p><div class="actions"><button class="btn primary" id="retrySession" type="button">Повторить проверку сессии</button><a class="btn" href="${esc(route)}">Перезагрузить текущий адрес</a></div>`:''}</section></main>`;
 const retry=$('#retrySession');
 if(retry)retry.addEventListener('click',()=>{retry.disabled=true;retry.textContent='Проверяется…';boot()});
}
function validSessionPayload(session){
 return session && typeof session === 'object' && typeof session.login === 'string' &&
   typeof session.csrfToken === 'string' && Array.isArray(session.capabilities);
}
function renderSessionProbeFailure(error){
 const detail=error?.status?`HTTP ${error.status}`:(error?.message||'нет ответа или ответ повреждён');
 const route=location.pathname+location.search;
 $('#app').innerHTML=`<header class="topline"><span class="balance-mark" aria-hidden="true">▥</span><div class="brand">Баланс</div><span class="synthetic">Учебная сеть</span></header><main id="main" class="entry-shell"><section class="entry-form"><h1>Не удалось проверить локальную сессию</h1><p>Ответ /api/session не получен или имеет неожиданный вид, поэтому рабочее место не открыто и обычный вход не показан как ложная замена. Текущий адрес сохранён: <code>${esc(route)}</code>.</p><div class="error" role="alert">Проверка завершилась ошибкой: ${esc(detail)}</div><p>Восстановите локальный сервер или соединение, затем повторите проверку. Если сессия всё ещё действует, откроется исходное рабочее место без повторного входа; если сервер подтвердит анонимность, появится обычная форма входа.</p><div class="actions"><button class="btn primary" id="retrySession" type="button">Повторить проверку сессии</button><a class="btn" href="${esc(route)}">Перезагрузить текущий адрес</a></div></section></main>`;
 const retry=$('#retrySession');
 retry.addEventListener('click',()=>{retry.disabled=true;retry.textContent='Проверяется…';boot()},{once:true});
}
function renderLogin(){
 const roles=[['employee-n','Сотрудник отделения'],['manager-n','Руководитель отделения'],['ops-n','Операционный менеджер'],['regional-n','Региональный руководитель'],['hr-n','Трудозатраты'],['maker-n','Финансы · подготовка'],['checker-n','Финансы · согласование'],['poster-n','Финансы · проведение'],['poster2-n','Второй сотрудник проведения'],['it-n','Администратор доступа'],['security-n','Аудитор'],['employee-s','Сотрудник другого региона']];
 $('#app').innerHTML=`<header class="topline"><span class="balance-mark" aria-hidden="true">▥</span><div class="brand">Баланс</div><span class="synthetic">Учебная сеть</span></header><main id="main" class="entry-shell"><section class="entry-art"><img src="./assets/branch.jpg" alt="Учебное изображение почтового отделения"><div><span>Баланс</span><h1>Энергоресурсы<br>почтовой сети</h1><p>От показания счётчика до сверенного счёта.</p></div></section><section class="entry-form"><h2>Рабочее место</h2><p>Войдите под учетной записью своей роли.</p>${notice()}<form id="loginForm"><label>Учебная роль<select name="login" required>${roles.map(([id,n])=>`<option value="${id}">${n}</option>`).join('')}</select></label><label>Демонстрационный пароль<input name="password" type="password" autocomplete="current-password" value="balans-demo-7302" required></label><button class="btn primary" type="submit">Открыть рабочее место</button></form><small>Локальная база. Счета, фотографии и показания учебные.</small></section></main>`;
 bindForm('#loginForm',async v=>{state.session=await api('/session',{method:'POST',body:{login:v.login,password:v.password}});navTo(landing(state.session))});
}
const todayWorkNames={
 'cv-work-cleaning-1':'Уборка',
 'cv-work-maintenance-1':'Техническое обслуживание',
 'cv-work-verification-1':'Поверка давления',
 'cv-work-repair-1':'Ремонт',
};
const readingUnits={m3:'м³',kWh:'кВт·ч',Gcal:'Гкал'};
const readingUnit=unit=>readingUnits[unit]??unit??'';
const readingCostReasons={
 unit_mismatch:'единица показания не совпадает с единицей счётчика',
 register_mismatch:'регистр показания не совпадает с регистром счётчика',
 conflicting_timestamp:'на это время уже принято другое показание',
 negative_delta_requires_rollover_evidence:'для уменьшения показания требуется подтверждение перехода через ноль',
 opening_missing:'нет начального показания',
 opening_unit:'единица начального показания не совпадает с единицей счётчика',
 meter_segment_boundary:'интервал затрагивает смену счётчика или коэффициента',
 meter_segment_missing:'нет участка учёта на весь интервал',
 meter_factor_invalid:'недопустимый коэффициент счётчика',
 meter_verification_expired:'срок поверки счётчика истёк',
 account_scope:'счётчик не связан с подходящим лицевым счётом',
 local_dates_unavailable:'не удалось определить местные даты интервала',
 tariff_missing:'нет опубликованного тарифа на начало интервала',
 tariff_boundary:'интервал выходит за срок действия тарифа',
 tariff_ambiguous:'сроки действия тарифов пересекаются',
 tariff_invalid:'не удалось прочитать условия тарифа',
 tariff_unit:'единица тарифа не совпадает с единицей счётчика',
 tariff_register:'нет однозначной ставки для этого регистра',
 tariff_tiers:'для расчёта по тарифным ступеням нужны данные за расчётный период',
 tariff_load:'для тарифа нужны дополнительные данные об условиях или нагрузке',
 tariff_components:'тариф включает отдельные начисления',
 amount_overflow:'сумма выходит за пределы расчёта',
};

function readingCostReason(reason){return readingCostReasons[reason]??'оценка недоступна'}
function readingRate(k){
 const [integer,fraction='']=k.split('.');
 const digits=integer.padStart(3,'0');
 const decimals=(digits.slice(-2)+fraction).replace(/0+$/,'');
 return BigInt(digits.slice(0,-2)).toLocaleString('ru-RU')+(decimals?','+decimals:'');
}
function readingCostDetails(result,fallbackUnit){
 const estimate=result.costEstimate;
 const unit=esc(readingUnit(estimate?.unit??fallbackUnit));
 const quantity=estimate?.quantity;
 const change=quantity!=null?`Расход ${esc(quantity)} ${unit}`
  :result.delta!=null?`Изменение показания ${esc(result.delta)} ${unit}`:'Расход н/д';
 if(estimate?.status==='priced'){
  const format=new Intl.DateTimeFormat('ru-RU',{dateStyle:'short',timeStyle:'short',timeZone:estimate.timeZone});
  const label=estimate.synthetic?'Синтетическая оценка':'Оценка стоимости';
  return `<div>${label} · ${change} × ${esc(readingRate(estimate.rateK))} ₽/${unit} = <strong>${money(result.projectedCostK)}</strong></div>
   <div>Интервал ${esc(format.format(new Date(estimate.from)))} — ${esc(format.format(new Date(estimate.to)))} (${esc(estimate.timeZone)}) · тариф ${esc(estimate.termsId)}, версия ${esc(estimate.termsVersion)}</div>`;
 }
 if(result.projectedCostK!=null)return `<div>${change} · оценка стоимости ${money(result.projectedCostK)}</div>`;
 return `<div>${change} · Без оценки стоимости (${esc(readingCostReason(estimate?.reason??result.holdCode))})</div>`;
}

async function pageToday(){const data=await api('/today');await setPage(`<div class="pagehead"><div><h1>Сегодня</h1><p>Контур смены, сроки и ближайшие обязанности.</p></div><div class="actions"><a class="btn" href="/work" data-nav>Работы</a><a class="btn primary" href="/branches/N-03" data-nav>Открыть N-03</a></div></div>${context([['Демо-время',data.now],['Сотрудник',data.actor]])}<div class="grid two"><section class="card emphasis"><h2>Показания к вводу</h2>${table([{label:'Счётчик',key:'meterId'},{label:'Ресурс',value:r=>esc(resourceNames[r.resource]??r.resource)},{label:'Предыдущее',key:'previousValue'},{label:'Ед.',value:r=>esc(readingUnit(r.unit))}],data.dueReadings)}<h3>Новое показание</h3><form id="readingForm"><div class="row">${field('Счётчик','meterId','m-n03-water',{type:'select',options:[['m-n03-water','Вода'],['m-n03-e','Электричество'],['m-n03-heat','Тепло'],['m-n03-gas','Газ']],required:true})}${field('Дата и время','observedAt','2026-12-01T09:00:00.000Z',{required:true})}${field('Значение','value','',{type:'number',step:'0.001',required:true})}${field('Единица','unit','m3',{required:true})}</div><input type="hidden" name="register" value="main"><details><summary>Доказательство или исправление</summary><div class="row">${field('ID доказательств через запятую','evidenceIds')}${field('ID заменяемого показания','supersedesId')}</div></details><div class="actions"><button class="btn" name="preview" value="1" type="submit">Предпросмотр</button><button class="btn primary" name="commit" value="1" type="submit">Сохранить показание</button></div><p class="hint">Ctrl+Enter отправляет форму. Отрицательная дельта без документированного перехода будет удержана.</p></form><div id="readingOut" role="status"></div></section><section class="card"><h2>Напоминания и сроки</h2>${table([{label:'Работа',value:r=>`<a href="/work/${encodeURIComponent(r.workId)}" data-nav>${esc(todayWorkNames[r.typeVersionId]??r.workId)}</a>`},{label:'Срок',value:r=>dt(r.dueAt)},{label:'Состояние',value:r=>statusBadge(r.state)},{label:'Просрочка',value:r=>r.overdue?badge('просрочено','bad'):r.upcoming48h?badge('48 часов','warn'):badge('в норме','ok')},{label:'Обязательная',value:r=>r.mandatory?badge('да','warn'):badge('нет','blue')}],data.reminders,'Нет активных напоминаний')}<h3>Импорт CSV</h3><form id="importForm"><label>Файл CSV<input name="csvFile" type="file" accept=".csv,text/csv"></label>${field('Имя файла','fileName','readings.csv',{required:true})}${field('CSV','csvText','meter_id,register,observed_at,value,unit\nm-n03-water,main,2026-12-01T09:00:00.000Z,1100,m3',{type:'textarea',required:true})}<div class="actions"><button class="btn primary" type="submit">Проверить импорт</button></div></form><div id="importOut"></div></section></div>`);const select=$('#readingForm [name=meterId]'), unit=$('#readingForm [name=unit]');if(select){
 const eligible=data.dueReadings.filter(x=>x.resource && x.meterId);
 select.replaceChildren(...eligible.map(r=>{const o=document.createElement('option');o.value=r.meterId;o.textContent=(resourceNames[r.resource]??r.resource)+' · '+readingUnit(r.unit)+' · '+r.facilityId;return o;}));
 if (!eligible.length) {
  select.disabled=true;
  for(const button of $('#readingForm').querySelectorAll('button')) button.disabled=true;
  $('#readingOut').textContent='Нет действующих счётчиков для ввода.';
 }
 if(eligible.some(x=>x.meterId==='m-n03-water'))select.value='m-n03-water';
 const sync=()=>{const m=eligible.find(x=>x.meterId===select.value);if(m){unit.value=m.unit;$('#readingForm [name=register]').value=m.register;}};select.onchange=sync;sync();}
 if(!data.dueReadings?.length||!has('reading.submit')) $('#readingForm').hidden=true;
 if(!has('import.write')) {$('#importForm').previousElementSibling.hidden=true;$('#importForm').hidden=true;}
 bindForm('#readingForm',async v=>{
  const meterId=v.meterId;
  const path=`/meters/${encodeURIComponent(meterId)}`;
  const body={register:v.register||'main',observedAt:v.observedAt,value:String(v.value),unit:v.unit,source:'manual',evidenceIds:ids(v.evidenceIds),supersedesId:v.supersedesId||null};
  const out=$('#readingOut');
  if(v.preview){
   const p=await api(`${path}/preview`,{method:'POST',body:envelope(body,1)});
   const status=p.valid?'допустимо':readingCostReason(p.holdCode);
   out.innerHTML=`<div class="success">Предпросмотр · ${esc(status)} · предыдущее показание ${esc(p.priorValue??'н/д')}${readingCostDetails(p,body.unit)}</div>`;
   return;
  }
  const facility=data.dueReadings.find(m=>m.meterId===meterId)?.facilityId;
  if(!facility)throw new Error('Обновите список доступных счётчиков.');
  const card=await api('/branches/'+encodeURIComponent(facility));
  const meter=card.meters.find(m=>m.id===meterId&&m.state==='active');
  if(!meter)throw new Error('Активный счётчик недоступен.');
  const {result}=await mutate(`${path}/readings`,body,meter.version);
  const status=result.duplicate?'Уже сохранено':result.status==='accepted'?'Показание принято':'Показание требует проверки';
  out.innerHTML=`<div class="success">${status} · ${esc(result.readingId)}${readingCostDetails(result,body.unit)}</div>`;
 });
 bindForm('#importForm',async v=>{
const file=v.csvFile?.size?v.csvFile:null;
if(file&&file.size>2*1024*1024)throw new Error('CSV должен быть не больше 2 МиБ.');
const r=await mutate('/imports',{fileName:file?.name??v.fileName,csvText:file?await file.text():v.csvText});$('#importOut').innerHTML=`<div class="success">Пакет ${esc(r.result.batchId)}: строк ${r.result.rows.length}.</div>`+table([{label:'Счётчик',key:'meterId'},{label:'Момент',key:'observedAt'},{label:'Значение',key:'value'},{label:'Статус',key:'state'},{label:'Ошибки',value:x=>esc(x.errors.join(' · '))}],r.result.rows)+`${r.result.rows.some(x=>x.errors.length)?'<p>Исправьте ошибки во всех строках перед записью пакета.</p>':'<button class="btn small primary" id="commitImport">Зафиксировать пакет</button>'}`;$('#commitImport')?.addEventListener('click',async()=>{try{const c=await mutate(`/imports/${encodeURIComponent(r.result.batchId)}/commit`,{digest:r.result.digest},r.version);flash(`Импорт зафиксирован: ${c.result.counts.committed} строк`)}catch(e){showError(e)}})})}

const pageBranches = () => branchList(ui());
const pageBranch = id => branchCard(ui(),id,meterPanel);
const pageNetwork = () => networkPage(ui());

const pageTriage = () => triagePage(ui());
const pageCase = id => casePage(ui(),id);

async function pageFinance(){if(!['accounts.read','finance.packet.read','finance.propose','finance.approve','finance.post','finance.settlements.export'].some(cap=>has(cap))){
 await setPage('<div class="pagehead"><h1>Финансовые расчёты</h1></div><p>Раздел доступен по финансовым правам.</p>');return;
 }
 const inv=has('accounts.read')?await api('/invoices/inv-P1-202611').catch(e=>{if(e.status!==403&&e.status!==404)throw e;return null}):null;const historical=financialHistory(ui());const adj=has('finance.post',{region:state.session.region,facilityId:'N-FIN',accountId:'P1',resource:'electricity',payer:'post'})?await api('/adjustments/p1-rev-01').catch(()=>null):null;await setPage(`<div class="pagehead"><div><h1>Финансовые расчёты</h1><p>Восстановление счёта, согласование и проведение корректировок</p></div></div>${context([['Счёт','inv-P1-202611'],['Период','2026-11'],['Основание','подтверждённое право']])}<div class="grid four"><section class="card"><div class="metric">${money(inv?.billedK)}</div><div class="muted tiny">выставлено</div></section><section class="card"><div class="metric">${money(inv?.replayedK)}</div><div class="muted tiny">восстановлено</div></section><section class="card"><div class="metric pos">${money(Number.isSafeInteger(inv?.billedK)&&Number.isSafeInteger(inv?.replayedK)?inv.billedK-inv.replayedK:null)}</div><div class="muted tiny">разница счёта</div></section><section class="card"><div class="metric">${inv?statusBadge(inv.reproductionState):nd}</div><div class="muted tiny">воспроизведение</div></section></div><div class="space-before grid two"><section class="card emphasis" ${adj?'':'hidden'}><h2>Провести подписанное частичное сторнирование F1</h2><p class="muted">Учебный пример. Проверьте основание, исходную проводку и долю Почты перед подтверждением.</p><form id="postF1">${field('ID согласования','approvalId','ap-p1-rev-01',{required:true})}${field('ID подписанного расчётного документа','settlementEvidenceId','ev-p1-debit',{required:true})}${field('Строка подписанного документа','documentLineKey','1',{required:true})}${field('Версия корректировки','expectedVersion',String(adj?.version??2),{type:'number',required:true})}<button class="btn primary">Провести</button><button class="btn" type="button" id="replayF1">Проверить повтор</button></form><p class="hint">Кнопка повтора демонстрирует идемпотентность: сервер возвращает исходную квитанцию без второго события.</p><div id="f1out"></div></section><section class="card"><h2>Строки счёта</h2>${table([{label:'Строка',key:'lineKey'},{label:'Кол-во',key:'quantity'},{label:'Выставлено',value:r=>money(r.billedK),num:true},{label:'Восстановлено',value:r=>money(r.replayedK),num:true},{label:'Статус',value:r=>r.hold?badge(r.hold.code,'bad'):statusBadge('replayed')}],inv?.lines||[])}<h3>Проводки</h3>${table([{label:'Проводка',key:'id'},{label:'Плательщик',value:r=>esc(({post:'Почта России',landlord:'Арендодатель',branch:'Отделение'})[r.payer]??r.payer)},{label:'Сумма',value:r=>money(r.amountK),num:true},{label:'Сторнирует',key:'reversesEntryId'}],inv?.entries||[])}</section></div>${historical.html}<section class="space-before card"><h2>Архив первичных расчётов</h2><p>Архив содержит две учебные выборки, первичные денежные расхождения и варианты тарифа, которым не хватает подтверждения.</p><a class="btn" href="/evidence-replay" data-nav>Открыть архивный расчёт</a></section>`);historical.bind();let lastPost=null;async function doPost(force=false){const body={approvalId:$('[name=approvalId]').value,settlementEvidenceId:$('[name=settlementEvidenceId]').value,documentLineKey:$('[name=documentLineKey]').value};const version=Number($('[name=expectedVersion]').value);const key=JSON.stringify(body);
const request=force&&lastPost?lastPost: lastPost?.key===key ? lastPost : {key,body:{...body,expectedVersion:version,operationId:'ui-'+crypto.randomUUID()}};
lastPost=request;
let r;
try{r=await api('/adjustments/p1-rev-01/post',{method:'POST',body:request.body})}
catch(e){if(e.status>=400&&e.status<500)lastPost=null;throw e}$('#f1out').innerHTML=`<div class="success"><b>Проведено.</b> Проводка ${esc(r.result.entryId)} · ${esc(payerNames[r.result.payer]??r.result.payer)} · изменение ${money(r.result.amountK)} · подтверждено ${money(r.result.settledK)} · затраты ${money(r.result.costK)} · чистый результат ${money(r.result.netK)}<br>События: ${r.eventIds.map(esc).join(', ')}</div>`;for(const input of document.querySelectorAll('#postF1 input'))input.disabled=true;const send=document.querySelector('#postF1 button.primary');if(send){send.disabled=true;send.textContent='Уже проведено'}}bindForm('#postF1',async()=>doPost(false));$('#replayF1')?.addEventListener('click',async()=>{try{await doPost(true)}catch(e){showError(e)}})}

const pageWork = id => workPage(ui(),id);

async function pageTariffs(){const desk=await termsDesk(ui());const lab=has('accounts.read',{region:state.session.region,accountId:'OCT-1',facilityId:'N-FIN',resource:'electricity',payer:'post'})&&has('accounts.read',{region:state.session.region,accountId:'OCT-1',facilityId:'N-FIN',resource:'electricity',payer:'landlord'});await setPage(`<div class="pagehead"><div><h1>Тарифная лаборатория</h1><p>Синтетические сценарии — не предложение и не подтверждённая экономия.</p></div></div>${context([['Метка','Синтетический сценарий'],['Порог','финансовый, не физический']])}${desk.html}${lab?`<div class="grid two"><section class="card emphasis"><h2>День/ночь</h2><form id="labForm"><div class="row">${field('Доля ночи','nightShare','0.12062')}${field('Плоский тариф','flatRate','0.975')}${field('День','dayRate','1.15')}${field('Ночь','nightRate','0.65')}</div><button class="btn primary">Сравнить</button></form><div id="labOut"></div></section><section class="card"><h2>Мощность</h2><form id="capForm"><div class="row">${field('Плата за кВт/мес, ₽','capacityRate','300')}${field('Разница тарифов энергии','energySpread','2')}${field('кВт','billedKw','1')}${field('кВт·ч/год','annualKwh','1800')}</div><button class="btn primary">Порог</button></form><div id="capOut"></div></section></div><section class="space-before card"><h2>Сравнение счёта OCT-1</h2><form id="compareForm" class="reportbar">${field('Счёт/аккаунт','accountId','OCT-1')}${field('Альтернатива','alternativeId','tv-OCT-1-tariff-alt')}<button class="btn primary">Рассчитать</button></form><div id="compareOut"></div></section>`:''}`);desk.bind();bindForm('#labForm',async v=>{const q=new URLSearchParams({mode:'lab',nightShare:v.nightShare,flatRate:v.flatRate,dayRate:v.dayRate,nightRate:v.nightRate});const r=await api(`/accounts/OCT-1/compare?${q}`);$('#labOut').innerHTML=`<div class="success">Зонный тариф ${esc(r.night.zonedRate)}, разница ${num(r.night.relativePercent,3)}%, точка безубыточности ${num(Number(r.night.breakEvenShare)*100,2)}% ночной доли. Это учебный расчёт; допустимость предложения не подтверждена.</div>`});bindForm('#capForm',async v=>{const q=new URLSearchParams({mode:'lab',capacityRate:v.capacityRate,energySpread:v.energySpread,billedKw:v.billedKw,annualKwh:v.annualKwh});const r=await api(`/accounts/OCT-1/compare?${q}`);$('#capOut').innerHTML=`<div class="success">Годовые часы ${num(r.capacity.annualHours)}, порог ${num(r.capacity.thresholdHours)}: ${esc(r.capacity.verdict)}.</div>`});bindForm('#compareForm',async v=>{const q=new URLSearchParams({alternativeId:v.alternativeId});const r=await api(`/accounts/${encodeURIComponent(v.accountId)}/compare?${q}`);$('#compareOut').innerHTML=table([{label:'Метрика',key:'label'},{label:'Значение',value:r=>money(r.value),num:true}],[{label:'Действующий тариф',value:r.currentK},{label:'Альтернативный тариф',value:r.alternativeK},{label:'Расчётная корректировка',value:r.signedAdjustmentK},{label:'Будущая разница при том же расходе',value:r.futureSameUseK}])+ `<p>Физическое изменение · ${esc(r.physicalChange?.quantity??'н/д')} ${esc(r.physicalChange?.unit??'')} · источники ${sourceRefs(ui(),r.sourceRefs)}</p><p>${r.eligibilityGates?.map(g=>(g.allowed?'Допустимо':'Не подтверждено')+' · '+sourceRefs(ui(),g.sourceRefs)).join(' ')??''}</p>`})}

async function pageReplay(){const ds=state.params.get('dataset')==='reserve'?'reserve':'primary';const data=await api(`/evidence-replays/${ds}`);await setPage(`<div class="pagehead"><div><h1>Архивный расчёт <span class="muted">${ds==='reserve'?'Резервная выборка':'Основная выборка'}</span></h1><p>Повторный расчёт по исходным строкам архива. Проводки не создаются.</p></div><div class="actions"><a class="btn ${ds==='primary'?'primary':''}" href="/evidence-replay?dataset=primary" data-nav>Основная</a><a class="btn ${ds==='reserve'?'primary':''}" href="/evidence-replay?dataset=reserve" data-nav>Резервная</a><button class="btn" id="replayCsv">CSV</button><button class="btn" id="replayXlsx">XLSX</button></div></div>${context([['Архивный расчёт','вычислен из первичных наблюдений'],['Идентификатор набора',data.fixtureId],['Выборка',ds==='reserve'?'резервная':'основная']])}<div class="grid four"><section class="card"><div class="metric small">${data.totals.packets}/${data.totals.lines}</div><div class="muted tiny">пакеты/строки</div></section><section class="card"><div class="metric small">${money(data.totals.signedK)}</div><div class="muted tiny">Расчётные корректировки</div></section><section class="card"><div class="metric small">${money(data.totals.modeledNetK)}</div><div class="muted tiny">Расчётный результат после затрат</div></section><section class="card"><div class="metric small neg">${money(data.totals.suppressedK)}</div><div class="muted tiny">Возможности без подтверждения (${data.totals.suppressedCount})</div></section></div><section class="space-before card"><h2>Строки</h2>${table([{label:'Пакет',key:'packetId'},{label:'Строка',key:'rowIndex',num:true},{label:'Группа',key:'groupKey'},{label:'Плательщик',value:r=>esc(({post:'Почта России',landlord:'Арендодатель',branch:'Отделение'})[r.payer]??r.payer)},{label:'Расчётная корректировка',value:r=>money(r.signedAdjustmentK),num:true},{label:'Подтверждённая возможность',value:r=>r.futureOpportunityK>0?money(r.futureOpportunityK):'Нет доступного предложения',num:true},{label:'Статус',value:r=>statusBadge(r.status)},{label:'Причина',value:r=>esc(({other_payer:'доля другого плательщика',missing_signed_terms:'нет подписанных условий',signed_terms_valid:'подписанные условия подтверждены',missing_field:'нет обязательного поля',zoned_flag_invalid:'некорректный признак зонного тарифа',tariff_version_missing:'нет версии тарифа'})[r.reasonCode]??r.reasonCode)}],data.rows,'Нет строк')}<details><summary>Аудиторское сравнение возможностей</summary><p>Исторический расчёт ${money(data.totals.legacyFutureK)} · подтверждено ${money(data.totals.supportedFutureK)} · затраты группы ${money(data.totals.enrolledCostK)}</p>${table([{label:'Пакет',key:'packetId'},{label:'Строка',key:'rowIndex'},{label:'Историческая оценка',value:r=>money(r.legacyFutureK)},{label:'Причина исключения',value:r=>esc(({other_payer:'доля другого плательщика',missing_signed_terms:'нет подписанных условий',signed_terms_valid:'подписанные условия подтверждены',missing_field:'нет обязательного поля',zoned_flag_invalid:'некорректный признак зонного тарифа',tariff_version_missing:'нет версии тарифа'})[r.reasonCode]??r.reasonCode)}],data.rows.filter(r=>r.legacyFutureK>r.futureOpportunityK))}</details></section>`);for(const [id,fmt] of [['replayCsv','csv'],['replayXlsx','xlsx']])$(`#${id}`)?.addEventListener('click',async()=>{try{const r=await mutate('/reports',{kind:'evidence_replay',format:fmt,targetId:ds,context:{}});window.open(`/api/reports/${r.result.reportId}?download=1`,'_blank')}catch(e){showError(e)}})}

const pageConfig = () => configPage(ui());

async function pageAudit(){const controls=await grantsPanel(ui());const data=has('audit.read')?await api('/audit?'+state.params):{items:[],total:0};await setPage(`<div class="pagehead"><div><h1>Аудит</h1><p>Полный журнал событий, отказы в доступе и происхождение записей.</p></div></div>${context([['Порядок','последовательность фиксации + порядковый номер'],['Событий',data.total]])}${controls.html}<section class="card"><h2>События</h2>${table([{label:'Фиксация',key:'seq',num:true},{label:'Событие',key:'id'},{label:'Время',value:r=>dt(r.at)},{label:'Тип',key:'type'},{label:'Объект',key:'entityId'},{label:'Сотрудник',key:'actorId'},{label:'Операция',key:'operationId'},{label:'Детали',value:r=>`<details><summary>Открыть</summary><pre>${esc(JSON.stringify(r.payload,null,2))}</pre></details>`}],data.items)}${data.nextCursor?`<a href="/audit?${esc(new URLSearchParams([...state.params.entries()].filter(([key])=>key!=='cursor').concat([['cursor',data.nextCursor]])))}" data-nav>Следующая страница</a>`:''}</section>`);controls.bind()}

async function boot(){
 const sequence=++bootSequence;
 const unknownSession=!state.session;
 let stallTimer=null;
 if(unknownSession){
  renderSessionProgress(false);
  stallTimer=setTimeout(()=>{if(sequence===bootSequence)renderSessionProgress(true)},SESSION_STALL_MS);
 }
 let session;
 try{
  session=await api('/session');
  if(!validSessionPayload(session))throw Object.assign(new Error('неожиданный ответ /api/session'),{status:0,code:'unexpected_session_response'});
 }catch(e){
  if(stallTimer)clearTimeout(stallTimer);
  if(sequence!==bootSequence)return;
  if(e.status===401){state.session=null;mutate.clear();renderLogin();return}
  renderSessionProbeFailure(e);return;
 }
 if(stallTimer)clearTimeout(stallTimer);
 if(sequence!==bootSequence)return;
 state.session={...session,region:sessionRegion(session)};
 try{if(state.route==='/'||state.route==='/index.html')state.route=landing(state.session);if(state.route==='/today')await pageToday();else if(state.route==='/branches')await pageBranches();else if(state.route.startsWith('/branches/'))await pageBranch(state.route.split('/')[2]);else if(state.route==='/network')await pageNetwork();else if(state.route==='/triage')await pageTriage();else if(state.route.startsWith('/cases/'))await pageCase(state.route.split('/')[2]);else if(state.route==='/finance')await pageFinance();else if(state.route==='/work')await pageWork();else if(state.route.startsWith('/work/'))await pageWork(state.route.split('/')[2]);else if(state.route==='/tariffs')await pageTariffs();else if(state.route==='/evidence-replay')await pageReplay();else if(state.route==='/config')await pageConfig();else if(state.route==='/audit')await pageAudit();else await pageToday()}catch(e){currentContent=`<div class="error"><b>Не удалось загрузить раздел.</b> ${esc(e.payload?.message||e.message)}</div>`;render()}}
boot().finally(()=>window.dispatchEvent(new Event('balance-app-booted')));
