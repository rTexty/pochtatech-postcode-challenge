import { ids } from './interface-data.js';

const payers = [['post','Почта России'],['landlord','Арендодатель']];
const yes = {type:'select',options:[['false','Нет'],['true','Да']]};
const req = {required:true};
const tariffKind = {type:'select',options:[['tariff','Тариф'],['rights','Права плательщика']]};

function tariffFields(field) {
  return field('Ключ тарифа','menuId','',req)+field('Категория','category','flat',req)+field('Единица','unit','kWh',req)+
    field('Регистр','register','main',req)+field('Ставка, коп. за единицу','rateK','',req)+field('Фиксированная плата, коп.','fixedK','0',req)+
    field('Накопление','accumulation','billing_period',{type:'select',options:[['slice','Интервал'],['billing_period','Расчётный период']]})+
    field('НДС','vatMode','inclusive',{type:'select',options:[['inclusive','Включён'],['exclusive','Отдельно']]})+
    field('Доля НДС','vatRate','0',req)+field('Налоговая группа','taxableGroup','energy',req);
}

const rights = [['Adjust','Корректировка'],['Post','Проведение'],['Switch','Смена тарифа'],['Repair','Ремонт']];
function rightsFields(field) {
  return field('Граница учёта','boundary','branch')+
    field('Аренда','lease','variable',{type:'select',options:[['fixed','Фиксированная'],['variable','Переменная']]})+
    payers.map(([payer,label])=>`<fieldset><legend>${label}</legend><div class="row">${field('Доля от 0 до 1',payer+'Share','0')}${
      rights.map(([key,name])=>field(name,payer+key,'false',yes)).join('')}</div></fieldset>`).join('');
}

function termsBody(v) {
  const {kind,effectiveFrom,reason} = v;
  const terms = kind==='rights'?{
    boundary:v.boundary,lease:v.lease,payers:payers.filter(([p])=>Number(v[p+'Share'])>0).map(([payer])=>({
      payer,share:v[payer+'Share'],...Object.fromEntries(rights.map(([key])=>['can'+key,v[payer+key]==='true']))
    }))
  }:{
    menuId:v.menuId,category:v.category,unit:v.unit,fixedK:v.fixedK,demand:null,eligibility:null,
    energy:{accumulation:v.accumulation,registers:[{register:v.register,tiers:[{through:null,rateK:v.rateK}]}]},
    vat:{mode:v.vatMode,rate:v.vatRate,taxableGroup:v.taxableGroup}
  };
  return {kind,effectiveFrom,effectiveTo:v.effectiveTo||null,reason,evidenceIds:ids(v.evidenceIds),terms};
}

function rightsHistory(ui, page) {
  const {esc,table,statusBadge} = ui;
  return table([
    {label:'Версия',value:r=>esc(r.id+' · № '+r.version)},
    {label:'Период (конец исключён)',value:r=>esc(r.effectiveFrom+' — '+(r.effectiveTo??'открыто'))},
    {label:'Статус',value:r=>statusBadge(r.state)},
    {label:'Договорные права',value:r=>`<details><summary>${esc(r.terms.boundary)} ·
      ${r.terms.lease==='fixed'?'фиксированная аренда':'переменная аренда'}</summary><ul>${r.terms.payers.map(p=>
        `<li>${esc(payers.find(([key])=>key===p.payer)?.[1]??p.payer)} · доля ${esc(p.share)} ·
        ${esc(rights.filter(([key])=>p['can'+key]).map(([,label])=>label).join(', ')||'разрешений нет')}</li>`).join('')}</ul></details>`},
    {label:'Документы',value:r=>r.evidenceIds.map(id=>`<a href="/api/evidence/${encodeURIComponent(id)}/download">${esc(id)}</a>`).join(' · ')},
    {label:'Аудит',value:r=>`${esc(r.reason)}<br>${esc(r.actorId)} · ${esc(r.approverId??'—')}<br>${esc(r.eventIds.join(' · '))}`},
  ],page.items,'На выбранную дату записей нет');
}

function termsPageLink(esc, params, key, cursor) {
  if (!cursor) return '';
  const next = new URLSearchParams(params);
  next.set(key,cursor);
  return `<a href="/tariffs?${esc(next)}" data-nav>Следующая страница</a>`;
}

export async function termsDesk(ui) {
  const {api,field,has,esc,table,params,session} = ui;
  const account = params.get('accountId')??'';
  const route = '/accounts/'+encodeURIComponent(account);
  if (!['accounts.read','terms.write','terms.publish'].some(cap=>has(cap))) return {html:'',bind(){}};
  const accounts = (await api('/accounts?limit=200')).items;
  const picked = accounts.find(r=>r.id===account);
  const scope = {region:session.region,accountId:account,facilityId:picked?.facilityId,resource:picked?.resource};
  const read = ['post','landlord'].every(payer=>has('accounts.read',{...scope,payer}));
  const effectiveOn = params.get('effectiveOn')??'';
  const rightsQuery = new URLSearchParams({kind:'rights'});
  if (effectiveOn) rightsQuery.set('effectiveOn',effectiveOn);
  if (params.has('rightsCursor')) rightsQuery.set('cursor',params.get('rightsCursor'));
  const tariffQuery = new URLSearchParams();
  if (params.has('tariffCursor')) tariffQuery.set('cursor',params.get('tariffCursor'));
  const [versions, rightsVersions] = picked&&read
    ? await Promise.all([api(route+'/tariffs?'+tariffQuery),api(route+'/terms?'+rightsQuery)])
    : [null,null];
  const drafts = [...(versions?.items??[]),...(rightsVersions?.items??[])].filter(r=>r.state==='draft');
  const afterChange = '/tariffs?'+new URLSearchParams({accountId:account});
  const maker = Boolean(account&&has('terms.write',scope)), checker = Boolean(account&&has('terms.publish',scope));
  const html = `<section class="card space-before"><h2>Тарифы и права по лицевому счёту</h2>
    <form id="termsAccount" class="reportbar">${field('Лицевой счёт','accountId',account,{type:'select',options:[['','Выберите счёт'],...accounts.map(r=>[r.id,r.id+' · '+r.facilityId])],required:true})}
    ${field('Права на дату','effectiveOn',effectiveOn,{type:'date'})}<button class="btn">Открыть</button></form>
    ${versions?`<h3>История тарифов</h3>${table([{label:'Версия',value:r=>esc(r.id+' · № '+r.version)},
    {label:'Действие',value:r=>esc(r.effectiveFrom+' — '+(r.effectiveTo??'открыто'))},{label:'Статус',value:r=>ui.statusBadge(r.state)},
    {label:'Условия',value:r=>`<details><summary>Ставки и начисления</summary><pre>${esc(JSON.stringify(r.terms,null,2))}</pre></details>`},
    {label:'Документы',value:r=>r.evidenceIds.map(id=>`<a href="/api/evidence/${encodeURIComponent(id)}/download">${esc(id)}</a>`).join(' · ')}],versions.items)}${termsPageLink(esc,params,'tariffCursor',versions.nextCursor)}`:''}
    ${rightsVersions?`<h3>История договорных прав</h3>${rightsHistory(ui,rightsVersions)}${termsPageLink(esc,params,'rightsCursor',rightsVersions.nextCursor)}`:''}
    ${maker?`<details><summary>Подготовить датированные условия</summary><form id="termsDraft"><div class="row">
       ${field('Вид условий','kind','tariff',tariffKind)}${field('Действует с','effectiveFrom','',{type:'date',required:true})}
       ${field('Действует до (исключая)','effectiveTo','',{type:'date'})}${field('Документы счёта, ID','evidenceIds','',req)}${field('Причина','reason','',req)}</div>
       <div class="row" id="tariffFields">${tariffFields(field)}</div><div id="rightsFields" hidden>${rightsFields(field)}</div>
       <button class="btn primary">Сохранить черновик</button><p role="status"></p></form></details>`:''}
    ${checker&&drafts.length?`<details><summary>Независимая публикация</summary>
       <form id="termsPublish" class="reportbar">${field('Черновик','draftId','',{type:'select',required:true,
         options:[['','Выберите проверенный черновик'],...drafts.map(r=>[r.id,r.id+' · № '+r.version+' · '+r.effectiveFrom])]})}
       <label><input type="checkbox" required> Условия и документы сверены</label>
       <button class="btn primary">Опубликовать</button></form></details>`:''}</section>`;
  return {html,bind(){
    ui.bindForm('#termsAccount',async v=>ui.navTo('/tariffs?'+new URLSearchParams(v)));
    const form = document.querySelector('#termsDraft');
    if (form) {
      const sync = () => {
        for (const [id,active] of [['tariffFields',form.elements.kind.value==='tariff'],['rightsFields',form.elements.kind.value==='rights']]) {
          const group = document.getElementById(id); group.hidden=!active;
          for (const input of group.querySelectorAll('input,select')) input.disabled=!active;
        }
      };
      sync();
      form.elements.kind.onchange=sync;
    }
    ui.bindForm('#termsDraft',async v=>ui.refresh('Черновик условий сохранён',await ui.mutate(route+'/terms',termsBody(v)),afterChange));
    ui.bindForm('#termsPublish',async v=>ui.refresh('Условия опубликованы',await ui.mutate(route+'/terms/publish',{draftId:v.draftId},drafts.find(r=>r.id===v.draftId).version),afterChange));
  }};
}

const grantFilters = ['actor', 'capability', 'accountId', 'payer'];
const regionNames = { north: 'Север', south: 'Юг' };
const scopeText = (singular, plural) => [...new Set([singular, plural].flat().filter(Boolean))].join(', ');

function grantScopeLabel(grant) {
  const { scope, region } = grant;
  const accounts = scopeText(scope.accountId, scope.accounts);
  const facilities = scopeText(scope.facilityId, scope.facilities);
  return [
    'Регион: ' + (regionNames[region] ? regionNames[region] + ' (' + region + ')' : region),
    accounts && 'Счета: ' + accounts,
    facilities && 'Отделения: ' + facilities,
    scope.payer && 'Плательщики: ' + [scope.payer].flat().map(key => {
      const name = payers.find(([id])=>id===key)?.[1];
      return name ? name + ' (' + key + ')' : key;
    }).join(', '),
    scope.resource && 'Ресурсы: ' + [scope.resource].flat().join(', '),
  ].filter(Boolean).join(' · ');
}

export async function grantsPanel(ui) {
  const {session,has,esc,field,api,table,params} = ui;
  const empty = {html:'',bind(){}};
  if (!has('grant.manage')) return empty;
  const filters = new URLSearchParams([...params].filter(([key,value])=>grantFilters.includes(key) && value));
  const query = new URLSearchParams(filters);
  if (params.has('grantCursor')) query.set('cursor',params.get('grantCursor'));
  let directory;
  try {
    directory = await api('/grants?'+query);
  } catch (error) {
    if (error.status === 403) return empty;
    throw error;
  }

  const auditLink = id => '/audit?'+new URLSearchParams({entityId:id});
  const audit = has('audit.read',{region:session.region});
  const canIssue = has('grant.manage',{region:session.region});
  const next = new URLSearchParams(filters);
  if (directory.nextCursor) next.set('grantCursor',directory.nextCursor);
  const html = `<section class="card space-before"><h2>Доступ</h2>
    <h3>Действующие права, доступные для отзыва</h3>
    <form id="grantSearch" class="reportbar">
      ${field('Логин или ID сотрудника','actor',filters.get('actor')??'')}
      ${field('Код полномочия','capability',filters.get('capability')??'')}
      ${field('ID счёта','accountId',filters.get('accountId')??'')}
      ${field('Плательщик','payer',filters.get('payer')??'',{type:'select',options:[['','Все'],...payers]})}
      <button class="btn">Найти права</button>
      <a href="/audit" data-nav>Сбросить поиск</a>
    </form>
    ${table([{label:'Сотрудник',value:r=>esc(r.name+' · '+r.login+' · '+r.userId)},
      {label:'Полномочие',key:'capability'},{label:'Область действия',value:r=>esc(grantScopeLabel(r))},
      {label:'ID права',key:'id'},{label:'Начало, UTC',key:'validFrom'},{label:'Конец, UTC',key:'validTo'},
      {label:'События',value:r=>audit&&r.eventIds.length?`<a href="${esc(auditLink(r.id))}" data-nav>${esc(r.eventIds.join(' · '))}</a>`
        :esc(r.eventIds.join(' · ')||'—')}],directory.items)}
    ${directory.nextCursor?`<a href="/audit?${esc(next)}" data-nav>Следующая страница прав</a>`:''}
    ${audit?`<form id="grantAudit" class="reportbar">${field('ID права для поиска в журнале','entityId',params.get('entityId')??'')}
      <button class="btn">Найти события</button></form>`:''}
    <div class="grid two">${canIssue?`<form id="grantIssue"><h3>Выдать право записывать посетителей</h3>
      <p>Регион · ${esc(regionNames[session.region]??session.region)}</p>
      ${field('Сотрудник, ID','userId','',req)}${field('Действует до, UTC','validTo','',{hint:'Например, 2027-01-01T00:00:00.000Z'})}
      ${field('Основание','reason','',req)}<button class="btn primary">Выдать право</button></form>`:''}
    ${directory.items.length?`<form id="grantRevoke"><h3>Отозвать право</h3>
      ${field('Действующее право','grantId','',{type:'select',required:true,options:[['','Выберите право'],
        ...directory.items.map(r=>[r.id,r.login+' ('+r.userId+') · '+r.capability+' · '+grantScopeLabel(r)+' · '+r.id])]})}
      ${field('Основание','reason','',req)}<button class="btn">Отозвать</button></form>`:''}</div></section>`;
  return {html,bind(){
    ui.bindForm('#grantSearch',async values=>{
      const search = new URLSearchParams(grantFilters.flatMap(key=>values[key]?.trim()?[[key,values[key].trim()]]:[]));
      return ui.navTo(search.size?'/audit?'+search:'/audit');
    });
    ui.bindForm('#grantAudit',async v=>ui.navTo(v.entityId?auditLink(v.entityId):'/audit'));
    ui.bindForm('#grantIssue',async v=>ui.refresh('Право выдано',await ui.mutate('/grants',{userId:v.userId,
      capability:'visitors.write',scope:{region:session.region},validTo:v.validTo||null,reason:v.reason}),'/audit'));
    ui.bindForm('#grantRevoke',async v=>{
      const grant = directory.items.find(r=>r.id===v.grantId);
      const receipt = await ui.mutate('/grants/'+encodeURIComponent(grant.id)+'/revoke',{reason:v.reason},grant.version);
      return ui.refresh('Право отозвано',receipt,audit?auditLink(grant.id):'/audit');
    });
  }};
}
