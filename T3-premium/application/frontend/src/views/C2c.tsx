import { useState } from 'react';
import { api } from '../client';
import { useResource } from '../hooks';
import { entity, JourneyForm, NumberField, TextField, value } from '../JourneyForm';
import { ErrorBlock, PageTitle, StatusPill } from '../ui';
import { money } from '../format';

const BASE = '/api/v2/consumer';
const PATH = `${BASE}/c2c/sessions`;
type Checkout = { id: string; amountKop: number; purpose: string; status: string; provider: string; payload: { confirmationUrl?: string } };
type Deal = {
  id: string; role: 'seller' | 'buyer'; status: string; item: { title?: string; priceKop?: number };
  declaration: Record<string, { form: string }>;
  weight: { controlWeightGrams: number; declaredWeightGrams: number; withinTolerance: boolean } | null;
  agreement: Record<string, unknown> | null;
};

function DealActions({ deal }: { deal: Deal }) {
  const [token, setToken] = useState('');
  const path = entity(PATH, deal.id);
  const bothDeclared = deal.declaration.seller && deal.declaration.buyer;
  const form = deal.role === 'seller' ? '107' : '119';
  return <div className="journey-record">
    <h3>{deal.item.title} <StatusPill>{deal.status}</StatusPill></h3>
    <p>{money(deal.item.priceKop ?? 0)} · {deal.role === 'seller' ? 'Продавец' : 'Покупатель'} · <code>{deal.id}</code></p>
    {deal.status === 'draft' && <JourneyForm<{ inviteToken: string }> path={`${path}/invite`} label="Пригласить покупателя" onDone={(r) => setToken(r.inviteToken)} />}
    {token && deal.status === 'invited' && <p role="status">Код покупателя <code className="journey-token">{token}</code></p>}
    {['accepted', 'declared'].includes(deal.status) && !deal.declaration[deal.role] &&
      <JourneyForm path={`${path}/declare`} label={`Подтвердить форму ${form}`} fields={(f) => ({
        form, fields: deal.role === 'seller'
          ? { item: value(f, 'item'), valueKop: Number(value(f, 'price')) }
          : { acknowledged: f.has('acknowledged') }
      })}>
        {deal.role === 'seller' ? <>
          <TextField label="Предмет описи" name="item" initial={deal.item.title} />
          <NumberField label="Стоимость по описи, коп." name="price" initial={deal.item.priceKop} max={100000000} />
        </> : <label className="checkbox-field"><input type="checkbox" name="acknowledged" required /> Подтверждаю ознакомление с учебной формой 119</label>}
      </JourneyForm>}
    {Object.keys(deal.declaration).length > 0 && <p>Формы в записи · {Object.values(deal.declaration).map((d) => d.form).join(', ')}</p>}
    {deal.weight && <p role="status">Контрольный вес {deal.weight.controlWeightGrams} г · заявленный {deal.weight.declaredWeightGrams} г · {deal.weight.withinTolerance ? 'в допуске ±5 %' : 'вне допуска ±5 %'}</p>}
    {bothDeclared && ['declared', 'weighed'].includes(deal.status) && (!deal.weight?.withinTolerance) &&
      <JourneyForm path={`${path}/weigh`} label="Записать контрольный вес" fields={(f) => ({
        controlWeightGrams: Number(value(f, 'control')), declaredWeightGrams: Number(value(f, 'declared'))
      })}>
        <NumberField label="Измеренный вес, г" name="control" min={1} />
        <NumberField label="Заявленный вес, г" name="declared" min={1} />
      </JourneyForm>}
    {deal.agreement?.version != null && <p>Версия учебного соглашения · {String(deal.agreement.version)}</p>}
    {deal.status === 'weighed' && deal.weight?.withinTolerance && !deal.agreement?.[deal.role] &&
      <JourneyForm path={`${path}/agreement`} label="Подтвердить соглашение" fields={(f) => ({ termsAccepted: f.has('terms') })}>
        <label className="checkbox-field"><input type="checkbox" name="terms" required /> Принимаю условия учебной сделки с описью и контрольным весом</label>
      </JourneyForm>}
    {deal.status === 'agreed' && <JourneyForm path={`${path}/close`} label="Закрыть учебную сделку" />}
  </div>;
}

function offlineLink(checkout: Checkout) {
  if (checkout.provider !== 'offline' || !checkout.payload.confirmationUrl) return null;
  const url = new URL(checkout.payload.confirmationUrl, window.location.origin);
  return url.origin === window.location.origin && url.pathname.startsWith('/offline-checkout/') ? url.href : null;
}

export function C2c() {
  const deals = useResource<{ sessions: Deal[] }>(() => api.get(PATH), []);
  const membership = useResource<{ recentCheckouts: Checkout[] }>(() => api.get(`${BASE}/memberships/current`), []);
  const [latestCheckout, setCheckout] = useState<Checkout | null>(null);
  const current = membership.data?.recentCheckouts.find((c) =>
    latestCheckout ? c.id === latestCheckout.id : c.purpose === 'c2c_access');
  const checkout = current ?? latestCheckout;
  const href = checkout && ['created', 'pending'].includes(checkout.status) ? offlineLink(checkout) : null;
  const [sessionId, setSessionId] = useState('');
  return <>
    <PageTitle title="Сделки C2C">Учебная опись, контроль веса и соглашение сторон.</PageTitle>
    <div className="panel-grid">
      <section className="panel">
        <h2>Подготовить сделку</h2>
        <ErrorBlock error={membership.error} onRetry={membership.reload} />
        <p>Для черновика требуется доступ C2C или тариф «Семья и Сделки».</p>
        {(!checkout || ['failed', 'canceled', 'succeeded'].includes(checkout.status)) &&
          <JourneyForm<{ checkout: Checkout }> path={`${BASE}/c2c/access`} label="Создать разовый учебный платёж"
            onDone={(r) => setCheckout(r.checkout)} />}
        {checkout && <p role="status">Учебный доступ · {money(checkout.amountKop)} · {checkout.status}</p>}
        {href && <a className="button secondary" href={href} target="_blank" rel="noopener">Открыть учебное подтверждение</a>}
        {checkout && ['created', 'pending'].includes(checkout.status) && <JourneyForm<{ checkout: Checkout }>
          path={`${entity(`${BASE}/checkouts`, checkout.id)}/sync`} label="Проверить оплату на сервере" onDone={(r) => setCheckout(r.checkout)} />}
        <JourneyForm path={PATH} label="Создать черновик сделки" fields={(f) => ({
          item: { title: value(f, 'title'), priceKop: Number(value(f, 'price')) }
        })}>
          <TextField label="Название предмета" name="title" />
          <NumberField label="Стоимость предмета, коп." name="price" max={100000000} min={1} />
        </JourneyForm>
      </section>
      <section className="panel">
        <h2>Принять приглашение покупателя</h2>
        <JourneyForm path={`${entity(PATH, sessionId.trim())}/accept`} label="Войти в сделку" fields={(f) => ({ token: value(f, 'token') })}>
          <label className="field">Номер сделки<input required maxLength={120} value={sessionId} onChange={(e) => setSessionId(e.target.value)} /></label>
          <TextField name="token" label="Код покупателя" max={200} />
        </JourneyForm>
      </section>
    </div>
    <section className="panel">
      <h2>Ваши сделки</h2>
      <ErrorBlock error={deals.error} onRetry={deals.reload} />
      {deals.data?.sessions.map((deal) => <DealActions deal={deal} key={deal.id} />)}
    </section>
  </>;
}
