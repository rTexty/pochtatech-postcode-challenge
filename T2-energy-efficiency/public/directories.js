import { activeTypes, options, typedFields } from './facilities.js';
import { typedValues } from './interface-data.js';

const kinds = [['branch','Отделение'],['equipment','Оборудование'],['resource','Ресурс'],['work','Работа'],['custom','Пользовательский объект']];
const fieldTypes = [['text','Текст'],['number','Число'],['date','Дата'],['boolean','Да / нет']];

function definitionForm(ui) {
  const {field} = ui;
  return `<form id="cfgForm"><div class="row">
    ${field('Вид','kind','branch',{type:'select',options:kinds})}
    ${field('Ключ','key','',{required:true})}${field('Название','label','',{required:true})}
    ${field('Действует с','effectiveFrom','2026-12-05',{type:'date',required:true})}
    ${field('До (исключая)','effectiveTo','',{type:'date'})}${field('Причина','reason','',{required:true})}</div>
    <div id="resourceDefinition" hidden class="row">${field('Единица','unit','m3')}${field('Применимость','applicability','explicit',{type:'select',options:[['all','Все отделения'],['explicit','Явно подтверждена']]})}</div>
    <div id="workDefinition" hidden class="row">${field('Навыки через запятую','skills')}${field('Обязательная','mandatory','false',{type:'select',options:fieldTypesBoolean})}</div>
    <fieldset id="definitionFields"><legend>Типизированные поля</legend><div id="schemaRows"></div><button id="addSchemaRow" class="btn" type="button">Добавить поле</button></fieldset>
    <button class="btn primary">Сохранить черновик</button></form>`;
}

const fieldTypesBoolean = [['false','Нет'],['true','Да']];
function bindDefinition(ui) {
  const form = document.querySelector('#cfgForm');
  if (!form) return;
  let index = 0;
  const {field} = ui;
  form.elements.kind.onchange = () => {
    document.querySelector('#resourceDefinition').hidden = form.elements.kind.value !== 'resource';
    document.querySelector('#workDefinition').hidden = form.elements.kind.value !== 'work';
    document.querySelector('#definitionFields').hidden = form.elements.kind.value === 'resource';
  };
  document.querySelector('#addSchemaRow').onclick = () => {
    const n = ++index;
    const row = document.createElement('div');
    row.className = 'row space-before';
    row.dataset.schemaRow = n;
    row.innerHTML = field('Ключ поля','key'+n,'',{required:true})+field('Подпись','label'+n,'',{required:true})+
      field('Тип данных','scalar'+n,'text',{type:'select',options:fieldTypes})+
      field('Обязательное','required'+n,'false',{type:'select',options:fieldTypesBoolean})+
      field('Роли через запятую','roles'+n)+'<button type="button" class="btn">Удалить поле</button>';
    row.lastElementChild.onclick = () => row.remove();
    document.querySelector('#schemaRows').append(row);
  };
  form.elements.kind.addEventListener('change',()=>{
    for (const input of document.querySelector('#definitionFields').querySelectorAll('input,select,button')) input.disabled = form.elements.kind.value==='resource';
  });
  ui.bindForm('#cfgForm',async v=>{
    const {kind,key,label,effectiveFrom,reason} = v;
    const fields = [...form.querySelectorAll('[data-schema-row]')].map(row=>{
      const n = row.dataset.schemaRow;
      return {id:v['key'+n],key:v['key'+n],label:v['label'+n],scalar:v['scalar'+n],required:v['required'+n]==='true',
        roles:(v['roles'+n]??'').split(',').map(x=>x.trim()).filter(Boolean)};
    });
    if (kind!=='resource' && new Set(fields.map(f=>f.id)).size !== fields.length) throw new Error('Ключи полей должны быть уникальными.');
    const definition = kind==='resource' ? {unit:v.unit,applicability:v.applicability} :
      {target:kind,type:'object',fields,...(kind==='work'?{mandatory:v.mandatory==='true',skills:v.skills.split(',').map(s=>s.trim()).filter(Boolean)}:{})};
    ui.refresh('Черновик справочника сохранён',await ui.mutate('/config',{kind,key,label,effectiveFrom,effectiveTo:v.effectiveTo||null,definition,reason}));
  });
}

function equipmentPanel(ui,config,data,branches) {
  const {field,esc,table,params} = ui;
  const types = activeTypes(config,'equipment',config.selectionDate);
  const schemas = config.versions.filter(r=>r.kind==='equipment');
  const filterNames = [...new Map(schemas.flatMap(r=>(r.definition.fields??[]).map(f=>[f.id??f.key,f.label])))];
  const [filterId,, ...filterRest] = (params.get('field')??'').split(':');
  const filtered = data.items;
  return `<section class="card space-before"><h2>Оборудование</h2><form id="equipmentFilter" class="reportbar">
    ${field('Поле','fieldId',filterId,{type:'select',options:[['','Все поля'],...filterNames]})}
    ${field('Равно (для Да / Нет введите true / false)','value',filterRest.join(':'))}<button class="btn">Фильтровать</button></form>
    ${table([{label:'Оборудование',key:'id'},{label:'Отделение',key:'facilityId'},{label:'Версия типа',value:r=>esc((schemas.find(s=>s.id===r.typeVersionId)?.label??'')+' · '+r.typeVersionId)},
      {label:'Поля',value:r=>esc(Object.entries(r.customValues).map(([id,value])=>(filterNames.find(([key])=>key===id)?.[1]??id)+' = '+(typeof value==='boolean'?(value?'Да':'Нет'):value)).join(' · '))}],filtered)}
    ${data.nextCursor?`<a href="/config?${esc(new URLSearchParams([...params.entries()].filter(([key])=>key!=='cursor').concat([['cursor',data.nextCursor]])))}" data-nav>Следующая страница</a>`:''}
    ${branches?`<details><summary>Зарегистрировать оборудование</summary><form id="equipmentCreate"><div class="row">
       ${field('Отделение','facilityId','',{type:'select',options:options(branches.items,'Выберите отделение'),required:true})}
       ${field('Тип','typeVersionId','',{type:'select',options:options(types,'Выберите тип'),required:true})}</div>
       <div class="row" id="equipmentCustom"></div><button class="btn">Зарегистрировать</button></form></details>`:''}</section>`;
}

export async function configPage(ui) {
  const {api,has,esc,field,table,params,session} = ui;
  const scope = {region:session.region};
  const canWrite = has('config.write',scope), canPublish = has('config.publish',scope);
  const equipmentVisible = has('equipment.write') || has('config.write');
  const [config,equipment,branches] = await Promise.all([api('/config'),equipmentVisible?api('/equipment?'+params):null,has('equipment.write')?api('/branches?limit=200'):null]);
  const versions = [...config.drafts.filter(r=>r.state==='draft'),...config.versions];
  await ui.setPage(`<div class="pagehead"><div><h1>Справочники</h1><p>Датированные версии типов и полей</p></div></div>
    <section class="card"><h2>Версии</h2>${table([
      {label:'Название',value:r=>`<details><summary>${esc(r.label)} · ${esc(r.id)}</summary><pre>${esc(JSON.stringify(r.definition,null,2))}</pre>${r.preview_hash?`<p>Хеш предпросмотра · <code>${esc(r.preview_hash)}</code></p>`:''}</details>`},
      {label:'Вид',value:r=>esc(kinds.find(([key])=>key===r.kind)?.[1]??r.kind)},{label:'Версия',key:'version'},
      {label:'Действие',value:r=>esc(r.effective_from+' — '+(r.effective_to??'открыто'))+
        (r.successor_id?`<br>Преемник · ${esc(r.successor_id)}<br>Событие · ${esc(r.closure_event_id)}`:'')},
      {label:'Состояние',value:r=>ui.statusBadge(r.state)},{label:'Автор',key:'actor_id'},{label:'Опубликовал',key:'approver_id'},
      {label:'Управление',value:r=>{
        const actions = [...(canWrite&&r.state==='draft'?[['preview','Предпросмотр']]:[]),
          ...(canPublish&&r.state==='draft'&&r.preview_hash?[['publish','Опубликовать']]:[]),
          ...(canPublish&&r.state==='published'?[['retire','Снять с действия']]:[])];
        const predecessor = actions.some(([a])=>a==='publish') && config.versions.find(old=>
          old.kind===r.kind && old.key===r.key && old.definition.menuId===r.definition.menuId &&
          old.state==='published' && !old.effective_to && old.effective_from<r.effective_from);
        const handoff = predecessor ? field('Закрыть с '+r.effective_from,'predecessorId','',{type:'select',
          options:[['','Сохранить открытым'],[predecessor.id,predecessor.label+' · '+predecessor.id]]}) : '';
        return actions.length?`<form id="cfg-${esc(r.id)}">${actions.some(([a])=>a==='retire')?field('Причина снятия','reason','',{required:true}):''}${handoff}
          ${actions.map(([key,label])=>`<button class="btn small" name="action" value="${key}">${label}</button>`).join(' ')}</form>`:'—';
      }}],versions)}</section>
    ${canWrite?`<section class="card space-before"><h2>Подготовить тип или новую версию</h2>${definitionForm(ui)}</section>`:''}
    ${equipment?equipmentPanel(ui,config,equipment,branches):''}`);
  bindDefinition(ui);
  for (const r of versions) ui.bindForm('#cfg-'+CSS.escape(r.id),async v=>{
    const receipt = await ui.mutate('/config/'+encodeURIComponent(r.id)+'/action',{action:v.action||'preview',previewHash:v.action==='publish'?r.preview_hash:null,reason:v.reason||null,...(v.action==='publish'&&v.predecessorId?{predecessorId:v.predecessorId}:{})},r.version);
    ui.refresh({preview:'Предпросмотр сохранён',publish:'Версия опубликована',retire:'Версия снята с действия'}[v.action||'preview'],receipt);
  });
  ui.bindForm('#equipmentFilter',async v=>ui.navTo('/config'+(v.fieldId?'?'+new URLSearchParams({field:v.fieldId+':eq:'+v.value}):'')));
  const equipmentForm = document.querySelector('#equipmentCreate');
  if (!equipmentForm) return;
  const schema = () => config.versions.find(r=>r.id===equipmentForm.elements.typeVersionId.value)?.definition.fields??[];
  equipmentForm.elements.typeVersionId.onchange = () => document.querySelector('#equipmentCustom').innerHTML = typedFields(ui,schema());
  ui.bindForm('#equipmentCreate',async v=>ui.refresh('Оборудование зарегистрировано',await ui.mutate('/equipment',{
    facilityId:v.facilityId,typeVersionId:v.typeVersionId,customValues:typedValues(schema(),v)
  })));
}
