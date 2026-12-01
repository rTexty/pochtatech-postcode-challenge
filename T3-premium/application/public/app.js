const rub = value => value == null ? 'Нет оценки' : new Intl.NumberFormat('ru-RU', {
  style: 'currency', currency: 'RUB', minimumFractionDigits: 2, maximumFractionDigits: 2
}).format(value / 100);
const date = value => value ? new Intl.DateTimeFormat('ru-RU', {
  timeZone: 'Europe/Moscow', dateStyle: 'short'
}).format(new Date(value)) : '—';
const slotDate = value => new Intl.DateTimeFormat('ru-RU', {
  timeZone: 'Europe/Moscow', dateStyle: 'short', timeStyle: 'short'
}).format(new Date(value));
const safe = value => String(value ?? '').replace(/[&<>"']/g, c => ({
  '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;'
}[c]));
const results = { buy:'Подписка подходит', conditional:'Сначала нужна проверка', decline:'Лучше обычные услуги', stale:'Нужно обновить расчёт' };
const reasons = {
  EXISTING_EQUIVALENT:'Услуга уже входит в ваш договор',
  VALUE_GATE:'Стоимость услуг не покрывает плату',
  PERIOD_CAP_BINDING:'Льгота ограничена одним случаем на оплаченный период',
  RIGHTS_DENIED:'Услуга недоступна в этом отделении или на этой площадке',
  RIGHTS_UNKNOWN:'Требуется подтвердить право на услугу',
  CAPACITY_UNKNOWN:'Доступность окна ещё не подтверждена',
  CAPACITY_FULL:'Свободных окон нет или лимит исчерпан',
  VALUE_UNKNOWN:'Недостаточно сведений о ваших затратах',
  PRICE_VERSION:'Версия тарифа устарела',
  OUT_OF_SCOPE_RATE:'Дата, количество или отделение вне условий тарифа',
  BUYER_NET_NONPOSITIVE:'Выгода клиента после платы не положительна',
  OPERATOR_NET_NONPOSITIVE:'Расходы на обслуживание покрывают весь доход или превышают его',
  ELIGIBLE:'Условия подтверждены в учебной модели'
};
const line = (name, value) => '<div><span>' + safe(name) + '</span><b>' + safe(value) + '</b></div>';
const moneyRows = (rows, showUnknown = false) => '<div class="money-rows">' + rows.filter(([,value]) => showUnknown || value != null)
  .map(([label,value]) => line(label,rub(value))).join('') + '</div>';

function table(caption, headers, rows) {
  return '<div class="result-table"><table><caption>' + safe(caption) + '</caption><thead><tr>'
    + headers.map(header => '<th scope="col">' + safe(header) + '</th>').join('')
    + '</tr></thead><tbody>' + rows.map(row => '<tr>' + row.map(value => '<td>' + safe(value) + '</td>').join('') + '</tr>').join('')
    + '</tbody></table></div>';
}

function outcomeNarrative(data, notes) {
  const fee = rub(data.feeKop);
  const buyer = rub(data.buyerNetKop);
  const operator = rub(data.operatorNetKop);
  const reasonText = notes.length ? notes.map(safe).join(' ').toLowerCase() : 'условия требуют проверки';
  if (data.plan === 'home') {
    const periods = new Set((data.inputSummary?.benefitJobs ?? []).map(job => job.period).filter(Boolean));
    const cluster = periods.size === 1
      ? ' Все выбранные случаи приходятся на один оплаченный месяц, поэтому действует лимит одного использования каждой льготы в период: повторные посылки в том же месяце не увеличивают ценность подписки.'
      : '';
    if (data.outcome === 'buy') return 'Коротко: за выбранный срок вы платите ' + fee + '; по вашим оценкам выгода после платы составляет ' + buyer + ', а модельный вклад оператора до постоянных расходов — ' + operator + '.' + cluster;
    if (data.outcome === 'decline') return 'Коротко: подписка не рекомендуется. После платы результат для вас — ' + buyer + '. Это решение только о подписке, а не отказ в обычной доставке или хранении за отдельную плату.' + cluster;
    if (data.outcome === 'conditional') return 'Коротко: решение условное, потому что ' + reasonText + '. До проверки нельзя считать экономию подтверждённой.' + cluster;
    return 'Коротко: расчёт устарел или выходит за применимый тариф. Обновите его перед оформлением; старый результат нельзя использовать как обещание цены.' + cluster;
  }
  const payment = 'Коротко: членство стоит ' + fee + ' за месяц, измеряемые почтовые выезды — ' + rub(data.meterKop) + ', поэтому ожидаемый платёж — ' + rub(data.totalBeforeVatKop) + ' без НДС.';
  const saved = data.inputSummary?.savedMinutes != null && data.inputSummary?.hourlyCostKop != null ? Math.round(data.inputSummary.savedMinutes * data.inputSummary.hourlyCostKop / 60) : null;
  const transfer = ' Оценка времени ' + (saved == null ? 'не задана' : rub(saved)) + '; членство — ' + fee + (saved === data.feeKop ? ', поэтому в этом примере они полностью компенсируют друг друга' : '') + '. Остаток клиента включает ожидаемую компенсацию ' + rub(data.creditExposure?.expectedKop) + ' как перевод, а не независимую экономию.';
  const assumptions = ' Допущения: пропуски независимы, ожидаемые компенсации ограничены двумя в месяц и двенадцатью в договорный год; компенсация является переводом, а не новой совместной ценностью.' + transfer + ' Обычная почтовая выручка показана отдельно и не считается инкрементальным доходом подписки. Тарифная строка сбора — историческая тарифная строка с неподтверждёнными датой, договором и применимостью к адресу.';
  if (data.outcome === 'buy') return payment + ' По введённым оценкам ценность клиента после членства — ' + buyer + ', инкрементальный вклад оператора по модели до затрат на привлечение и постоянных расходов — ' + operator + '.' + assumptions;
  if (data.outcome === 'decline') return payment + ' Подписка отклонена: ' + reasonText + '. Это не отказ в выездах; они остаются доступны как отдельная измеряемая услуга.' + assumptions;
  if (data.outcome === 'conditional') return payment + ' Решение условное: ' + reasonText + '. До подтверждения прав, доступности или ценности экономия не считается доказанной.' + assumptions;
  return payment + ' Расчёт устарел или выходит за тарифные условия. Обновите окна и тарифную версию перед оформлением.' + assumptions;
}

function quote(data) {
  const household = data.plan === 'home';
  const rows = [
    [household ? 'Плата за выбранный срок' : 'Координация за месяц', data.feeKop],
    ['Выгода клиента после платы', data.buyerNetKop],
    ['Инкрементальный вклад оператора по модели', data.operatorNetKop]
  ];
  const input = data.inputSummary;
  if (household) {
    rows.push(['Обычная пересылка в обоих вариантах', data.evidence?.postageKop]);
    const packaging = (input?.benefitJobs ?? []).reduce((sum, job) =>
      sum + (job.kind === 'packaging' ? job.benefitKop : 0), 0);
    if (packaging && data.comparator?.id === 'ordinary-final-basket') {
      rows.push(['Скидка на упаковку · учтённая часть выгоды', packaging]);
    }
  } else rows.push(
    ['Выезды по тарифу, без НДС', data.meterKop],
    ['Всего до НДС', data.totalBeforeVatKop],
    ['Ожидаемые компенсации с лимитами', data.creditExposure?.expectedKop],
    ['Наибольшая выплата за период', data.creditExposure?.worstKop]
  );
  const periods = (data.periods ?? []).map(p => {
    const regular = household ? p.ordinaryGeneralizedKop : data.comparator?.baselineKop;
    const subscribed = household ? p.subscribedGeneralizedKop : data.totalBeforeVatKop;
    return [p.period, date(p.startAt) + ' – ' + date(p.endAt), rub(regular), rub(subscribed), rub(p.buyerNetKop)];
  });
  const notes = [...new Set((data.reasons ?? []).map(e => reasons[e.code]).filter(Boolean))];
  const payback = data.paybackPeriod ? 'С месяца ' + data.paybackPeriod
    : household && data.buyerNetKop == null ? 'Нет оценки' : 'Не достигнута';
  const schedule = input?.slots?.length ? '<details><summary>Даты и тарифы выездов</summary>' + table(
    'Окна по договорной тарифной зоне', ['Окно','Площадка','Дата','Отправлений','За выезд, без НДС'],
    input.slots.map(slot => [slot.slotId,slot.locationId,slotDate(slot.startAt) + ' – ' + slotDate(slot.endAt),slot.items,rub(slot.rateKop)])
  ) + '<p class="fine">Договорный сбор в учебной зоне Москвы. Заказ накануне до 18:00 МСК. Это историческая тарифная строка с неподтверждённой датой вступления в силу, договорной применимостью и территорией.</p></details>' : '';
  const sourceLabel = household ? '<p class="fine">Источник календаря: ' + safe(data.calendarSource ?? 'календарь, переданный в этом расчёте') + '. Пользовательские поля формы не перезаписываются.</p>' : '';
  return '<h3 class="decision ' + safe(data.outcome) + '">' + safe(results[data.outcome]) + '</h3>' + sourceLabel
    + '<div class="plain-summary"><p>' + outcomeNarrative(data, notes) + '</p></div>'
    + moneyRows(rows, household)
    + '<div class="money-rows">' + line('Устойчивая окупаемость', payback) + '</div>'
    + (input?.windows != null ? '<p>' + safe(input.windows) + ' выездов · ' + safe(input.locations) + ' площадок</p>' : '')
    + '<p>' + notes.map(safe).join('. ') + '</p>'
    + '<p><small>Учебный расчёт · тариф ' + safe(data.version) + ' · условия ' + safe(data.termsVersion) + '</small></p>'
    + (household ? '<p class="fine">Расчёт по вашему календарю предполагает, что в каждом месяце льготы используются для доступных услуг с наибольшей экономией по вашим оценкам. Стоимость хранения включает вашу оценку времени. Данные о фактическом спросе отсутствуют.</p>' : '')
    + table('Сравнение по периодам (МСК)', ['Период от начала расчёта','Даты','Обычные услуги','С подпиской','Выгода после платы'], periods) + schedule;
}

function homeSummary(data, dates) {
  const annual = data.annualizedMaximums;
  const rows = [
    ['Получено за подписку', data.collectedKop],
    ['Заработано за активные периоды', data.earnedKop],
    ['Возврат по сценарию', data.refundedKop],
    ['Полное использование услуг за год', annual.serviceKop],
    ['Резервирование мощности за год', annual.reservationKop],
    ['Предельные компенсации за год', annual.remedyKop],
    ['Обслуживание за год при полном использовании', annual.servicingKop],
    ['Ожидаемые компенсации в сценарии', data.projectedCostByCategory?.remedy],
    ['Учтённые компенсации в сценарии', data.realizedCostByCategory?.remedy],
    ['Бюджет обязательств на год', data.policy.envelopeKop],
    ['Остаток бюджета после полного использования', data.policy.headroomKop],
    ['Дефицит бюджета', data.policy.shortfallKop]
  ];
  const modes = {active:'Оплачен', pause:'Пауза', cancel:'Отменён'};
  const periods = data.monthlyRows.map(row => [
    dates[row.month - 1] ?? row.month, modes[row.mode], rub(row.collectedKop),
    rub(row.earnedKop), rub(row.refundKop ?? 0), rub(row.cashFulfillmentKop ?? 0)
  ]);
  return moneyRows(rows) + table('Действия и движение средств по сценарию',
    ['Период','Действие','Получено','Заработано','Возврат','Затраты месяца'], periods)
    + (!data.checkoutSupport ? '<p>Годовая предоплата доступна для сравнения условий. В учебном оформлении действует ежемесячная оплата.</p>' : '');
}

function annualCreditRows(annual) {
  return moneyRows([
    ['Ожидаемая дополнительная компенсация', annual.expectedKop],
    ['Наибольшая дополнительная выплата по сценарию', annual.worstKop],
    ['Договорный максимум по остатку годового лимита', annual.remainingMaximumKop],
    ['Договорный максимум за полный год', annual.contractualMaximumKop]
  ]);
}

function modelSummary(data) {
  const model = data.model;
  const reference = model.annualCreditProjection;
  const scope = data.firmCount === 0 ? 'портфель из 0 компаний'
    : data.creditScope === 'affected_firms_aggregate' ? 'все затронутые компании' : 'одна компания';
  return '<p>Компаний в сценарии: ' + safe(data.firmCount) + ' · площадок: ' + safe(data.locationCount) + '</p>' + moneyRows([
    ['Плата за обе подписки за месяц', data.grossSubscriptionMrrKop],
    ['Координация компаний', model.wrapperMrrKop],
    ['Вклад при ожидаемых компенсациях', model.projectedContributionKop],
    ['Результат при ожидаемых компенсациях после постоянных расходов', model.projectedProfitKop],
    ['Результат при заданных выплатах до привлечения · модельный, не наблюдаемый', model.realizedProfitKop],
    ['Результат после затрат на привлечение · CAC/churn, если заданы', model.profitAfterAcquisitionKop]
  ], true) + '<h3>Компенсации и резерв за месяц</h3>' + moneyRows([
    ['Ожидаемые компенсации с лимитами', model.cappedExpectedCreditKop],
    ['Наибольшая выплата по сценарию', model.worstCreditKop],
    ['Договорный максимум на текущем остатке лимитов', model.contractualMaximumCreditKop],
    ['Выплаты стресс-сценария', model.postedCreditKop],
    ['Резерв по предложенной политике', model.reserveKop],
    ['Профинансированный резерв', model.fundedReserveKop],
    ['Непокрытая резервом сумма по политике', model.unfundedReserveKop],
    ['Наибольшая выплата по сценарию сверх финансирования', model.worstAboveFundedKop]
  ]) + '<h3>Оценка риска за месяц · ' + safe(scope) + '</h3>' + moneyRows([
    ['Ожидаемая компенсация', data.credit.expectedKop], ['Наибольшая выплата по сценарию', data.credit.worstKop]
  ]) + '<h3>Годовая оценка · весь портфель</h3>'
    + annualCreditRows(model.annualPortfolioCreditProjection)
    + (reference.scope === 'per_firm' ? '<h3>Справочный расчёт · одна компания</h3>' + annualCreditRows(reference) : '')
    + '<p class="fine">Модельный реализованный результат не является наблюдаемым денежным результатом или резервом; обычная почтовая выручка исключена из инкрементального дохода подписки. Суммы рассчитаны по допущениям. Данных о покупках и фактических выплатах для модели нет.</p>';
}

function summary(data, form) {
  const html = data.annualizedMaximums
    ? homeSummary(data, [...form.querySelectorAll('[data-scenario-index] legend')].map(row => row.textContent))
    : modelSummary(data);
  return html + '<details><summary>Все расчётные строки</summary><pre>' + safe(JSON.stringify(data,null,2)) + '</pre></details>';
}

const nullableNumber = value => value == null || value === '' ? null : Number(value);
const kopecks = value => value == null || value === '' ? null : Math.round(Number(value) * 100);

function refreshHomeRates(form, catalog) {
  const choices = new Map(catalog.priceRows.map(row => [row.id,row.amountKop]));
  for (const input of form.querySelectorAll('select[name$="-rate"]')) {
    for (const option of input.options) {
      option.textContent = choices.has(option.value) ? rub(choices.get(option.value)) : 'Тариф недоступен';
    }
  }
}

function homeInput(fields, session, catalog) {
  const jobs = [];
  const avoidedCostKopByJob = {};
  for (const [name,value] of fields) {
    if (!name.endsWith('-quantity') || !Number(value)) continue;
    const row = name.slice(0, -'-quantity'.length);
    const [service,index] = row.split('-');
    const periodValue = fields.get(service === 'storage' && +index <= 4 ? 'period' + (+index - 1) : row + '-period');
    const period = Number(periodValue === 'storage' ? fields.get('period' + (+index - 1)) : periodValue);
    const recipient = fields.get(row + '-recipient');
    const jobRef = row + '-' + recipient;
    const priceRowId = fields.get(row + '-rate');
    const branchId = fields.get(row + '-branch') || (service === 'parcel' ? 'branch-a' : fields.get('branch'));
    jobs.push({jobRef, period, service, quantity:Number(value), priceRowId, branchId});
    if (service === 'storage') avoidedCostKopByJob[jobRef] = kopecks(fields.get(row + '-avoided') || fields.get('avoided'));
  }
  const months = Number(fields.get('months'));
  if (!jobs.length) throw Error('Добавьте хотя бы одну услугу с количеством больше нуля.');
  if (jobs.some(job => job.period > months)) throw Error('Укажите период услуги в пределах выбранного срока или поставьте количество 0.');
  return {version:catalog.version, startAt:session.clockAt, months, jobs, comparatorId:fields.get('comparatorId'), avoidedCostKopByJob};
}

function businessInput(fields, catalog) {
  const locations = [...new Set([...fields].filter(([name]) => name.startsWith('slots-')).map(([name]) => name.slice(6)))].map(locationId => {
    const itemsPerWindow = Number(fields.get('items-' + locationId));
    const [min,max] = fields.get('band-' + locationId).split('-').map(Number);
    if (itemsPerWindow < min || itemsPerWindow > max) {
      throw Error('Количество отправлений за выезд должно соответствовать выбранной тарифной группе.');
    }
    return {locationId,slotIds:fields.getAll('slots-' + locationId),itemsPerWindow};
  });
  if (!locations.length) throw Error('Выберите хотя бы одно окно на площадке.');
  return {version:catalog.version, locations, existingContract:fields.get('existingContract'),
    savedMinutes:nullableNumber(fields.get('savedMinutes')), hourlyCostKop:kopecks(fields.get('hourlyRub')),
    lossPerMissKop:kopecks(fields.get('lossRub')), missBp:kopecks(fields.get('missPercent')), comparisonId:'metered-business'};
}

function homeActions(fields) {
  const actions = [];
  for (let i = 0; i < Number(fields.get('scenarioMonths')); i++) {
    const mode = fields.get('mode-' + i);
    const active = mode === 'active';
    actions.push({mode, storage:active ? fields.get('storage-' + i) : 'none',
      packaging:active && fields.has('packaging-' + i), pickup:active && fields.has('pickup-' + i),
      missed:active && fields.has('missed-' + i)});
    if (mode === 'cancel') break;
  }
  return {variant:fields.get('variant'),actions};
}

async function formBody(form) {
  const kind = form.dataset.jsonForm;
  const fields = new FormData(form);
  if (fields.has('preset')) return {preset:fields.get('preset')};
  if (kind === 'home-quote') {
    const [session,catalog] = await Promise.all([getData('/api/session'),getData('/api/catalog')]);
    refreshHomeRates(form,catalog);
    return homeInput(fields,session,catalog);
  }
  if (kind === 'business-quote') return businessInput(fields,await getData('/api/catalog'));
  if (kind === 'home-terms') return homeActions(fields);
  if (kind === 'admin-model') {
    const numeric = ['units','firmCount','locationCount','missBp','windowsPerFirm','depotFirms','depotMisses','remainingPeriodCredits','remainingYearCredits'];
    const counts = Object.fromEntries(numeric.map(name => [name,Number(fields.get(name))]));
    return {...counts, correlation:fields.get('correlation'), postedCreditKop:kopecks(fields.get('postedCreditRub')) ?? counts.firmCount * 100000};
  }
  if (kind === 'staff') {
    const role = fields.get('role');
    return {role, enabled:fields.get('enabled') === 'true', locationIds:role === 'firm_finance' ? [] : fields.getAll('locationIds')};
  }
  if (kind === 'waitlist') return {
    fixtureUnitId:fields.get('fixtureUnitId'), consentVersion:fields.get('consentVersion'),
    feedbackConsent:fields.has('feedbackConsent'), marketingConsent:fields.has('marketingConsent')
  };
  if (!fields.has('acceptRecurring')) throw Error('Подтвердите согласие на ежемесячное продление.');
  if (kind === 'renew') {
    const {currentTermsVersion} = await getData('/api/' + (form.dataset.plan === 'home' ? 'home' : 'company'));
    if (!currentTermsVersion) throw Error('Актуальные условия пока недоступны.');
    return {action:'renew', termsVersion:currentTermsVersion};
  }
  return {quoteId:fields.get('quoteId'), termsVersion:fields.get('termsVersion'), acceptRecurring:true};
}

const errorMessages = {
  STALE_QUOTE:'Расчёт устарел. Рассчитайте заново и подтвердите актуальные условия.',
  TERMS_CHANGED:'Условия изменились. Ознакомьтесь с новой версией и подтвердите согласие.',
  CAPACITY_FULL:'Окно занято или исчерпан лимит.',
  BUSY:'Сервис занят. Повторите попытку.'
};
class ApiError extends Error {
  constructor(reply) {
    const code = reply?.error?.code;
    super(errorMessages[code] ?? reply?.error?.message ?? 'Операция отклонена.');
    this.code = code;
  }
}

async function getData(url) {
  const response = await fetch(url,{cache:'no-store'});
  const reply = await response.json();
  if (!response.ok) throw new ApiError(reply);
  return reply.data;
}

async function post(url, data, csrf, key) {
  const options = {method:'POST', headers:{'content-type':'application/json','x-csrf-token':csrf,'idempotency-key':key},
    body:JSON.stringify(data)};
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      const response = await fetch(url,options);
      if (response.status === 503 && attempt === 0) continue;
      const reply = await response.json();
      if (!response.ok) throw new ApiError(reply);
      return reply.data;
    } catch (error) {
      if (error instanceof ApiError) throw error;
      if (attempt === 1) throw Error('Связь прервалась. Повторите попытку.');
    }
  }
}

const telemetry = new Map();
function track(type, subjectId) {
  if (!subjectId) return Promise.resolve();
  const identity = type + ':' + subjectId;
  const previous = telemetry.get(identity);
  if (previous?.request) return previous.request;
  const key = previous?.key ?? crypto.randomUUID();
  const request = post('/api/telemetry',{type,subjectId},document.body.dataset.csrf,key)
    .catch(() => { telemetry.set(identity,{key}); });
  telemetry.set(identity,{key,request});
  return request;
}

for (const element of document.querySelectorAll('[data-telemetry]')) {
  const send = () => track(element.dataset.telemetry,element.dataset.subject);
  if (typeof IntersectionObserver === 'function') {
    const observer = new IntersectionObserver(entries => {
      if (entries.some(entry => entry.isIntersecting)) {
        observer.disconnect();
        void send();
      }
    });
    observer.observe(element);
  } else void send();
}

for (const details of document.querySelectorAll('[data-terms]')) {
  details.addEventListener('toggle', () => {
    if (details.open) void track('terms_viewed', details.dataset.subject || details.closest('form')?.elements.quoteId?.value);
  });
}

const panels = {
  'home-quote':'#quote-result', 'business-quote':'#business-quote-result', 'admin-model':'#model-result',
  'home-terms':'#home-terms-result', staff:'#staff-result', waitlist:'#waitlist-result',
  checkout:'#checkout-result', renew:'#renew-result'
};
const activePanels = new Set();

function showCheckout(box, data) {
  if (!box) return;
  const form = box.querySelector('form');
  const available = data?.outcome === 'buy' && data.termsVersion;
  box.hidden = !available;
  form.elements.quoteId.value = available ? data.quoteId : '';
  form.elements.termsVersion.value = available ? data.termsVersion : '';
  form.elements.acceptRecurring.checked = false;
  form.querySelector('[data-terms]').open = false;
  form.querySelector('[data-terms-version]').textContent = form.elements.termsVersion.value;
  form.querySelector('[data-checkout-price]').textContent = available ? 'Первый учебный платёж · ' + rub(
    data.plan === 'home' ? data.periods?.[0]?.feeKop : data.feeKop) : '';
  box.querySelector('#checkout-result').textContent = '';
}

async function submitForm(form, event) {
  event.preventDefault();
  const kind = form.dataset.jsonForm;
  const selector = panels[kind];
  const panel = document.querySelector(selector);
  if (!panel || activePanels.has(selector)) return;
  const isQuote = kind.endsWith('-quote');
  const box = isQuote ? document.getElementById('checkoutPanel') : null;
  if (isQuote && activePanels.has(panels.checkout)) return;
  showCheckout(box);
  activePanels.add(selector);
  if (event.submitter) event.submitter.disabled = true;
  panel.textContent = 'Обрабатываем…';
  try {
    const body = await formBody(form);
    if (kind === 'renew' && body.termsVersion !== form.elements.termsVersion.value) {
      form.elements.termsVersion.value = body.termsVersion;
      form.elements.acceptRecurring.checked = false;
      form.querySelector('[data-terms-version]').textContent = body.termsVersion;
      form.querySelector('[data-terms]').open = true;
      throw new ApiError({error:{code:'TERMS_CHANGED'}});
    }
    if (kind === 'checkout') await track('checkout_started',body.quoteId);
    const data = await post(form.action,body,form.elements._csrf.value,crypto.randomUUID());
    if (kind === 'checkout' || kind === 'renew') {
      const destination = form.dataset.destination ?? (form.dataset.plan === 'home' ? '/account' : '/company');
      location.assign(destination);
    } else if (isQuote) {
      const presetLabel = event.submitter?.textContent?.trim() || body.preset;
      const calendarSource = body.preset ? 'готовый пример «' + presetLabel + '»' : 'ваш календарь из формы';
      panel.innerHTML = quote(data.plan === 'home' ? {...data, calendarSource} : data);
      showCheckout(box,data);
    } else if (kind === 'staff' || kind === 'waitlist') {
      panel.textContent = kind === 'staff' ? 'Доступ сохранён' : 'Параметры участия сохранены';
    } else {
      panel.innerHTML = summary(data,form);
    }
  } catch (error) {
    panel.textContent = error.message;
    if (kind === 'checkout' && error.code === 'STALE_QUOTE') form.elements.acceptRecurring.checked = false;
    if (kind === 'renew' && error.code === 'TERMS_CHANGED') form.elements.acceptRecurring.checked = false;
  } finally {
    activePanels.delete(selector);
    if (event.submitter) event.submitter.disabled = false;
  }
}

for (const form of document.querySelectorAll('form[data-json-form]')) form.addEventListener('submit', event => submitForm(form,event));

const scale = document.querySelector('[data-json-form="admin-model"]');
scale?.elements.units.addEventListener('change', event => {
  const {firms,locations} = event.target.selectedOptions[0].dataset;
  scale.elements.firmCount.value = firms;
  scale.elements.locationCount.value = locations;
  scale.elements.depotFirms.value = 0;
  scale.elements.depotMisses.value = 0;
});

const scenario = document.querySelector('[data-json-form="home-terms"]');
scenario?.elements.scenarioMonths.addEventListener('input', event => {
  for (const row of scenario.querySelectorAll('[data-scenario-index]')) row.hidden = Number(row.dataset.scenarioIndex) >= Number(event.target.value);
});

document.querySelector('#familyFilter')?.addEventListener('change', event => {
  for (const row of document.querySelectorAll('[data-recipient]')) row.hidden = Boolean(event.target.value) && row.dataset.recipient !== event.target.value;
});
for (const link of document.querySelectorAll('.topbar nav a')) if (link.pathname === location.pathname) link.setAttribute('aria-current','page');
for (const button of document.querySelectorAll('[data-print]')) button.onclick = () => window.print();

for (const band of document.querySelectorAll('select[name^="band-"]')) {
  band.addEventListener('change', () => {
    const [min,max] = band.value.split('-').map(Number);
    const items = band.form.elements['items-' + band.name.slice(5)];
    if (Number(items.value) < min || Number(items.value) > max) items.value = min;
  });
}
