import { sourceRefs } from './network-view.js';

const payerNames = {post:'Почта России',landlord:'Арендодатель'};
export function financialHistory(ui) {
  const {field,esc,money,table,api,mutate,has} = ui;
  const canRead = has('accounts.read');
  const canExport = ['report.create','export','finance.settlements.export'].every(cap=>has(cap,{region:ui.session.region}));
  const reportFilters = [['postedFrom','Проведено с, UTC'],['postedTo','Проведено до, UTC (исключая)'],
    ['periodFrom','Расчётный период с'],['periodTo','Расчётный период до']];
  const html = `${canRead?`<section class="card space-before"><h2>История счёта и проводок</h2>
    <form id="invoiceAt" class="reportbar">${field('Счёт, ID','invoiceId','inv-P1-202611',{required:true})}
    ${field('Ревизия (пусто — текущая)','revision','',{type:'number'})}<button class="btn">Открыть</button></form><div id="invoiceAtResult" role="status"></div></section>`:''}
    ${canExport?`<section class="card space-before"><h2>Выгрузка проведённых корректировок</h2><form id="settlementReport">
       <div class="row">${field('Лицевой счёт','accountId')}${field('Плательщик','payer','',{type:'select',options:[['','Все доступные'],...Object.entries(payerNames)]})}
       ${reportFilters.map(([key,label])=>field(label,key,'',{type:key.startsWith('period')?'date':'text'})).join('')}
       ${field('Формат','format','csv',{type:'select',options:[['csv','CSV'],['xlsx','Excel']]})}</div>
       <button class="btn primary">Сформировать снимок</button></form><div id="settlementReportResult" role="status"></div></section>`:''}`;
  return {html,bind(){
    ui.bindForm('#invoiceAt',async v=>{
      const invoice = await api('/invoices/'+encodeURIComponent(v.invoiceId)+(v.revision?'?'+new URLSearchParams({revision:v.revision}):''));
      const allocation = Object.entries(invoice.allocations?.billed??{}).map(([payer,billed])=>({payer,billed,replayed:invoice.allocations?.replayed?.[payer]}));
      const rows = table([{label:'Плательщик',value:r=>esc(payerNames[r.payer]??r.payer)},{label:'Начислено',value:r=>money(r.billed)},
        {label:'По пересчёту',value:r=>money(r.replayed)}],allocation);
      const entries = table([{label:'Проводка',key:'id'},{label:'Строка счёта',key:'invoiceLineId'},{label:'Плательщик',value:r=>esc(payerNames[r.payer]??r.payer)},
        {label:'Изменение',value:r=>money(r.amountK)},{label:'Проведено',value:r=>ui.dt(r.postedAt)},
        {label:'Сторнирует',key:'reversesEntryId'},{label:'Документ',value:r=>r.evidenceId?sourceRefs(ui,[{id:r.evidenceId,evidenceId:r.evidenceId}]):'н/д'}],invoice.entries);
      const lines = table([{label:'Строка',key:'id'},{label:'Количество',value:r=>esc(r.quantity??'н/д')+' '+esc(r.unit??'')},
        {label:'Пересчёт',value:r=>money(r.replayedK)},{label:'Источники',value:r=>sourceRefs(ui,r.sourceRefs)}],invoice.lines);
      document.querySelector('#invoiceAtResult').innerHTML = `<p>${esc(invoice.invoiceId)} · ревизия ${esc(invoice.revision)} · ${esc(invoice.periodFrom)} — ${esc(invoice.periodTo)}</p>`+
        rows+entries+(invoice.lines?`<h3 class="space-before">Строки пересчёта</h3>${lines}<p>Источники счёта · ${sourceRefs(ui,invoice.sourceRefs)}</p>`:'');
    });
    ui.bindForm('#settlementReport',async v=>{
      const {format,...filters} = v;
      const receipt = await mutate('/reports',{kind:'settlements',format,targetId:null,
        context:Object.fromEntries(Object.entries(filters).filter(([,value])=>value))});
      const path = '/reports/'+encodeURIComponent(receipt.result.reportId);
      const report = await api(path);
      document.querySelector('#settlementReportResult').innerHTML = `<p>Ревизия ${esc(report.revision)} · срез ${esc(report.asOf)} · SHA-256 <code>${esc(report.sha256)}</code></p>
      <details><summary>Манифест снимка</summary><pre>${esc(JSON.stringify(report.manifest,null,2))}</pre></details><a class="btn" href="/api${path}/download">Скачать снимок</a>`;
    });
  }};
}
