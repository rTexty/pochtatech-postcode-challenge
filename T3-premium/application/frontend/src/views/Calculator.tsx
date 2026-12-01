import { useCallback, useEffect, useMemo, useState } from 'react';
import { useSession } from '../hooks';
import { api } from '../client';
import { ApiError } from '../api.js';
import { ButtonLink, ErrorBlock, Icon, LoadingBlock, Note, PageTitle, StatusPill } from '../ui';
import { dateLong, dateTime, money, percentFromBp } from '../format';
import type { Quote } from '../types';

const HOME_PRESETS = [
  { key: 'spread', title: 'Обычный месяц', detail: '12 месяцев, редкие посылки, иногда нужно продлить хранение' },
  { key: 'cluster', title: 'Плотный месяц', detail: 'Несколько отправлений в один период и повторные льготы' },
  { key: 'zero-value', title: 'Месяц без посылок', detail: 'Поводы есть, но платной выгоды нет — проверяем честный отказ' }
] as const;

const BUSINESS_PRESETS = [
  { key: 'positive', title: 'Три площадки', detail: '20 заборов в месяц по действующему тарифу' },
  { key: 'covered', title: 'Уже есть договор', detail: 'Проверяем честный отказ при действующем покрытии' },
  { key: 'unknown', title: 'Непроверенные права', detail: 'Точка без подтверждённых прав — условный результат' },
  { key: 'lowvalue', title: 'Малый объём', detail: 'Два забора, без оценки экономии времени' }
] as const;

const REASON_TEXT: Record<string, string> = {
  ELIGIBLE: 'Права и тариф подтверждены для учебного контура',
  BUYER_NET_NONPOSITIVE: 'Для покупателя подписка не окупается',
  OPERATOR_NET_NONPOSITIVE: 'Для оператора экономика отрицательная',
  PERIOD_CAP_BINDING: 'Лимит периода ограничивает дополнительные льготы',
  EXISTING_EQUIVALENT: 'У вас уже есть эквивалентное покрытие',
  RIGHTS_DENIED: 'Права на площадке не подтверждены',
  RIGHTS_UNKNOWN: 'Права не проверены — нужен ручной разбор',
  CAPACITY_FULL: 'Ёмкость окон исчерпана',
  CAPACITY_UNKNOWN: 'Ёмкость не подтверждена',
  VALUE_UNKNOWN: 'Не хватает входных данных для оценки выгоды',
  VALUE_GATE: 'Экономия ниже порога, при котором подписка оправдана',
  OUT_OF_SCOPE_RATE: 'Тариф вне области применения',
  PRICE_VERSION: 'Расчёт выполнен по другой версии прайс-листа',
  STALE: 'Расчёт устарел'
};

const OUTCOME_TEXT: Record<string, { title: string; tone: 'success' | 'neutral' | 'warn'; detail: string }> = {
  buy: { title: 'Подписка окупается', tone: 'success', detail: 'Сервер подтвердил положительную выгоду для покупателя и оператора.' },
  conditional: { title: 'Условное предложение', tone: 'warn', detail: 'Расчёт положительный, но часть прав или ёмкости требует подтверждения.' },
  decline: { title: 'От подписки стоит отказаться', tone: 'neutral', detail: 'Расчёт показал отсутствие выгоды. Мы не продаём в минус клиенту.' },
  stale: { title: 'Расчёт устарел', tone: 'warn', detail: 'Повторите расчёт — цены или права изменились.' }
};

export function Calculator() {
  const { workspace, session } = useSession();
  const businessMode = workspace === 'corporate';
  const presets = businessMode ? BUSINESS_PRESETS : HOME_PRESETS;
  const [preset, setPreset] = useState<string>(presets[0].key);
  const [quote, setQuote] = useState<Quote | null>(null);
  const [error, setError] = useState<ApiError | null>(null);
  const [loading, setLoading] = useState(false);
  const [attempt, setAttempt] = useState(0);
  const idem = useMemo(() => `e5-quote-${preset}-${attempt}-${globalThis.crypto?.randomUUID?.() ?? Date.now()}`, [preset, attempt]);

  const calculate = useCallback(async () => {
    setLoading(true);
    setError(null);
    setQuote(null);
    try {
      const path = businessMode ? '/api/quotes/business' : '/api/quotes/home';
      const result = (await api.post(path, { preset }, { idem })) as Quote;
      setQuote(result);
    } catch (caught) {
      setError(caught instanceof ApiError ? caught : new ApiError(0, 'INTERNAL', String(caught)));
    } finally {
      setLoading(false);
    }
  }, [businessMode, idem, preset]);

  useEffect(() => {
    void calculate();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [preset, attempt]);

  const verdict = quote ? OUTCOME_TEXT[quote.outcome] ?? { title: quote.outcome, tone: 'neutral' as const, detail: '' } : null;

  return (
    <>
      <PageTitle
        title={businessMode ? 'Расчёт корпоративной подписки' : 'Подбор варианта'}
        aside={<span className="date-label">{quote ? `Расчёт от ${dateTime(quote.expiresAt)} действует 30 минут` : 'Серверный расчёт'}</span>}
      >
        Суммы, пороги и отказ считает сервер. Интерфейс показывает ровно то, что вернул расчёт.
      </PageTitle>

      <div className="panel-grid">
        <section className="panel">
          <h2>Сценарий</h2>
          {presets.map((item) => (
            <label className="checkbox" key={item.key}>
              <input type="radio" name="preset" checked={preset === item.key} onChange={() => setPreset(item.key)} />
              <span>
                <strong>{item.title}</strong>
                <br />
                <span className="muted">{item.detail}</span>
              </span>
            </label>
          ))}
          <button className="button" type="button" onClick={() => setAttempt((value) => value + 1)} disabled={loading}>
            {loading ? 'Считаем на сервере…' : 'Пересчитать'}
            <Icon name="arrow" size={18} />
          </button>
          <Note>
            Профиль {session?.fixtureKey ?? '—'} · {businessMode ? 'корпоративный' : 'домашний'} контур. Черновик расчёта сохраняется на сервере и может быть
            использован для покупки только этим профилем.
          </Note>
        </section>

        <section className="panel">
          <h2>Результат</h2>
          {loading ? <LoadingBlock label="Считаем выгоду, пороги и права…" rows={4} /> : null}
          <ErrorBlock
            error={error}
            onRetry={() => setAttempt((value) => value + 1)}
            title="Расчёт не выполнен"
            context="Значения не подставляются по умолчанию."
          />
          {quote && verdict ? (
            <>
              <div className="inline-actions">
                <StatusPill tone={verdict.tone}>{verdict.title}</StatusPill>
                <span className="muted">сценарий {quote.version}</span>
              </div>
              <p>{verdict.detail}</p>
              <div className="price-hero">
                <b>{money(quote.feeKop)}</b>
                <span>{businessMode ? 'за период расчёта' : 'за 12 месяцев подписки'}</span>
              </div>
              <div className="fact-list">
                <div className="fact-row">
                  <span>Выгода покупателя</span>
                  <strong className={quote.buyerNetKop > 0 ? 'positive' : 'negative'}>{money(quote.buyerNetKop)}</strong>
                </div>
                <div className="fact-row">
                  <span>Вклад оператора</span>
                  <strong>{money(quote.operatorNetKop)}</strong>
                </div>
                <div className="fact-row">
                  <span>Совместный результат</span>
                  <strong>{money(quote.jointKop)}</strong>
                </div>
                {quote.comparator ? (
                  <div className="fact-row">
                    <span>{quote.comparator.label}</span>
                    <strong>{money(quote.comparator.baselineKop)}</strong>
                  </div>
                ) : null}
                {quote.paybackPeriod ? (
                  <div className="fact-row">
                    <span>Окупаемость</span>
                    <strong>{quote.paybackPeriod} мес.</strong>
                  </div>
                ) : null}
                <div className="fact-row">
                  <span>Прайс-лист</span>
                  <strong>{quote.version}</strong>
                </div>
                <div className="fact-row">
                  <span>Версия условий</span>
                  <strong>{quote.termsVersion}</strong>
                </div>
              </div>
              <h3>Почему такой вывод</h3>
              <ul className="boundary-list">
                {quote.reasons.map((reason, index) => (
                  <li key={`${reason.code}-${index}`}>
                    {REASON_TEXT[reason.code] ?? reason.code}
                    {reason.period ? ` · период ${reason.period}` : ''}
                  </li>
                ))}
              </ul>
              {quote.outcome === 'buy' ? (
                <a className="button" href={`#/checkout?quoteId=${encodeURIComponent(quote.id)}&plan=${quote.plan}`}>
                  Перейти к оплате
                  <Icon name="arrow" size={18} />
                </a>
              ) : (
                <div className="state-block unavailable" role="status">
                  <Icon name="lock" size={20} />
                  <div>
                    <strong>Оплата недоступна для этого расчёта</strong>
                    <p>Сервер вернул результат «{quote.outcome}». Кнопка оплаты не показывается, чтобы не продавать невыгодный продукт.</p>
                  </div>
                </div>
              )}
            </>
          ) : null}
        </section>
      </div>

      {quote?.inputSummary?.slots?.length ? (
        <section className="panel">
          <h2>Окна, которые сервер признал доступными</h2>
          <p className="muted">
            Показано {quote.inputSummary.slots.length} из {quote.inputSummary.windows ?? quote.inputSummary.slots.length} окон · период{' '}
            {dateLong(quote.inputSummary.periodStart)} — {dateLong(quote.inputSummary.periodEnd)}
          </p>
          <div className="table-scroll">
            <table className="data-table">
              <thead>
                <tr>
                  <th>Окно</th>
                  <th>Площадка</th>
                  <th>Начало</th>
                  <th className="num">Остаток ёмкости</th>
                  <th className="num">Тариф</th>
                </tr>
              </thead>
              <tbody>
                {quote.inputSummary.slots.slice(0, 12).map((slot) => (
                  <tr key={slot.slotId}>
                    <td>
                      <code>{slot.slotId}</code>
                    </td>
                    <td>{slot.locationId}</td>
                    <td>{dateTime(slot.startAt)}</td>
                    <td className="num">{slot.remainingCapacity}</td>
                    <td className="num">{money(slot.rateKop)}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
          <a className="text-link" href="#/business/collections">
            Забронировать забор <Icon name="arrow" size={16} />
          </a>
        </section>
      ) : null}

      {!businessMode && quote ? (
        <section className="panel">
          <h2>Как считается выгода</h2>
          <p>
            Сервер сравнивает 12 месяцев подписки с обычной стоимостью тех же действий. Скидка на пересылку не предполагается: почтовые расходы остаются
            отдельными.
          </p>
          <div className="table-scroll">
            <table className="data-table">
              <thead>
                <tr>
                  <th>Период</th>
                  <th>Начало</th>
                  <th className="num">Взнос</th>
                  <th className="num">Выгода</th>
                  <th className="num">Итог</th>
                </tr>
              </thead>
              <tbody>
                {quote.periods.map((period) => (
                  <tr key={period.period}>
                    <td>{period.period}</td>
                    <td>{dateLong(period.startAt)}</td>
                    <td className="num">{money(period.feeKop)}</td>
                    <td className="num">{money(period.buyerBenefitKop)}</td>
                    <td className="num">{money(period.buyerNetKop)}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </section>
      ) : null}

      <Note>
        Совместный результат не является наблюдаемой прибылью. Модель помечает класс доказательности: часть входных данных синтетическая, часть — допущение.
        {quote?.floorKop != null ? ` Порог оператора: ${money(quote.floorKop)} · потолок ${money(quote.ceilingKop)}.` : ''}
      </Note>
    </>
  );
}
