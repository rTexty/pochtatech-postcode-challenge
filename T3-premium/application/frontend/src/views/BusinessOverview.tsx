import { idempotencyKey } from '../api.js';
import { useState } from 'react';
import { useResource, useSession } from '../hooks';
import { api } from '../client';
import { ApiError } from '../api.js';
import { EmptyBlock, ErrorBlock, Icon, LoadingBlock, Modal, Note, PageTitle, StatusPill } from '../ui';
import { RESERVATION_STATUS, RETURN_STATUS, SUBSCRIPTION_STATUS, dateLong, dateTime, money } from '../format';
import type { CompanyView } from '../types';

export function BusinessOverview() {
  const { session, invalidate, notify } = useSession();
  const company = useResource<CompanyView>(() => api.get('/api/company'), []);
  const [limitLocation, setLimitLocation] = useState<string | null>(null);
  const [limit, setLimit] = useState(30);
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<ApiError | null>(null);

  const isOwner = session?.role === 'firm_owner';
  const isOperator = session?.role === 'firm_operator';

  const saveLimit = async () => {
    if (!limitLocation) return;
    setPending(true);
    setError(null);
    try {
      const result = (await api.post(`/api/company/locations/${encodeURIComponent(limitLocation)}`, { collectionLimit: limit }, {
        idem: idempotencyKey('limit')
      })) as { collectionLimit: number; used: number; remaining: number };
      invalidate();
      company.reload();
      notify(`Лимит площадки ${limitLocation} обновлён: ${result.collectionLimit} (использовано ${result.used}).`);
      setLimitLocation(null);
    } catch (caught) {
      setError(caught instanceof ApiError ? caught : new ApiError(0, 'INTERNAL', String(caught)));
    } finally {
      setPending(false);
    }
  };

  if (company.loading) return <LoadingBlock label="Читаем данные компании…" />;

  const data = company.data;
  const bookedWindows = data?.windows.filter((window) => window.status === 'booked') ?? [];

  return (
    <>
      <PageTitle
        title={data ? data.firm.displayKey : 'Кабинет компании'}
        aside={<span className="date-label">{data?.period ? `Период до ${dateLong(data.period.endAt)}` : 'Без оплаченного периода'}</span>}
      >
        Корпоративный контур: площадки, окна забора, возвраты и счета. Область видимости задаёт сервер по роли.
      </PageTitle>

      <ErrorBlock
        error={company.error}
        onRetry={company.reload}
        title="Кабинет компании недоступен"
        context={company.error?.status === 403 ? 'Роль этого профиля не имеет доступа к корпоративному кабинету.' : undefined}
      />

      {data ? (
        <>
          <div className="panel-grid">
            <section className="panel">
              <h2>Подписка</h2>
              {data.subscription ? (
                <>
                  <div className="inline-actions">
                    <StatusPill tone={data.subscription.status === 'active' ? 'success' : 'neutral'}>
                      {SUBSCRIPTION_STATUS[data.subscription.status] ?? data.subscription.status}
                    </StatusPill>
                    <span className="muted">версия {data.subscription.version}</span>
                  </div>
                  <div className="fact-list">
                    <div className="fact-row">
                      <span>Оплаченный период</span>
                      <strong>{data.period ? money(data.period.feeKop) : '—'}</strong>
                    </div>
                    <div className="fact-row">
                      <span>Границы периода</span>
                      <strong>
                        {data.period ? `${dateLong(data.period.startAt)} — ${dateLong(data.period.endAt)}` : '—'}
                      </strong>
                    </div>
                    <div className="fact-row">
                      <span>Оплаченные площадки</span>
                      <strong>{data.locationIdsPurchased.length}</strong>
                    </div>
                    <div className="fact-row">
                      <span>Продление</span>
                      <strong>{data.subscription.cancelAt ? 'Отключено' : dateLong(data.subscription.nextDueAt)}</strong>
                    </div>
                  </div>
                </>
              ) : (
                <>
                  <EmptyBlock title="Подписки Business нет">Оплата не выполнялась. Корпоративный расчёт покажет выгоду и ограничения.</EmptyBlock>
                  <a className="button" href="#/calculator">
                    Рассчитать Business
                    <Icon name="arrow" size={18} />
                  </a>
                </>
              )}
            </section>

            <section className="panel">
              <h2>Площадки</h2>
              {data.locations.map((location) => (
                <div className="benefit-row" key={location.id}>
                  <Icon name="pin" />
                  <div>
                    <strong>{location.label}</strong>
                    <p>
                      <code>{location.id}</code> · отделение {location.branchId} · лимит заборов {location.collectionLimit}
                      {data.locationIdsPurchased.includes(location.id) ? ' · входит в подписку' : ' · не оплачена'}
                    </p>
                  </div>
                  {isOwner ? (
                    <button
                      className="text-button"
                      type="button"
                      onClick={() => {
                        setLimitLocation(location.id);
                        setLimit(location.collectionLimit);
                        setError(null);
                      }}
                    >
                      Лимит
                    </button>
                  ) : (
                    <span className="cost-label">только чтение</span>
                  )}
                </div>
              ))}
              {isOwner ? (
                <Note>Лимит заборов меняет владелец компании. Сервер пересчитывает использованные заборы текущего периода.</Note>
              ) : (
                <Note>Роль «{session?.role}» видит площадки без изменения лимитов. Ограничение задано на сервере.</Note>
              )}
            </section>
          </div>

          <section className="panel">
            <div className="section-heading">
              <h2>Окна забора</h2>
              <a href="#/business/collections">Забронировать</a>
            </div>
            {data.windows.length ? (
              <div className="table-scroll">
                <table className="data-table">
                  <thead>
                    <tr>
                      <th>Окно</th>
                      <th>Площадка</th>
                      <th>Дата</th>
                      <th className="num">Отправлений</th>
                      <th className="num">Сумма</th>
                      <th>Статус</th>
                    </tr>
                  </thead>
                  <tbody>
                    {data.windows.slice(-12).reverse().map((window) => (
                      <tr key={window.id}>
                        <td>
                          <code>{window.id}</code>
                        </td>
                        <td>{window.locationId}</td>
                        <td>{dateTime(window.startAt)}</td>
                        <td className="num">{window.items}</td>
                        <td className="num">{window.amountKop === undefined ? '—' : money(window.amountKop)}</td>
                        <td>{RESERVATION_STATUS[window.status] ?? window.status}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            ) : (
              <EmptyBlock title="Окон пока нет">Заборы появляются после бронирования или при оплате подписки.</EmptyBlock>
            )}
            <p className="muted">
              Забронировано и не обслужено: {bookedWindows.length} · показаны последние 12 записей из {data.windows.length}.
            </p>
          </section>

          <div className="panel-grid">
            <section className="panel">
              <h2>Возвраты</h2>
              {data.returns.length ? (
                <div className="fact-list">
                  {data.returns.slice(0, 6).map((item) => (
                    <div className="fact-row" key={item.id}>
                      <span>
                        {item.sourceRef}
                        <br />
                        <small>{item.locationId}</small>
                      </span>
                      <strong>{RETURN_STATUS[item.status] ?? item.status}</strong>
                    </div>
                  ))}
                </div>
              ) : (
                <EmptyBlock title="Возвратов нет" />
              )}
              <a className="text-link" href="#/business/returns">
                Открыть возвраты <Icon name="arrow" size={16} />
              </a>
            </section>

            <section className="panel">
              <h2>Счета</h2>
              {data.invoices.length ? (
                <div className="fact-list">
                  {data.invoices.map((invoice) => (
                    <div className="fact-row" key={invoice.id}>
                      <span>
                        <code>{invoice.id}</code>
                        <br />
                        <small>
                          {invoice.status} · не сверено {invoice.unresolvedCount} (≈ {money(invoice.unresolvedEstimateKop)})
                        </small>
                      </span>
                      <strong>{money(invoice.totalKop)}</strong>
                    </div>
                  ))}
                </div>
              ) : (
                <EmptyBlock title={isOperator ? 'Счета недоступны роли' : 'Счетов нет'} />
              )}
              <a className="text-link" href="#/business/finance">
                Финансы и экспорт <Icon name="arrow" size={16} />
              </a>
            </section>
          </div>

          <section className="panel">
            <h2>Операции компании</h2>
            <div className="inline-actions">
              <a className="text-link" href="#/business/returns">Оценка и маршрут возврата</a>
              <a className="text-link" href="#/business/collections">Забор и гибкие окна</a>
            </div>
          </section>
        </>
      ) : null}

      {limitLocation ? (
        <Modal title={`Лимит заборов · ${limitLocation}`} close={() => setLimitLocation(null)}>
          <label className="field">
            Заборов в период
            <input type="number" min={0} max={1000} value={limit} onChange={(event) => setLimit(Number(event.target.value))} />
          </label>
          <ErrorBlock error={error} />
          <div className="modal-actions">
            <button className="button secondary" type="button" onClick={() => setLimitLocation(null)}>
              Отмена
            </button>
            <button className="button" type="button" disabled={pending} onClick={() => void saveLimit()}>
              {pending ? 'Сохраняем…' : 'Сохранить на сервере'}
            </button>
          </div>
        </Modal>
      ) : null}
    </>
  );
}
