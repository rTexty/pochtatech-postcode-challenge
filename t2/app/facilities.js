import { branchPayload, days, typedValues } from './interface-data.js';

export function options(rows, blank) {
  return [...(blank === undefined ? [] : [['',blank]]), ...rows.map(r => [r.id,r.label ?? r.name ?? r.id])];
}

export function activeTypes(config, kind, date) {
  return config.versions.filter(r => r.kind === kind && r.state === 'published' && (!date ||
    (r.effective_from <= date && (!r.effective_to || r.effective_to > date))));
}

export function typedFields(ui, fields, values = {}) {
  return fields.map(f => {
    const id = f.id ?? f.key, value = values[id] ?? '';
    return ui.field(f.label, 'custom-' + id, String(value), f.scalar === 'boolean' ?
      {type:'select', required:f.required, options:[['','Не задано'],['true','Да'],['false','Нет']]} :
      {type:f.scalar === 'text' ? 'text' : f.scalar, required:f.required, step:f.scalar === 'number' ? 'any' : undefined});
  }).join('');
}

function branchForm(ui, types, current, region) {
  const {field,esc} = ui;
  const hours = current ? JSON.parse(current.hours_json) : Object.fromEntries(days.slice(0,5).map(([day]) => [day,[{from:'09:00',to:'18:00'}]]));
  return `<form id="branchForm"><div class="row">
    ${field('Регион','region',region,{type:'select',options:[[region,region==='north'?'Север':'Юг']]})}
    ${field('Тип отделения','typeVersionId',current?.type_version_id ?? '',{type:'select',options:options(types,'Выберите тип'),required:true})}
    ${field('Название','name',current?.name,{required:true})}
    ${field('Адрес','address',current?.address,{required:true})}
    ${field('Площадь, м²','areaM2',current?.area_m2,{type:'number',step:'any',required:true})}
    ${field('Этажи','floors',current?.floors ?? 1,{type:'number',required:true})}
    ${field('Ответственные','responsibleIds',current ? JSON.parse(current.responsible_json).join(', ') : '',{required:true,hint:'Идентификаторы сотрудников через запятую'})}
    ${field('Часовой пояс','timeZone',current?.time_zone ?? 'Europe/Moscow',{required:true})}
    ${field('Климатический пояс','climateBand',current?.climate_band ?? 'Dfb',{required:true})}
    ${field('Действует с','effectiveFrom',current?.effective_from ?? '2026-12-05',{type:'date',required:true})}
    ${field('Действует до (исключая)','effectiveTo',current?.effective_to,{type:'date'})}
    ${field('Причина','reason','',{required:true})}</div>
    <fieldset><legend>Часы работы по местному времени</legend><div class="row">${days.map(([day,label]) => `<div><b>${esc(label)}</b>${field('Открытие',day+'-from',hours[day]?.[0]?.from,{type:'time'})}${field('Закрытие',day+'-to',hours[day]?.[0]?.to,{type:'time'})}</div>`).join('')}</div></fieldset>
    <div id="branchCustom" class="row"></div>
    ${current ? '<label>Новое фото отделения<input name="photo" type="file" accept="image/jpeg,image/png"></label>' : ''}
    <button class="btn primary">${current ? 'Сохранить новую версию' : 'Создать черновик'}</button></form>`;
}

function bindBranch(ui, types, branch, returnQuery) {
  const form = document.querySelector('#branchForm');
  if (!form) return;
  const current = branch?.current;
  const type = form.elements.typeVersionId;
  const schema = () => types.find(r => r.id === type.value)?.definition.fields ?? [];
  const sync = () => {
    document.querySelector('#branchCustom').innerHTML = typedFields(ui,schema(),type.value === current?.type_version_id ? JSON.parse(current.custom_values_json) : {});
  };
  type.onchange = sync;
  sync();
  ui.bindForm('#branchForm',async values => {
    const payload = branchPayload(values,current?.photo_id,typedValues(schema(),values));
    if (!branch) {
      const result = await ui.mutate('/branches',payload);
      ui.navTo(branchLink(result.entityId,returnQuery));
      return;
    }
    const oldHours = JSON.parse(current.hours_json);
    const hours = Object.fromEntries(days.map(([day]) => [day, payload.hours[day].length ?
      [...payload.hours[day], ...(oldHours[day] ?? []).slice(1)] : []]));
    const photoId = values.photo?.size ? await ui.upload(values.photo,{parentKind:'branch',parentId:branch.id,kind:'branch_photo',date:payload.effectiveFrom}) : payload.photoId;
    const result = await ui.mutate('/branches/'+encodeURIComponent(branch.id)+'/version',{
      ...payload,hours,photoId,draftId:current.state === 'draft' ? current.id : null
    },branch.version);
    ui.refresh('Черновик сохранён',result);
  });
}

function branchLink(id, query) {
  const params = new URLSearchParams();
  if (query) params.set('return',query);
  return '/branches/'+encodeURIComponent(id)+(params.size?'?'+params:'');
}

export async function branchList(ui) {
  const {api,params,field,table,esc,has,session} = ui;
  const [data,config] = await Promise.all([api('/branches?'+params),api('/config')]);
  const types = activeTypes(config,'branch');
  const query = params.toString();
  const regions = [['','Все доступные'],['north','Север'],['south','Юг']];
  const typeOptions = [...new Map(types.map(r=>[r.key,r.label]))];
  const cursor = new URLSearchParams(params);
  if (data.nextCursor) cursor.set('cursor',data.nextCursor);
  await ui.setPage(`<div class="pagehead"><div><h1>Отделения</h1><p>Карточки, счётчики и история изменений</p></div></div>
    <section class="card"><form class="reportbar" id="branchFilter">${field('Регион','region',params.get('region')??'',{type:'select',options:regions})}
    ${field('Тип','type',params.get('type')??'',{type:'select',options:[['','Все типы'],...typeOptions]})}<button class="btn">Показать</button></form>
    ${table([{label:'Отделение',value:r=>`<a href="${esc(branchLink(r.id,query))}" data-nav>${esc(r.id)} · ${esc(r.name)}</a>`},
    {label:'Адрес',key:'address'},{label:'Тип',value:r=>esc(types.find(t=>t.key===r.type)?.label??r.type)},{label:'Площадь, м²',key:'areaM2'},
    {label:'Статус',value:r=>ui.statusBadge(r.status)}],data.items)}
    <p>Найдено ${esc(data.total)}</p>${data.nextCursor?`<a class="btn" href="/branches?${esc(cursor)}" data-nav>Следующая страница</a>`:''}</section>
    ${has('branch.create',{region:session.region})?`<details class="card space-before"><summary>Создать отделение</summary>${branchForm(ui,types,null,session.region)}</details>`:''}`);
  ui.bindForm('#branchFilter',async values => ui.navTo('/branches?'+new URLSearchParams(values)));
  bindBranch(ui,types,null,query);
}

export async function branchCard(ui,id,meterPanel) {
  const {api,params,esc,field,table,dt,has,statusBadge} = ui;
  const effectiveOn = params.get('effectiveOn');
  const route = '/branches/'+encodeURIComponent(id)+(effectiveOn?'?'+new URLSearchParams({effectiveOn}):'');
  const [branch,config,today] = await Promise.all([api(route),api('/config'),api('/today')]);
  const current = branch.current, scope = {facilityId:id,region:branch.region};
  const photo = p => '/api/evidence/'+encodeURIComponent(p)+'/download';
  const backlink = new URLSearchParams(params.get('return')??'').toString();
  const network = params.has('network') ? '/network?'+new URLSearchParams(params.get('network')) : null;
  const types = activeTypes(config,'branch');
  const edit = has('branch.edit',scope);
  const meter = meterPanel(ui,branch,config,today.now.slice(0,10));
  const custom = JSON.parse(current.custom_values_json);
  const schema = config.versions.find(t=>t.id===current.type_version_id)?.definition.fields??[];
  await ui.setPage(`<div class="pagehead"><div><h1>${esc(current.name)} <span class="muted">${esc(id)}</span></h1><p>${esc(current.address)} · ${esc(types.find(t=>t.id===current.type_version_id)?.label??branch.type)}</p></div>
    <div class="actions">${network?`<a class="btn" href="${esc(network)}" data-nav>К срезу сети</a>`: ''}<a class="btn" href="/branches${backlink?'?'+esc(backlink):''}" data-nav>К списку</a></div></div>
    ${ui.context([['Версия',branch.version],['Статус',current.state==='draft'?'Черновик':'Опубликовано']])}
    <div class="hero"><section class="card emphasis"><h2>Обзор</h2><p>${esc(current.area_m2)} м² · этажей ${esc(current.floors)} · ${esc(current.time_zone)}</p>
    <p>Ответственные · ${esc(JSON.parse(current.responsible_json).join(', '))}</p>
    ${schema.filter(f=>Object.hasOwn(custom,f.id??f.key)).map(f=>`<p>${esc(f.label)} · ${esc(custom[f.id??f.key])}</p>`).join('')}
    <p>${days.map(([day,label])=>esc(label+' '+(JSON.parse(current.hours_json)[day]??[]).map(x=>x.from+'–'+x.to).join(', '))).join(' · ')}</p>
    <div class="actions"><a href="#branchMeters">Счётчики</a><a href="#branchWork">Работы</a><a href="#branchHistory">История</a>${has('network.read')?'<a href="/network" data-nav>Аналитика сети</a>':''}</div>
    ${current.state==='draft'&&has('branch.publish',scope)?'<form id="branchPublish"><button class="btn primary">Опубликовать текущий черновик</button></form>':''}</section>
    <aside class="card"><h2>Фото объекта</h2>${current.photo_id ? `<a href="${photo(current.photo_id)}"><img class="branch-photo" src="${photo(current.photo_id)}" alt="Фотография отделения ${esc(id)}"></a>` : '<p>Фото пока не прикреплено</p>'}</aside></div>
    ${edit?`<details class="card space-before" ${current.state==='draft'?'open':''}><summary>${current.state==='draft'?'Доработать черновик и прикрепить фото':'Подготовить новую версию'}</summary>${branchForm(ui,types,current,branch.region)}</details>`:''}
    ${meter.html}
    <section class="card space-before" id="branchWork"><h2>Работы</h2>
    ${table([{label:'Работа',value:r=>`<a href="/work/${encodeURIComponent(r.id)}" data-nav>${esc(r.id)}</a>`},{label:'Срок',value:r=>dt(r.due_at)},{label:'Статус',value:r=>statusBadge(r.state)}],branch.work)}
    ${has('work.create',scope)?`<a class="btn" href="/work?facilityId=${encodeURIComponent(id)}" data-nav>Запланировать работу</a>`:''}</section>
    <section class="card space-before" id="branchHistory"><h2>История версий</h2>
    ${table([{label:'Версия',key:'version'},{label:'Дата записи',value:r=>dt(r.created_at)},{label:'Действие',value:r=>esc(r.effective_from+' — '+(r.effective_to??'без окончания'))},
      {label:'Площадь, м²',key:'area_m2'},{label:'Статус',value:r=>statusBadge(r.state)},{label:'Автор',key:'actor_id'},{label:'Проверил',key:'approver_id'},{label:'Причина',key:'reason'},
      {label:'Фото',value:r=>r.photo_id?`<a href="${photo(r.photo_id)}">${esc(r.photo_id)}</a>`:'—'}],branch.versions)}</section>
    <section class="card space-before"><h2>Посетители</h2>
    ${table([{label:'С',key:'period_from'},{label:'До',key:'period_to'},{label:'Количество',value:r=>esc(r.count??'н/д')},{label:'Причина',key:'reason'}],branch.visitors)}
    ${has('visitors.write',scope)?`<form id="visitorForm"><div class="row">${field('С','periodFrom','2026-12-01',{type:'date',required:true})}${field('До','periodTo','2027-01-01',{type:'date',required:true})}${field('Количество','count','',{type:'number'})}${field('Причина отсутствия','reason')}</div><button class="btn">Сохранить посетителей</button></form>`:''}</section>`);
  bindBranch(ui,types,branch,backlink);
  meter.bind();
  ui.bindForm('#branchPublish',async()=>ui.refresh('Версия отделения опубликована',await ui.mutate('/branches/'+encodeURIComponent(id)+'/publish',{draftId:current.id},branch.version)));
  ui.bindForm('#visitorForm',async v=>ui.refresh('Посещаемость сохранена',await ui.mutate('/branches/'+encodeURIComponent(id)+'/visitors',{
    periodFrom:v.periodFrom,periodTo:v.periodTo,count:v.count===''?null:Number(v.count),reason:v.reason||null,evidenceIds:[]
  })));
}
