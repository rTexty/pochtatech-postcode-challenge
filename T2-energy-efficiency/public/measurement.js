const kinds = {
  measurement_plan: 'План измерений',
  measurement_observations: 'Показания',
  measurement_service: 'Контроль услуги',
};
const statuses = {
  confirmed: 'Материальное снижение подтверждено по допущенным документам',
  insufficient: 'Недостаточно данных для подтверждения',
  effect_size_not_confirmed: 'Материальное снижение не подтверждено',
};
const reasons = {
  'approved measurement protocol missing': 'Отсутствует утверждённый план измерений',
  'fewer than 12 independent matched pairs': 'Допущено меньше 12 независимых пар месяцев',
  'post window is still open': 'Период после ремонта ещё продолжается',
  'positive treated baseline required': 'Средний расход до ремонта должен быть больше нуля',
  '95% interval includes zero': 'Доверительный интервал включает ноль',
  '95% interval does not clear the frozen materiality threshold': 'Доверительный интервал не проходит утверждённый порог',
  'meter registration or segment changed after approval': 'После утверждения изменился счётчик или его расчётный участок',
};
const riskNames = ['weather', 'hours', 'occupancy', 'offset', 'meterChange', 'controlIntervention', 'serialDependence'];
const format = new Intl.NumberFormat('ru-RU', { maximumFractionDigits: 5 });
const number = (n) => Number.isFinite(n) ? format.format(n) : '—';
const pct = (n) => Number.isFinite(n) ? number(n) + ' %' : '—';
const unitName = (unit) => ({ m3: 'м³', kWh: 'кВт·ч', Gcal: 'Гкал', percent: '%' })[unit] || unit;
const errorMessages = [
  [/stale work version|expectedVersion/, 'Карточка изменилась. Обновите её и проверьте текущую версию.'],
  [/missing grant|independent|forbidden/, 'Действие требует отдельного проверяющего и прав на оба объекта.'],
  [/future measurement|closed months/, 'Проверьте дату документа и окончание каждого месяца.'],
  [/post window|admission window/, 'Срок утверждения плана или допуска документа истёк.'],
  [/already been (?:uploaded|admitted)/, 'Документ, месяц или исходная запись уже допущены.'],
  [/exposure|service parity|confound|dependence/, 'Проверьте нагрузку, уровень услуги и факторы, влияющие на сравнение.'],
  [/native unit|compatible native/, 'Проверьте сопоставимость счётчиков и исходную единицу измерения.'],
  [/already|frozen/, 'Проверьте зафиксированный план и текущий статус работы.'],
];
let session;

function node(tag, value, attrs = {}) {
  const el = document.createElement(tag);
  Object.entries(attrs).forEach(([k, v]) => el.setAttribute(k, v));
  if (value != null) el.textContent = value;
  return el;
}

async function api(path, body) {
  const response = await fetch('/api' + path, {
    method: body ? 'POST' : 'GET',
    headers: body ? { 'content-type': 'application/json', 'x-csrf-token': session.csrfToken } : {},
    body: body ? JSON.stringify(body) : undefined,
    cache: 'no-store',
  });
  const payload = await response.json();
  if (!response.ok) {
    const message = payload.error?.message || '';
    const translated = errorMessages.find(([pattern]) => pattern.test(message))?.[1];
    const error = new Error(translated || 'Сервер отклонил действие (HTTP ' + response.status + '). ' + message);
    error.status = response.status;
    throw error;
  }
  return payload.data;
}

async function command(path, fields, version = 0) {
  const fingerprint = JSON.stringify([session.userId, path, fields]);
  const hash = new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(fingerprint)));
  const key = 'measurement-pending-' + Array.from(hash, (b) => b.toString(16).padStart(2, '0')).join('');
  const saved = sessionStorage.getItem(key);
  const request = saved ? JSON.parse(saved) : { operationId: 'measurement-ui-' + crypto.randomUUID(), expectedVersion: version };
  sessionStorage.setItem(key, JSON.stringify(request));
  try {
    const result = await api(path, { ...request, ...fields });
    sessionStorage.removeItem(key);
    return result;
  } catch (error) {
    if (error.status >= 400 && error.status < 500) sessionStorage.removeItem(key);
    throw error;
  }
}

function addField(form, label, name, type = 'text', attributes = {}) {
  const control = node(type === 'textarea' || type === 'select' ? type : 'input', null, { name, required: '', ...attributes });
  if (control.tagName === 'INPUT') control.type = type;
  const wrapper = node('label', label);
  wrapper.append(control);
  form.append(wrapper);
  return control;
}
function options(select, list) {
  select.replaceChildren(node('option', 'Выберите', { value: '' }));
  for (const [value, label] of list) select.append(node('option', label, { value }));
}
function submit(form, label, action) {
  const button = node('button', label, { type: 'submit', class: 'btn primary' });
  const status = node('p', '', { role: 'status' });
  form.append(button, status);
  form.addEventListener('submit', async (event) => {
    event.preventDefault();
    button.disabled = true;
    status.textContent = '';
    try { await action(Object.fromEntries(new FormData(form)), status); }
    catch (error) { status.textContent = error.message === 'Failed to fetch' ? 'Связь прервалась. Повторите отправку с теми же данными.' : error.message; }
    finally { button.disabled = false; }
  });
}
function detail(container, title, value) {
  container.append(node('dt', title), node('dd', value ?? '—'));
}
function documentLink(entry) {
  return node('a', entry.documentRef || entry.id, { href: '/api/evidence/' + encodeURIComponent(entry.id) + '?download=1' });
}
async function encodeFile(file, type) {
  if (!file?.size || file.size > 5 * 1024 * 1024) throw new Error('Выберите файл размером до 5 МиБ.');
  if (!type.includes(file.type)) throw new Error('Формат файла не поддерживается.');
  return await new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(reader.result.split(',')[1]);
    reader.onerror = () => reject(new Error('Не удалось прочитать файл.'));
    reader.readAsDataURL(file);
  });
}
async function upload(work, input, claim) {
  const base64 = await encodeFile(input.file, ['application/pdf']);
  return command('/evidence', { parentKind: 'work', parentId: work.id, kind: claim.kind, date: input.date,
    fileName: input.file.name, mime: 'application/pdf', base64, signer: input.signer, documentRef: input.documentRef,
    claims: [{ ...claim, workId: work.id, caseId: work.case_id }] });
}
function instrumentFields(form) {
  addField(form, 'Дата выпуска документа', 'date', 'date');
  addField(form, 'Подписант', 'signer');
  addField(form, 'Номер документа', 'documentRef');
  addField(form, 'Документ PDF', 'file', 'file', { accept: 'application/pdf' });
}

function planForm(work, refresh) {
  const form = node('form');
  form.append(node('h3', 'Предложить план измерений'));
  const treated = addField(form, 'Счётчик отделения', 'treatedMeterId', 'select');
  const control = addField(form, 'Контрольный счётчик', 'controlMeterId', 'select');
  const meters = work.measurement.meters;
  const descriptions = (rows) => rows.map((m) => [m.id, [m.id, m.facilityId, unitName(m.unit), m.register].join(' · ')]);
  options(treated, descriptions(meters.filter((m) => m.treated)));
  treated.addEventListener('change', () => {
    const match = meters.find((m) => m.id === treated.value);
    options(control, descriptions(meters.filter((m) => !m.treated && m.unit === match?.unit && m.register === match?.register)));
  });
  addField(form, 'Начало периода до ремонта', 'preFrom', 'month');
  addField(form, 'Конец периода до ремонта (месяц исключён)', 'preTo', 'month');
  addField(form, 'Начало периода после ремонта', 'postFrom', 'month');
  addField(form, 'Конец периода после ремонта (месяц исключён)', 'postTo', 'month');
  addField(form, 'Последний день допуска документов за период после ремонта', 'admitBy', 'date');
  addField(form, 'Порог материальности, %', 'materialityPercent', 'number', { min: '0.001', max: '100', step: 'any' });
  addField(form, 'Измеритель услуги', 'serviceMetric');
  addField(form, 'Минимальный уровень услуги', 'serviceMinimum', 'number', { min: '0.000001', step: 'any' });
  addField(form, 'Измеритель нагрузки', 'exposureMetric');
  addField(form, 'Обоснование выбора контроля', 'matchRationale', 'textarea');
  form.append(node('p', 'Задайте два непересекающихся 12-месячных окна в UTC с одинаковыми календарными месяцами.'));
  instrumentFields(form);
  submit(form, 'Передать план на проверку', async ({ file, date, signer, documentRef, ...fields }, status) => {
    const claim = { ...fields, kind: 'measurement_plan', unit: meters.find((m) => m.id === treated.value).unit,
      materialityPercent: Number(fields.materialityPercent), serviceMinimum: Number(fields.serviceMinimum) };
    const receipt = await upload(work, { file, date, signer, documentRef }, claim);
    form.reset();
    status.textContent = 'План передан на проверку. ' + receipt.result.evidenceId;
    await refresh(status.textContent);
  });
  return form;
}
function parseRows(text, service) {
  return text.trim().split(/\r?\n/).map((line) => {
    const [month, firstRef, secondRef, ...rest] = line.split(';').map((part) => part.trim());
    const values = service ? [secondRef, ...rest] : rest;
    if (!/^\d{4}-\d{2}$/.test(month) || !firstRef || (!service && !secondRef) || values.length !== (service ? 4 : 2) ||
        values.some((value) => !/^\d+(?:[.,]\d+)?$/.test(value))) {
      throw new Error('Проверьте поля строки. Разделитель полей — точка с запятой.');
    }
    const [treated, control, treatedExposure, controlExposure] = values.map((value) => Number(value.replace(',', '.')));
    return { month, treated, control, ...(service ? { sourceRef: firstRef, treatedExposure, controlExposure,
      risks: Object.fromEntries(riskNames.map((risk) => [risk, false])) } :
      { treatedSourceRef: firstRef, controlSourceRef: secondRef }) };
  });
}
function sampleForm(work, refresh) {
  const form = node('form');
  form.append(node('h3', 'Передать месячные данные на проверку'));
  const kind = addField(form, 'Вид документа', 'kind', 'select');
  options(kind, Object.entries(kinds).slice(1));
  const phase = addField(form, 'Период', 'phase', 'select');
  options(phase, [['pre', 'До ремонта'], ['post', 'После ремонта']]);
  const hint = node('p');
  const rows = addField(form, 'Строки документа', 'rows', 'textarea', { rows: '5', 'aria-describedby': 'measurement-row-hint' });
  hint.id = 'measurement-row-hint';
  form.append(hint);
  const confirmation = addField(form, 'Для этих месяцев проверены погода, часы работы, посещаемость, перенос нагрузки, замена счётчика, вмешательство на контроле и зависимость между месяцами. Известных искажений и подозрения на зависимость нет.', 'riskReview', 'checkbox');
  const describe = () => {
    const service = kind.value === 'measurement_service';
    hint.textContent = service ? 'Одна строка на месяц. Месяц ГГГГ-ММ; ссылка на запись; уровень услуги объекта; уровень услуги контроля; нагрузка объекта; нагрузка контроля.'
      : 'Одна строка на месяц. Месяц ГГГГ-ММ; ссылка на показание объекта; ссылка на показание контроля; расход объекта; расход контроля.';
    confirmation.parentElement.hidden = !service;
    confirmation.required = service;
  };
  kind.addEventListener('change', describe);
  describe();
  instrumentFields(form);
  submit(form, 'Передать документ', async (fields) => {
    const plan = work.measurement.protocol;
    const service = fields.kind === 'measurement_service';
    const claim = { kind: fields.kind, phase: fields.phase, protocolId: plan.evidenceId, unit: plan.unit,
      rows: parseRows(rows.value, service) };
    const receipt = await upload(work, fields, claim);
    await refresh('Документ передан на проверку. ' + receipt.result.evidenceId);
  });
  return form;
}
function showSources(container, heading, entries, pending = false) {
  if (!entries.length) return;
  const group = node('details');
  group.append(node('summary', heading));
  const list = node('ul');
  for (const entry of entries) {
    const item = node('li');
    item.append(documentLink(entry));
    if (entry.kind) item.append(' · ' + kinds[entry.kind] + ' · ' + entry.date + ' · ' + entry.signer);
    if (entry.reviewedBy) item.append(' · проверил ' + entry.reviewedBy + ' · ' + entry.reviewedAt);
    if (entry.uploadedBy) item.append(' · загрузил ' + entry.uploadedBy);
    if (entry.digest) item.append(node('p', 'SHA-256 ' + entry.digest));
    if (pending) {
      const claim = node('details');
      claim.append(node('summary', 'Заявленные поля для сверки'), node('pre', JSON.stringify(entry.claim, null, 2)));
      item.append(claim);
    }
    list.append(item);
  }
  group.append(list);
  container.append(group);
}
function reviewForm(work) {
  const { protocol, pending } = work.measurement;
  const form = node('form');
  form.append(node('h3', protocol ? 'Допустить показания и контроль услуги' : 'Утвердить и зафиксировать план'));
  showSources(form, 'Документы на проверку', pending, true);
  const independent = pending.filter((entry) => !entry.own);
  const select = (label, name, kind) => {
    const input = addField(form, label, name, 'select');
    options(input, independent.filter((e) => e.kind === kind).map((e) => [e.id, [e.documentRef, e.date].join(' · ')]));
  };
  if (protocol) {
    select('Показания', 'observation', 'measurement_observations');
    select('Документ о качестве услуги', 'service', 'measurement_service');
  } else select('Документ с планом', 'plan', 'measurement_plan');
  addField(form, 'Я сверил документ и заявленные поля с исходными записями.', 'reviewed', 'checkbox');
  submit(form, protocol ? 'Допустить документы' : 'Утвердить план', async (fields) => {
    await command('/work/' + work.id + '/measurement', {
      action: protocol ? 'admit' : 'approve', evidenceIds: protocol ? [fields.observation, fields.service] : [fields.plan],
    }, work.version);
    location.reload();
  });
  return form;
}

function showProtocol(container, protocol, samples) {
  if (!protocol) {
    container.append(node('p', 'Сначала утвердите план до начала периода после ремонта.'));
    return;
  }
  const list = node('dl');
  detail(list, 'Утверждено', protocol.approvedAt);
  if (protocol.clockSource === 'demo') detail(list, 'Учебные часы', 'Время сценария. Сервер записал утверждение ' + protocol.approvedAtServer);
  detail(list, 'Порог материальности', pct(protocol.materialityPercent));
  detail(list, 'Периоды до и после', [protocol.preFrom + ' → ' + protocol.preTo, protocol.postFrom + ' → ' + protocol.postTo].join(' и '));
  if (protocol.live) {
    detail(list, 'Исходная единица', unitName(protocol.unit));
    detail(list, 'Контроль', protocol.controlMeterId + ' · ' + protocol.matchRationale);
    detail(list, 'Измеритель услуги и минимум', protocol.serviceMetric + ' · ' + number(protocol.serviceMinimum));
    detail(list, 'Измеритель нагрузки', protocol.exposureMetric);
    detail(list, 'Допуск периода после ремонта до', protocol.admitBy);
    detail(list, 'Допущено месяцев до и после', samples.filter((s) => s.phase === 'pre').length + ' / ' + samples.filter((s) => s.phase === 'post').length);
  } else detail(list, 'Источник', 'Учебный сценарий S8');
  container.append(list);
}
function showResult(container, result, unit) {
  if (!result) return;
  const list = node('dl');
  container.append(node('h3', 'Результат проверки'), node('p', statuses[result.state] || result.state), list);
  detail(list, 'Оценка эффекта', pct(result.effectMeanPercent));
  detail(list, '95% доверительный интервал', pct(result.lowerPercent) + ' … ' + pct(result.upperPercent));
  detail(list, 'Порог материальности', pct(result.materialityPercent));
  if (result.checkedAt) detail(list, 'Дата расчёта', result.checkedAt);
  if (Number.isFinite(result.effectNative)) {
    detail(list, 'Средний эффект за месяц в исходной единице', number(result.effectNative) + ' ' + unitName(unit));
  }
  if (result.mde) {
    const { cvPercent, cv8_12x12Percent, cv8_6x12Percent } = result.mde;
    detail(list, 'Модельный минимально выявляемый эффект', 'При CV ' + pct(cvPercent) + ', нормальной модели, независимых наблюдениях, двустороннем уровне 5 % и мощности 80 % получаем ' +
      pct(cv8_12x12Percent) + ' для 12 + 12 мес. и ' + pct(cv8_6x12Percent) + ' для 6 + 12 мес.');
  }
  for (const reason of result.missing || []) container.append(node('p', reasons[reason] || reason));
}

function showSampleRefs(container, samples) {
  if (!samples?.length) return;
  const details = node('details');
  details.append(node('summary', 'Исходные записи по месяцам'));
  const list = node('ul');
  const ordered = [...samples].sort((a, b) => a.month.localeCompare(b.month));
  for (const sample of ordered) list.append(node('li', [sample.month, sample.treatedSourceRef, sample.controlSourceRef, sample.serviceSourceRef].join(' · ')));
  details.append(list);
  container.append(details);
}

function updateWork(section, work, refresh, message) {
  const measurement = work.measurement;
  section.replaceChildren(node('h2', 'Проверка эффекта ремонта'));
  if (message) section.append(node('p', message, { role: 'status' }));
  if (!measurement) {
    section.append(node('p', 'Протокол измерений доступен для привязанного к делу ремонта при наличии прав.'));
    return;
  }
  const { protocol } = measurement;
  section.append(node('p', 'Расчёт опирается на допущенные документы. Проверка документов сама по себе не доказывает фактический эффект.'));
  showProtocol(section, protocol, measurement.samples || []);
  showResult(section, measurement.verification, protocol?.unit);
  showSources(section, 'Допущенные документы', measurement.evidence);
  showSampleRefs(section, measurement.samples);
  if (measurement.canUpload) {
    section.append(protocol ? sampleForm(work, refresh) : planForm(work, refresh));
  }
  if (measurement.canReview && measurement.pending.length) section.append(reviewForm(work));
  if (measurement.canVerify && protocol) {
    const form = node('form');
    submit(form, 'Рассчитать эффект', async () => {
      await command('/work/' + work.id + '/action', { action: 'verify' }, work.version);
      location.reload();
    });
    section.append(form);
  }
}

async function mount() {
  const main = document.getElementById('main');
  const match = /^\/work\/([^/]+)$/.exec(location.pathname);
  if (!match || !main?.querySelector('.pagehead h1')?.textContent.includes(match[1]) ||
      main.querySelector('[data-measurement]')) return;
  const [, id] = match;
  const section = node('section', null, { class: 'card space-before', 'data-measurement': id });
  const oldForm = main.querySelector('#verifyForm');
  if (oldForm?.previousElementSibling?.tagName === 'H3') oldForm.previousElementSibling.remove();
  oldForm?.remove();
  main.querySelector('#workAction option[value=verify]')?.remove();
  main.querySelector('#work-verify')?.remove();
  main.querySelector('.contextbar, .pagehead').after(section);
  try {
    session = await api('/session');
    if (!section.isConnected) return;
    const refresh = async (message) => {
      const work = await api('/work/' + id);
      if (!section.isConnected) return;
      if (work.case_id) updateWork(section, work, refresh, message);
      else section.remove();
    };
    await refresh();
  } catch (error) {
    section.replaceChildren(node('p', 'Раздел замеров не загрузился. ' + error.message, { role: 'alert' }));
  }
}

const root = document.getElementById('app');
if (root) {
  new MutationObserver(() => { void mount(); }).observe(root, { childList: true });
  void mount();
}
