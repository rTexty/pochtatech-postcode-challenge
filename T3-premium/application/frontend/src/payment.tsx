/**
 * E5 — платёжная правда интерфейса.
 *
 * Единственный источник ответа на вопрос «что на самом деле произошло с деньгами»
 * — сервер. Здесь нет ни расчёта сумм, ни предположений об успехе:
 *
 *   GET /api/v2/billing/payment-providers — выбранный провайдер, режим, готовность
 *   GET /api/v2/billing/payments          — журнал платёжных намерений адаптера
 *
 * Три состояния различаются явно и никогда не смешиваются:
 *   1. подтверждено провайдером — verifiedAt выставлен серверной сверкой;
 *   2. симуляция — работает явный офлайн-адаптер, провайдер не вызывался;
 *   3. sandbox ожидает подтверждения — YooKassa выбрана, объект платежа создан,
 *      но сервер ещё не подтвердил статус у провайдера.
 */
import { useResource } from './hooks';
import { api } from './client';
import { ApiError } from './api.js';
import { EmptyBlock, ErrorBlock, Icon, LoadingBlock, Note, StatusPill, UnavailableBlock } from './ui';
import { dateTime, money } from './format';

type ProviderEntry = {
  id: string;
  mode: string;
  status: string;
  externalVerification?: string;
  warning?: string;
  missingConfigurationKeys?: string[];
  hostedCheckoutRequired?: boolean;
  serverSideVerificationRequired?: boolean;
  productionEnabled?: boolean;
};

export type ProviderTruth = {
  selectedProvider: string;
  selectedMode: string;
  productionEnabled: boolean;
  silentFallback: boolean;
  providers: ProviderEntry[];
};

export type PaymentRecord = {
  paymentId: string;
  quoteId: string;
  provider: string;
  mode: string;
  providerSelected: string;
  purpose: string;
  status: string;
  amountKop: number;
  currency: string;
  confirmationUrl: string | null;
  providerPaymentStatus: string | null;
  scenarioKey: string;
  refundedAmountKop: number;
  recurringConsent: boolean;
  activated: boolean;
  createdAt: string;
  verifiedAt: string | null;
  activatedAt: string | null;
  refundedAt: string | null;
  offlineSimulation: boolean;
  production: boolean;
};

export type PaymentTruthClass = {
  kind: 'verified' | 'simulated' | 'sandbox_pending' | 'unsuccessful' | 'refunded';
  label: string;
  tone: 'success' | 'neutral' | 'warn';
  explanation: string;
};

/**
 * Классификация платежа строится только из полей, которые вернул сервер.
 * Отсутствие verifiedAt трактуется как «не подтверждено», а не как успех.
 */
export function classifyPayment(payment: PaymentRecord): PaymentTruthClass {
  if (payment.refundedAt || payment.status === 'refunded') {
    return {
      kind: 'refunded',
      label: 'Возврат',
      tone: 'neutral',
      explanation: `Сервер зафиксировал возврат ${money(payment.refundedAmountKop)} по исходному платежу.`
    };
  }
  if (payment.status === 'failed' || payment.status === 'canceled') {
    return {
      kind: 'unsuccessful',
      label: payment.status === 'canceled' ? 'Отменён' : 'Не состоялся',
      tone: 'warn',
      explanation: 'Провайдер вернул неуспешный статус. Ни подписка, ни права не активированы.'
    };
  }
  if (payment.verifiedAt) {
    return {
      kind: 'verified',
      label: 'Подтверждено провайдером',
      tone: 'success',
      explanation: `Сервер сам проверил платёж у провайдера ${payment.provider} (${payment.mode}) и только затем активировал права.`
    };
  }
  if (payment.provider === 'yookassa') {
    return {
      kind: 'sandbox_pending',
      label: 'Sandbox: ожидает подтверждения',
      tone: 'warn',
      explanation: 'Платёж создан в тестовом контуре YooKassa, но серверная сверка статуса ещё не подтвердила его. Активации нет.'
    };
  }
  if (payment.offlineSimulation || payment.provider === 'offline' || payment.provider === 'simulated') {
    return {
      kind: 'simulated',
      label: 'Симуляция',
      tone: 'neutral',
      explanation: 'Работал явный офлайн-адаптер: провайдер не вызывался, деньги не списывались.'
    };
  }
  return {
    kind: 'sandbox_pending',
    label: 'Ожидает подтверждения',
    tone: 'warn',
    explanation: 'Сервер не подтвердил платёж у провайдера, поэтому права не активированы.'
  };
}

function providerHeadline(truth: ProviderTruth) {
  const yookassa = truth.providers.find((entry) => entry.id === 'yookassa');
  const simulated = truth.providers.find((entry) => entry.id === 'simulated');
  if (truth.selectedProvider === 'yookassa') {
    if (yookassa?.status === 'configured_test_sandbox') {
      return {
        tone: 'warn' as const,
        label: 'YooKassa sandbox',
        state: 'Тестовый контур настроен. Платёж считается подтверждённым только после серверной сверки у провайдера.',
        kind: 'sandbox_pending' as const
      };
    }
    return {
      tone: 'warn' as const,
      label: 'YooKassa sandbox',
      state: 'Конфигурация неполная: платёж не будет создан, тихого перехода на симуляцию нет.',
      kind: 'sandbox_pending' as const
    };
  }
  return {
    tone: 'neutral' as const,
    label: 'Офлайн-симуляция',
    state: simulated?.status === 'selected'
      ? 'Выбран явный локальный адаптер: провайдер не вызывается, деньги не списываются, запись платежа создаёт сервер.'
      : 'Провайдер не выбран явно: оплата не выполняется.',
    kind: 'simulated' as const
  };
}

/** Компактная строка состояния платёжного контура: режим + источник истины. */
export function PaymentModeBadge({ detail = false }: { detail?: boolean }) {
  const truth = useResource<ProviderTruth>(() => api.get('/api/v2/billing/payment-providers'), [], { refreshOnMutation: false });
  if (truth.loading) return <StatusPill tone="neutral">Проверяем платёжный режим…</StatusPill>;
  if (truth.error || !truth.data) return <StatusPill tone="warn">Платёжный режим неизвестен</StatusPill>;
  const head = providerHeadline(truth.data);
  return (
    <span className="inline-actions">
      <StatusPill tone={head.tone}>{head.label}</StatusPill>
      {detail ? <span className="muted">{head.state}</span> : null}
    </span>
  );
}

/** Полная карточка платёжного контура с перечнем провайдеров и запретов. */
export function PaymentProviderTruth() {
  const truth = useResource<ProviderTruth>(() => api.get('/api/v2/billing/payment-providers'), [], { refreshOnMutation: false });
  return (
    <section className="panel">
      <h2>Платёжный контур</h2>
      {truth.loading ? <LoadingBlock label="Читаем конфигурацию провайдеров с сервера…" rows={2} /> : null}
      <ErrorBlock
        error={truth.error}
        onRetry={truth.reload}
        title="Конфигурация платежей недоступна"
        context="Без ответа сервера интерфейс не заявляет ни один платёжный режим."
      />
      {truth.data ? (
        <>
          <div className="fact-list">
            <div className="fact-row">
              <span>Выбранный провайдер</span>
              <strong>
                <code>{truth.data.selectedProvider}</code> · <code>{truth.data.selectedMode}</code>
              </strong>
            </div>
            <div className="fact-row">
              <span>Реальные деньги</span>
              <strong className={truth.data.productionEnabled ? 'negative' : 'positive'}>
                {truth.data.productionEnabled ? 'включены' : 'запрещены'}
              </strong>
            </div>
            <div className="fact-row">
              <span>Тихий переход на симуляцию</span>
              <strong>{truth.data.silentFallback ? 'возможен' : 'невозможен'}</strong>
            </div>
          </div>
          <div className="fact-list">
            {truth.data.providers.map((entry) => (
              <div className="fact-row" key={entry.id}>
                <span>
                  <code>{entry.id}</code> · {entry.mode}
                </span>
                <strong>{PROVIDER_STATUS[entry.status] ?? entry.status}</strong>
              </div>
            ))}
          </div>
          {truth.data.providers.some((entry) => (entry.missingConfigurationKeys ?? []).length) ? (
            <div className="state-block unavailable" role="status">
              <Icon name="lock" size={20} />
              <div>
                <strong>Не хватает серверных переменных</strong>
                <p>
                  {truth.data.providers
                    .flatMap((entry) => entry.missingConfigurationKeys ?? [])
                    .map((key) => (
                      <code key={key}>{key} </code>
                    ))}
                  — значения не передаются в браузер; при их отсутствии платёж отклоняется, а не подменяется симуляцией.
                </p>
              </div>
            </div>
          ) : null}
          <Note>
            Три состояния различаются явно: подтверждено провайдером (серверная сверка), симуляция (офлайн-адаптер, деньги не списывались) и sandbox
            ожидает подтверждения (объект платежа создан, сверка не выполнена). Возврат с hosted-страницы сам по себе права не включает.
          </Note>
        </>
      ) : null}
    </section>
  );
}

const PROVIDER_STATUS: Record<string, string> = {
  selected: 'выбран',
  available_explicit_offline_demo: 'доступен как явная демонстрация',
  configured_test_sandbox: 'настроен (тестовый контур)',
  configuration_error: 'ошибка конфигурации',
  not_selected: 'не выбран'
};

/** Платёжный адаптер либо отдаёт журнал, либо честно сообщает, что его нет. */
function isAdapterUnavailable(error: ApiError | null): boolean {
  if (!error) return false;
  // 404 = контракт v2 ещё не опубликован сервером: это честное «недоступно»,
  // а не сбой интерфейса. 501/503 — адаптер объявлен, но не сконфигурирован.
  return [404, 501, 503].includes(error.status) || ['PAYMENT_ADAPTER_NOT_IMPLEMENTED', 'PAYMENT_CONFIGURATION', 'NOT_FOUND'].includes(error.code);
}

/** Журнал платёжных намерений адаптера с честным разделением состояний. */
export function PaymentLedger({ limit = 10 }: { limit?: number }) {
  const ledger = useResource<{ rows: PaymentRecord[] }>(() => api.get('/api/v2/billing/payments'), []);
  const rows = (ledger.data?.rows ?? []).slice(0, limit);
  const unsupported = isAdapterUnavailable(ledger.error) ? ledger.error : null;
  return (
    <section className="panel">
      <h2>Платежи через адаптер</h2>
      {ledger.loading ? <LoadingBlock label="Читаем журнал платежей с сервера…" rows={2} /> : null}
      {unsupported ? (
        <UnavailableBlock
          title="Платёжный адаптер недоступен"
          reason={`Сервер вернул ${unsupported.code}: ${unsupported.message}`}
          request="GET /api/v2/billing/payments — владелец E4"
        />
      ) : (
        <ErrorBlock error={ledger.error} onRetry={ledger.reload} title="Журнал платежей не прочитан" />
      )}
      {!ledger.loading && !ledger.error && rows.length === 0 ? (
        <EmptyBlock title="Через платёжный адаптер платежей ещё не было">
          Учебная оплата подписки проходит через серверный расчёт и журнал подписки; отдельное платёжное намерение адаптера не создавалось.
        </EmptyBlock>
      ) : null}
      {rows.length ? (
        <div className="table-scroll">
          <table className="data-table">
            <thead>
              <tr>
                <th>Платёж</th>
                <th>Состояние</th>
                <th>Класс подтверждения</th>
                <th className="num">Сумма</th>
                <th>Создан</th>
              </tr>
            </thead>
            <tbody>
              {rows.map((payment) => {
                const truth = classifyPayment(payment);
                return (
                  <tr key={payment.paymentId}>
                    <td>
                      <code>{payment.paymentId}</code>
                    </td>
                    <td>
                      <StatusPill tone={truth.tone}>{payment.status}</StatusPill>
                    </td>
                    <td title={truth.explanation}>
                      <StatusPill tone={truth.tone}>{truth.label}</StatusPill>
                    </td>
                    <td className="num">{money(payment.amountKop)}</td>
                    <td>{dateTime(payment.createdAt)}</td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      ) : null}
      <Note>
        Строка платежа создаётся сервером. Интерфейс не выводит успех без записи, не считает возврат с hosted-страницы подтверждением оплаты и не
        пересчитывает сумму платежа в браузере.
      </Note>
    </section>
  );
}
