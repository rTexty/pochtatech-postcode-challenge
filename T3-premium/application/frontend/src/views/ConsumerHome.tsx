import { useResource } from '../hooks';
import { api } from '../client';
import { EmptyBlock, ErrorBlock, Icon, LoadingBlock, Note, PageTitle, StatusPill } from '../ui';
import { ALLOWANCE_KIND, ALLOWANCE_STATUS, PLAN_LABELS, SUBSCRIPTION_STATUS, dateLong, dateTime, money } from '../format';
import type { Catalog, FamilyView, HomeView } from '../types';

function ParcelRow({ parcel, recipient }: { parcel: { id: string; status: string; recipientId: string; storageEndsAt: number }; recipient?: string }) {
  const arrived = parcel.status === 'arrived';
  return (
    <a className="activity-row" href="#/family">
      <Icon name="box" />
      <div>
        <strong>{recipient ?? parcel.recipientId}</strong>
        <span>
          {arrived ? 'Ожидает получения' : parcel.status === 'in_transit' ? 'В пути' : parcel.status} · хранение до {dateLong(parcel.storageEndsAt)}
        </span>
      </div>
      <StatusPill tone={arrived ? 'success' : 'neutral'}>{arrived ? 'К получению' : 'В пути'}</StatusPill>
      <Icon name="chevron" />
    </a>
  );
}

export function ConsumerHome() {
  const home = useResource<HomeView>(() => api.get('/api/home'), []);
  const family = useResource<FamilyView>(() => api.get('/api/family'), []);
  const catalog = useResource<Catalog>(() => api.get('/api/catalog'), []);

  if (home.loading) return <LoadingBlock label="Читаем подписку и льготы на сервере…" />;

  return (
    <>
      <PageTitle
        title="Ваши почтовые дела"
        aside={
          <span className="date-label">
            {home.data?.period ? `Оплаченный период до ${dateLong(home.data.period.endAt)}` : 'Подписки пока нет'}
          </span>
        }
      >
        Домашний кабинет работает на реальных данных: подписка, льготы, платежи и семья приходят из базы.
      </PageTitle>

      <ErrorBlock error={home.error} onRetry={home.reload} title="Кабинет недоступен" context="Состояние не подставляется из шаблона." />

      <div className="consumer-home-grid">
        <div className="consumer-primary">
          <section className="panel">
            <div className="section-heading">
              <h2>Подписка</h2>
              {home.refreshing ? (
                <span className="refreshing-bar">
                  <i />
                  обновляем
                </span>
              ) : null}
            </div>
            {home.data?.subscription ? (
              <>
                <div className="price-hero">
                  <b>{home.data.period ? money(home.data.period.feeKop) : money(catalog.data?.plans.find((p) => p.id === 'home')?.monthlyFeeKop ?? 0)}</b>
                  <span>/ оплаченный месяц</span>
                </div>
                <div className="fact-list">
                  <div className="fact-row">
                    <span>План</span>
                    <strong>{PLAN_LABELS[home.data.subscription.plan] ?? home.data.subscription.plan}</strong>
                  </div>
                  <div className="fact-row">
                    <span>Статус на сервере</span>
                    <strong>{SUBSCRIPTION_STATUS[home.data.subscription.status] ?? home.data.subscription.status}</strong>
                  </div>
                  <div className="fact-row">
                    <span>Следующее продление</span>
                    <strong>{home.data.subscription.cancelAt ? 'Отключено' : dateLong(home.data.subscription.nextDueAt)}</strong>
                  </div>
                  <div className="fact-row">
                    <span>Доступ к платным правам</span>
                    <strong>{home.data.hasPaidAccess ? 'Открыт' : 'Закрыт'}</strong>
                  </div>
                  <div className="fact-row">
                    <span>Версия прайс-листа</span>
                    <strong>{home.data.subscription.version}</strong>
                  </div>
                </div>
                {home.data.reminder ? <Note>{home.data.reminder.text} · {dateLong(home.data.reminder.dueAt)}</Note> : null}
                <div className="inline-actions">
                  <a className="button" href="#/membership">
                    Управлять подпиской
                    <Icon name="arrow" size={18} />
                  </a>
                  <a className="button secondary" href="#/calculator">
                    Проверить выгоду
                  </a>
                </div>
              </>
            ) : null}
            {home.data && !home.data.subscription ? (
              <>
                <EmptyBlock title="Активной подписки нет">Отслеживание, подготовка открыток и расчёт выгоды доступны бесплатно.</EmptyBlock>
                <div className="inline-actions">
                  <a className="button" href="#/calculator">
                    Рассчитать и выбрать
                    <Icon name="arrow" size={18} />
                  </a>
                </div>
              </>
            ) : null}
          </section>

          <section className="panel">
            <div className="section-heading">
              <h2>Льготы оплаченного периода</h2>
              <span className="muted">{home.data?.allowances.length ?? 0} вида</span>
            </div>
            {home.data?.allowances.length ? (
              <div className="stack-12">
                {home.data.allowances.map((allowance) => (
                  <div className="benefit-row" key={allowance.kind}>
                    <Icon name={allowance.kind === 'pickup' ? 'truck' : allowance.kind === 'packaging' ? 'box' : allowance.kind === 'storage' ? 'clock' : 'check'} />
                    <div>
                      <strong>{ALLOWANCE_KIND[allowance.kind] ?? allowance.kind}</strong>
                      <p>
                        Остаток {allowance.remaining} · лимит покрытия {money(allowance.costCeilingKop)}
                      </p>
                    </div>
                    <StatusPill tone={allowance.remaining > 0 ? 'success' : 'neutral'}>
                      {ALLOWANCE_STATUS[allowance.status] ?? allowance.status}
                    </StatusPill>
                  </div>
                ))}
                <a className="text-link" href="#/membership">
                  Использовать льготу <Icon name="arrow" size={16} />
                </a>
              </div>
            ) : home.data ? (
              <EmptyBlock title="Льгот пока нет">
                Права появляются после оплаты периода. Сервер выдаёт их вместе с оплатой — клиент не создаёт их локально.
              </EmptyBlock>
            ) : null}
          </section>

          <section className="consumer-activity">
            <div className="section-heading">
              <h2>Посылки семьи</h2>
              <a href="#/family">Все отправления</a>
            </div>
            {family.loading ? <LoadingBlock label="Читаем отправления…" rows={2} /> : null}
            <ErrorBlock error={family.error} onRetry={family.reload} title="Отправления недоступны" />
            {family.data?.parcels.length ? (
              family.data.parcels.map((parcel) => (
                <ParcelRow
                  key={parcel.id}
                  parcel={parcel}
                  recipient={family.data?.recipients.find((recipient) => recipient.id === parcel.recipientId)?.label}
                />
              ))
            ) : family.data ? (
              <p className="empty-inline">Активных отправлений нет. За отслеживание платить не нужно.</p>
            ) : null}
          </section>
        </div>

        <aside className="consumer-secondary">
          <section className="panel">
            <h2>Платежи</h2>
            {home.data?.payments.length ? (
              <div className="fact-list">
                {home.data.payments.map((payment) => (
                  <div className="fact-row" key={payment.id}>
                    <span>
                      {payment.kind === 'charge' ? 'Начисление' : payment.kind}
                      <br />
                      <small>{dateTime(payment.simulatedAt)} · учебная операция</small>
                    </span>
                    <strong>{money(payment.amountKop)}</strong>
                  </div>
                ))}
              </div>
            ) : (
              <p className="muted">Платежей нет. Оплата появится только после ответа сервера.</p>
            )}
            <Note>
              Каждая запись — строка учебного журнала платежей из базы. Банковское списание не выполняется; интерфейс нигде не утверждает обратное.
            </Note>
          </section>

          {home.data?.pendingRemedies.length ? (
            <section className="panel">
              <h2>Сервисные удержания</h2>
              {home.data.pendingRemedies.map((remedy) => (
                <div className="fact-row" key={remedy.reservationId}>
                  <span>Резерв по гарантии</span>
                  <strong>{money(remedy.amountKop)}</strong>
                </div>
              ))}
            </section>
          ) : null}

          <p className="home-footnote">
            Доступ к личным данным близких — только по их согласию. Семейный контур в этой среде ограничен учебными получателями.
          </p>
        </aside>
      </div>
    </>
  );
}
