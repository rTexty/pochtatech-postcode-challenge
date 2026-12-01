import { useCallback, useEffect, useMemo, useState } from 'react';
import { useSession, useResource } from '../hooks';
import { api } from '../client';
import { ApiError } from '../api.js';
import { ErrorBlock, Icon, LoadingBlock, Note, PageTitle, StatusPill, UnavailableBlock } from '../ui';
import { errorTitle, money, dateLong, dateTime } from '../format';
import { PaymentModeBadge } from '../payment';
import type { Quote } from '../types';

export function Checkout() {
  const { session, workspace, invalidate, notify } = useSession();
  const businessMode = workspace === 'corporate';
  const [quote, setQuote] = useState<Quote | null>(null);
  const [quoteError, setQuoteError] = useState<ApiError | null>(null);
  const [quoteLoading, setQuoteLoading] = useState(true);
  const [terms, setTerms] = useState(false);
  const [pending, setPending] = useState(false);
  const [result, setResult] = useState<any | null>(null);
  const [payError, setPayError] = useState<ApiError | null>(null);
  const [attempt, setAttempt] = useState(0);
  const [clientRef] = useState(() => globalThis.crypto?.randomUUID?.() ?? `${Date.now()}`);

  const quoteKey = useMemo(() => `e5-checkout-quote-${clientRef}-${attempt}`, [clientRef, attempt]);
  const payKey = useMemo(() => `e5-checkout-pay-${clientRef}`, [clientRef]);

  const loadQuote = useCallback(async () => {
    setQuoteLoading(true);
    setQuoteError(null);
    setResult(null);
    setPayError(null);
    setTerms(false);
    try {
      const path = businessMode ? '/api/quotes/business' : '/api/quotes/home';
      const fresh = (await api.post(path, { preset: businessMode ? 'positive' : 'spread' }, { idem: quoteKey })) as Quote;
      setQuote(fresh);
    } catch (caught) {
      setQuoteError(caught instanceof ApiError ? caught : new ApiError(0, 'INTERNAL', String(caught)));
    } finally {
      setQuoteLoading(false);
    }
  }, [businessMode, quoteKey]);

  useEffect(() => {
    void loadQuote();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [attempt, businessMode]);

  // A consumed subscription already exists: the server would reject the payment.
  const current = useResource<{ subscription: { id: string; status: string; plan: string } | null } | null>(
    () => (businessMode ? api.get('/api/company') : api.get('/api/home')),
    [businessMode]
  );

  const pay = async () => {
    if (!quote) return;
    setPending(true);
    setPayError(null);
    try {
      const outcome = (await api.post(
        '/api/v2/billing/checkout-sessions',
        { quoteId: quote.id, scenarioKey: 'adjudicated-2026-11', recurringConsent: terms, purpose: 'membership_initial' },
        { idem: payKey }
      )) as any;
      setResult(outcome);
      invalidate();
      notify('Платёжное намерение создано сервером. Подтвердите явный учебный исход на платёжной странице — возврат сам по себе ничего не активирует.');
    } catch (caught) {
      const error = caught instanceof ApiError ? caught : new ApiError(0, 'INTERNAL', String(caught));
      setPayError(error);
      if (error.code === 'STALE_QUOTE') {
        notify('Расчёт устарел — обновите цену перед оплатой', 'error');
      } else {
        notify(errorTitle(error), 'error');
      }
    } finally {
      setPending(false);
    }
  };

  const paid = Boolean(result);
  const existingSubscription = (current.data as { subscription?: { id: string; status: string } | null } | null)?.subscription;

  return (
    <>
      <PageTitle
        title="Оплата подписки"
        aside={<span className="date-label">Учебный платёж · симуляция</span>}
      >
        Цену подтверждает сервер в момент открытия страницы. Клиент не передаёт сумму — только ссылку на расчёт, версию условий и согласие с продлением.
      </PageTitle>

      {paid ? (
        <section className="panel">
          <div className="inline-actions">
            <StatusPill tone="warn">Платёж создан, но не подтверждён</StatusPill>
            <PaymentModeBadge />
            <span className="muted">paymentId {result?.payment?.paymentId}</span>
          </div>
          <h2>Что зафиксировано в базе</h2>
          <div className="fact-list">
            <div className="fact-row">
              <span>Сумма из серверного расчёта</span>
              <strong>{money(result?.payment?.amountKop ?? 0)}</strong>
            </div>
            <div className="fact-row">
              <span>Статус платежа</span>
              <strong><code>{result?.payment?.status}</code></strong>
            </div>
            <div className="fact-row">
              <span>Провайдер/режим</span>
              <strong><code>{result?.payment?.providerSelected}</code></strong>
            </div>
            <div className="fact-row">
              <span>Подтверждение сервером</span>
              <strong>{result?.payment?.verifiedAt ?? 'нет — права ещё не активированы'}</strong>
            </div>
          </div>
          <div className="state-block unavailable" role="status">
            <Icon name="lock" size={20} />
            <div>
              <strong>Возврат не считается оплатой</strong>
              <p>
                Сервер создал платёжное намерение по frozen quote. Для явной offline-симуляции откройте учебную платёжную страницу и выберите исход;
                только после серверной записи succeeded права активируются.
              </p>
            </div>
          </div>
          <div className="inline-actions">
            {result?.payment?.confirmationUrl ? (
              <a className="button" href={result.payment.confirmationUrl}>
                Открыть учебную платёжную страницу
                <Icon name="arrow" size={18} />
              </a>
            ) : null}
            <a className="button secondary" href="/billing/return">
              Страница возврата
            </a>
          </div>
        </section>
      ) : (
        <div className="panel-grid">
          <section className="panel">
            <h2>Расчёт, который будет оплачен</h2>
            {quoteLoading ? <LoadingBlock label="Создаём расчёт на сервере…" rows={3} /> : null}
            <ErrorBlock
              error={quoteError}
              onRetry={() => setAttempt((value) => value + 1)}
              title="Расчёт для оплаты не создан"
              context="Без действующего расчёта оплата невозможна."
            />
            {quote ? (
              <>
                <div className="price-hero">
                  <b>{money(quote.feeKop)}</b>
                  <span>{businessMode ? 'за период' : 'за 12 месяцев'}</span>
                </div>
                <div className="fact-list">
                  <div className="fact-row">
                    <span>Расчёт</span>
                    <strong>
                      <code>{quote.id}</code>
                    </strong>
                  </div>
                  <div className="fact-row">
                    <span>Действует до</span>
                    <strong>{dateTime(quote.expiresAt)}</strong>
                  </div>
                  <div className="fact-row">
                    <span>Версия условий</span>
                    <strong>{quote.termsVersion}</strong>
                  </div>
                  <div className="fact-row">
                    <span>Итог расчёта</span>
                    <strong>{quote.outcome === 'buy' ? 'Окупается' : quote.outcome}</strong>
                  </div>
                  <div className="fact-row">
                    <span>Выгода покупателя</span>
                    <strong className={quote.buyerNetKop > 0 ? 'positive' : 'negative'}>{money(quote.buyerNetKop)}</strong>
                  </div>
                  <div className="fact-row">
                    <span>Следующий шаг оплаты</span>
                    <strong>{money(quote.periods[0]?.feeKop ?? quote.feeKop)}</strong>
                  </div>
                </div>
                <button className="text-button" type="button" onClick={() => setAttempt((value) => value + 1)}>
                  Пересчитать цену заново
                </button>
              </>
            ) : null}
          </section>

          <section className="panel">
            <h2>Подтверждение</h2>
            {quote && quote.outcome !== 'buy' ? (
              <UnavailableBlock
                title="Сервер не разрешает оплату этого расчёта"
                reason={`Итог расчёта — «${quote.outcome}». Оплата не предлагается, чтобы не продавать невыгодный продукт.`}
                request="POST /api/quotes/home | business с другим сценарием"
              />
            ) : null}
            {existingSubscription && !paid ? (
              <UnavailableBlock
                title="У этого профиля уже есть подписка"
                reason={`Сервер вернул действующий жизненный цикл (${existingSubscription.id}). Повторная оплата будет отклонена как TERMS_CHANGED.`}
                request="POST /api/sub/{subscriptionId} — управление текущей подпиской"
              />
            ) : null}
            {quote && quote.outcome === 'buy' && !existingSubscription ? (
              <>
                <label className="checkbox">
                  <input type="checkbox" checked={terms} onChange={(event) => setTerms(event.target.checked)} />
                  <span>
                    Я принимаю условия {quote.termsVersion} и понимаю, что подписка продлевается автоматически, пока не отключено продление. Оплата —
                    учебная, деньги не списываются.
                  </span>
                </label>
                <button className="button full" type="button" disabled={!terms || pending} onClick={() => void pay()}>
                  {pending ? 'Отправляем на сервер…' : `Создать платёж ${money(quote.feeKop)}`}
                  <Icon name="arrow" size={18} />
                </button>
                <ErrorBlock error={payError} onRetry={() => void pay()} title="Оплата не выполнена" />
                <Note>
                  Кнопка передаёт только идентификатор расчёта и согласие. Сумма берётся сервером из прайс-листа; затем открывается явная offline-страница подтверждения, а возврат сам по себе не активирует права.
                </Note>
              </>
            ) : null}
            {!quote && quoteLoading ? <p className="muted">Ждём расчёт с сервера…</p> : null}
            <p className="muted">
              Профиль <code>{session?.fixtureKey ?? '—'}</code> · {businessMode ? 'Business' : 'Home'} · {session?.role}
            </p>
          </section>
        </div>
      )}
    </>
  );
}
