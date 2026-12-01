import { ids, typedValues } from './interface-data.js';
import { activeTypes, options, typedFields } from './facilities.js';

const actionNames = {schedule:'Перенести',acknowledge:'Подтвердить получение',complete:'Завершить с фото',review:'Проверить завершение',verify:'Рассчитать подтверждение эффекта'};
const evidenceLink = (ui,id) => `<a href="/api/evidence/${encodeURIComponent(id)}/download">${ui.esc(id)}</a>`;
const dateInput = {type:'date',required:true};
const required = {required:true};

function meterCommands(ui, meter) {
  const {field} = ui;
  return `<details><summary>Начальный сегмент или замена</summary>
    <form id="segment-${ui.esc(meter.id)}"><div class="row">
    ${field('Начало сегмента, UTC','from','2026-12-07T09:00:00.000Z',required)}
    ${field('Конец сегмента, UTC','to')}
    ${field('Коэффициент','factor','1',required)}
    ${field('Модуль однократного оборота','rolloverModulus')}
    ${field('Акт закрытия, ID','closingEvidenceId')}${field('Акт открытия, ID','openingEvidenceId')}</div>
    <p>Для замены нужны оба акта с показаниями на один момент. При первой установке оставьте акты пустыми.</p><button class="btn">Сохранить сегмент</button></form>
    <form id="witness-${ui.esc(meter.id)}"><div class="row">
      ${field('Тип акта','kind','meter_closing',{type:'select',options:[['meter_closing','Закрытие старого'],['meter_opening','Открытие нового']]})}
      ${field('Момент замены, UTC','observedAt','2026-12-07T09:00:00.000Z',required)}
      ${field('Показание','value','',{type:'number',step:'any',required:true})}
      ${field('Дата акта','date','2026-12-07',dateInput)}
      ${field('Подписант','signer','',required)}${field('Номер документа','documentRef','',required)}
      <label>Подписанный акт PDF<input name="file" type="file" accept="application/pdf" required></label>
    </div><button class="btn">Загрузить акт</button><p role="status"></p></form>
  </details>`;
}

const applicabilityLabels = {
  applicable: 'применяется', not_applicable: 'неприменимо · подтверждено', unknown: 'применимость неизвестна',
};

function retirementForm(ui, meter) {
  const {field,esc} = ui;
  return `<details><summary>Снять счётчик с эксплуатации</summary>
    <form id="retire-${esc(meter.id)}"><p>Момент снятия определит сервер при записи. Для действующего сегмента приложите подписанный акт с последним показанием.</p>
    <div class="row">${field('Причина снятия','reason','',required)}${field('ID загруженного акта закрытия','closingEvidenceId')}</div>
    <fieldset><legend>Или загрузите подписанный акт</legend><div class="row">
      ${field('Момент показания, UTC','observedAt',new Date().toISOString())}
      ${field('Итоговое показание','value','',{type:'number',step:'any'})}
      ${field('Дата акта','date',new Date().toISOString().slice(0,10),{type:'date'})}
      ${field('Подписант','signer')}${field('Номер документа','documentRef')}
      <label>Подписанный акт PDF<input name="file" type="file" accept="application/pdf"></label>
    </div></fieldset><label><input type="checkbox" required> Подтверждаю вывод счётчика из эксплуатации</label>
    <button class="btn">Снять с эксплуатации</button></form></details>`;
}

function retirementSummary(ui, retirement, unit) {
  if (!retirement) return '';
  const {esc} = ui;
  const endpoint = retirement.finalValue == null ? '' : ` · итоговое показание ${esc(retirement.finalValue)} ${esc(unit)}
    (${esc(retirement.finalObservedAt)}) · ${evidenceLink(ui,retirement.closingEvidenceId)}`;
  return `<p>Снят с эксплуатации ${esc(retirement.effectiveDate)} · граница UTC ${esc(retirement.effectiveAt)}${endpoint}.
    ${esc(retirement.reason)} · событие ${esc(retirement.eventId)}</p>`;
}

export function meterPanel(ui, branch, config, date) {
  const {has,table,esc,field,api,mutate,refresh} = ui;
  const scope = {region:branch.region,facilityId:branch.id};
  const manage = has('meter.manage',scope);
  const resources = activeTypes(config,'resource',date);
  const distinct = [...new Map(resources.map(r=>[r.key,r])).values()];
  const html = `<section class="card space-before" id="branchMeters"><h2>Счётчики и применимость ресурсов</h2>
    ${table([{label:'Ресурс',value:r=>esc(distinct.find(t=>t.key===r.resource)?.label??r.resource)},{label:'Регистр',key:'register'},{label:'Ед.',key:'unit'},{label:'Граница',key:'boundary'},
    {label:'Поверка',key:'verification_due'},{label:'Состояние',value:r=>ui.statusBadge(r.state)},{label:'Счётчик',key:'id'}],branch.meters,'В этом доступе счётчики отсутствуют')}
    <form id="applicabilityDate" class="reportbar">${field('Применимость на дату','effectiveOn',branch.applicabilityDate,dateInput)}
      <button class="btn">Показать</button></form>
    ${activeTypes(config,'resource',branch.applicabilityDate).map(r=>`<span class="chip">${esc(r.label)} ·
      ${esc(applicabilityLabels[branch.applicability[r.key]?.state??'unknown'])}</span>`).join(' ')}
    ${branch.meters.map(m=>`<div class="space-before"><h3>${esc(m.id)}</h3>
      ${retirementSummary(ui,m.retirement,m.unit)}
      <form id="read-${esc(m.id)}" class="reportbar">
        ${field('Ревизия истории','revision','',{type:'number'})}
        <button class="btn" name="history" value="segments">Сегменты</button>
        <button class="btn" name="history" value="readings">Показания</button>
      </form><div id="history-${esc(m.id)}" aria-live="polite"></div>
      ${m.state==='active'&&has('meter.manage',{...scope,accountId:m.account_id,resource:m.resource})?
        meterCommands(ui,m)+retirementForm(ui,m):''}</div>`).join('')}
    ${manage?`<details><summary>Установить счётчик</summary><form id="meterInstall"><div class="row">
      ${field('Ресурс','resource',distinct[0]?.key,{type:'select',options:distinct.map(r=>[r.key,r.label]),required:true})}
      ${field('Единица','unit',distinct[0]?.definition.unit,required)}
      ${field('Регистр','register','main',required)}
      ${field('Граница учёта','boundary','branch',required)}
      ${field('Лицевой счёт, если известен','accountId')}
      ${field('Срок поверки','verificationDue','',{type:'date'})}</div><button class="btn primary">Установить</button></form></details>`:''}</section>`;
  return { html, bind() {
    ui.bindForm('#applicabilityDate',async v=>{
      const params = new URLSearchParams(ui.params);
      params.set('effectiveOn',v.effectiveOn);
      await ui.navTo('/branches/'+encodeURIComponent(branch.id)+'?'+params);
      document.getElementById('branchMeters')?.scrollIntoView();
    });
    const install = document.querySelector('#meterInstall');
    if (install) install.elements.resource.onchange = () => {
      install.elements.unit.value = distinct.find(r=>r.key===install.elements.resource.value)?.definition.unit ?? '';
    };
    ui.bindForm('#meterInstall',async v=>refresh('Счётчик установлен',await mutate('/meters',{
      facilityId:branch.id,...v,accountId:v.accountId||null,verificationDue:v.verificationDue||null
    })));
    for (const m of branch.meters) {
      const selector = CSS.escape(m.id), route = '/meters/'+encodeURIComponent(m.id);
      ui.bindForm('#read-'+selector,async v=>{
        const history = v.history==='readings'?'readings':'segments';
        const data = await api(route+'/'+history+'?'+new URLSearchParams(v.revision ? {revision:v.revision,limit:'200'} : {limit:'200'}));
        const body = history==='segments' ? retirementSummary(ui,data.retirement,m.unit)+table([
          {label:'Сегмент',key:'id'},{label:'Начало, UTC',key:'effectiveFrom'},{label:'Конец, UTC (исключая)',key:'effectiveTo'},
          {label:'Коэффициент',key:'factor'},{label:'Модуль оборота',key:'rolloverModulus'},
          {label:'Акты',value:r=>[r.openingEvidenceId,r.closingEvidenceId].filter(Boolean).map(id=>evidenceLink(ui,id)).join(' · ')}],
        data.items,'Сегменты ещё не записаны') : table([
          {label:'Момент',value:r=>ui.dt(r.observedAt)},{label:'Значение',key:'value'},{label:'Ед.',key:'unit'},
          {label:'Статус',value:r=>ui.statusBadge(r.status)},{label:'Основание',value:r=>r.evidenceIds.map(id=>evidenceLink(ui,id)).join(' · ')}],data.items);
        document.getElementById('history-'+m.id).innerHTML = `<p>Ревизия ${esc(data.revision)} · строк ${esc(data.total)}</p>`+body;
      });
      ui.bindForm('#retire-'+selector,async v=>{
        const {file,date,signer,documentRef,observedAt,value,reason} = v;
        let closingEvidenceId = v.closingEvidenceId || null;
        if (file?.size) {
          if (closingEvidenceId) throw new Error('Укажите ID акта или выберите файл.');
          if (!date || !observedAt || !value || !signer || !documentRef) throw new Error('Заполните реквизиты акта и итоговое показание.');
          const kind = 'meter_closing';
          closingEvidenceId = await ui.upload(file,{parentKind:'meter',parentId:m.id,kind,date,signer,documentRef,
            claims:[{kind,meterId:m.id,register:m.register,unit:m.unit,observedAt,value}]});
        }
        await refresh('Счётчик снят с эксплуатации',await mutate(route+'/retire',{reason,closingEvidenceId},m.version));
      });
      ui.bindForm('#segment-'+selector,async v=>refresh('Сегмент сохранён',await mutate(route+'/segments',{
        ...v,to:v.to||null,rolloverModulus:v.rolloverModulus||null,closingEvidenceId:v.closingEvidenceId||null,openingEvidenceId:v.openingEvidenceId||null
      },m.version)));
      ui.bindForm('#witness-'+selector,async (v,form)=>{
        const {kind,date,signer,documentRef,observedAt,value,file} = v;
        const id = await ui.upload(file,{parentKind:'meter',parentId:m.id,kind,date,signer,documentRef,
          claims:[{kind,meterId:m.id,register:m.register,unit:m.unit,observedAt,value}]});
        const segment = document.getElementById('segment-'+m.id);
        segment.elements[kind==='meter_closing'?'closingEvidenceId':'openingEvidenceId'].value = id;
        form.querySelector('[role=status]').textContent = 'Акт загружен · '+id;
      });
    }
  }};
}

function workDetails(ui,w,types,region) {
  const {field,dt,esc,has,session,table,statusBadge} = ui;
  const scope = {facilityId:w.facility_id,region};
  const pending = ['planned','acknowledged'].includes(w.state);
  const allowed = [
    ['schedule',pending],['acknowledge',w.state==='planned'&&w.assignee_id===session.userId],
    ['complete',pending&&w.assignee_id===session.userId],
    ['review',w.state==='completed'&&w.journal.findLast(e=>e.action==='complete')?.actor_id!==session.userId],
    ['verify',['awaiting_verification','verification_insufficient'].includes(w.state)]
  ].filter(([action,valid])=>valid&&has('work.'+action,scope)).map(([action])=>action);
  const type = types.find(t=>t.id===w.type_version_id);
  const verification = w.verification;
  return `<div class="pagehead"><div><h1>${esc(type?.label??'Работа')} <span class="muted">${esc(w.id)}</span></h1><p>${dt(w.scheduled_at)} · срок ${dt(w.due_at)}</p></div><a href="/work" class="btn" data-nav>К календарю</a></div>
    ${ui.context([['Состояние',w.state],['Версия',w.version],['Команда',w.team_id]])}
    <div class="grid two"><section class="card"><h2>Журнал</h2><p>Версия типа · ${esc(w.type_version_id)}${type?.state==='retired'?' (архивная)':''}</p>
    ${table([{label:'Действие',value:r=>esc(actionNames[r.action]??r.action)},{label:'Время',value:r=>dt(r.at)},{label:'Сотрудник',key:'actor_id'},{label:'Причина',key:'reason'},
      {label:'Доказательства',value:r=>r.evidenceIds.map(id=>evidenceLink(ui,id)).join(' · ')}],w.journal)}
    ${type?.definition.fields?.filter(f=>Object.hasOwn(w.customValues,f.id??f.key)).map(f=>`<p>${esc(f.label)} · ${esc(w.customValues[f.id??f.key])}</p>`).join('')??''}
    </section><section class="card"><h2>Действия</h2>
    ${allowed.map(action=>`<form class="space-before" id="work-${action}">
      ${field('Основание','reason','',required)}
      ${action==='schedule'?field('Новое время, UTC','scheduledAt',w.scheduled_at,required):''}
      ${action==='complete'?'<label>Фото выполненной работы<input type="file" name="photo" accept="image/jpeg,image/png" required></label>'+field('Дата фото','date',w.scheduled_at.slice(0,10),dateInput):''}
      <button class="btn primary">${actionNames[action]}</button></form>`).join('')||'<p>На текущем этапе действия недоступны для этой учётной записи.</p>'}
    ${verification?`<h3>Результат проверки</h3><p>${statusBadge(verification.state)} · средний эффект ${esc(verification.effect_mean??'н/д')} % · 95 % интервал ${esc(verification.lower??'н/д')} … ${esc(verification.upper??'н/д')} % · порог ${esc(verification.materiality)} %</p>
    <p>${esc(verification.reason??'')}</p><details><summary>Протокол и чувствительность</summary><pre>${esc(JSON.stringify({протокол:JSON.parse(verification.frozen_json),МДЭ:JSON.parse(verification.mde_json)},null,2))}</pre></details>`:''}
    </section></div>`;
}

export async function workPage(ui,id) {
  const {api,has,session,esc,field,table,dt,params,mutate,refresh} = ui;
  const config = await api('/config');
  if (id) {
    const route = '/work/'+encodeURIComponent(id), w = await api(route);
    const branch = await api('/branches/'+encodeURIComponent(w.facility_id));
    await ui.setPage(workDetails(ui,w,config.versions,branch.region));
    for (const action of Object.keys(actionNames)) ui.bindForm('#work-'+action,async v=>{
      const evidenceIds = action==='complete' ? [await ui.upload(v.photo,{parentKind:'work',parentId:id,kind:'completion_photo',date:v.date})] : [];
      const receipt = await mutate(route+'/action',{action,reason:v.reason,evidenceIds,scheduledAt:v.scheduledAt||null},w.version);
      refresh(actionNames[action]+' · '+receipt.result.state,receipt);
    });
    return;
  }
  const [work,today,branches,workload] = await Promise.all([
    api('/work?limit=200'),api('/today'),has('work.create')?api('/branches?limit=200'):null,
    has('workload.read',{region:session.region})?api('/workload'):null
  ]);
  const types = activeTypes(config,'work');
  const facility = params.get('facilityId')??'';
  const rows = work.items.filter(w=>!facility||w.facilityId===facility);
  const reminders = new Map(today.reminders.map(r=>[r.workId,r]));
  await ui.setPage(`<div class="pagehead"><div><h1>Календарь работ</h1><p>${dt(today.now)}</p></div></div>
    <section class="card">${table([{label:'Работа',value:r=>`<a href="/work/${encodeURIComponent(r.id)}" data-nav>${esc(config.versions.find(t=>t.id===r.typeVersionId)?.label??r.id)}</a>`},
    {label:'Отделение',key:'facilityId'},{label:'Начало',value:r=>dt(r.scheduledAt)},{label:'Срок',value:r=>dt(r.dueAt)},
    {label:'Статус',value:r=>ui.statusBadge(r.state)},{label:'Напоминание',value:r=>reminders.get(r.id)?.overdue?'Просрочено':reminders.get(r.id)?.upcoming48h?'До 48 часов':'—'},
    {label:'Обязательная',value:r=>r.mandatoryReason?'Да':'—'}],rows)}</section>
    ${workload?`<section class="card space-before"><h2>Загрузка команд</h2>${table([{label:'Команда',key:'teamId'},{label:'Минуты',key:'plannedMinutes'},{label:'Просрочено',key:'overdue'},
      {label:'Минуты по навыкам',value:r=>esc(Object.entries(r.skills).map(([skill,min])=>skill+' '+min).join(' · '))}],workload.items)}</section>`:''}
    ${branches?`<section class="card space-before"><h2>Запланировать работу</h2><form id="workCreate"><div class="row">
      ${field('Отделение','facilityId',facility,{type:'select',options:options(branches.items,'Выберите отделение'),required:true})}
      ${field('Тип работы','typeVersionId','',{type:'select',options:options(types,'Выберите тип'),required:true})}
      ${field('Команда','teamId','team-north-1',required)}${field('Исполнитель','assigneeId','u-employee-n',required)}
      ${field('Начало, UTC','scheduledAt','2026-12-07T09:00:00.000Z',required)}${field('Срок, UTC','dueAt','2026-12-08T18:00:00.000Z',required)}
      ${field('Минуты','minutes','60',{type:'number',required:true})}${field('Навык','skill','',{type:'select',options:[],required:true})}
      ${field('Причина обязательности','mandatoryReason')}${field('Номер дела','caseId')}${field('Номер оборудования','equipmentId')}
    </div><div id="workCustom" class="row"></div><button class="btn primary">Запланировать</button></form></section>`:''}`);
  const form = document.querySelector('#workCreate');
  if (!form) return;
  const picked = () => types.find(t=>t.id===form.elements.typeVersionId.value)?.definition;
  form.elements.typeVersionId.onchange = () => {
    form.elements.skill.replaceChildren(...(picked()?.skills??[]).map(s=>new Option(s,s)));
    document.querySelector('#workCustom').innerHTML = typedFields(ui,picked()?.fields??[]);
  };
  ui.bindForm('#workCreate',async v=>{
    const {facilityId,typeVersionId,teamId,assigneeId,scheduledAt,dueAt,skill} = v;
    const r = await mutate('/work',{facilityId,typeVersionId,teamId,assigneeId,scheduledAt,dueAt,skill,minutes:Number(v.minutes),
      caseId:v.caseId||null,equipmentId:v.equipmentId||null,mandatoryReason:v.mandatoryReason||(picked()?.mandatory?'Обязательная работа по справочнику':null),
      customValues:typedValues(picked()?.fields??[],v)});
    ui.navTo('/work/'+encodeURIComponent(r.entityId));
  });
}
