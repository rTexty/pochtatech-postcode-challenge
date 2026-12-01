import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { runInNewContext } from 'node:vm';
import { FIXTURE_CLOCK, HOME_DUE, loginAs, startProduct } from '../tests/independent/harness.mjs';

const script = readFileSync(new URL('../public/app.js', import.meta.url), 'utf8');

function readForms(html) {
  return [...html.matchAll(/<form\b([^>]*)>([\s\S]*?)<\/form>/g)];
}

const attribute = (element,name) => element.match(new RegExp(`\\b${name}="([^"]*)"`))?.[1];

function readFields(body) {
  const fields = new Map();
  for (const [tag] of body.matchAll(/<input\b[^>]*>/g)) {
    const name = attribute(tag,'name');
    if (!name || (tag.includes('type="checkbox"') && !tag.includes(' checked'))) continue;
    const value = attribute(tag,'value') ?? (tag.includes('type="checkbox"') ? 'on' : '');
    fields.set(name, fields.has(name) ? [fields.get(name),value].flat() : value);
  }
  for (const [, name, options] of body.matchAll(/<select\b[^>]*name="([^"]+)"[^>]*>([\s\S]*?)<\/select>/g)) {
    const choices = [...options.matchAll(/<option\b([^>]*)>([^<]*)/g)];
    const selected = choices.find(([, option]) => option.includes('selected')) ?? choices[0];
    if (selected) fields.set(name, attribute(selected[1],'value') ?? selected[2]);
  }
  return fields;
}

function browserForm(session, html, kind, predicate = () => true, checkout = null) {
  const source = readForms(html).find(([, attrs, body]) => attribute(attrs,'data-json-form') === kind && predicate(attrs,body));
  assert.ok(source, `Rendered form missing: ${kind}`);
  const [, attrs, body] = source;
  const fields = readFields(body);
  const requests = [];
  const panel = {};
  const listeners = {};
  const detailsListener = {};
  const terms = {open:false, dataset:{}, addEventListener(type, listener) { detailsListener[type] = listener; }};
  const termsMarkup = body.match(/<details data-terms[^>]*>/)?.[0];
  if (termsMarkup) terms.dataset.subject = attribute(termsMarkup,'data-subject');
  const termsVersion = {}, checkoutPrice = {}, checkoutResult = {};
  const action = attribute(attrs,'action');
  const form = {
    action, id:attribute(attrs,'id') ?? '',
    dataset:{jsonForm:kind, plan:attribute(attrs,'data-plan'), destination:attribute(attrs,'data-destination')},
    elements:{
      _csrf:{value:fields.get('_csrf')}, quoteId:{value:fields.get('quoteId')},
      termsVersion:{value:fields.get('termsVersion')}, acceptRecurring:{checked:fields.has('acceptRecurring')}
    },
    addEventListener(type,listener) { listeners[type] = listener; },
    querySelectorAll(selector) {
      return selector.includes('legend')
        ? [...body.matchAll(/<legend>([^<]+)<\/legend>/g)].map(([, textContent])=>({textContent})) : [];
    },
    querySelector(selector) {
      return {'[data-terms]':terms,'[data-terms-version]':termsVersion,'[data-checkout-price]':checkoutPrice}[selector];
    }
  };
  terms.closest = () => form;
  const box = {hidden:true,querySelector:selector => selector === 'form' ? form : checkoutResult};
  const behavior = {loseNextPost:false, destination:null};
  const telemetry = [...html.matchAll(/<[^>]+data-telemetry="([^"]+)" data-subject="([^"]+)"[^>]*>/g)]
    .map(([, telemetry, subject])=>({dataset:{telemetry,subject}}));
  const onScreen = [];
  runInNewContext(script, {
    crypto:{randomUUID}, location:{pathname:'/', assign(destination) { behavior.destination = destination; }},
    IntersectionObserver: class {
      constructor(callback) { this.callback = callback; }
      observe() { onScreen.push(() => this.callback([{isIntersecting:true}])); }
      disconnect() {}
    },
    document:{
      body:{dataset:{csrf:fields.get('_csrf')}},
      querySelectorAll: selector => ({
        'form[data-json-form]':[form], '[data-telemetry]':telemetry, '[data-terms]':termsMarkup ? [terms] : []
      })[selector] ?? [],
      querySelector: selector => selector.endsWith('-result') ? panel : null,
      getElementById: () => checkout?.box ?? null
    },
    FormData: class {
      constructor() {
        this.fields = new Map(fields);
        if (form.elements.quoteId.value != null) this.fields.set('quoteId',form.elements.quoteId.value);
        if (form.elements.termsVersion.value != null) this.fields.set('termsVersion',form.elements.termsVersion.value);
        if (form.elements.acceptRecurring.checked) this.fields.set('acceptRecurring','true');
      }
      get(key) { return this.getAll(key)[0] ?? null; }
      getAll(key) { return this.fields.has(key) ? [this.fields.get(key)].flat() : []; }
      has(key) { return this.fields.has(key); }
      [Symbol.iterator]() { return this.fields[Symbol.iterator](); }
    },
    fetch: async (route, options) => {
      const method = options?.method ?? 'GET';
      const key = options?.headers?.['idempotency-key'];
      const payload = options?.body ? JSON.parse(options.body) : undefined;
      const response = await session.raw(method, route, { key, body:payload, csrf:options?.headers?.['x-csrf-token'] });
      if (method === 'POST') {
        requests.push({route, key, payload, response});
        if (behavior.loseNextPost) {
          behavior.loseNextPost = false;
          throw new TypeError('Connection closed');
        }
      }
      return {status:response.status, ok:response.status < 400, json:async () => response.json};
    }
  });
  return {fields, requests, panel, behavior, box, elements:form.elements, termsVersion,
    revealOffer:() => onScreen.forEach(callback => callback()),
    toggleTerms:open => { terms.open = open; detailsListener.toggle(); },
    submit:() => listeners.submit({preventDefault() {},submitter:{}})
  };
}

async function nativePost(session, html, action, choose = () => true, changes = {}) {
  const rendered = readForms(html).find(([,attrs,body]) => attribute(attrs,'action') === action && choose(body));
  assert.ok(rendered,`Native form missing: ${action}`);
  return session.raw('POST',action,{form:{...Object.fromEntries(readFields(rendered[2])),...changes}, headers:{accept:'text/html'}, redirect:'manual'});
}

test('Home recalc from the same page reprices after publication and retries one receipt', async t => {
  const ctx = await startProduct(t);
  const home = await loginAs(ctx, 'home-demo');
  const admin = await loginAs(ctx, 'post-admin');
  const page = await home.raw('GET', '/calculator');
  const form = browserForm(home, page.text, 'home-quote', (_, body) => body.includes('value="spread"'));
  form.behavior.loseNextPost = true;
  await form.submit();
  assert.equal(form.requests.length, 2);
  const [first, retry] = form.requests;
  assert.equal(first.key, retry.key);
  assert.deepEqual(first.response.json, retry.response.json);
  assert.equal(first.response.json.data.buyerNetKop, 4000);
  const published = await admin.raw('POST', '/api/admin/catalog', { key: 'test-ui-publish', body: {
    baseVersion: first.response.json.data.version, effectiveAt: FIXTURE_CLOCK,
    changes: [{ rowId: 'row-postage-31311', amountKop: 31312, source: 'Interface regression' }]
  } });
  assert.equal(published.status, 201, published.text);
  await form.submit();
  const stale = await home.checkout(first.response.json.data.quoteId,{termsVersion:first.response.json.data.termsVersion});
  assert.equal(stale.json.error.code,'STALE_QUOTE');
  const replay = await home.quoteHome('spread',{key:first.key});
  assert.deepEqual(replay.json,first.response.json);
  const second = form.requests[2];
  assert.notEqual(first.key, second.key);
  assert.equal(second.response.json.data.version, published.json.data.version);
  assert.notEqual(second.response.json.data.quoteId, first.response.json.data.quoteId);
  assert.equal(second.response.json.data.evidence.postageKop,first.response.json.data.evidence.postageKop + 6);
  assert.equal((await home.checkout(second.response.json.data.quoteId,{termsVersion:second.response.json.data.termsVersion})).status,201);
});

test('waitlist form emits independent booleans, including omitted and on controls', async t => {
  const ctx = await startProduct(t);
  const home = await loginAs(ctx, 'home-demo');
  const form = browserForm(home, (await home.raw('GET', '/')).text, 'waitlist');
  for (const [feedback, marketing] of [[false, false], [true, false], [false, true], [true, true]]) {
    for (const [name, checked] of [['feedbackConsent', feedback], ['marketingConsent', marketing]]) {
      if (checked) form.fields.set(name, 'on');
      else form.fields.delete(name);
    }
    await form.submit();
    const { payload, response } = form.requests.at(-1);
    assert.equal(payload.feedbackConsent, feedback);
    assert.equal(payload.marketingConsent, marketing);
    assert.ok(response.status < 300, response.text);
    assert.equal(response.json.data.feedbackConsent, feedback);
    assert.equal(response.json.data.marketingConsent, marketing);
  }
});

test('manual Home calendar preserves the same eight parcels and uses the live clock', async t => {
  const ctx = await startProduct(t);
  const home = await loginAs(ctx,'home-demo');
  const admin = await loginAs(ctx,'post-admin');
  const html = (await home.raw('GET','/calculator')).text;
  const form = browserForm(home,html,'home-quote',attrs => attribute(attrs,'id') === 'calendarQuote');
  await form.submit();
  const spread = form.requests[0];
  assert.equal(spread.response.json.data.buyerNetKop,4000,spread.response.text);
  assert.match(form.panel.innerHTML,/Сравнение по периодам/);
  assert.match(form.panel.innerHTML,/С месяца 8/);
  assert.equal((await admin.advance('2026-11-27T07:06:00.000Z')).status,200);
  for (let i = 0; i < 4; i++) form.fields.set('period' + i,'2');
  await form.submit();
  const cluster = form.requests[1];
  assert.equal(cluster.payload.startAt,'2026-11-27T07:06:00.000Z');
  assert.equal(cluster.response.json.data.buyerNetKop,-25100,cluster.response.text);
  assert.equal(spread.response.json.data.evidence.postageKop,cluster.response.json.data.evidence.postageKop);
  assert.equal(cluster.payload.jobs.filter(job => job.service === 'parcel').length,8);
  form.fields.set('storage-1-quantity','2');
  form.fields.set('storage-1-avoided','80.01');
  form.fields.set('storage-1-recipient','rcp-son');
  await form.submit();
  const {payload} = form.requests[2];
  assert.equal(payload.jobs.find(job => job.jobRef === 'storage-1-rcp-son').quantity,2);
  assert.equal(payload.avoidedCostKopByJob['storage-1-rcp-son'],8001);
});

test('Home checkout and open-page grace renewal require consent to the current version and persist the census', async t => {
  const ctx = await startProduct(t);
  const home = await loginAs(ctx,'home-demo');
  const admin = await loginAs(ctx,'post-admin');
  const html = (await home.raw('GET','/calculator')).text;
  const checkout = browserForm(home,html,'checkout');
  const quote = browserForm(home,html,'home-quote',(_, body) => body.includes('value="spread"'),checkout);
  quote.revealOffer();
  await quote.submit();
  const quoted = quote.requests.find(request => request.route === '/api/quotes/home').response.json.data;
  assert.equal(checkout.box.hidden,false);
  assert.equal(checkout.elements.termsVersion.value,quoted.termsVersion);
  assert.equal(checkout.elements.acceptRecurring.checked,false);
  await checkout.submit();
  assert.equal(checkout.requests.length,0);
  checkout.toggleTerms(true);
  checkout.elements.acceptRecurring.checked = true;
  await checkout.submit();
  const {response} = checkout.requests.find(request => request.route === '/api/checkout');
  assert.equal(response.status,201,response.text);
  assert.equal(response.json.data.chargedKop,2900);
  assert.equal(checkout.behavior.destination,'/account');
  const census = (await admin.raw('GET','/api/admin/funnel?experiment=demo-census')).json.data;
  assert.deepEqual([census.assigned,census.exposed,census.termsViewed,census.started,census.simulatedPays,census.grossBuyers],[4,1,1,1,1,null]);
  const page = (await admin.raw('GET','/admin')).text;
  assert.match(page,/Реконструкция шести учебных участников/);
  assert.match(page,/Текущая активность в учебном сервисе/);
  assert.match(page,/Начали оформление \/ назначено<\/th><td>1 \/ 4/);
  assert.equal((await admin.raw('POST','/api/admin/catalog',{key:randomUUID(),body:{
    baseVersion:quoted.version,effectiveAt:HOME_DUE,
    changes:[{rowId:'row-postage-31311',amountKop:31312,source:'Renewal fixture'}]
  }})).status,201);
  assert.equal((await admin.advance(HOME_DUE)).status,200);
  const renew = browserForm(home,(await home.raw('GET','/account')).text,'renew');
  assert.equal(renew.elements.acceptRecurring.checked,false);
  assert.notEqual(renew.elements.termsVersion.value,quoted.termsVersion);
  const current = await home.catalog();
  const next = '2026-12-27T07:06:00.000Z';
  assert.equal((await admin.raw('POST','/api/admin/catalog',{key:randomUUID(),body:{
    baseVersion:current.version,effectiveAt:next,
    changes:[{rowId:'row-postage-31311',amountKop:31313,source:'Second renewal fixture'}]
  }})).status,201);
  assert.equal((await admin.advance(next)).status,200);
  renew.elements.acceptRecurring.checked = true;
  await renew.submit();
  assert.equal(renew.requests.length,0);
  assert.equal(renew.elements.acceptRecurring.checked,false);
  assert.match(renew.panel.textContent,/Условия изменились/);
  renew.elements.acceptRecurring.checked = true;
  await renew.submit();
  assert.equal(renew.requests[0].response.status,200,renew.requests[0].response.text);
  assert.equal(renew.requests[0].payload.termsVersion,(await home.catalog()).termsVersion);
  assert.equal(renew.behavior.destination,'/account');
});

test('Home activation binds the redemption job and history tracks the actual extension', async t => {
  const ctx = await startProduct(t);
  const home = await loginAs(ctx,'home-demo');
  const quote = await home.quoteHome();
  assert.equal((await home.checkout(quote.json.data.quoteId)).status,201);
  let html = (await home.raw('GET','/account')).text;
  assert.match(html,/Использование ещё не зафиксировано/);
  const action = '/api/benefits/storage';
  const activated = await nativePost(home, html, action, body => body.includes('value="activate"'));
  assert.equal(activated.status,303,activated.text);
  const view = (await home.raw('GET','/api/home')).json.data;
  html = (await home.raw('GET','/account')).text;
  const redeem = readForms(html).find(([,attrs,body]) => attribute(attrs,'action') === action && body.includes('value="redeem"'));
  assert.equal(readFields(redeem[2]).get('jobRef'),view.history.find(entry => entry.kind === 'storage').jobRef);
  const redeemed = await nativePost(home,html,action,body => body.includes('value="redeem"'));
  assert.equal(redeemed.status,303,redeemed.text);
  const account = (await home.raw('GET','/account')).text;
  assert.match(account,/Фактически: Хранение до 12\.12\.2026/);
  const history = (await home.raw('GET','/account/history')).text;
  assert.match(history,/Активировано/);
  assert.match(history,/Использовано/);
  assert.match(history,/Отменить использование/);
  const pickup = await nativePost(home,account,'/api/windows');
  assert.equal(pickup.status,303,pickup.text);
  const portal = (await home.raw('GET','/account')).text;
  assert.match(portal,/Фактически: Окно забронировано/);
  assert.match(portal,/Освободить окно/);
});

test('Home pause, resume and cancel post one scoped action each', async t => {
  const ctx = await startProduct(t);
  const home = await loginAs(ctx,'home-demo');
  const quote = await home.quoteHome();
  const checkout = await home.checkout(quote.json.data.quoteId);
  const url = '/api/sub/' + checkout.json.data.subscriptionId;
  const account = async () => (await home.raw('GET','/account')).text;
  for (const [action, label] of [
    ['pause','Возобновить подписку'], ['resume','Поставить на паузу'], ['cancel','Продление отключено']
  ]) {
    const response = await nativePost(home,await account(),url,body => body.includes('value="' + action + '"'));
    assert.equal(response.status,303,response.text);
    assert.match(await account(),new RegExp(label));
  }
  const view = (await home.raw('GET','/api/home')).json.data;
  assert.equal(view.subscription.pauseLength,null);
  assert.equal(view.hasPaidAccess,true);
  assert.equal(view.subscription.cancelAt,Date.parse(HOME_DUE));
});

test('Business default collection schedule and scoped dispatch booking and release use rendered controls', async t => {
  const ctx = await startProduct(t);
  const owner = await loginAs(ctx,'seller-admin');
  const quote = browserForm(owner,(await owner.raw('GET','/business/quote')).text,'business-quote',(_,body) => !body.includes('name="preset"'));
  await quote.submit();
  const {response} = quote.requests[0];
  const data = response.json.data;
  assert.equal(data.feeKop,180000,response.text);
  assert.equal(data.meterKop,1840000);
  assert.equal(data.inputSummary.windows,20);
  assert.equal(data.inputSummary.locations,3);
  assert.match(quote.panel.innerHTML,/Даты и тарифы выездов/);
  quote.fields.set('band-loc-a','1-10');
  quote.fields.set('items-loc-a','10');
  await quote.submit();
  assert.equal(quote.requests.at(-1).response.json.data.meterKop,1553000);
  const admin = await loginAs(ctx,'post-admin');
  const dispatch = await loginAs(ctx,'seller-dispatch');
  const initial = (await dispatch.raw('GET','/company')).text;
  const initialBooking = readForms(initial).filter(([, attrs]) => attribute(attrs, 'action') === '/api/windows');
  assert.equal(initialBooking.length, 1);
  assert.deepEqual([...initialBooking[0][2].matchAll(/<option value="([^"]+)"/g)].map(match => match[1]), [
    'slot-journey-flex', 'false', 'true'
  ]);
  assert.equal((await admin.advance('2026-12-01T00:00:00.000Z')).status,200);
  const company = (await dispatch.raw('GET','/company')).text;
  assert.match(company,/Окно для «Склад А/);
  assert.doesNotMatch(company,/Окно для «Склад [БВ]/);
  assert.doesNotMatch(company,/value="slot-b01"/);
  const booking = await nativePost(dispatch,company,'/api/windows');
  assert.equal(booking.status,303,booking.text);
  assert.equal(booking.headers.get('location'),'/company');
  const window = (await dispatch.raw('GET','/api/company')).json.data.windows.find(w => w.slotId === 'slot-b04');
  assert.equal(window.status,'booked');
  const finance = await loginAs(ctx,'seller-finance');
  assert.doesNotMatch((await finance.raw('GET','/company')).text,/Забронировать выезд|Освободить окно/);
  const release = await nativePost(dispatch,(await dispatch.raw('GET','/company')).text,`/api/windows/${window.id}/cancel`);
  assert.equal(release.status,303,release.text);
  assert.equal((await dispatch.raw('GET','/api/company')).json.data.windows.find(w => w.id === window.id).status,'released');
});

test('Admin serializes editable term actions and distinguishes contractual and modeled exposure', async t => {
  const ctx = await startProduct(t);
  const admin = await loginAs(ctx,'post-admin');
  const html = (await admin.raw('GET','/admin')).text;
  const form = browserForm(admin,html,'admin-model');
  for (const [name,value] of Object.entries({firmCount:'200',locationCount:'600',correlation:'depot',depotFirms:'200',depotMisses:'0'})) {
    form.fields.set(name,value);
  }
  await form.submit();
  const data = form.requests[0].response.json.data;
  assert.equal(data.creditScope,'affected_firms_aggregate');
  assert.equal(data.contractualMaximumCreditKop,20000000);
  assert.equal(data.cappedExpectedCreditKop,0);
  assert.equal(data.credit.worstKop,0);
  assert.equal(data.reserveKop,0);
  assert.match(form.panel.innerHTML,/Результат при заданных выплатах до привлечения/);
  form.fields.set('depotMisses','2');
  await form.submit();
  assert.equal(form.requests[1].response.json.data.cappedExpectedCreditKop,400000);
  assert.equal(form.requests[1].response.json.data.worstCreditKop,20000000);

  const terms = browserForm(admin,html,'home-terms');
  for (const [name,value] of Object.entries({variant:'annual_5pct_storage_carry','storage-1':'both','mode-2':'pause','mode-3':'cancel'})) {
    terms.fields.set(name,value);
  }
  await terms.submit();
  const {payload,response} = terms.requests[0];
  assert.equal(response.status,200,response.text);
  assert.deepEqual(payload.actions.map(a=>a.mode),['active','active','pause','cancel']);
  assert.equal(payload.actions[1].storage,'both');
  assert.equal(payload.actions[1].packaging,true);
  assert.equal(response.json.data.monthlyRows[1].cashFulfillmentKop,2900);
  assert.equal(response.json.data.annualizedMaximums.remedyKop,7200);
  assert.match(terms.panel.innerHTML,/Предельные компенсации за год/);
});
