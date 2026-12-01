import { setupDesk, syncDesk, ru } from './desk.js';
import { binUpdate, partialEntries, pendingCue, reopenBin, retainedObservation, scannerEnter, searchParams } from './operator-controls.js';
import { setupPaperDesk } from './paper-desk.js';
const $ = (sel) => document.querySelector(sel);
const state = { session: null, shift: null, pickup: null, cue: null, lastObservation: null, documents: [], receiptId: null };

function fmtTime(value) {
  if (!value) return '—';
  try { return new Intl.DateTimeFormat('ru-RU', { dateStyle: 'short', timeStyle: 'medium', timeZone: 'Europe/Moscow' }).format(new Date(value)); } catch { return value; }
}
function toast(text) {
  const box = $('#toast'); box.textContent = text; box.classList.add('show'); clearTimeout(box.timer); box.timer = setTimeout(() => box.classList.remove('show'), 4200);
}
function uuid() { return crypto.randomUUID(); }
async function rawApi(path, options = {}) {
  const res = await fetch(path, { credentials: 'same-origin', cache: 'no-store', ...options, headers: { 'content-type': 'application/json', ...(state.session ? { 'x-csrf-token': state.session.csrfToken } : {}), ...(options.headers ?? {}) } });
  const type = res.headers.get('content-type') ?? '';
  const body = type.includes('json') ? await res.json() : await res.text();
  return { status: res.status, body };
}
async function api(path, options = {}) {
  const out = await rawApi(path, options);
  if (out.status === 401) { showLogin(); throw new Error('Нужна демонстрационная сессия'); }
  if (out.body?.ok === false) throw Object.assign(new Error(out.body.error?.message ?? 'Ошибка'), { code: out.body.error?.code, details: out.body.error?.details });
  return out.body?.data ?? out.body;
}
async function cmd(type, args, extraExpected = {}) {
  if (!state.shift) await refresh();
  const binRevisions = {};
  for (const bin of state.shift?.bins ?? []) binRevisions[bin.binId] = bin.revision;
  const body = { type, commandId: uuid(), batchId: state.shift.batchId, expected: { batchRevision: state.shift.revision, ...binRevisionsExtra(binRevisions), ...extraExpected }, args };
  try {
    const out = await api('/cmd', { method: 'POST', body: JSON.stringify(body) });
    await refresh(false, out.result);
    return out;
  } catch (error) {
    if (['STALE_BATCH_REVISION', 'STALE_BIN_REVISION', 'STALE_DOC_REVISION', 'LEASE_EXPIRED', 'PENDING_PHYSICAL_ACTION'].includes(error?.code)) {
      try { await refresh(false); } catch {}
    }
    throw error;
  }
}
function binRevisionsExtra(obj) { return { binRevisions: obj }; }
function esc(value) { return String(value ?? '').replace(/[&<>'"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', "'": '&#39;', '"': '&quot;' }[c])); }
function roleCan(roles) { return state.session && (roles.includes(state.session.role) || (roles.includes('O') && state.session.role === 'S')); }

function showLogin() { $('#loginPanel').hidden = false; $('#app').hidden = true; }
function showApp() { $('#loginPanel').hidden = true; $('#app').hidden = false; syncScanner(); focusScanner(); }
function focusScanner() {
  if (!$('#scan').hidden && !$('#app').hidden) $('#scanInput').focus();
}

async function login(username, password) {
  const out = await rawApi('/login', { method: 'POST', body: JSON.stringify({ username, password }) });
  if (!out.body.ok) throw new Error(out.body.error?.message ?? 'Ошибка входа');
  state.session = out.body.data;
  $('#actorName').textContent = `${state.session.displayName} · ${state.session.role}`;
  $('#logoutBtn').hidden = false;
  showApp();
  await refresh(false);
  await loadDocuments();
}
async function refresh(announce = true, result = null) {
  const [shift, pickup] = await Promise.all([api('/shift'), api('/pickup')]);
  state.shift = shift;
  state.pickup = pickup;
  renderAll();
  await restoreFloorCue(result);
  if (announce) toast('Проекция обновлена');
}

function renderAll() {
  const s = state.shift; if (!s) return; if(s.receiptId){state.receiptId=s.receiptId;$('#passportBtn').hidden=false;}
  $('#datasetLabel').textContent = `${s.stream.datasetLabel} · ${s.stream.scenarioId}`;
  $('#seedDigest').textContent = s.stream.seedDigest.slice(0, 16) + '…';
  $('#cutoff').textContent = fmtTime(s.cutoffAt);
  $('#batchStatus').textContent = s.released ? 'передана' : s.ready ? 'готова к приёмке' : 'не готова';
  $('#printerStatus').textContent = s.counts.openPrintAttempts ? `${s.counts.openPrintAttempts} незавершена` : 'свободен';
  $('#holdCount').textContent = String(s.holds.filter((h) => h.status === 'open').length);
  renderMetrics(); renderDue(); renderHolds(); renderBins(); renderPickup(); renderControl(); syncDesk(s,state.session);
}
function renderMetrics() {
  const c = state.shift.counts;
  $('#metrics').innerHTML = [
    ['Должно быть', c.due], ['Первые сканы', c.firstScans], ['С первого сканирования', c.firstScanCertifications], ['Размещения', c.placementConfirmations], ['Ручные вводы', c.manualSubmissions], ['Печать открыта', c.openPrintAttempts],
  ].map(([label, value]) => `<div class="metric"><span>${label}</span><strong>${value}</strong></div>`).join('');
}
function renderDue() {
  $('#dueList').innerHTML = state.shift.due.map((row) => `<div class="record"><strong class="mono">${esc(row.identifier)}</strong><small>${esc(ru(row.type))} · ${esc(ru(row.status))} · операция <span class="mono">${esc(row.legId)}</span></small></div>`).join('') || '<div class="record">Реестр пуст</div>';
}
function renderHolds() {
  $('#holdList').innerHTML = state.shift.holds.map((h) => `<div class="record"><strong>${esc(ru(h.code))} · ${esc(ru(h.status))}</strong><small>${esc(h.subjectId)}</small><small>Нужно: ${h.requiredEvidence.map(esc).join(', ')} · владелец ${esc(h.ownerId)} · до ${fmtTime(h.dueAt)}</small><div class="record-actions"><button data-resolve="${esc(h.holdId)}">Разрешить с доказательствами</button></div></div>`).join('') || '<div class="record">Открытых исключений нет</div>';
  for (const btn of document.querySelectorAll('[data-resolve]')) btn.onclick = () => resolveHold(btn.dataset.resolve);
}
let editingBin = null;
let reopeningBin = null;

function renderBins() {
  const { bins, released } = state.shift;
  $('#saveBinForm').hidden = released || !roleCan(['O']);
  $('#inventoryForm').hidden = released || !roleCan(['O', 'C']);
  $('#inventoryForm [data-action=close]').hidden = !roleCan(['O']);
  if (released) selectReopen(null);
  $('#binList').innerHTML = bins.map(bin => `<div class="record">
    <strong>${esc(bin.token)} · ${esc(ru(bin.state))}</strong>
    <small>${esc(bin.location)} · ${esc(bin.containerDir ?? 'без направления')} / ${esc(bin.waybillDir ?? '—')} · рев. ${bin.revision}</small>
    <small>Вместимость ${bin.capacityUsage.usedG}/${bin.capacityG} г · ${esc(bin.model)}</small>
    <div class="record-actions">
      ${!released && roleCan(['O', 'C']) ? `<button data-fillbin="${esc(bin.token)}">В пересчёт</button>` : ''}
      <button data-bininfo="${esc(bin.binId)}">Карточка</button>
      ${!released && bin.state === 'open' && roleCan(['O']) ? `<button data-editbin="${esc(bin.binId)}">Изменить</button>` : ''}
      ${!released && bin.state === 'closed' && roleCan(['S']) ? `<button data-reopenbin="${esc(bin.binId)}">Вскрыть</button>` : ''}
    </div></div>`).join('');
  for (const btn of document.querySelectorAll('[data-fillbin]')) btn.onclick = () => {
    const input = $('#inventoryForm [name=binToken]');
    input.value = btn.dataset.fillbin;
    input.focus();
  };
  for (const btn of document.querySelectorAll('[data-bininfo]')) btn.onclick = () => showBin(btn.dataset.bininfo);
  for (const btn of document.querySelectorAll('[data-editbin]')) btn.onclick = () => selectBinEdit(bins.find(bin => bin.binId === btn.dataset.editbin));
  for (const btn of document.querySelectorAll('[data-reopenbin]')) btn.onclick = () => selectReopen(bins.find(bin => bin.binId === btn.dataset.reopenbin));
}

function selectBinEdit(bin) {
  editingBin = bin;
  const form = $('#saveBinForm');
  form.reset();
  $('#saveBinTitle').textContent = bin ? `Изменить ёмкость ${bin.token}` : 'Создать ёмкость';
  $('#cancelBinEdit').hidden = !bin;
  if (bin) {
    for (const field of ['token', 'containerDir', 'waybillDir', 'model', 'number', 'location']) {
      form.elements[field].value = bin[field] ?? '';
    }
    form.elements.location.focus();
  }
}

function selectReopen(bin) {
  reopeningBin = bin;
  const form = $('#reopenBinForm');
  form.reset();
  form.hidden = !bin;
  if (bin) {
    $('#reopenBinTitle').textContent = `Вскрыть ёмкость ${bin.token}`;
    form.elements.reason.focus();
  }
}
function renderPickup() {
  const p = state.pickup;
  $('#pickupDue').innerHTML = p.due.map((row) => `<div class="record"><strong class="mono">${esc(row.identifier)}</strong><small>${row.releaseDisposition === 'released' ? `передано · было в ${esc(row.placement?.token ?? row.placement?.binId ?? 'ёмкости')}` : row.releaseDisposition === 'excluded-held' ? 'оставлено по манифесту · удержание сохранено' : row.placement ? `в ${esc(row.placement.token ?? row.placement.binId)}` : row.excluded ? 'исключено манифестом' : 'не размещено'}</small></div>`).join('');
  $('#pickupObserved').innerHTML = p.observed.map((row) => `<div class="record"><strong>${esc(row.token)}</strong><small>${row.itemIds.length} мест · рев. ${row.revision} · ${esc(row.observationId)}</small></div>`).join('') || '<div class="record">Пересчётов нет</div>';
  $('#pickupPaper').innerHTML = p.paper.map((row) => `<div class="record"><strong>${esc(ru(row.kind))} · ${esc(row.token ?? row.subjectId)}</strong><small>${esc(row.docId ?? 'нет документа')} · копия ${esc(row.copyId ?? 'нет')}</small></div>`).join('') || '<div class="record">Документов нет</div>';
  $('#releaseReasons').textContent = p.ready ? 'Готово к приёмке' : p.reasons.map((r) => `${r.code}: ${r.message}`).join('\n');
  const mode=$('#handoffForm').elements.mode;
  const refreshMode=()=>{ $('#handoffBtn').disabled=!roleCan(['C']) || !(mode.value==='partial' ? p.partialReady : p.ready); };
  mode.onchange=refreshMode; refreshMode();
  $('#handoffForm').elements.approvalId.value=p.activeApprovalId??'';
  $('#partialForm').hidden=!roleCan(['S']) || state.shift.released;
  $('#partialStatus').textContent=p.partialPolicy?'Политика зарегистрирована до '+fmtTime(p.partialPolicy.validUntil):'Политика частичной выдачи ещё не зарегистрирована.';
  $('#enablePartialBtn').hidden=Boolean(p.partialPolicy);
  const entries = partialEntries(p.unresolved, '', state.session.actorId);
  const byItem = new Map(entries.map(entry => [entry.itemId, entry]));
  $('#approvePartialBtn').disabled = !p.partialPolicy || !entries.length || entries.length !== p.unresolved.length;
  $('#manifestRows').replaceChildren(...p.unresolved.map(row => {
    const line = document.createElement('p');
    const hold = row.holds[0];
    const place = observedRetentionPlace(row);
    const evidence = row.shelfWitness || row.retainedWitness?.observationId;
    const status = !place ? 'нужно наблюдение хранения' : byItem.has(row.itemId) || !hold
      ? `${place} · ${evidence}` : `${place} · ${evidence} · нужен другой наблюдатель`;
    line.textContent = [row.identifier, hold ? ru(hold.code) + ' · ответственный ' + hold.ownerId
      : 'нужно зарегистрировать удержание', status].join(' · ');
    return line;
  }));
  renderRetention(p.unresolved);
}

function observedRetentionPlace(row) {
  if (!row.shelfWitness) return row.retainedWitness?.location;
  const bin = state.shift.bins.find(bin => bin.binId === row.binId);
  return bin ? `${bin.token} · ${bin.location}` : 'Полка сверки';
}

function renderRetention(rows) {
  const form = $('#retainedForm');
  const select = form.elements.legId;
  const candidates = rows.filter(row => !row.placementMode && row.holds?.length);
  const previous = select.value;
  select.replaceChildren(new Option('Выберите отправление', ''), ...candidates.map(row =>
    new Option(row.identifier + (row.retainedWitness ? ' · ' + row.retainedWitness.location : ''), row.legId)));
  select.value = candidates.some(row => row.legId === previous) ? previous : '';
  form.hidden = state.shift.released || !candidates.length || !roleCan(['O', 'C']);
}
function renderControl() {
  const s = state.shift;
  $('#controlPanel').innerHTML = `<div class="record"><strong>Поток ${esc(s.stream.streamId)}</strong><small>Часы ${fmtTime(s.clockAt)} · ревизия ${s.revision} · план ${esc(s.planId)}</small></div>
  <div class="record-actions"><button id="advanceBtn">+3600 с</button><button id="resetBaseBtn">Новая учебная смена</button><button id="resetRehearsalBtn">Учебная приёмка</button><button id="activateV2Btn">Активировать план v2</button></div>
  <div class="record"><small>Демонстрационные элементы управления помечены как имитация. Права проверяются сервером.</small></div>`;
  $('#advanceBtn').onclick = async () => { await runSafe(() => cmd('advance', { seconds: 3600 })); };
  $('#resetBaseBtn').onclick = async () => { await runSafe(() => cmd('reset', { scenarioId: 'baseline' })); location.reload(); };
  $('#resetRehearsalBtn').onclick = async () => { await runSafe(() => cmd('reset', { scenarioId: 'rehearsal' })); location.reload(); };
  $('#activateV2Btn').onclick = async () => {
    await runSafe(async () => {
      const planId = `${s.planId}`.replace(/v1$/, 'v2');
      await cmd('activatePlan', { planId });
    });
  };
}

let scanBusy = false;
let placing = false;
let lastWedgeScan = { identifier: '', at: 0 };

function syncScanner() {
  const pending = Boolean(state.cue);
  const paused = pending || scanBusy || !state.shift || state.shift.released || !roleCan(['O']);
  $('#scanPaused').hidden = !pending;
  $('#scanInput').readOnly = paused;
  $('#scanForm button[type=submit]').disabled = paused;
  $('#sampleItem').disabled = paused;
}

async function restoreFloorCue(result) {
  const shift = state.shift;
  const decision = shift.pendingDecision;
  const wasPending = Boolean(state.cue?.decision);
  if (!decision || !['dispatch', 'stage'].includes(decision.purpose)) {
    state.cue = null;
    if (wasPending) $('#scanResult').replaceChildren();
    syncScanner();
    return;
  }
  const matches = result?.decision?.decisionId === decision.decisionId;
  const cached = state.cue?.decision?.decisionId === decision.decisionId ? state.cue.original : null;
  let events = matches ? [{
    type: 'SCAN_RECORDED', actorId: state.session.actorId, payload: { result },
  }] : cached ? [cached] : [];
  if (!events.length) {
    state.cue = pendingCue(shift, [], state.session.actorId);
    syncScanner();
    renderScanResult(state.cue, false);
    const audit = await api('/audit');
    if (shift !== state.shift) return;
    events = audit.events;
  }
  const cue = pendingCue(shift, events, state.session.actorId);
  state.cue = cue;
  syncScanner();
  renderScanResult(cue, matches);
}

async function scanSubmit(event) {
  event.preventDefault();
  if (state.cue || scanBusy || !state.shift || state.shift.released || !roleCan(['O'])) return;
  const input = $('#scanInput');
  const identifier = input.value.trim();
  const mode = $('#scanMode').value;
  if (!identifier) return;
  input.value = '';
  if (mode === 'wedge' && identifier === lastWedgeScan.identifier && Date.now() - lastWedgeScan.at < 350) return;
  if (mode === 'wedge') lastWedgeScan = { identifier, at: Date.now() };
  scanBusy = true;
  syncScanner();
  try {
    await runSafe(async () => {
      const result = (await cmd('scan', { identifier, mode })).result;
      if (!state.cue) renderScanResult(result);
    });
  } finally {
    scanBusy = false;
    syncScanner();
    focusScanner();
  }
}
function decisionBin(decision) { return state.shift.bins.find((bin) => bin.binId === decision?.chosenBinId); }
function renderScanResult(result, addRecent = true) {
  const bin = decisionBin(result.decision);
  const blocked = result.hold || result.decision?.reason;
  const cue = result.canConfirm !== undefined;
  const leaseMs = cue && result.decision?.leaseUntil && state.shift?.clockAt
    ? Date.parse(result.decision.leaseUntil) - Date.parse(state.shift.clockAt) : null;
  const leaseText = leaseMs === null ? '' : leaseMs <= 0
    ? 'истекло по часам смены' : leaseMs < 30_000
      ? `осталось менее 30 секунд по часам смены` : `осталось примерно ${Math.ceil(leaseMs / 1000)} секунд по часам смены`;
  const freshness = cue && result.decision.leaseUntil
    ? `<p class="lease-freshness ${leaseMs !== null && leaseMs <= 30_000 ? 'lease-soon' : ''}">Поручение <span class="mono">${esc(result.decision.decisionId)}</span> · ${leaseText}; крайний срок ${fmtTime(result.decision.leaseUntil)}. Сервер повторно проверит его при подтверждении.</p>` : '';
  $('#scanResult').innerHTML = `<div class="result-card">
    <div class="evidence"><span class="status-chip">${esc(ru(result.outcome))}</span>${result.item ? (result.item.fixture ? '<span class="chip fixture">Вымышленные данные</span>' : '<span class="chip org">Набор организатора</span>') : ''}${blocked ? `<span class="chip warn">${esc(ru(blocked.code ?? result.decision?.reason))}</span>` : ''}</div>
    <h3>${esc(result.item?.identifier ?? 'Неизвестный идентификатор')}</h3>
    <p>Тип: ${esc(result.item?.type ?? '—')}</p>
    ${cue && bin ? `<div class="cue">${result.canConfirm ? (result.decision.purpose === 'stage' ? 'Временно на' : 'Положите в') : 'Ожидает сверки'} ${esc(bin.token)} <small>${esc(bin.location)}${result.decision.purpose === 'stage' ? ' · не для отгрузки' : ''}</small></div>` : ''}
    ${freshness}
    ${cue && bin && result.canConfirm ? `<div class="placement-actions"><p class="placement-instruction">Подойдите к ${esc(bin.location)}. Сканер: считайте токен на физической ёмкости <span class="mono">${esc(bin.token)}</span>; ручной режим: сверьте токен визуально. Нажатие подтверждает уже выполненную укладку.</p><label class="bin-scan-label">Токен ёмкости для сверки <input id="binScanInput" autocomplete="off" placeholder="${esc(bin.token)}"></label><button id="placeBtn" type="button">Подтвердить укладку в ${esc(bin.token)}</button></div>` : ''}
    ${cue && !result.canConfirm ? '<p>Подтверждение недоступно. Проверьте срок поручения и исполнителя.</p>' : ''}
    ${result.outcome === 'duplicate' ? '<p class="success-text">Уже учтено или действие ожидает физического завершения. Новая инструкция не создана.</p>' : ''}
    ${result.hold ? `<p class="danger-text">Удержано: ${esc(ru(result.hold.code))}. Нужно: ${result.hold.requiredEvidence.map(esc).join(', ')}</p>` : ''}
    ${result.item ? `<p><button class="ghost" id="itemDetailsBtn">Показать доказательства</button></p><div id="itemDetails"></div>` : ''}
  </div>`;
  if(result.outcome==='held' && result.item?.legId && roleCan(['O'])){
    const shelf=state.shift.bins.find(b=>b.purpose==='shelf'&&b.state==='open');
    if(shelf){
      const action=document.createElement('button');action.id='stageHeldOnShelf';
      action.textContent='Запросить место на полке сверки';
      action.onclick=()=>runSafe(async()=>{
        const answer=await cmd('decide',{legId:result.item.legId,purpose:'stage',targetBinId:shelf.binId},{legRevision:result.item.legRevision});
        if(answer.result.outcome!=='stage_offer')throw Error('Укладка на полку требует дополнительной сверки');
        focusScanner();
      });
      $('#scanResult .result-card')?.append(action);
    }
  }
  if (addRecent) {
    const recent = $('#recentList');
    const li = document.createElement('li');
    li.textContent = `${result.item?.identifier ?? 'неизвестно'} · ${ru(result.outcome)}`;
    recent.prepend(li);
    while (recent.children.length > 8) recent.lastChild.remove();
  }
  const placeBtn = $('#placeBtn');
  if (placeBtn) {
    const attempt = (source) => {
      const tokenInput = $('#binScanInput');
      const typed = tokenInput?.value.trim();
      if (typed && typed !== bin.token) {
        toast(`Токен ${typed} не совпадает с целевой ёмкостью ${bin.token}. Оставьте поле пустым или считайте правильный ярлык.`);
        tokenInput.focus();
        return;
      }
      if (!typed && source === 'token') {
        toast(`Поле токена пусто. Считайте токен с физической ёмкости ${bin.token} или визуально сверьте её и нажмите отдельную кнопку подтверждения.`);
        tokenInput.focus();
        return;
      }
      placeCurrent(result.decision, bin, placeBtn);
    };
    placeBtn.onclick = () => attempt('explicit');
    const tokenInput = $('#binScanInput');
    if (tokenInput) tokenInput.onkeydown = (event) => {
      if (event.key === 'Enter') { event.preventDefault(); attempt('token'); }
    };
  }
  const details = $('#itemDetailsBtn');
  if (details) details.onclick = () => showItem(result.item.identifier);
}
async function placeCurrent(decision, bin, button) {
  if (placing || state.cue?.decision.decisionId !== decision.decisionId || !state.cue.canConfirm) return;
  placing = true;
  button.disabled = true;
  try {
    await runSafe(async () => {
      const expected = { binRevisions: { [bin.binId]: bin.revision } };
      await cmd('place', { decisionId: decision.decisionId, binToken: bin.token }, expected);
      toast(`Размещено в ${bin.token}`);
      if (!state.cue) $('#scanResult').innerHTML = '<div class="notice"><strong>Размещение записано.</strong> Можно сканировать следующее отправление.</div>';
      focusScanner();
    });
  } finally {
    placing = false;
    button.disabled = false;
  }
}
async function showItem(identifier) {
  await runSafe(async () => {
    const item = await api(`/item/${encodeURIComponent(identifier)}`);
    $('#itemDetails').innerHTML = `<h4>Поля и происхождение</h4>${item.facts.map((f) => `<span class="chip ${f.fixture ? 'fixture' : 'org'}">${esc(f.field)}=${esc(f.value)} · ${esc(f.label)} · ${esc(f.verification)}</span>`).join('')}<p>Операция: <span class="mono">${esc(item.item?.legId)}</span></p>`;
  });
}
async function showBin(binId) {
  await runSafe(async () => {
    const data = await api(`/bin/${encodeURIComponent(binId)}`);
    toast(`${data.bin.token}: ${data.placements.filter((p) => p.active).length} активных мест, ревизия ${data.bin.revision}`);
  });
}
async function inspectHeld(holdId){
 const hold=state.shift.holds.find(h=>h.holdId===holdId);
 const row=state.shift.due.find(r=>[r.itemId,r.legId].includes(hold?.subjectId));
 if(!row)return toast('Нужна проверка по идентификатору и первичной записи');
 const item=await api('/item/'+encodeURIComponent(row.identifier));
 const form=$('#registrationCheck');form.hidden=false;form.dataset.id=row.identifier;form.dataset.leg=row.legId;
 $('#registrationInfo').textContent=item.demoRegistration?row.identifier+' · '+item.demoRegistration.label+' · индекс '+item.demoRegistration.value:'Нет подтверждённой карточки регистрации. Отправление остаётся в реестре.';
 form.elements.verify.disabled=!item.demoRegistration;form.scrollIntoView({block:'center'});
}
async function resolveHold(holdId){await runSafe(()=>inspectHeld(holdId));}
async function verifyRegistration(event){
 event.preventDefault();
 const form=event.target,identifier=form.dataset.id;
 await runSafe(async()=>{
  const item=await api('/item/'+encodeURIComponent(identifier));const source=item.demoRegistration;
  if(!source)throw Error('Источник не найден');
  const leg=state.shift.due.find(r=>r.identifier===identifier);
  const fact=await cmd('verify',{legId:leg.legId,field:'destinationIndex',value:source.value,recordId:source.recordId,basis:source.label,supersedesFactIds:item.facts.filter(f=>f.legId===leg.legId && f.field==='destinationIndex').map(f=>f.factId)},{legRevision:leg.legRevision});
  for(const h of state.shift.holds.filter(h=>h.status==='open'&&[leg.legId,leg.itemId].includes(h.subjectId)&&['SOURCE_STALE','INDEX_MISSING','LEG_UNVERIFIED'].includes(h.code))){
   await cmd('resolve',{holdId:h.holdId,evidenceIds:[fact.result.factId],resolution:'evidence_verified',basis:source.label});}
  form.hidden=true;location.hash='#scan';$('#scanInput').value=identifier;$('#scanInput').focus();toast('Данные сверены. Повторите сканирование.');
 });
}
async function intakeSubmit(event) {
  event.preventDefault();
  const fd = new FormData(event.target);
  const fields = { kind: fd.get('kind'), category: 'Учебная категория', method: 'Наземный', destinationIndex: fd.get('destinationIndex'), weightG: fd.get('weightG'), dimensionsMm: { l: 150, w: 100, h: 40 }, active: 'true' };
  if (fd.get('type') === 'accepted') fields.expiryAt = '2026-11-27T09:00:00.000Z';
  await runSafe(async () => { const out = await cmd('intake', { identifier: fd.get('identifier'), type: fd.get('type'), fields, basis: fd.get('basis') }); toast(`Зарегистрировано: ${out.result.legId}`); });
}
async function factSubmit(event) {
  event.preventDefault();
  const action = event.submitter?.dataset.action ?? 'assert';
  const fd = new FormData(event.target);
  const legId = fd.get('legId');
  let legRevision = null;
  for (const row of state.shift.due) if (row.legId === legId) legRevision = row.legRevision;
  if (!legRevision) return toast('Нога не найдена в текущем реестре');
  let value = fd.get('value');
  if (fd.get('field') === 'dimensionsMm') { try { value = JSON.parse(value); } catch { value = { l: 150, w: 100, h: 40 }; } }
  await runSafe(async () => { const out = await cmd(action, { legId, field: fd.get('field'), value, basis: fd.get('basis'), effectiveFrom: null, effectiveTo: null, supersedesFactIds: [] }, { legRevision }); toast(`Факт записан: ${out.result.factId}`); });
}
async function saveBinSubmit(event) {
  event.preventDefault();
  if (!roleCan(['O']) || state.shift.released) return;
  const form = event.target;
  const bin = editingBin;
  const current = state.shift.bins.find(row => row.binId === bin?.binId);
  if (bin && current?.revision !== bin.revision) return toast('Ёмкость изменилась. Откройте правку заново.');
  await runSafe(async () => {
    await cmd('saveBin', binUpdate(new FormData(form), bin));
    if (editingBin === bin) selectBinEdit(null);
    toast('Ёмкость сохранена');
  });
}

async function reopenBinSubmit(event) {
  event.preventDefault();
  const bin = reopeningBin;
  if (!bin || !roleCan(['S']) || state.shift.released) return;
  await runSafe(async () => {
    await cmd('reopen', reopenBin(bin.binId, new FormData(event.target)), { binRevisions: { [bin.binId]: bin.revision } });
    if (reopeningBin === bin) selectReopen(null);
    toast(`Ёмкость ${bin.token} вскрыта. Требуется новый пересчёт.`);
    await loadDocuments();
  });
}
async function inventorySubmit(event) {
  event.preventDefault();
  const action = event.submitter?.dataset.action ?? 'observe';
  const fd = new FormData(event.target);
  const token = fd.get('binToken');
  const bin = state.shift.bins.find((row) => row.token === token);
  if (!bin) return toast('Ёмкость не найдена');
  const itemIds = fd.get('itemIds').split(',').map((x) => x.trim()).filter(Boolean);
  await runSafe(async () => {
    if (action === 'observe') {
      const out = await cmd('observe', { kind: 'inventory', subjectId: bin.binId, evidence: { binToken: token, itemIds, grossG: Number(fd.get('grossG')), seal: fd.get('seal'), fitObserved: fd.get('fitObserved') === 'on' } }, { binRevisions: { [bin.binId]: bin.revision } });
      state.lastObservation = { binToken: token, observationId: out.result.observationId };
      toast(`Пересчёт записан: ${out.result.observationId}`);
    } else {
      const obsId = state.lastObservation?.binToken === token ? state.lastObservation.observationId : prompt('ID наблюдения инвентаризации:');
      if (!obsId) return;
      const out = await cmd('close', { binId: bin.binId, observationId: obsId }, { binRevisions: { [bin.binId]: bin.revision } });
      toast(`Закрыта, ярлык ${out.result.labelDocId}`);
    }
  });
}
async function loadDocuments() {
  const data = await api('/search?kind=label');
  const forms = await api('/search?kind=form23a');
  state.documents = [...data.results, ...forms.results];
  renderDocuments();
}
function renderDocuments() {
  $('#documentList').innerHTML = state.documents.map((doc) => `<div class="record"><strong>${esc(ru(doc.kind))} · <span class="mono">${esc(doc.id)}</span></strong><small>рев. ${doc.revision} · ${esc(ru(doc.status))} · ${doc.destinations.map(esc).join(' / ')}</small><div class="record-actions"><button data-preview="${esc(doc.id)}">Предпросмотр</button><button data-paper="${esc(doc.id)}">Осмотр и учёт</button><button data-print="${esc(doc.id)}" data-rev="${doc.revision}">Печать оригинала</button><button data-replace="${esc(doc.id)}" data-rev="${doc.revision}">Замена</button><button data-archive="${esc(doc.id)}" data-rev="${doc.revision}">Архивная копия</button></div></div>`).join('') || '<div class="record">Документов пока нет</div>';
  for (const btn of document.querySelectorAll('[data-paper]')) btn.onclick = () => runSafe(() => openPaper(btn.dataset.paper));
  for (const btn of document.querySelectorAll('[data-preview]')) btn.onclick = () => window.open(`/doc/${encodeURIComponent(btn.dataset.preview)}/view`, '_blank');
  for (const btn of document.querySelectorAll('[data-print]')) btn.onclick = () => requestPrint(btn.dataset.print, Number(btn.dataset.rev), 'original');
  for (const btn of document.querySelectorAll('[data-replace]')) btn.onclick = () => requestPrint(btn.dataset.replace, Number(btn.dataset.rev), 'replacement');
  for (const btn of document.querySelectorAll('[data-archive]')) btn.onclick = () => requestPrint(btn.dataset.archive, Number(btn.dataset.rev), 'archive');
}
async function requestPrint(docId, rev, mode) {
  const claim=window.open('about:blank','_blank');if(!claim){toast('Разрешите открытие отдельного окна печати');return;}
  await runSafe(async () => {
    const priorCopyId = mode === 'replacement' ? prompt('ID списанной предыдущей копии:') : null;
    const out = await cmd('print', { docId, mode, priorCopyId }, { docRevision: rev });

    const claimRes = await rawApi(out.result.claimPath, { method: 'POST', body: JSON.stringify({ commandId: uuid() }) });
    if(claimRes.status!==200 || typeof claimRes.body!=='string'){claim.close();throw Error('Печатная выдача отклонена');}claim.document.write(claimRes.body);claim.document.close();
    toast(`Печатная попытка ${out.result.attemptId}`);
    await openPaper(docId, out.result.attemptId);
  });
}
async function physicalSubmit(event) {
  event.preventDefault();
  const fd = new FormData(event.target);
  const purpose = event.submitter?.dataset.purpose;
  await runSafe(async () => {
    const out = await cmd('decide', {
      legId: fd.get('legId'), refresh: false, purpose,
      placementId: fd.get('placementId') || null,
      targetBinId: fd.get('targetBinId') || null,
    }, { legRevision: Number(fd.get('legRevision')) });
    toast(`Инструкция ${out.result.decision?.decisionId ?? 'не выдана'} · ${out.result.outcome}`);
    if (purpose === 'stage' && out.result.outcome === 'stage_offer') location.hash = '#scan';
  });
}
async function confirmPhysicalSubmit(event) {
  event.preventDefault();
  const fd = new FormData(event.target);
  const action = event.submitter?.dataset.action;
  await runSafe(async () => {
    const args = action === 'move'
      ? { decisionId: fd.get('decisionId'), placementId: fd.get('placementId'), fromToken: fd.get('fromToken'), toToken: fd.get('toToken') }
      : { decisionId: fd.get('decisionId'), placementId: fd.get('placementId'), binToken: fd.get('fromToken') };
    const out = await cmd(action, args);
    toast(`Физическое действие подтверждено: ${out.result.placementId}`);
  });
}
async function searchSubmit(event) {
  event.preventDefault();
  const fd = new FormData(event.target);
  await runSafe(async () => {
    const params = searchParams(fd);
    const data = await api(`/search?${params}`);
    $('#searchResults').innerHTML = data.results.map((row) => {
      if (row.kind === 'item') {
        const place = row.location
          ? `${row.location.active ? 'фактически в' : 'последняя записанная ёмкость'} ${esc(row.location.binToken)} · ${esc(row.location.physical)}`
          : row.physicalCustody
            ? `${row.physicalCustody.active ? 'физически ещё в' : 'прежнее физическое место'} ${esc(row.physicalCustody.binToken)} · ${esc(row.physicalCustody.physical)}`
            : 'место не зафиксировано';
        const proposal = row.proposedLocation ? ` → предложено ${esc(row.proposedLocation.binToken)}` : '';
        const holds = row.holds?.length ? ` · удержание ${row.holds.map(hold => esc(ru(hold.code))).join(', ')}` : '';
        const scope = row.historical ? 'архивная смена' : 'текущая смена';
        return `<div class="record"><strong>Отправление · <span class="mono">${esc(row.identifier)}</span></strong><small>${esc(ru(row.status))} · ${place}${proposal} · ${scope} <span class="mono">${esc(row.batchId)}</span>${holds}</small><small>Следующее действие: ${esc(ru(row.nextAction))}${row.receiptId ? ` · квитанция <span class="mono">${esc(row.receiptId)}</span>` : ''}</small></div>`;
      }
      return `<div class="record"><strong>${esc(ru(row.kind))} · <span class="mono">${esc(row.id)}</span></strong><small>рев. ${row.revision} · ${esc(ru(row.status))} · ${row.destinations.map(esc).join(' / ')} · смена <span class="mono">${esc(row.batchId)}</span></small></div>`;
    }).join('') || `<div class="record">Ничего не найдено. Отправления ищутся точно по номеру (например DEMO-01); ярлыки и ф. 23а — по ID документа, токену или направлению. Если документ ещё не сформирован, закройте ёмкость и учтите бумагу, затем повторите поиск.</div>`;
  });
}
async function handoffSubmit(event) {
  event.preventDefault();
  const fd = new FormData(event.target);
  await runSafe(async () => {
    const out = await cmd('handoff', { mode: fd.get('mode'), registeredName: fd.get('registeredName'), exclusions: [], approvalId: fd.get('approvalId') || null });
    state.receiptId = out.result.receiptId;
    $('#passportBtn').hidden = false;
    toast(`Квитанция ${out.result.receiptId}`);
  });
}
async function recordRetention(event) {
  event.preventDefault();
  const form = event.target;
  const data = new FormData(form);
  const legId = data.get('legId');
  const row = state.pickup.unresolved.find(item => item.legId === legId && !item.placementMode && item.holds?.length);
  const leg = state.shift.due.find(item => item.legId === legId);
  if (!row || !leg || !roleCan(['O', 'C']) || state.shift.released) return toast('Выберите удержанное отправление ещё раз');
  await runSafe(async () => {
    const out = await cmd('observe', retainedObservation(row, data), { legRevision: leg.legRevision });
    form.reset();
    toast(`Место хранения записано: ${out.result.observationId}`);
  });
}

async function partialSubmit(event) {
  event.preventDefault();
  const p = state.pickup;
  if (!roleCan(['S']) || state.shift.released || !p.partialPolicy) return;
  const fd = new FormData(event.target);
  const basis = fd.get('basis').trim();
  const entries = partialEntries(p.unresolved, basis, state.session.actorId);
  if (!basis || !entries.length || entries.length !== p.unresolved.length) {
    return toast('Нужны основание и независимое наблюдение для каждого отправления');
  }
  await runSafe(async () => {
    const out = await cmd('approvePartial', { entries, expiresAt: fd.get('expiresAt'), policyId: p.partialPolicy.policyId });
    toast('Подписан манифест ' + out.result.approvalId);
  });
}
async function downloadAudit() {
  const audit = await api('/audit');
  const blob = new Blob([JSON.stringify(audit, null, 2)], { type: 'application/json' });
  const a = document.createElement('a'); a.href = URL.createObjectURL(blob); a.download = `audit-${audit.streamId}.json`; a.click(); URL.revokeObjectURL(a.href);
}
async function runSafe(fn) { try { await fn(); } catch (error) { toast(`${error.code ? error.code + ': ' : ''}${error.message}`); console.error(error); } }

$('#loginForm').addEventListener('submit', (event) => { event.preventDefault(); const fd = new FormData(event.target); runSafe(() => login(fd.get('username'), fd.get('password'))); });
for (const btn of document.querySelectorAll('[data-login]')) btn.addEventListener('click', () => runSafe(() => login(btn.dataset.login, `${btn.dataset.login}-demo`)));
$('#logoutBtn').addEventListener('click', () => runSafe(async () => { await api('/logout', { method: 'POST', body: '{}' }); location.reload(); }));
$('#scanForm').addEventListener('submit', scanSubmit);
$('#refreshBtn').addEventListener('click', () => runSafe(refresh));
$('#intakeForm').addEventListener('submit', intakeSubmit);
$('#factForm').addEventListener('submit', factSubmit);
$('#saveBinForm').addEventListener('submit', saveBinSubmit);
$('#reopenBinForm').addEventListener('submit', reopenBinSubmit);
$('#cancelBinEdit').onclick = () => selectBinEdit(null);
$('#cancelBinReopen').onclick = () => selectReopen(null);
$('#inventoryForm').addEventListener('submit', inventorySubmit);
$('#physicalForm').addEventListener('submit', physicalSubmit);
$('#confirmPhysicalForm').addEventListener('submit', confirmPhysicalSubmit);
$('#makeFormBtn').addEventListener('click', () => runSafe(async () => { const out = await cmd('form23a', {}); toast(`Ф.23а ${out.result.docId}`); await loadDocuments(); }));
$('#docsRefreshBtn').addEventListener('click', () => runSafe(loadDocuments));
const openPaper = setupPaperDesk({ $, api, cmd, runSafe, toast, roleCan });
$('#searchForm').addEventListener('submit', searchSubmit);
$('#registrationCheck').addEventListener('submit',verifyRegistration);
$('#handoffForm').addEventListener('submit', handoffSubmit);
$('#partialForm').addEventListener('submit', partialSubmit);
$('#retainedForm').addEventListener('submit', recordRetention);
$('#retainedForm').elements.legId.onchange = () => {
  const { location, basis } = $('#retainedForm').elements;
  location.value = '';
  basis.value = '';
};
$('#enablePartialBtn').addEventListener('click',()=>runSafe(async()=>{
  const f=$('#partialForm');if(!f.elements.basis.reportValidity()||!f.elements.expiresAt.reportValidity())return;
  await cmd('enablePartial',{basis:f.elements.basis.value,validUntil:f.elements.expiresAt.value});
  toast('Политика зарегистрирована');}));
$('#auditBtn').addEventListener('click', () => runSafe(downloadAudit));
$('#passportBtn').addEventListener('click', () => { if (state.receiptId) window.open(`/passport/${encodeURIComponent(state.receiptId)}/view`, '_blank'); });
document.addEventListener('keydown', (event) => {
  if (event.key === 'F2' || event.key === 'Escape') { event.preventDefault(); focusScanner(); }
});
$('#scan').addEventListener('keydown', event => {
  if (scannerEnter(event, $('#scanInput'))) event.preventDefault();
}, true);
setupDesk();
window.addEventListener('hashchange', focusScanner);

(async function boot() {
  try {
    const session = await api('/session');
    state.session = session;
    $('#actorName').textContent = `${session.displayName} · ${session.role}`;
    $('#logoutBtn').hidden = false;
    showApp();
    await refresh(false);
    await loadDocuments();
  } catch {
    showLogin();
    $('#loginForm input[name=username]').focus();
  }
})();
