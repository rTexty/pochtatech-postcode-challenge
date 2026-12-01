import { addMonthsClampedMoscow, escapeHtml, formatDate, formatDateTime, formatRub, iso, moscowParts, randomId, startOfNextMoscowMonth } from './util.js';
import { WAITLIST_UNITS } from './seed.js';
import { homeBasketJobs } from './quotes.js';
import { scalePreset } from './model.js';

function money(value) { return formatRub(value); }
function dt(value) { return formatDateTime(typeof value === 'string' ? Date.parse(value) : value); }
function option(value, label, selected = false) {
  return `<option value="${escapeHtml(value)}"${selected ? ' selected' : ''}>${escapeHtml(label)}</option>`;
}
function numberField(name, label, value, { min = 0, max = 100000, step = 1, required = true } = {}) {
  return `<label>${escapeHtml(label)}<input type="number" name="${name}" value="${value}" min="${min}" max="${max}" step="${step}"${required ? ' required' : ''}></label>`;
}
function offerContext(session) {
  return session.actor?.householdId ?? session.actor?.firmId ?? '';
}
function trackedView(session, type) {
  const subject = offerContext(session) || 'anonymous';
  return ` data-telemetry="${type}" data-subject="${escapeHtml(subject)}"`;
}
function hidden(csrf, extra = '') {
  return `<input type="hidden" name="_csrf" value="${escapeHtml(csrf)}"><input type="hidden" name="_idem" value="${randomId('form').replaceAll('-', '')}">${extra}`;
}
function statusBadge(status) {
  const map = { active: 'Активна', paused: 'Пауза', grace: 'Можно продлить', expired: 'Истекла', canceled: 'Отменена', withdrawn: 'Завершена', draft: 'Черновик', issued: 'Выставлен', booked: 'Забронировано', served: 'Выполнено', operator_miss: 'Пропуск оператора' };
  return `<span class="badge">${escapeHtml(map[status] ?? status ?? '—')}</span>`;
}

export function shell({ title, body, session, wide = false }) {
  const actor = session.actor;
  const nav=[['/plans','Тарифы'],['/calculator','Для семьи'],['/business/quote','Для бизнеса']];
  if(actor?.householdId)nav.push(['/account','Моя подписка'],['/account/family','Посылки']);
  if(actor?.firmId)nav.push(['/company','Компания']);
  if(actor?.role==='post_admin')nav.push(['/admin','Управление']);
  return `<!doctype html>
<html lang="ru">
<head>
<meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>${escapeHtml(title)} · Почта Премиум</title>
<link rel="stylesheet" href="/styles.css"><link rel="stylesheet" href="/member.css">
<script defer src="/app.js"></script>
</head>
<body data-csrf="${escapeHtml(session.csrfToken)}">
<a class="skip" href="#main">К содержимому</a>
<header class="topbar">
  <a class="wordmark" href="/" aria-label="Почта Премиум — на главную"><span>Почта</span> Премиум</a>
  <nav aria-label="Основная навигация">${nav.map(([href,label])=>`<a href="${href}">${label}</a>`).join('')}</nav>
  <div class="actor-chip">${actor ? `${escapeHtml(actor.displayLabel)} · демо` : 'Гостевой доступ'}</div>
</header>
<main id="main" class="${wide ? 'wide' : ''}">${body}</main>
<footer class="footer">Учебный сервис. Данные, платежи и события смоделированы. Первичные источники и ограничения указаны в условиях.</footer>
</body></html>`;
}

export function loginRequiredPage(session, area) {
  const body = `<section class="page-title"><h1>${escapeHtml(area)}</h1><p>Для доступа выберите соответствующий учебный кабинет.</p><p><a class="button" href="/#access">Перейти к выбору кабинета</a></p></section>`;
  return shell({ title: `${area} · нужен вход`, body, session });
}


export function landingPage(session, clockAt) {
  const csrf=session.csrfToken;
  const roles=[['home-demo','Семья'],['seller-admin','Владелец магазина'],['ledger-owner','Владелец «Северный шкаф»'],['seller-dispatch','Диспетчер'],['seller-finance','Бухгалтер'],['post-admin','Администратор'],['other-seller','Другая организация']];
  const logins=roles.map(([key,label])=>`<form method="post" action="/api/login" class="inline-form">${hidden(csrf)}<input type="hidden" name="fixtureKey" value="${key}"><button type="submit" class="ghost">${label}</button></form>`).join('');
  const body=`<section class="member-hero"><div><p class="eyebrow">Почта Премиум</p><h1>Посылки семьи<br>в одном месте</h1>
  <p class="lead">Следите за отправлениями близких, продлевайте хранение и выбирайте время получения.</p>
  <div class="hero-actions"><a class="button" href="/calculator">Рассчитать и подписаться</a><a class="text-link" href="/business/quote">Для бизнеса ↗</a></div>
  <p class="member-price"><strong>29 ₽</strong> в месяц за «Премиум Дом»</p></div>
  <figure><img src="/assets/parcel.jpg" alt="Синяя коробка и письмо на светлом столе"></figure></section>
  <details class="member-logins demo-access" id="access" open><summary>Выбрать учебный кабинет</summary><p>Сначала выберите роль: семья, владелец, диспетчер, бухгалтер или администратор. После входа можно вернуться к расчёту.</p><div>${logins}</div><small>Локальная демонстрация на ${escapeHtml(formatDate(clockAt))}. Все операции учебные. Анонимные просмотры предложения записываются только локально с псевдонимом текущей учебной сессии; внешние службы не используются.</small></details>
  <section class="plan-grid" aria-label="Сравнение подписок"${trackedView(session,'offer_rendered')}><article class="plan-card sand"><p class="eyebrow">Для семьи</p><h2>Премиум Дом</h2><p>Сроки хранения, уведомления и льготы для посылок семьи.</p><ul><li>Одно продление хранения до семи дней</li><li>Льгота на упаковку 2 ₽ и одно доступное окно получения за оплаченный месяц</li><li>При подтверждённом пропуске окна возможна компенсация до 6 ₽ за период</li></ul><p><a class="button secondary" href="/calculator">Рассчитать и подписаться →</a> <a href="/plans">Условия «Дома»</a></p></article>
  <article class="plan-card"><p class="eyebrow">Для отправителей</p><h2>Премиум Бизнес</h2><p>Сбор, возвраты и документы всех ваших площадок в одном кабинете.</p><p class="price">от 900 ₽<small> / месяц</small></p><p>Каждая дополнительная площадка — 450 ₽. Выезды оплачиваются отдельно по действующему тарифу.</p><a href="/business/quote">Рассчитать для компании →</a></article></section>
  <section class="faq" id="faq"><h2>Частые вопросы</h2><details open><summary>Что входит в «Премиум Дом»?</summary><p>Семейное отслеживание, одно продление хранения до семи дней, льгота на упаковку 2 ₽ и одно доступное окно получения за оплаченный месяц. Пересылка оплачивается отдельно.</p></details><details><summary>Когда подписка не нужна?</summary><p>Если все посылки приходятся на один месяц, лимит одного случая в период делает подписку невыгодной. Калькулятор показывает отказ честно.</p></details><details><summary>Как отменить или вернуть платёж?</summary><p>Продление отключается одним действием до конца оплаченного периода. Немедленный учебный возврат — отдельное действие.</p></details><details><summary>Это настоящие платежи и тарифы?</summary><p>Нет. Данные, платежи и спрос смоделированы. Тарифные строки могут быть историческими допущениями; это историческая тарифная строка, а применимость к реальному адресу и договору не подтверждена.</p></details></section><section class="waitlist"><h2>Лист ожидания</h2><form method="post" action="/api/waitlist" data-json-form="waitlist" class="stack-form">${hidden(csrf)}<label>Учебный участник<select name="fixtureUnitId">${WAITLIST_UNITS.map((id,i)=>`<option value="${id}">Участник ${i+1}</option>`).join('')}</select></label><label class="check"><input type="checkbox" name="feedbackConsent">Согласен дать обратную связь</label><label class="check"><input type="checkbox" name="marketingConsent">Согласен получать предложения</label><input type="hidden" name="consentVersion" value="consent-2026-11"><button>Сохранить мой выбор</button></form><p id="waitlist-result" aria-live="polite"></p></section>`;
  return shell({title:'Почта Премиум',body,session,wide:true});
}
export function plansPage(session) {
  const body=`<section class="page-title"><p class="eyebrow">Тарифы</p><h1>Что входит в подписку</h1></section><section class="comparison-table"${trackedView(session,'terms_viewed')}><table><thead><tr><th>Условия</th><th>Премиум Дом</th><th>Премиум Бизнес</th></tr></thead><tbody>
  <tr><th>Плата за месяц</th><td>29 ₽</td><td>900 ₽ за первую площадку и 450 ₽ за каждую следующую</td></tr><tr><th>Регулярные услуги</th><td>Семейное отслеживание, одно продление хранения до 7 дней, 2 ₽ на упаковку, одно доступное окно получения</td><td>Расписание выездов, сверка возвратов, управление площадками и единый счёт</td></tr><tr><th>Возмещение</th><td>До 6 ₽ за подтверждённый пропуск доступного окна за месяц</td><td>500 ₽ за подтверждённый пропуск по вине оператора, максимум два за месяц и двенадцать за договорный год</td></tr>
  <tr><th>Почтовые услуги</th><td>Пересылка оплачивается по обычным условиям</td><td>Сбор по применимой тарифной зоне, количеству отправлений и договору. Учебный пример 11–30 отправлений за выезд — 920 ₽ без НДС; это историческая тарифная строка с неподтверждённой применимостью, а не гарантия текущего договора</td></tr>
  <tr><th>Управление</th><td>Пауза, отключение продления, учебный возврат текущего платежа</td><td>Будущие окна можно освободить. Выставленные счета сохраняются</td></tr></tbody></table></section>
  <div class="hero-actions"><a class="button" href="/calculator">Рассчитать «Дом»</a><a class="button secondary" href="/business/quote">Рассчитать «Бизнес»</a></div>
  <details class="faq"><summary>Как рассчитана цена и что проверено?</summary><p>Стоимость членства и расходы на льготы заданы для демонстрации. На публичной странице сбора отображалась строка 920 ₽ без НДС для 11–30 отправлений, но связанный приказ недоступен; историческая дата, московский договор и применимость к конкретному адресу не подтверждены. Потребительские права, продление, возвраты и обработка данных требуют отдельной юридической проверки.</p></details>`;
  return shell({title:'Тарифы',body,session});
}
function termsDetails(plan, version = '', tracked = false, subject = '') {
  const terms = plan === 'home'
    ? '29 ₽ за оплаченный месяц. В открытом периоде доступны одно продление хранения до 7 дней, 2 ₽ на упаковку и одно доступное окно получения. При подтверждённом пропуске окна возможно возмещение до 6 ₽. Продление можно отключить в кабинете.'
    : 'Координация стоит 900 ₽ за первую площадку и 450 ₽ за каждую следующую. Выезды оплачиваются отдельно по тарифу. 500 ₽ за подтверждённый пропуск по вине оператора, до двух за месяц и двенадцати за договорный год. Продление оплачивает координацию; новые окна бронируются отдельно.';
  return `<details${tracked ? ' data-terms' : ''}${subject ? ` data-subject="${escapeHtml(subject)}"` : ''}><summary>Условия подписки</summary><p>${terms}</p><p>Версия условий <strong data-terms-version>${escapeHtml(version)}</strong>. <a href="/plans">Полные условия</a></p></details>`;
}

function subscribeBox(session, plan) {
  const signed = plan === 'home' ? session.actor?.role === 'household' : session.actor?.role === 'firm_owner';
  if (!signed) return '<aside class="checkout-panel"><p>Для подключения войдите в соответствующий учебный кабинет и повторите расчёт.</p><a href="/#access">Выбрать кабинет →</a></aside>';
  return `<section class="checkout-panel" hidden id="checkoutPanel"><h2>Подключить на месяц</h2>
  <form method="post" action="/api/checkout" data-json-form="checkout" data-destination="${plan === 'home' ? '/account' : '/company'}" class="stack-form">
    ${hidden(session.csrfToken)}<input type="hidden" name="quoteId"><input type="hidden" name="termsVersion">
    <p data-checkout-price></p>${termsDetails(plan, '', true)}
    <label class="check"><input type="checkbox" required name="acceptRecurring" value="true" autocomplete="off">Я ознакомился с условиями и согласен на ежемесячное учебное продление</label>
    <button type="submit">Подтвердить учебную оплату</button><small>Демо · без оплаты. Платёж моделируется. Банковские данные не нужны.</small>
  </form><p id="checkout-result" role="status"></p></section>`;
}

const branchLabels = {'branch-a':'Отделение А', 'branch-b':'Отделение Б', 'branch-c':'Отделение В', 'branch-unknown':'Требует проверки', 'branch-full':'Нет свободного места', 'branch-unsupported':'Вне учебной зоны'};
const serviceLabels = {parcel:'Пересылка', storage:'Хранение', packaging:'Упаковка', pickup:'Окно получения'};
const day = value => formatDate(typeof value === 'string' ? Date.parse(value) : value);
const monthOptions = selected => Array.from({length:12}, (_, i) => option(i + 1, 'Месяц ' + (i + 1), i + 1 === selected)).join('');

function householdRows(catalog, recipients) {
  const groups = ['parcel', 'storage', 'packaging', 'pickup'];
  const jobs = homeBasketJobs();
  const branchOptions = catalog.fixtureBranches.map(b => option(b.id, branchLabels[b.id])).join('');
  return groups.map(service => {
    const defaults = jobs.filter(job => job.service === service);
    const rows = Array.from({length: service === 'parcel' ? 10 : 6}, (_, i) => {
      const job = defaults[i];
      const name = `${service}-${i + 1}`;
      const defaultRecipient = recipients[i % recipients.length]?.id;
      const recipientOptions = recipients.map(r => option(r.id, r.label, r.id === defaultRecipient)).join('');
      const quickPeriod = service === 'storage' && i < 4;
      const period = quickPeriod ? `period${i}` : `${name}-period`;
      // The four default packaging occasions can follow the corresponding storage occasion.
      const followStorage = service === 'packaging' && i < 4;
      const months = (followStorage ? option('storage', 'Как у хранения № ' + (i + 1), true) : '') + monthOptions(followStorage ? null : (job?.period ?? 1));
      const rateChoices = catalog.priceRows.filter(row => row.service === service).map(row => option(row.id, money(row.amountKop), row.id === job?.priceRowId)).join('');
      const controls = `<label>Получатель<select name="${name}-recipient">${recipientOptions}</select></label>
        ${numberField(name + '-quantity', 'Количество', job?.quantity ?? 0, {max:1000})}
        <label>Учебная строка сравнения, за единицу<select name="${name}-rate">${rateChoices}</select></label>
        <label>Отделение<select name="${name}-branch">${option('', service === 'parcel' ? 'Отделение А по умолчанию' : 'Как в основном расчёте')}${branchOptions}</select></label>
        ${service === 'storage' ? numberField(name + '-avoided', 'Своя оценка на случай, ₽', '', {step:'.01', required:false}) : ''}`;
      return `<fieldset class="edit-row"><legend>${serviceLabels[service]} № ${i + 1}</legend>
        <label>${quickPeriod ? 'Посылка ' + (i + 1) : 'Период'}<select name="${period}">${months}</select></label>
        ${quickPeriod ? `<details><summary>Настроить строку</summary>${controls}</details>` : controls}
      </fieldset>`;
    });
    const frequent = service === 'storage' ? rows.slice(0, 4) : [];
    return `${frequent.length ? `<div class="calendar-occasions">${frequent.join('')}</div>` : ''}<details><summary>${service === 'storage' ? 'Добавить случаи хранения' : serviceLabels[service] + ' · изменить количество и месяцы'}</summary>${rows.slice(frequent.length).join('')}</details>`;
  }).join('');
}

export function calculatorPage(session, clockAt, catalog, recipients) {
  const form = `<form class="stack-form" method="post" action="/api/quotes/home" id="calendarQuote" data-json-form="home-quote">${hidden(session.csrfToken)}
    ${numberField('months', 'Месяцев в расчёте', 12, {min:1,max:12})}
    <label>Обычные условия<select name="comparatorId">${option('ordinary-final-basket','Оплата услуг по отдельности')}${option('existing-equivalent','Услуги уже включены')}</select></label>
    ${numberField('avoided', 'Ценность продления хранения за один случай, ₽', 95, {step:'.01', required:false})}
    <label>Доступность услуги<select name="branch"><option value="branch-a">Подтверждена в учебном отделении</option><option value="branch-unknown">Требует проверки</option><option value="branch-full">Нет свободного места</option></select></label>
    <p class="fine"><strong>Сравнение честное:</strong> пересылка оплачивается одинаково в обоих вариантах, а подписка сравнивается только с дополнительной ценностью хранения, упаковки и окон. Исторические цены пересылки — сценарные допущения, а не текущий публичный тариф.</p><p class="fine">Первый период начинается в момент расчёта по учебным часам (МСК). Количество 0 исключает строку. Получатель помогает распределить ваши посылки; льготы общие на всю семью. Своя оценка хранения заменяет общую; пустые обе оценки означают неизвестную ценность.</p>
    <fieldset><legend>Когда вам нужны хранение и упаковка?</legend>${householdRows(catalog, recipients)}</fieldset><button>Рассчитать по моему календарю</button></form>`;
  const preset=(key,label)=>`<form method="post" action="/api/quotes/home" data-json-form="home-quote" class="inline-form">${hidden(session.csrfToken)}<input type="hidden" name="preset" value="${key}"><button class="ghost">${label}</button></form>`;
  const body=`<section class="page-title"${trackedView(session,'offer_rendered','home')}><p class="eyebrow">Премиум Дом · 29 ₽ в месяц</p><h1>Подойдёт ли вам подписка?</h1><p>Выберите месяцы получения посылок и оцените стоимость своего времени. Обычная пересылка оплачивается в обоих вариантах.</p></section>
  <div class="business-layout"><article class="calc-card"><details><summary>Проверить готовый пример</summary>${preset('spread','В разные месяцы')}${preset('cluster','За один месяц')}${preset('zero-value','Хранение уже включено')}</details>${form}</article><aside class="calc-card quote-view"><h2>Ваш расчёт за год</h2><div id="quote-result" aria-live="polite"><p>После расчёта здесь появятся расходы, ценность услуг и точка окупаемости.</p></div></aside></div>${subscribeBox(session,'home')}`;
  return shell({title:'Календарь семьи',body,session});
}

function slotLabel(slot) { return `${dt(slot.startAt)} – ${dt(slot.endAt)} МСК`; }
function slotCompactLabel(slot) {
  const at = value => moscowParts(typeof value === 'string' ? Date.parse(value) : value);
  const pad = value => String(value).padStart(2, '0');
  const start = at(slot.startAt);
  const end = at(slot.endAt);
  return `${pad(start.day)}.${pad(start.month)}.${String(start.year).slice(-2)} ${pad(start.hour)}:${pad(start.minute)}–${pad(end.hour)}:${pad(end.minute)}`;
}

export function businessQuotePage(session, clockAt, catalog, locations) {
  const csrf = session.csrfToken;
  const example = (v,label) => `<form action="/api/quotes/business" method="post" data-json-form="business-quote" class="inline-form">${hidden(csrf)}<input type="hidden" name="preset" value="${v}"><button class="ghost">${label}</button></form>`;
  const start = startOfNextMoscowMonth(clockAt);
  const end = addMonthsClampedMoscow(start, 1);
  const locationFields = locations.map(location => {
    const slots = catalog.fixtureSlots.filter(slot => slot.branchId === location.branchId && slot.planScope !== 'home' && Date.parse(slot.startAt) >= start && Date.parse(slot.endAt) <= end && Date.parse(slot.cutoffAt) > clockAt);
    if (!slots.length) return '';
    return `<fieldset class="edit-row"><legend>${escapeHtml(location.label)}</legend>
      <label>Тарифная группа<select name="band-${location.id}">${option('1-10','1–10 отправлений')}${option('11-30','11–30 отправлений',true)}</select></label>
      ${numberField('items-' + location.id, 'Отправлений за выезд', 15, {min:1,max:30})}
      <details><summary>Даты выездов · ${slots.length} окон</summary>
      ${slots.map(slot => `<label class="check"><input type="checkbox" name="slots-${location.id}" value="${escapeHtml(slot.id)}"${/^slot-b\d+$/.test(slot.id) ? ' checked' : ''}>${slotLabel(slot)}</label>`).join('')}</details></fieldset>`;
  }).join('');
  const body = `<section class="page-title"${trackedView(session,'offer_rendered','business')}><p class="eyebrow">Премиум Бизнес</p><h1>Сколько стоит координация выездов</h1><p>Три учебные площадки. В месяце 20 выездов по 15 отправлений. Выезды тарифицируются отдельно. Укажите, сколько работы действительно снимет единый кабинет.</p></section>
  <div class="business-layout"><article class="calc-card"><form action="/api/quotes/business" method="post" data-json-form="business-quote" class="stack-form">${hidden(csrf)}
    ${numberField('savedMinutes','Сэкономленные минуты в месяц',120,{max:45000,required:false})}
    ${numberField('hourlyRub','Час работы сотрудника, ₽',900,{step:'.01',required:false})}
    ${numberField('lossRub','Потери при одном пропуске, ₽',200,{step:'.01',required:false})}
    ${numberField('missPercent','Вероятность пропуска окна, %',2,{max:100,step:'.01'})}
    <label>Услуги в действующем договоре<select name="existingContract">${option('absent','Не входят')}${option('covered','Уже входят')}${option('unknown','Не знаю')}</select></label>
    <p class="fine">Период выездов (МСК) · ${day(start)} – ${day(end)}. Снимите отметки со всех окон площадки, чтобы убрать её из расчёта.</p>
    ${locationFields || '<div class="empty-state"><h3>Свободных окон нет</h3><p>В этом расчётном периоде нет учебных окон для выбранных площадок. В учебном каталоге нет окон для этого более позднего периода, поэтому расчёт здесь недоступен; обычные выезды не обещаются. Для положительной демонстрации расчёта используйте отдельную исходную ноябрьскую базу, а для диспетчера — отдельную базу с учебными часами на 1 декабря.</p><a class="button secondary" href="/plans">Посмотреть условия и лимиты</a></div>'}<button${locationFields ? '' : ' disabled'}>Рассчитать для компании</button></form>
    <details><summary>Другие условия</summary>${example('positive','20 выездов на трёх площадках')}${example('covered','Услуги уже в договоре')}${example('unknown','Права ещё не подтверждены')}${example('lowvalue','Два выезда в месяц')}</details>
  </article><aside class="calc-card quote-view"><h2>Экономика площадок</h2><div id="business-quote-result" aria-live="polite"><p>Появятся стоимость координации, цена обычных выездов и вклад для обеих сторон.</p></div></aside></div>${subscribeBox(session,'business')}`;
  return shell({title:'Расчёт для бизнеса',body,session});
}

const words={credit:'Сервисная компенсация',meter:'Сбор отправлений',post_credit:'Сервисная компенсация',payout:'Выплата',storage:'Продление хранения',packaging:'Льгота на упаковку',pickup:'Окно получения',remedy:'Возмещение за пропуск',active:'Действует',available:'Доступно',activated:'Активировано',fulfilled:'Использовано',exhausted:'Использовано',reversed:'Возвращено',paused:'На паузе',grace:'Можно продлить',expired:'Истекла',canceled:'Отключена',withdrawn:'Прекращена',arrived:'Ждёт получения',in_transit:'В пути',home_fee:'Плата за месяц',fee:'Плата за месяц',refund:'Возврат',charge:'Учебная оплата',draft:'Предварительный',issued:'Выставлен',booked:'Забронировано',served:'Выполнено',operator_miss:'Пропущено оператором',received:'Принят',reconciled:'Сверен',wrapper:'Координация',metered:'Сбор отправлений',service_credit:'Компенсация',firm_owner:'Владелец',firm_operator:'Диспетчер',firm_finance:'Бухгалтер',simulated:'Учебный',paid:'Оплачено',released:'Освобождено',void:'Аннулировано',storage_reversed:'Хранение восстановлено'};
const nameOf=k=>escapeHtml(words[k]??k??'—');
function controls(session, sub, currentTerms, hasPaidAccess) {
  if (!sub || ['withdrawn','expired','canceled'].includes(sub.status)) return '';
  const url = '/api/sub/' + encodeURIComponent(sub.id);
  const action = (k, label, extra = '', cls = 'ghost') => `<form method="post" action="${url}">${hidden(session.csrfToken)}<input type="hidden" name="action" value="${k}">${extra}<button class="${cls}">${label}</button></form>`;
  const renewal = sub.status === 'grace' && !sub.cancelAt && currentTerms ? `<form method="post" action="${url}" data-json-form="renew" data-plan="${sub.plan}" class="stack-form">
    ${hidden(session.csrfToken)}<input type="hidden" name="action" value="renew"><input type="hidden" name="termsVersion" value="${escapeHtml(currentTerms)}">
    ${termsDetails(sub.plan, currentTerms, true, offerContext(session))}
    <label class="check"><input type="checkbox" name="acceptRecurring" required autocomplete="off">Я принимаю актуальные условия ежемесячного учебного продления</label>
    <button>Продлить на месяц</button><p id="renew-result" role="status"></p></form>` : '';
  const pause = !sub.cancelAt && (sub.pauseLength || sub.status === 'paused'
    ? action('resume','Возобновить подписку')
    : hasPaidAccess && action('pause','Поставить на паузу','<label>Срок паузы<select name="length"><option value="1">Один месяц</option><option value="2">Два месяца</option></select></label>'));
  return `<div class="sub-controls"><p class="fine">Пауза временно останавливает оплату. Отключение продления отличается от возврата: доступ сохраняется до оплаченной даты, а «Прекратить и вернуть» немедленно завершает текущий учебный период.</p>
    ${sub.cancelAt ? '<p>Продление отключено. Оплаченный период действует до ' + dt(sub.cancelAt) + '.</p>' : ''}
    ${sub.pauseLength ? '<p>Запланирована пауза на ' + Number(sub.pauseLength) + ' мес.</p>' : ''}
    <div class="lifecycle-group continuation">${renewal}${pause || ''}</div>
    <div class="lifecycle-group ending">${!sub.cancelAt ? action('cancel','Отключить продление') : ''}
    ${sub.plan === 'home' && hasPaidAccess ? action('withdraw','Прекратить и вернуть учебный платёж','','danger') : ''}</div>
  </div>`;
}

function releaseForm(session, window) {
  return `<form method="post" action="/api/windows/${encodeURIComponent(window.id)}/cancel" class="inline-form">
    ${hidden(session.csrfToken)}<button class="ghost">Освободить окно</button></form>`;
}

function homeBenefitCard(session, data, allowance) {
  const {kind, vintageId, remaining, status} = allowance;
  const entries = data.history.filter(entry => entry.vintageId === vintageId && entry.kind === kind);
  const parcels = data.parcels.filter(p => p.status === 'arrived' && p.storageEndsAt > data.clockAt);
  const parcelLabel = p => `${data.recipientNames[p.recipientId] ?? 'Получатель'} · ${p.id} · ${branchLabels[p.branchId]}`;
  const activation = entries.find(entry => entry.status === 'activated' && parcels.some(p => p.id === entry.parcelId)
    && !entries.some(later => later.jobRef === entry.jobRef && later.units > 0));
  const actual = entries.filter(entry => entry.status === 'fulfilled' && entry.units > 0);
  let action = '';
  if (kind === 'storage' || kind === 'packaging') {
    const activateParcels = parcels.filter(p => !data.history.some(e => e.kind === kind && e.parcelId === p.id && e.units > 0));
    const controls = activation
      ? `<p>Активировано для ${escapeHtml(parcelLabel(parcels.find(p => p.id === activation.parcelId)))}.</p>
        <input type="hidden" name="parcelId" value="${escapeHtml(activation.parcelId)}">`
      : `<label>Посылка<select name="parcelId">${activateParcels.map(p => option(p.id, parcelLabel(p))).join('')}</select></label>`;
    if (remaining > 0 && (activation || activateParcels.length)) action = `<form method="post" action="/api/benefits/${kind}">
      ${hidden(session.csrfToken)}<input type="hidden" name="action" value="${activation ? 'redeem' : 'activate'}">
      <input type="hidden" name="jobRef" value="${escapeHtml(activation?.jobRef ?? randomId('family-job'))}">${controls}
      <button>${activation ? (kind === 'storage' ? 'Продлить хранение' : 'Использовать льготу') : (kind === 'storage' ? 'Активировать хранение' : 'Активировать льготу на упаковку')}</button></form>`;
  }
  if (kind === 'pickup' && remaining > 0) {
    action = parcels.filter(p => !data.pickups.some(w => w.parcelId === p.id)).map(p => {
      const slots = data.slots.filter(slot => slot.branchId === p.branchId && Date.parse(slot.startAt) < p.storageEndsAt);
      if (!slots.length) return '';
      return `<form method="post" action="/api/windows">${hidden(session.csrfToken)}
        <input type="hidden" name="parcelId" value="${escapeHtml(p.id)}"><input type="hidden" name="acceptOverage" value="false">
        <input type="hidden" name="jobRef" value="${randomId('visit')}">
        <label>${escapeHtml(parcelLabel(p))}<select name="slotId">${slots.map(slot => option(slot.id,slotCompactLabel(slot))).join('')}</select></label>
        <button>Забронировать доступное окно</button></form>`;
    }).join('') || '<p>Для ожидающих посылок в этом периоде нет подходящих окон.</p>';
  }
  const expected = {storage:'Продление до 7 дней',packaging:'Скидка 2 ₽',pickup:'Одно доступное окно',remedy:'До 6 ₽ за подтверждённый пропуск'};
  const remedy = kind === 'remedy' ? data.remedyPayouts.find(p => p.periodId === vintageId) : null;
  const pickup = kind === 'pickup' ? data.pickups.find(w => w.vintageId === vintageId && w.status !== 'released') : null;
  const pickupResult = {booked:'Окно забронировано',served:'Посылка получена',operator_miss:'Окно пропущено оператором'};
  const actualLabel = remedy ? 'Учебное возмещение · ' + money(remedy.amountKop)
    : pickup ? (pickupResult[pickup.status] ?? nameOf(pickup.status))
    : actual.length ? actual.map(entry => {
    const parcel = data.parcels.find(p => p.id === entry.parcelId);
    if (kind === 'storage' && parcel) return `Хранение до ${dt(parcel.storageEndsAt)}`;
    if (kind === 'packaging') return 'Льгота на упаковку использована';
    return `${nameOf(entry.status)} · ${money(entry.costKop)} (учебный учёт)`;
  }).join('<br>') : 'Использование ещё не зафиксировано';
  return `<article class="benefit-card"><small>${nameOf(status)} · остаток ${remaining}</small><h2>${nameOf(kind)}</h2>
    <p>Доступно по условиям: ${expected[kind]}</p><p>Фактически: ${actualLabel}</p>${action}
    <p class="fine">${kind === 'remedy' ? 'Возмещение за подтверждённый пропуск учитывается автоматически; отдельная ручная активация не требуется.' : 'Шаг 1 — активируйте льготу для нужной посылки. Шаг 2 — подтвердите использование или получение. Повторная активация той же услуги заблокирована.'}</p><small>Период льготы · ${escapeHtml(vintageId)}</small></article>`;
}

export function accountPage(session, data) {
  const {subscription:sub, period} = data;
  const title = `<section class="page-title"><p class="eyebrow">Премиум Дом</p><h1>Домашний кабинет</h1><p>${sub ? nameOf(sub.status) + ' · следующий срок ' + dt(sub.nextDueAt) : 'Подписка ещё не подключена'}</p></section>`;
  const details = sub
    ? `<p>Тариф оплаченного периода · ${escapeHtml(sub.version)}.</p>
      ${period ? `<p>Период № ${period.ordinal} · ${dt(period.startAt)} – ${dt(period.endAt)} · ${escapeHtml(period.id)}.</p>` : ''}
      ${termsDetails('home', data.acceptedTermsVersion, true, offerContext(session))}`
    : '<a class="button" href="/calculator">Подобрать подписку</a>';
  const cards = data.hasPaidAccess ? data.allowances.map(a => homeBenefitCard(session,data,a)).join('') : '';
  const pickups = data.pickups.length ? `<section><h2>Окна получения</h2><ul>${data.pickups.map(w =>
    `<li>${slotLabel(w)} · ${escapeHtml(w.parcelId)} · ${nameOf(w.status)} ${w.status === 'booked' && w.startAt > data.clockAt ? releaseForm(session,w) : ''}</li>`).join('')}</ul></section>` : '';
  return shell({title:'Домашний кабинет',session,body:title + details + `<div class="member-links"><a href="/account/family">Посылки семьи →</a><a href="/account/history">История и платежи →</a></div>
    <div class="benefit-grid">${cards || (sub ? '<p>Сейчас нет открытого оплаченного периода.</p>' : '')}</div>${pickups}
    ${sub ? `<section class="checkout-panel"><h2>Управление подпиской</h2>${data.reminder ? '<p>Напоминание о первом возможном продлении ' + dt(data.reminder.at) + '.</p>' : ''}
    ${controls(session,sub,data.currentTermsVersion,data.hasPaidAccess)}</section>` : ''}`});
}

export function familyPage(session,data){
 const recipients=Object.fromEntries(data.recipients.map(x=>[x.id,x.label]));
 const cards=data.parcels.map(p=>`<article class="parcel-card" data-recipient="${escapeHtml(p.recipientId)}"><p class="eyebrow">${escapeHtml(recipients[p.recipientId]??'Семья')}</p><h2>${nameOf(p.status)}</h2><p>${escapeHtml(p.id)} · хранение до ${formatDateTime(p.storageEndsAt)}</p><ol>${p.timeline.map(x=>`<li>${escapeHtml(x.label)} · ${formatDateTime(Date.parse(x.at))}</li>`).join('')}</ol></article>`).join('');
 const options=data.recipients.map(r=>`<option value="${escapeHtml(r.id)}">${escapeHtml(r.label)}</option>`).join('');
 return shell({title:'Посылки семьи',session,body:`<section class="page-title"><p class="eyebrow">Премиум Дом</p><h1>Слежение за посылками семьи</h1></section><label class="family-filter">Получатель<select id="familyFilter"><option value="">Вся семья</option>${options}</select></label><div class="benefit-grid">${cards}</div><a href="/account">Вернуться в кабинет →</a>`});
}
export function historyPage(session,data){
 const rows=data.history.map(h=>`<tr><td>${dt(h.effectiveAt)}<br><small>Период № ${h.ordinal}</small></td><td>${nameOf(h.kind)}</td><td>${nameOf(h.status)}</td><td>${money(h.costKop)}</td><td>${data.reversibleStorage.has(h.id)?`<form action="/api/benefits/${escapeHtml(h.kind)}" method="post">${hidden(session.csrfToken)}<input type="hidden" name="action" value="reverse"><input type="hidden" name="entryId" value="${escapeHtml(h.id)}"><button class="ghost">Отменить использование</button></form>`:''}</td></tr>`).join('');
 const payments=data.payments.map(p=>`<tr><td>${dt(p.simulatedAt)}</td><td>${nameOf(p.kind)}</td><td>${money(p.amountKop)}</td></tr>`).join('');
 return shell({title:'История',session,body:`<section class="page-title"><p class="eyebrow">Премиум Дом</p><h1>История и платежи</h1></section><section class="comparison-table"><h2>Использованные услуги</h2><table><thead><tr><th>Дата</th><th>Услуга</th><th>Статус</th><th>Затраты модели</th><th></th></tr></thead><tbody>${rows||'<tr><td colspan="5">Услуги ещё не использованы</td></tr>'}</tbody></table><h2>Учебные платежи</h2><table><tbody>${payments||'<tr><td>Платежей ещё нет</td></tr>'}</tbody></table><h2>Возмещения за пропуск окна</h2><ul>${data.pendingRemedies.map(h=>`<li>Ожидает решения · ${escapeHtml(h.reservationId)} · ${money(h.amountKop)}</li>`).join('')}${data.remedyPayouts.map(h=>`<li>Учебное возмещение · ${dt(h.paidAt)} · ${money(h.amountKop)}</li>`).join('') || (data.pendingRemedies.length ? '' : '<li>Возмещений в учёте пока нет.</li>')}</ul></section>`});
}


function dispatchForms(session, data) {
  const sites = data.locations.filter(l => data.locationIdsPurchased.includes(l.id) && data.slots.some(slot => slot.branchId === l.branchId));
  if (!sites.length) {
    const open = data.period && data.period.startAt <= data.clockAt && data.clockAt < data.period.endAt;
    const state = open
      ? 'Для ваших площадок в текущем оплаченном периоде нет доступных учебных окон. Если есть лишнее будущее бронирование, освободите его; иначе новое бронирование здесь недоступно.'
      : 'Сейчас нет открытого оплаченного периода с доступными учебными окнами, поэтому новое бронирование здесь недоступно.';
    return `<div class="empty-state"><h3>Свободных окон нет</h3><p>${state} Перевод учебных часов не создаёт окна и не заменяет отсутствующий период; следующий период можно использовать только после его фактической оплаты и при наличии окон.</p><a class="button secondary" href="/business/quote">Проверить расчёт и лимиты</a></div>`;
  }
  return sites.map(site => `<form method="post" action="/api/windows" class="stack-form edit-row">
    ${hidden(session.csrfToken)}<input type="hidden" name="locationId" value="${escapeHtml(site.id)}">
    <input type="hidden" name="jobRef" value="${randomId('dispatch')}">
    <label>Окно для «${escapeHtml(site.label)}»<select name="slotId">${data.slots.filter(slot=>slot.branchId === site.branchId).map(slot=>option(slot.id,slotCompactLabel(slot))).join('')}</select></label>
    ${numberField('items','Отправлений за выезд',15,{min:1,max:30})}
    <label>Выезд сверх лимита<select name="acceptOverage">${option('false','Без превышения лимита')}${option('true','Согласен на выезд сверх лимита по применимому тарифу')}</select></label>
    <button>Забронировать выезд</button></form>`).join('');
}

export function companyPage(session,data){
 const csrf=session.csrfToken,owner=session.actor.role==='firm_owner',finance=owner||session.actor.role==='firm_finance';
 const dispatch=owner||session.actor.role==='firm_operator';
 const locationNames=Object.fromEntries(data.locations.map(l=>[l.id,l.label]));
 const activeLocations=data.locations.filter(l=>l.active);
 const options=activeLocations.map(l=>option(l.id,l.label)).join('');
 const locations=data.locations.map(l=>`<tr><th>${escapeHtml(l.label)}</th><td>${l.collectionLimit}</td><td>${owner?`<form method="post" action="/api/company/locations/${escapeHtml(l.id)}" class="inline-form">${hidden(csrf)}<input type="number" name="collectionLimit" aria-label="Лимит выездов для ${escapeHtml(l.label)}" min="0" max="1000" value="${l.collectionLimit}"><button class="ghost">Сохранить</button></form>`:''}</td></tr>`).join('');
 const windows=data.windows.map(w=>`<tr><td data-label="Время">${dt(w.startAt)}</td><td data-label="Площадка">${escapeHtml(locationNames[w.locationId]??w.locationId??'—')}</td><td data-label="Статус">${nameOf(w.status)}</td><td data-label="Тариф">${finance ? money(w.amountKop) : '—'}</td><td data-label="Действие">${dispatch && w.status==='booked' && w.startAt>data.clockAt && activeLocations.some(l=>l.id===w.locationId) ? releaseForm(session,w) : ''}</td></tr>`).join('');
 const returnsRows=data.returns.map(r=>`<tr><td>${escapeHtml(r.sourceRef)}</td><td>${nameOf(r.status)}</td><td>${r.status!=='reconciled'&&session.actor.role!=='firm_finance'?`<form method="post" action="/api/returns">${hidden(csrf)}<input type="hidden" name="locationId" value="${escapeHtml(r.locationId)}"><input type="hidden" name="sourceRef" value="${escapeHtml(r.sourceRef)}"><input type="hidden" name="status" value="reconciled"><button class="ghost">Сверить</button></form>`:''}</td></tr>`).join('');
 const invoices=data.invoices.map(i=>`<li><a href="/company/invoice/${encodeURIComponent(i.id)}">Счёт ${escapeHtml(i.id)}</a> · ${nameOf(i.status)} · ${money(i.totalKop)}${i.unresolvedCount?` · не финализировано ${i.unresolvedCount} окон · условно ${money(i.unresolvedEstimateKop)} до выполнения`:''}</li>`).join('');
 const people=data.users.map(u=>u.role==='firm_owner'?`<p>Владелец · ${escapeHtml(u.fixtureKey)}</p>`:`<form data-json-form="staff" action="/api/company/users/${escapeHtml(u.id)}" method="post" class="staff-form">${hidden(csrf)}<strong>${escapeHtml(u.fixtureKey)}</strong><label>Роль<select name="role"><option value="firm_operator" ${u.role==='firm_operator'?'selected':''}>Диспетчер</option><option value="firm_finance" ${u.role==='firm_finance'?'selected':''}>Бухгалтер</option></select></label><label>Доступ<select name="enabled"><option value="true" ${u.enabled?'selected':''}>Открыт</option><option value="false" ${!u.enabled?'selected':''}>Закрыт</option></select></label><label>Площадки<select name="locationIds" multiple>${data.locations.map(l=>`<option value="${escapeHtml(l.id)}" ${u.locationIds?.includes(l.id)?'selected':''}>${escapeHtml(l.label)}</option>`).join('')}</select></label><button>Сохранить доступ</button></form>`).join('');
 const sub=data.subscription,period=data.period,hasCurrentPaidAccess=Boolean(period&&period.startAt<=data.clockAt&&data.clockAt<period.endAt);
 const membershipState=sub?sub.cancelAt?`Продление отключено; списание не запланировано. Доступ действует до ${dt(sub.cancelAt)}.`
   :sub.status==='paused'?'Членство на паузе; во время паузы новое списание не запланировано.'
   :sub.pauseLength?`Пауза запланирована на ${Number(sub.pauseLength)} мес.; на границе паузы списание не обещается.`
   :sub.status==='active'?`Следующее запланированное продление · ${dt(sub.nextDueAt)}`
   :'Новое списание не запланировано.':'';
 const membership=sub?`<article class="membership-state"><h2>Состояние членства</h2><p><strong>${nameOf(sub.status)}</strong>${period?` · оплаченный период ${dt(period.startAt)} – ${dt(period.endAt)}`:' · оплаченный период не найден'}</p><p>${membershipState}</p></article>`:'<article class="membership-state"><h2>Состояние членства</h2><p>Активного членства нет; списание не запланировано.</p></article>';
 const retForm=`<form method="post" action="/api/returns" class="stack-form">${hidden(csrf)}<label>Площадка<select name="locationId">${options}</select></label><label>Номер учебного возврата<input name="sourceRef" required maxlength="100" pattern="fixture-return-[A-Za-z0-9_\-]+" value="fixture-return-007"></label><input type="hidden" name="status" value="received"><button>Зарегистрировать возврат</button></form>`;
 return shell({title:'Кабинет компании',session,wide:true,body:`${membership}<section class="page-title"><p class="eyebrow">Премиум Бизнес · ${nameOf(session.actor.role)}</p><h1>${escapeHtml(data.firm.displayKey)}</h1><p>${data.locations.length} площадок · ${data.windows.length} окон в реестре</p><a href="/business/quote">Рассчитать обслуживание →</a></section><div class="dashboard-grid"><article><h2>Окна сбора</h2><table class="responsive-table"><thead><tr><th>Время</th><th>Площадка</th><th>Статус</th><th>Тариф</th><th>Действие</th></tr></thead><tbody>${windows||'<tr><td colspan="5">Ещё нет забронированных выездов</td></tr>'}</tbody></table>${dispatch ? dispatchForms(session,data) : ''}</article><article><h2>Возвраты</h2><table><tbody>${returnsRows||'<tr><td>Возвратов пока нет</td></tr>'}</tbody></table>${session.actor.role!=='firm_finance'?retForm:''}</article><article><h2>Площадки и лимиты</h2><table><tbody>${locations}</tbody></table></article>${finance?`<article><h2>Счета и сверка</h2><ul>${invoices||'<li>Счетов ещё нет</li>'}</ul><a href="/api/reports?format=csv">Скачать финансовый отчёт CSV</a></article>`:''}${owner?`<article><h2>Сотрудники и права</h2>${people}<p id="staff-result" aria-live="polite"></p></article><article><h2>Управление членством</h2>${controls(session,data.subscription,data.currentTermsVersion,hasCurrentPaidAccess)||'<a href="/business/quote">Подобрать подписку →</a>'}</article>`:''}</div>`});
}
export function invoicePage(session,invoice){
 const pending=invoice.unresolvedCount?`<aside class="empty-state"><h2>Нефинализированные выезды</h2><p>${invoice.unresolvedCount} окон уже забронированы, но не включены в строки и не подлежат оплате до выполнения. Условная оценка по применимому тарифу · ${money(invoice.unresolvedEstimateKop)} без НДС; это не начисление.</p></aside>`:'<p class="fine">Нефинализированных выездов в этом периоде нет.</p>';
 const lines=invoice.lines.map(l=>`<tr><td>${nameOf(l.type)}</td><td>${escapeHtml(l.locationId??'—')}</td><td>${escapeHtml(l.originId)}</td><td class="num">${money(l.amountKop)}</td></tr>`).join('');
 return shell({title:'Счёт '+invoice.id,session,body:`<section class="invoice-doc"><p class="eyebrow">Премиум Бизнес · учебный документ</p><h1>Счёт ${escapeHtml(invoice.id)}</h1><p>${nameOf(invoice.status)} · суммы без НДС в условиях демонстрации.</p>${pending}<div class="table-scroll"><table><thead><tr><th>Операция</th><th>Площадка</th><th>Основание</th><th>Сумма</th></tr></thead><tbody>${lines}</tbody><tfoot><tr><th colspan="3">Итого по строкам</th><td>${money(invoice.totalKop)}</td></tr><tr><th colspan="3">Членство оплачено</th><td>${money(invoice.wrapperPaidKop)}</td></tr><tr><th colspan="3">К оплате</th><td>${money(invoice.netDueKop)}</td></tr><tr><th colspan="3">Учебная выплата после выставления</th><td>${money(invoice.simulatedPayoutKop)}</td></tr></tfoot></table></div><button type="button" data-print>Распечатать счёт</button></section>`});
}

function funnelTable(data, demo) {
  const rates = (count, total) => total ? `${count} / ${total} (${(count / total).toLocaleString('ru-RU',{style:'percent',maximumFractionDigits:1})})` : '—';
  const rows = [
    ['Назначено (знаменатель ITT)', data.assigned],
    ['Увидели предложение / назначено', rates(data.exposed,data.assigned)],
    ['Открыли условия / назначено', rates(data.termsViewed,data.assigned)],
    ['Начали оформление / назначено', rates(data.started,data.assigned)],
    ['Не доставлено приглашение', data.failedInvites],
    ...(demo ? [
      ['Анонимные экспозиции вне ITT', data.anonymousExposures],
      ['Анонимные сессии с экспозицией', data.anonymousExposureSessions],
      ['Анонимные посетители до экспозиции', 'Не измеряются'],
      ['Участники с учебным платежом', data.simulatedPays],
      ['Участники с учебным продлением', data.simulatedRenewals]
    ] : [
      ['Покупатели в реконструкции / назначено', rates(data.grossBuyers,data.assigned)],
      ['Покупатели после возвратов / назначено', rates(data.netBuyers,data.assigned)],
      ['Покупатели после возвратов / увидели предложение', rates(data.netBuyersExposed,data.exposed)],
      ['Продлили вовремя / наступил срок наблюдения', rates(data.onTime,data.mature)],
      ['Продлили поздно', data.late]
    ])
  ];
  return `<p>Срез на ${dt(data.source.asOf)} МСК</p><table><tbody>${rows.map(([label,value])=>
    `<tr><th scope="row">${escapeHtml(label)}</th><td>${escapeHtml(value ?? 'Нет данных')}</td></tr>`).join('')}</tbody></table>`;
}

function scaleForm(csrf) {
  const choices = [1000,10000,100000,0].map(units => {
    const {firmCount,locationCount} = scalePreset(units);
    return `<option value="${units}" data-firms="${firmCount}" data-locations="${locationCount}">${units}</option>`;
  }).join('');
  return `<form method="post" action="/api/admin/model" data-json-form="admin-model" class="stack-form compact">${hidden(csrf)}
    <label>Число клиентов<select name="units">${choices}</select></label>
    ${numberField('firmCount','Количество компаний',100)}
    ${numberField('locationCount','Количество площадок',300,{max:1000000})}
    <label>Зависимость сбоев<select name="correlation"><option value="independent">Независимые</option><option value="depot">Общий сбой подразделения</option></select></label>
    ${numberField('missBp','Риск пропуска, базисные пункты',200,{max:10000})}
    ${numberField('windowsPerFirm','Выездов на компанию в месяц',20,{max:1000})}
    ${numberField('depotFirms','Компаний затронуто общим сбоем',0)}
    ${numberField('depotMisses','Пропусков на затронутую компанию',0,{max:1000})}
    ${numberField('remainingPeriodCredits','Остаток лимита компенсаций за месяц',2,{max:2})}
    ${numberField('remainingYearCredits','Остаток лимита компенсаций за договорный год',12,{max:12})}
    ${numberField('postedCreditRub','Выплаты стресс-сценария, ₽', '', {max:1000000000,step:'.01',required:false})}
    <p class="fine">Пустые выплаты означают стресс с двумя компенсациями по 500 ₽ на компанию. Все числа в модели задаются как допущения.</p>
    <button type="submit">Запустить модель</button></form>`;
}

function homeTermsForm(csrf, clockAt, actions) {
  const rows = Array.from({length:24}, (_, i) => {
    const action = actions[i] ?? {};
    const start = addMonthsClampedMoscow(clockAt,i);
    const end = addMonthsClampedMoscow(clockAt,i + 1);
    const check = (field,label) => `<label class="check"><input type="checkbox" name="${field}-${i}"${action[field] ? ' checked' : ''}>${label}</label>`;
    return `<fieldset class="edit-row" data-scenario-index="${i}"${i >= actions.length ? ' hidden' : ''}><legend>Месяц ${i + 1} · ${day(start)} – ${day(end)}</legend>
      <label>Действие<select name="mode-${i}">${option('active','Оплаченный месяц')}${option('pause','Пауза')}${option('cancel','Отменить будущие продления')}</select></label>
      <label>Использование хранения<select name="storage-${i}">${[['none','Без хранения'],['current','Льгота этого месяца'],['carry','Перенос прошлого месяца'],['both','Обе льготы']].map(([key,label])=>option(key,label,key===action.storage)).join('')}</select></label>
      ${check('packaging','Использовать льготу на упаковку')}${check('pickup','Забронировать окно получения')}${check('missed','Зафиксировать пропуск окна в сценарии')}</fieldset>`;
  }).join('');
  return `<form method="post" action="/api/admin/model/home-terms" data-json-form="home-terms" class="stack-form compact">${hidden(csrf)}
  <label>Условия оплаты<select name="variant"><option value="monthly">Ежемесячно</option><option value="annual_list">Год без скидки</option><option value="annual_5pct">Год со скидкой 5%</option><option value="annual_10pct">Год со скидкой 10%</option><option value="annual_5pct_storage_carry">Скидка 5% с переносом хранения</option></select></label>
  ${numberField('scenarioMonths','Месяцев в сценарии',actions.length,{min:1,max:24})}
  <details><summary>Действия по месяцам</summary><p class="fine">Расчёт заканчивается в месяц отмены. Перенос доступен в годовом варианте с переносом, если льгота предыдущего оплаченного месяца осталась.</p>
  ${rows}</details><button type="submit">Сравнить сборы, начисления и возвраты</button></form>`;
}

function resolveForms(csrf, windows) {
  const disposition = [
    ['served','Выполнено','fixture_served'], ['operator_miss','Пропуск оператора','fixture_no_arrival'],
    ['seller_fault','Нет доступа по вине продавца','fixture_seller_access'], ['declared_outage','Объявленный сбой','fixture_outage'],
    ['force_majeure','Форс-мажор','fixture_force_majeure']
  ];
  return windows.map(w => `<details><summary>${slotLabel(w)} · ${escapeHtml(w.parcelId ?? w.locationId)} · ${escapeHtml(w.id)}</summary>
    <form method="post" action="/api/windows/${encodeURIComponent(w.id)}/resolve" class="stack-form">
      ${hidden(csrf)}
      <label>Результат<select name="disposition">${disposition.map(([id,label])=>option(id,label)).join('')}</select></label>
      <label>Фактическое время (ISO 8601)<input name="actualAt" value="${iso(w.startAt)}"></label>
      <label>Учебное подтверждение<select name="evidenceCode">${disposition.map(([,label,evidence])=>option(evidence,label)).join('')}</select></label>
      <button>Зафиксировать результат окна</button></form></details>`).join('');
}

export function adminPage(session, data) {
  const csrf = session.csrfToken;
  const demoDate = Date.parse('2026-12-01T00:00:00.000Z');
  const publicationDate = Math.max(demoDate,data.clockAt);
  const nextClockDate = Math.max(demoDate,data.clockAt + 86_400_000);
  const body = `<section class="page-title"><h1>Администратор Почты</h1><p>Сценарная экономика, учебные операции и воронка. Спрос и продления в полевых условиях ещё не измерялись.</p></section>
<nav class="admin-nav" aria-label="Разделы администрирования"><a href="#admin-economics">Экономика</a><a href="#admin-household">Обязательства</a><a href="#admin-funnel">Воронка</a><a href="#admin-catalog">Каталог</a><a href="#admin-demo-controls">Учебные часы</a></nav><section class="admin-grid"><article id="admin-economics"><h2>Экономика и чувствительность</h2><p class="fine">Показатель — модельный реализованный вклад, расчёт на введённых допущениях; он не является наблюдаемым денежным результатом, резервом или кассовым убытком. Обычная почтовая выручка не считается инкрементальным доходом подписки.</p>${scaleForm(csrf)}<div id="model-result" class="result-panel" aria-live="polite"></div></article>
<article id="admin-household"><h2>Обязательства и предоплата «Дома»</h2>${homeTermsForm(csrf,data.clockAt,data.homeActions)}<div id="home-terms-result" class="result-panel" aria-live="polite"></div><p class="fine">Доступно ежемесячное подключение. При годовой скидке 10% модели не хватает 13,44 ₽ до заданного бюджета.</p></article>
<article id="admin-funnel"><h2>Воронка и спрос</h2><p class="fine">Анонимный посетитель, экспозиция предложения, назначенный участник эксперимента, оформление, учебная и реальная оплаты — разные знаменатели. Реальный платёжный спрос и зрелые продления неизвестны.</p><h3>Реконструкция шести учебных участников</h3>${funnelTable(data.funnel,false)}<p><a href="/api/admin/funnel?experiment=g3-reconstructed-six&cycle=cycle-1">Первичные события и знаменатели</a></p>
<h3>Текущая активность в учебном сервисе</h3>${funnelTable(data.census,true)}<p>Сведения о реальных покупках и продлениях отсутствуют.</p><p><a href="/api/admin/funnel?experiment=demo-census">События текущей учебной когорты</a></p></article>
<article id="admin-catalog"><h2>Тарифы и каталог</h2><form method="post" action="/api/admin/catalog" class="stack-form compact">${hidden(csrf)}<input type="hidden" name="baseVersion" value="${escapeHtml(data.book.version)}"><p>Текущая версия · ${escapeHtml(data.book.version)}</p><label>Вступает в силу<input name="effectiveAt" value="${iso(publicationDate)}"></label><label>Изменения тарифа в JSON<textarea name="changesJson">[{"rowId":"row-home-fee","amountKop":2900,"source":"demo unchanged","effectiveTo":null}]</textarea></label><button type="submit">Опубликовать версию</button></form>
</article><article id="admin-demo-controls"><h2>Учебные часы и операции</h2><form method="post" action="/api/admin/clock" class="stack-form compact">${hidden(csrf)}<p>Сейчас ${dt(data.clockAt)} МСК</p><label>Установить дату<input name="to" value="${iso(nextClockDate)}"></label><button type="submit">Перейти к дате</button></form>
<h2>Пропуск выезда № 20</h2><form method="post" action="/api/windows/win-a20/resolve">${hidden(csrf)}<input type="hidden" name="disposition" value="operator_miss"><input type="hidden" name="actualAt" value=""><input type="hidden" name="evidenceCode" value="fixture_no_arrival"><button type="submit">Зафиксировать пропуск оператором</button></form>
${data.windows.length ? `<h2>Окна на подтверждении</h2>${resolveForms(csrf,data.windows)}` : ''}</article></section>`;
  return shell({ title: 'Админ', body, session, wide: true });
}
