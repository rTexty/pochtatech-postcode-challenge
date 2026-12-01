import { idempotencyKey } from '../api.js';
import { useState } from 'react';
import { useResource, useSession } from '../hooks';
import { api } from '../client';
import { ApiError } from '../api.js';
import { EmptyBlock, ErrorBlock, Icon, LoadingBlock, Modal, Note, PageTitle, StatusPill, UnavailableBlock } from '../ui';
import { ALLOWANCE_KIND, ALLOWANCE_STATUS, PLAN_LABELS, SUBSCRIPTION_STATUS, dateLong, dateTime, errorTitle, money } from '../format';
import type { BenefitEntry, FamilyView, HomeView } from '../types';
import { PaymentLedger } from '../payment';

const ACTION_LABEL: Record<string, string> = {
  pause: 'Поставить на паузу',
  resume: 'Снять паузу',
  cancel: 'Отключить продление',
  renew: 'Продлить явно',
  withdraw: 'Расторгнуть с возвратом'
};

export function Membership() {
  const { invalidate, notify } = useSession();
  const home = useResource<HomeView>(() => api.get('/api/home'), []);
  const family = useResource<FamilyView>(() => api.get('/api/family'), []);
  const [dialog, setDialog] = useState<null | 'pause' | 'cancel' | 'withdraw' | 'benefit'>(null);
  const [pauseLength, setPauseLength] = useState(1);
  const [pending, setPending] = useState(false);
  const [actionError, setActionError] = useState<ApiError | null>(null);
  const [benefitKind, setBenefitKind] = useState<'storage' | 'packaging'>('storage');
  const [benefitParcel, setBenefitParcel] = useState('');
  const [benefitMode, setBenefitMode] = useState<'activate' | 'redeem'>('redeem');
  const [lastBenefit, setLastBenefit] = useState<Record<string, unknown> | null>(null);

  const subscription = home.data?.subscription ?? null;

  const runAction = async (action: string, extra: Record<string, unknown> = {}) => {
    if (!subscription) return;
    setPending(true);
    setActionError(null);
    try {
      const result = (await api.post(`/api/sub/${encodeURIComponent(subscription.id)}`, { action, length: null, termsVersion: null, ...extra }, {
        idem: idempotencyKey('subscription')
      })) as Record<string, unknown>;
      invalidate();
      home.reload();
      notify(`${ACTION_LABEL[action] ?? action}: сервер вернул статус «${SUBSCRIPTION_STATUS[String(result.status)] ?? result.status}».`);
      setDialog(null);
    } catch (caught) {
      setActionError(caught instanceof ApiError ? caught : new ApiError(0, 'INTERNAL', String(caught)));
    } finally {
      setPending(false);
    }
  };

  const runBenefit = async () => {
    setPending(true);
    setActionError(null);
    setLastBenefit(null);
    try {
      const jobRef = `e5-${benefitKind}-${benefitParcel}-${globalThis.crypto?.randomUUID?.() ?? Date.now()}`;
      const body = benefitMode === 'redeem' ? { action: 'redeem', parcelId: benefitParcel, jobRef } : { action: 'activate', parcelId: benefitParcel, jobRef };
      const result = (await api.post(`/api/benefits/${benefitKind}`, body, { idem: `e5-benefit-${jobRef}` })) as Record<string, unknown>;
      setLastBenefit(result);
      invalidate();
      home.reload();
      family.reload();
      notify(`Льгота «${ALLOWANCE_KIND[benefitKind]}»: статус ${String(result.status)}, списано ${money(Number(result.amountKop ?? 0))}.`);
    } catch (caught) {
      setActionError(caught instanceof ApiError ? caught : new ApiError(0, 'INTERNAL', String(caught)));
    } finally {
      setPending(false);
    }
  };

  if (home.loading) return <LoadingBlock label="Читаем состояние подписки…" />;

  return (
    <>
      <PageTitle title="Подписка" aside={subscription ? <StatusPill tone={subscription.status === 'active' ? 'success' : 'neutral'}>{SUBSCRIPTION_STATUS[subscription.status] ?? subscription.status}</StatusPill> : undefined}>
        Управление продлением, льготами и историей. Все переходы выполняет сервер — кнопки лишь отправляют намерение.
      </PageTitle>

      <ErrorBlock error={home.error} onRetry={home.reload} title="Подписка недоступна" />

      {!subscription ? (
        <>
          <EmptyBlock title="Подписки нет">Оплата ещё не выполнялась. Расчёт покажет, окупается ли подписка именно для вас.</EmptyBlock>
          <div className="inline-actions">
            <a className="button" href="#/calculator">
              Рассчитать выгоду
              <Icon name="arrow" size={18} />
            </a>
            <a className="button secondary" href="#/checkout">
              Перейти к оплате
            </a>
          </div>
        </>
      ) : (
        <>
          <div className="panel-grid">
            <section className="panel">
              <h2>Текущее состояние</h2>
              <div className="price-hero">
                <b>{money(home.data?.period?.feeKop ?? 0)}</b>
                <span>/ оплаченный месяц</span>
              </div>
              <div className="fact-list">
                <div className="fact-row">
                  <span>План</span>
                  <strong>{PLAN_LABELS[subscription.plan] ?? subscription.plan}</strong>
                </div>
                <div className="fact-row">
                  <span>Статус</span>
                  <strong>{SUBSCRIPTION_STATUS[subscription.status] ?? subscription.status}</strong>
                </div>
                <div className="fact-row">
                  <span>Оплачено до</span>
                  <strong>{home.data?.period ? dateLong(home.data.period.endAt) : '—'}</strong>
                </div>
                <div className="fact-row">
                  <span>Следующее продление</span>
                  <strong>{subscription.cancelAt ? `Отключено с ${dateLong(subscription.cancelAt)}` : dateLong(subscription.nextDueAt)}</strong>
                </div>
                <div className="fact-row">
                  <span>Запланированная пауза</span>
                  <strong>{subscription.pauseLength ? `${subscription.pauseLength} мес. с ординала ${subscription.pauseStartOrdinal}` : 'Нет'}</strong>
                </div>
                <div className="fact-row">
                  <span>Доступ к правам</span>
                  <strong>{home.data?.hasPaidAccess ? 'Открыт' : 'Закрыт'}</strong>
                </div>
              </div>
              <div className="inline-actions">
                <button className="button secondary" type="button" onClick={() => setDialog('pause')} disabled={pending}>
                  Пауза
                </button>
                <button className="button secondary" type="button" onClick={() => void runAction('resume')} disabled={pending || !subscription.pauseLength}>
                  Снять паузу
                </button>
                <button className="button secondary" type="button" onClick={() => setDialog('cancel')} disabled={pending}>
                  Отключить продление
                </button>
                <button className="button secondary" type="button" onClick={() => setDialog('withdraw')} disabled={pending}>
                  Расторгнуть с возвратом
                </button>
              </div>
              <ErrorBlock error={actionError} title="Действие отклонено сервером" />
              {pending ? (
                <span className="refreshing-bar">
                  <i />
                  отправляем на сервер
                </span>
              ) : null}
            </section>

            <section className="panel">
              <h2>Льготы периода</h2>
              {home.data?.allowances.length ? (
                home.data.allowances.map((allowance) => (
                  <div className="benefit-row" key={allowance.kind}>
                    <Icon name={allowance.kind === 'pickup' ? 'truck' : allowance.kind === 'packaging' ? 'box' : allowance.kind === 'storage' ? 'clock' : 'check'} />
                    <div>
                      <strong>{ALLOWANCE_KIND[allowance.kind] ?? allowance.kind}</strong>
                      <p>
                        остаток {allowance.remaining} · покрытие {money(allowance.costCeilingKop)}
                      </p>
                    </div>
                    <StatusPill tone={allowance.remaining > 0 ? 'success' : 'neutral'}>
                      {ALLOWANCE_STATUS[allowance.status] ?? allowance.status}
                    </StatusPill>
                  </div>
                ))
              ) : (
                <EmptyBlock title="Льгот нет">Права выдаются вместе с оплатой периода.</EmptyBlock>
              )}
              <button className="button" type="button" onClick={() => setDialog('benefit')} disabled={!home.data?.hasPaidAccess}>
                Использовать льготу
                <Icon name="arrow" size={18} />
              </button>
              {lastBenefit ? (
                <div className="fact-list">
                  <div className="fact-row">
                    <span>Последняя операция</span>
                    <strong>{String(lastBenefit.status)}</strong>
                  </div>
                  <div className="fact-row">
                    <span>Стоимость для клиента</span>
                    <strong>{money(Number(lastBenefit.amountKop ?? 0))}</strong>
                  </div>
                  {lastBenefit.storageEndsAt ? (
                    <div className="fact-row">
                      <span>Хранение продлено до</span>
                      <strong>{dateLong(String(lastBenefit.storageEndsAt))}</strong>
                    </div>
                  ) : null}
                </div>
              ) : null}
            </section>
          </div>

          <div className="panel-grid">
            <section className="panel">
              <h2>Журнал платежей</h2>
              {home.data?.payments.length ? (
                <div className="table-scroll">
                  <table className="data-table">
                    <thead>
                      <tr>
                        <th>Операция</th>
                        <th>Время</th>
                        <th className="num">Сумма</th>
                        <th>Основание</th>
                      </tr>
                    </thead>
                    <tbody>
                      {home.data.payments.map((payment) => (
                        <tr key={payment.id}>
                          <td>{payment.kind === 'charge' ? 'Начисление' : payment.kind === 'refund' ? 'Возврат' : payment.kind}</td>
                          <td>{dateTime(payment.simulatedAt)}</td>
                          <td className="num">{money(payment.amountKop)}</td>
                          <td>
                            <code>{payment.originalPaymentId ?? payment.id}</code>
                          </td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              ) : (
                <EmptyBlock title="Платежей нет" />
              )}
              <Note>Суммы — из журнала сервера. Возврат возможен только как отдельная операция со ссылкой на исходный платёж.</Note>
            </section>

            <section className="panel">
              <h2>История использования</h2>
              {home.data?.history.length ? (
                <div className="table-scroll">
                  <table className="data-table">
                    <thead>
                      <tr>
                        <th>Льгота</th>
                        <th>Посылка</th>
                        <th>Статус</th>
                        <th className="num">Стоимость</th>
                        <th>Когда</th>
                      </tr>
                    </thead>
                    <tbody>
                      {home.data.history.map((entry: BenefitEntry) => (
                        <tr key={entry.id}>
                          <td>{ALLOWANCE_KIND[entry.kind] ?? entry.kind}</td>
                          <td>{entry.parcelId ?? '—'}</td>
                          <td>{entry.status}</td>
                          <td className="num">{money(entry.costKop)}</td>
                          <td>{dateTime(entry.effectiveAt)}</td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              ) : (
                <EmptyBlock title="Использований ещё не было">Льгота станет доступной после оплаты периода.</EmptyBlock>
              )}
            </section>
          </div>
        </>
      )}

      {dialog === 'pause' && subscription ? (
        <Modal title="Пауза продления" close={() => setDialog(null)}>
          <p>Пауза не списывает деньги и не начисляет новые доли. Накопленные права сохраняются.</p>
          <label className="field">
            Длительность
            <select value={pauseLength} onChange={(event) => setPauseLength(Number(event.target.value))}>
              <option value={1}>1 месяц</option>
              <option value={2}>2 месяца</option>
            </select>
          </label>
          <ErrorBlock error={actionError} />
          <div className="modal-actions">
            <button className="button secondary" type="button" onClick={() => setDialog(null)}>
              Отмена
            </button>
            <button className="button" type="button" disabled={pending} onClick={() => void runAction('pause', { length: pauseLength })}>
              {pending ? 'Отправляем…' : 'Подтвердить паузу'}
            </button>
          </div>
        </Modal>
      ) : null}

      {dialog === 'cancel' && subscription ? (
        <Modal title="Отключить продление?" close={() => setDialog(null)}>
          <p>Оплаченный период остаётся доступным до конца. Новых списаний не будет.</p>
          <p className="muted">Операция не создаёт автоматический возврат денег — для этого есть отдельное расторжение.</p>
          <ErrorBlock error={actionError} />
          <div className="modal-actions">
            <button className="button secondary" type="button" onClick={() => setDialog(null)}>
              Оставить как есть
            </button>
            <button className="button" type="button" disabled={pending} onClick={() => void runAction('cancel')}>
              {pending ? 'Отправляем…' : 'Отключить продление'}
            </button>
          </div>
        </Modal>
      ) : null}

      {dialog === 'withdraw' && subscription ? (
        <Modal title="Расторгнуть с возвратом" close={() => setDialog(null)}>
          <p>Сервер оформит учебный возврат за текущий период, аннулирует невыполненные права и отменит будущие окна.</p>
          <p className="muted">Возврат симулирован: банковская операция не выполняется. Сумма возврата определяется сервером.</p>
          <ErrorBlock error={actionError} />
          <div className="modal-actions">
            <button className="button secondary" type="button" onClick={() => setDialog(null)}>
              Отмена
            </button>
            <button className="button" type="button" disabled={pending} onClick={() => void runAction('withdraw')}>
              {pending ? 'Отправляем…' : 'Подтвердить расторжение'}
            </button>
          </div>
        </Modal>
      ) : null}

      {dialog === 'benefit' ? (
        <Modal title="Использование льготы" close={() => setDialog(null)}>
          <label className="field">
            Льгота
            <select value={benefitKind} onChange={(event) => setBenefitKind(event.target.value as 'storage' | 'packaging')}>
              <option value="storage">Продление хранения</option>
              <option value="packaging">Упаковка</option>
            </select>
          </label>
          <label className="field">
            Посылка
            <select value={benefitParcel} onChange={(event) => setBenefitParcel(event.target.value)}>
              <option value="">Выберите отправление</option>
              {(family.data?.parcels ?? []).map((parcel) => (
                <option value={parcel.id} key={parcel.id}>
                  {parcel.id} · {family.data?.recipients.find((r) => r.id === parcel.recipientId)?.label ?? parcel.recipientId}
                </option>
              ))}
            </select>
          </label>
          <label className="field">
            Действие
            <select value={benefitMode} onChange={(event) => setBenefitMode(event.target.value as 'activate' | 'redeem')}>
              <option value="redeem">Применить льготу</option>
              <option value="activate">Зарезервировать право</option>
            </select>
          </label>
          <p className="muted">
            Право проверяет сервер: отделение, срок хранения, остаток льготы и лимит покрытия. Если условие не выполнено, вы увидите причину отказа.
          </p>
          <ErrorBlock error={actionError} />
          <div className="modal-actions">
            <button className="button secondary" type="button" onClick={() => setDialog(null)}>
              Закрыть
            </button>
            <button className="button" type="button" disabled={pending || !benefitParcel} onClick={() => void runBenefit()}>
              {pending ? 'Отправляем…' : 'Отправить на сервер'}
            </button>
          </div>
        </Modal>
      ) : null}

      {!home.data?.hasPaidAccess && subscription ? (
        <UnavailableBlock
          title="Платные права сейчас закрыты"
          reason="Оплаченный период не активен. Сервер не разрешает использование льгот вне оплаченного периода."
          request="POST /api/sub/{subscriptionId} — продление или восстановление"
        />
      ) : null}

      <PaymentLedger />
    </>
  );
}
