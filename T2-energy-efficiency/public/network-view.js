import { activeTypes } from './facilities.js';

export function sourceRefs(ui, refs = []) {
  return refs.map(ref => {
    const label = ui.esc(ref.id + (ref.version == null ? '' : ' · версия '+ref.version));
    return ref.evidenceId ? `<a href="/api/evidence/${encodeURIComponent(ref.evidenceId)}/download">${label}</a>` : label;
  }).join(' · ') || 'н/д';
}

export async function networkPage(ui) {
  const {api,params,esc,field,table,money,num,has,session} = ui;
  const [data,config] = await Promise.all([api('/network?'+params),api('/config')]);
  const c = data.context, period = c.periodFrom+' — '+c.periodTo;
  const resources = activeTypes(config,'resource',c.periodFrom);
  const types = [...new Map(activeTypes(config,'branch').map(r=>[r.key,r.label]))];
  const chart = data.items.filter(r=>r.coverage.valid&&r.quantity!==null).slice(0,8);
  const max = Math.max(1,...chart.map(r=>Number(r.quantity)));
  const exportAllowed = has('report.create',{region:c.region})&&has('export',{region:c.region});
  const hasMoney = data.coverage.payableEligible>0;
  const next = new URLSearchParams(params);
  if (data.nextCursor) next.set('cursor',data.nextCursor);
  await ui.setPage(`<div class="pagehead"><div><h1>Сеть</h1><p>Потребление, покрытие и сравнение периодов</p></div></div>
    ${ui.context([['Период',period],['Срез',c.asOf],['Ревизия',c.revision]])}
    <section class="card"><form id="networkFilter" class="row">
      ${field('Регион','region',c.region,{type:'select',options:[[session.region,session.region==='north'?'Север':'Юг']]})}
      ${field('Тип','type',c.type??'',{type:'select',options:[['','Все типы'],...types]})}
      ${field('Ресурс','resource',c.resource,{type:'select',options:resources.map(r=>[r.key,r.label])})}
      ${[['periodFrom','Период с'],['periodTo','Период до'],['compareFrom','Сравнить с'],['compareTo','Сравнить до']].map(([key,label])=>field(label,key,c[key],{type:'date',required:true})).join('')}
      <button class="btn primary">Применить</button>
    </form></section>
    <section class="card space-before"><h2>Покрытие по выбранным фильтрам</h2>
    <p>Достоверно ${data.coverage.valid} из ${data.coverage.applicable} применимых · количество ${num(data.totals.quantity)} · на м² ${num(data.totals.perM2)} (${data.coverage.perM2Eligible} строк) · на посетителя ${num(data.totals.perVisitor)} (${data.coverage.perVisitorEligible} строк)</p>
    ${hasMoney?`<p>К оплате ${money(data.totals.payableK)} · ${data.coverage.payableEligible} строк с суммой · изменение ${money(data.totals.deltaK)} (${data.coverage.comparisonEligible} сопоставимых)</p>`:''}
    <button class="btn" id="compareNetworkPeriods">Сопоставить итоги двух периодов</button><div id="periodComparison" role="status"></div>
    ${chart.length?`<figure><figcaption>Потребление первых ${chart.length} достоверных строк страницы · ${esc(chart[0].unit)}</figcaption>
      <ul class="usage-chart">${chart.map(r=>`<li><span>${esc(r.facilityId)}</span><meter min="0" max="${max}" value="${Number(r.quantity)}" aria-label="Потребление ${esc(r.facilityId)}"></meter><span>${num(r.quantity)}</span></li>`).join('')}</ul></figure>`:''}
    ${table([{label:'Отделение',value:r=>`<a href="/branches/${encodeURIComponent(r.facilityId)}?${esc(new URLSearchParams({network:params.toString()}))}" data-nav>${esc(r.facilityId)}</a>`},
    {label:'Количество',value:r=>r.coverage.applicable?num(r.quantity):'Неприменимо'},
    ...(hasMoney?[{label:'К оплате',value:r=>money(r.payableK)},{label:'Изменение',value:r=>money(r.deltaK)}]:[]),
    {label:'На м²',value:r=>num(r.perM2)},{label:'На посетителя',value:r=>r.perVisitorReason==='zero_visitors'?'н/д · 0 посетителей':num(r.perVisitor)},
    {label:'Рост ≥10%',value:r=>r.increaseFlag?'Да':'—'},{label:'Основания',value:r=>`<details><summary>Источники</summary><p>${sourceRefs(ui,r.sourceRefs)}</p><p>${esc(r.exclusionReasons.join(' · '))}</p></details>`}],data.items,'По выбранным фильтрам строк нет. Измените период, ресурс или тип отделения; если фильтры верны, запросите показания, условия оплаты или доступ у регионального руководителя. Отсутствие строк не означает нулевой расход.')}
    <p>Строк по фильтрам · ${data.total}</p>${data.nextCursor?`<a class="btn" href="/network?${esc(next)}" data-nav>Следующая страница</a>`:''}
    ${exportAllowed?'<div class="actions"><button class="btn" id="repCsv">Отчёт CSV</button><button class="btn" id="repXlsx">Отчёт XLSX</button></div><div id="networkReport" role="status"></div>':''}</section>`);
  ui.bindForm('#networkFilter',async v=>ui.navTo('/network?'+new URLSearchParams(Object.entries(v).filter(([,value])=>value))));
  document.querySelector('#compareNetworkPeriods')?.addEventListener('click',async event=>{
    const button = event.currentTarget;
    button.disabled = true;
    try {
      const previousQuery = new URLSearchParams({
        periodFrom:c.compareFrom,periodTo:c.compareTo,compareFrom:c.periodFrom,compareTo:c.periodTo,
        region:c.region,resource:c.resource,limit:'1'
      });
      if (c.type) previousQuery.set('type',c.type);
      const previous = await api('/network?'+previousQuery);
      if (previous.context.revision !== c.revision) throw new Error('Ревизия изменилась. Обновите срез для сравнения.');
      const rows = [data,previous].map(result=>({ ...result.totals, coverage:result.coverage,
        period:result.context.periodFrom+' — '+result.context.periodTo }));
      document.querySelector('#periodComparison').innerHTML = table([{label:'Период',key:'period'},
        {label:'Покрытие',value:r=>esc(r.coverage.valid+'/'+r.coverage.applicable)},
        {label:'Количество',value:r=>r.coverage.valid?num(r.quantity):'н/д'},
        {label:'На м²',value:r=>num(r.perM2)},{label:'На посетителя',value:r=>num(r.perVisitor)},
        ...(rows.some(r=>r.coverage.payableEligible)?[{label:'К оплате',value:r=>money(r.payableK)}]:[])],rows);
    } catch (error) { ui.showError(error); } finally { button.disabled=false; }
  });
  for (const format of ['csv','xlsx']) document.querySelector(format==='csv'?'#repCsv':'#repXlsx')?.addEventListener('click',async event=>{
    const button = event.currentTarget;
    button.disabled = true;
    try {
      const {periodFrom,periodTo,compareFrom,compareTo,region,type,resource}=c;
      const r = await ui.mutate('/reports',{kind:'network',format,context:{periodFrom,periodTo,compareFrom,compareTo,region,type,resource},targetId:null});
      const endpoint = '/reports/'+encodeURIComponent(r.result.reportId);
      const report = await api(endpoint);
      document.querySelector('#networkReport').innerHTML = `<p>Снимок ${esc(r.result.reportId)} · ревизия ${esc(report.manifest?.revision??report.revision??'н/д')} · SHA-256 <code>${esc(r.result.sha256)}</code></p><a href="/api${endpoint}/download">Скачать снимок</a>`;
    } catch(e) { ui.showError(e); } finally { button.disabled = false; }
  });
}
