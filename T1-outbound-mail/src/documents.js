import { renderQr } from './qr.js';
import { digestCanonical, iso, sha256Text } from './canonical.js';

export function esc(value) {
  return String(value ?? '').replace(/[&<>'"]/g, (char) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', "'": '&#39;', '"': '&quot;' }[char]));
}

function baseStyle(pageRule) {
  return `<style>
@font-face{font-family:'Golos Text';src:url('/assets/GolosText.ttf') format('truetype');font-display:swap}
*{box-sizing:border-box}body{font-family:'Golos Text',system-ui,sans-serif;color:#000;margin:0;background:#fff;font-size:12px}
.sheet{margin:0 auto;padding:8mm;border:0;page-break-after:always;position:relative;box-decoration-break:clone}.label-sheet{width:100mm;height:70mm;padding:4mm;border:0;display:flex;flex-direction:column;overflow:hidden}.a4-sheet{width:210mm;min-height:297mm;padding:12mm}
h1,h2{margin:0 0 3mm;font-size:16px;line-height:1.2}h1{font-size:18px}.label-sheet h1{font-size:15px;margin-bottom:2mm}.grid{display:grid;grid-template-columns:1fr 1fr;gap:2mm 5mm}.row{display:flex;justify-content:space-between;gap:3mm;border-bottom:.2mm solid #999;padding:1mm 0}.label-sheet .row{padding:.55mm 0;gap:2mm}.label-meta{font-size:10.2px;line-height:1.22}
strong{font-weight:700}.muted{color:#333}.mark{font-size:8px;text-align:right;white-space:normal}.demo{font-weight:700;font-size:9px}.label-foot{display:flex;justify-content:space-between;align-items:flex-end;gap:3mm;margin-top:auto;border-top:.4mm solid #000;padding-top:1.5mm}.a4-sheet .demo{margin-top:3mm;border-top:.4mm solid #000;padding-top:2mm}.a4-sheet .mark{position:absolute;right:12mm;bottom:7mm;font-size:9px}
table{border-collapse:collapse;width:100%;font-size:11px}th,td{border:.25mm solid #000;padding:1.5mm;vertical-align:top;text-align:left;overflow-wrap:anywhere}th{font-weight:700}.num{text-align:right;font-variant-numeric:tabular-nums}code{font-family:'Golos Text',system-ui,sans-serif;overflow-wrap:anywhere;word-break:break-all}.final-block{break-inside:avoid;page-break-inside:avoid}
.watermark{position:absolute;inset:35% 0 auto;text-align:center;font-size:28px;font-weight:700;color:#777;transform:rotate(-15deg);opacity:.45;pointer-events:none}
${pageRule}
@media screen{body{background:#e8edf5}.sheet{background:#fff;box-shadow:0 2mm 8mm rgba(0,0,0,.18);margin:8mm auto}.printbar{position:sticky;top:0;background:#15243b;color:#fff;padding:8px 12px;font-family:'Golos Text',system-ui,sans-serif}.printbar button{min-height:36px;font-size:15px}}
@media print{.printbar{display:none}.sheet{box-shadow:none;margin:0}}
</style>`;
}

export function htmlDocument(title, body, extraClass = '') {
  const pageRule = extraClass === 'label-page'
    ? '@page{size:100mm 70mm;margin:0}'
    : '@page{size:A4 portrait;margin:0}';
  return `<!doctype html><html lang="ru"><head><meta charset="utf-8"><title>${esc(title)}</title>${baseStyle(pageRule)}</head><body class="${extraClass}">${body}</body></html>`;
}

function labelPages(input, attempt = null) {
  const pageMark = `Документ ${esc(input.docId)} · рев. ${input.revision}${attempt ? ` · попытка ${esc(attempt.attemptId)}` : ''} · стр. 1`;
  const watermark = attempt?.mode === 'archive' ? '<div class="watermark">Архивная копия · не для отгрузки</div>' : '';
  return [`<section class="sheet label-sheet">${watermark}
<h1>Ярлык ёмкости ${esc(input.bin.token)}</h1>
<div class="grid label-meta">
<div class="row"><span>ОПС</span><strong>${esc(input.office)}</strong></div>
<div class="row"><span>Смена</span><strong>${esc(input.batchId)}</strong></div>
<div class="row"><span>Номер</span><strong>${esc(input.bin.number ?? '—')}</strong></div>
<div class="row"><span>Пломба</span><strong>${esc(input.bin.seal ?? '—')}</strong></div>
<div class="row"><span>Тип вложимого</span><strong>${esc(input.bin.contentType ?? '—')}</strong></div>
<div class="row"><span>Ёмкость</span><strong>${esc(input.bin.type ?? '—')} · ${esc(input.bin.model)}</strong></div>
<div class="row"><span>Направление</span><strong>${esc(input.bin.containerDir)}</strong></div>
<div class="row"><span>Мест</span><strong class="num">${input.items.length}</strong></div>
<div class="row"><span>Нетто / брутто</span><strong class="num">${input.netG} г / ${input.grossG} г</strong></div>
<div class="row"><span>Ревизия</span><strong>${input.revision}</strong></div>
</div>
<div class="label-foot"><p class="demo">Демонстрация · вымышленные данные · ${esc(input.datasetLabel)}</p>
<div class="mark">${pageMark}</div></div>
</section>`];
}

export function renderLabelDocument(input) {
  const body = `<div class="printbar"><strong>Предпросмотр ярлыка</strong> · контролируемая печать выполняется только из персональной ссылки попытки</div>${labelPages(input).join('')}`;
  const html = htmlDocument(`Ярлык ${input.bin.token}`, body, 'label-page');
  return { html, pageCount: 1 };
}

function formRows(input) {
  return input.bins.map((bin) => `<tr><td>${esc(bin.token)}</td><td>${esc(bin.number ?? '—')}</td><td>${esc(bin.labelDocId)} / ${bin.labelRevision}</td><td>${esc(bin.waybillDir)}</td><td>${esc(bin.seal ?? '—')}</td><td class="num">${bin.itemCount}</td><td class="num">${bin.netG}</td><td class="num">${bin.grossG}</td></tr>`).join('');
}

function formPage(input, rows, pageNo, pageCount, attempt = null) {
  const pageMark = `Документ ${esc(input.docId)} · рев. ${input.revision}${attempt ? ` · попытка ${esc(attempt.attemptId)}` : ''} · стр. ${pageNo}`;
  const watermark = attempt?.mode === 'archive' ? '<div class="watermark">Архивная копия · не для отгрузки</div>' : '';
  return `<section class="sheet a4-sheet">${watermark}
<h1>Форма ф. 23а · накопительная ведомость</h1>
<div class="grid"><div class="row"><span>ОПС</span><strong>${esc(input.office)}</strong></div><div class="row"><span>Смена / дата</span><strong>${esc(input.batchId)} · ${esc(input.date)}</strong></div></div>
<table><thead><tr><th>Ёмкость</th><th>Номер</th><th>Ярлык / рев.</th><th>Направление накопительного</th><th>Пломба</th><th>Мест</th><th>Нетто, г</th><th>Брутто, г</th></tr></thead><tbody>${rows}</tbody></table>
${input.approvalId ? `<p>Разрешение на неполную выдачу ${esc(input.approvalId)} · остаются в реестре ${input.excludedCount}</p>` : ''}
${pageNo === pageCount ? `<table style="margin-top:4mm"><tbody><tr><th>Итого мест</th><td class="num">${input.totalItems}</td><th>Итого нетто</th><td class="num">${input.totalNetG} г</td><th>Итого брутто</th><td class="num">${input.totalGrossG} г</td></tr><tr><th>Сдал</th><td>________________________</td><th>Принял</th><td>________________________</td><th>Время</th><td>__________</td></tr></tbody></table>` : ''}
<p class="demo">Демонстрация · вымышленные данные · ${esc(input.datasetLabel)} · ревизия ${input.revision}</p>
<div class="mark">${pageMark}</div>
</section>`;
}

export function paginateFormRows(input, perPage = 8) {
  const rows = input.bins.map((bin) => `<tr><td>${esc(bin.token)}</td><td>${esc(bin.number ?? '—')}</td><td>${esc(bin.labelDocId)} / ${bin.labelRevision}</td><td>${esc(bin.waybillDir)}</td><td>${esc(bin.seal ?? '—')}</td><td class="num">${bin.itemCount}</td><td class="num">${bin.netG}</td><td class="num">${bin.grossG}</td></tr>`);
  const pages = [];
  for (let start = 0; start < Math.max(rows.length, 1); start += perPage) pages.push(rows.slice(start, start + perPage).join(''));
  return pages.length ? pages : [''];
}

export function renderForm23aDocument(input) {
  const pagesHtml = paginateFormRows(input).map((rows, index, pages) => formPage(input, rows, index + 1, pages.length));
  const body = `<div class="printbar"><strong>Предпросмотр ф. 23а</strong> · контролируемая печать выполняется только из персональной ссылки попытки</div>${pagesHtml.join('')}`;
  const html = htmlDocument(`Форма 23а ${input.batchId}`, body, 'a4-page');
  return { html, pageCount: pagesHtml.length };
}

export function renderPrintableDocument(documentRow, attempt) {
  const input = JSON.parse(documentRow.inputsJson);
  const withDocIds = { ...input, docId: documentRow.docId, revision: documentRow.revision };
  if (documentRow.kind === 'label') {
    const body = `<div class="printbar"><span>Контролируемая печать · попытка ${esc(attempt.attemptId)}</span> <button onclick="window.print()">Печать</button></div>${labelPages(withDocIds, attempt).join('')}`;
    return htmlDocument(`Печать ярлыка ${withDocIds.bin.token}`, body, 'label-page');
  }
  const pagesHtml = paginateFormRows(withDocIds).map((rows, index, pages) => formPage(withDocIds, rows, index + 1, pages.length, attempt));
  const body = `<div class="printbar"><span>Контролируемая печать · попытка ${esc(attempt.attemptId)}</span> <button onclick="window.print()">Печать</button></div>${pagesHtml.join('')}`;
  return htmlDocument(`Печать ф. 23а ${withDocIds.batchId}`, body, 'a4-page');
}

export function makeDocument(kind, subjectId, batchId, revision, templateId, input, generatedAt) {
  const completeInput = { schema: 1, ...input, batchId, revision };
  const inputDigest = digestCanonical(completeInput);
  const rendered = kind === 'label' ? renderLabelDocument({ ...completeInput, docId: input.docId ?? 'pending' }) : renderForm23aDocument({ ...completeInput, docId: input.docId ?? 'pending' });
  const renderHash = sha256Text(rendered.html);
  return {
    kind,
    subjectId,
    batchId,
    revision,
    templateId,
    inputsJson: JSON.stringify(completeInput),
    inputDigest,
    renderHash,
    renderBytes: Buffer.from(rendered.html, 'utf8'),
    pageCount: rendered.pageCount,
    generatedAt,
  };
}

export function renderPassportHtml(passport, qrText) {
  const rows = passport.due.map((entry) => `<tr><td>${esc(entry.itemId)}</td><td>${esc(entry.legId)}</td><td>${esc(entry.disposition)}</td></tr>`).join('');
  const bins = passport.bins.map((bin) => `<tr><td>${esc(bin.token)}</td><td>${esc(bin.waybillDir)}</td><td>${bin.itemCount}</td><td>${esc(bin.labelDocId)} / ${bin.labelRevision}</td><td>${esc(bin.copyId)}</td></tr>`).join('');
  const body = `<section class="sheet a4-sheet"><h1>Паспорт приёмки смены</h1>
<div class="grid"><div class="row"><span>ОПС</span><strong>${esc(passport.office)}</strong></div><div class="row"><span>Смена</span><strong>${esc(passport.batchId)} / рев. ${passport.batchRevision}</strong></div>
<div class="row"><span>Курьер</span><strong>${esc(passport.handoff.registeredName)}</strong></div><div class="row"><span>Время</span><strong>${esc(passport.handoff.handedAt)}</strong></div></div>
<h2>Основание передачи</h2><p>План ${esc(passport.planId)} · ${esc(passport.planDigest)}<br>Накладная ${esc(passport.form23a?.docId)}, версия ${esc(passport.form23a?.revision)} · копия ${esc(passport.form23a?.copyId)}<br>Передача ${esc(passport.handoff.receiptId)} · ${passport.handoff.mode==='partial'?'частичная':'полная'}</p>
${passport.exclusionManifest?.length?`<h2>Остаются в отделении</h2><p>Политика исключения ${esc(passport.partialPolicy?.policyId)} · разрешение ${esc(passport.handoff.approvalId)}</p><table><tr><th>Отправление</th><th>Владелец</th><th>Причина и место</th><th>Основание</th></tr>${passport.exclusionManifest.map(x=>`<tr><td>${esc(x.itemId)}</td><td>${esc(x.ownerId)}</td><td>${esc(x.reason)} · ${esc(x.location)}</td><td>${esc(x.basis)} · ${esc(x.authorizedBy)}</td></tr>`).join('')}</table>`:''}
<h2>Отправления</h2><table><thead><tr><th>Отправление</th><th>Нога</th><th>Статус</th></tr></thead><tbody>${rows}</tbody></table>
<h2>Ёмкости и бумага</h2><table><thead><tr><th>Ёмкость</th><th>Направление</th><th>Мест</th><th>Ярлык</th><th>Копия</th></tr></thead><tbody>${bins}</tbody></table>
<div class="final-block"><p><strong>Дайджест:</strong> <code>${esc(passport.certificateDigest)}</code></p>${renderQr(qrText)}<p><strong>Строка для проверки:</strong> <code>${esc(qrText)}</code></p>
<p class="demo">Демонстрация. Поля направления, действия, физические наблюдения и авторизация заданы учебной сменой. QR сверяет содержимое с экспортом. Имя курьера регистрирует приёмку. Юридически значимая электронная подпись и независимое установление физического факта требуют внешних средств.</p></div></section>`;
  return htmlDocument('Паспорт приёмки', body, 'a4-page');
}
