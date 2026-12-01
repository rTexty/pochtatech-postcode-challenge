import { FamilyActions } from './FamilyActions';
import { useState } from 'react';
import { useResource } from '../hooks';
import { api } from '../client';
import { EmptyBlock, ErrorBlock, Icon, LoadingBlock, PageTitle, StatusPill } from '../ui';
import { dateLong, dateTime } from '../format';
import type { FamilyView, Parcel, Recipient } from '../types';

export function Family() {
  const family = useResource<FamilyView>(() => api.get('/api/family'), []);
  const [selected, setSelected] = useState<string | null>(null);
  const parcel = useResource<Parcel>(() => api.get(`/api/family/parcels/${encodeURIComponent(selected as string)}`), [selected], {
    enabled: Boolean(selected)
  });
  const [recipientId, setRecipientId] = useState<string | null>(null);
  const recipient = useResource<Recipient>(() => api.get(`/api/family/recipients/${encodeURIComponent(recipientId as string)}`), [recipientId], {
    enabled: Boolean(recipientId)
  });

  if (family.loading) return <LoadingBlock label="Читаем семью и отправления…" />;

  return (
    <>
      <PageTitle title="Семья" aside={<span className="date-label">Область видимости — ваш домохозяйство</span>}>
        Получатели и отправления возвращаются только по вашему домохозяйству. Сервер проверяет принадлежность объекта, а не интерфейс.
      </PageTitle>

      <ErrorBlock error={family.error} onRetry={family.reload} title="Семейный контур недоступен" />

      <div className="panel-grid">
        <section className="panel">
          <h2>Получатели</h2>
          {family.data?.recipients.length ? (
            family.data.recipients.map((item) => (
              <button className="activity-row" key={item.id} type="button" onClick={() => setRecipientId(item.id)}>
                <Icon name="family" />
                <div>
                  <strong>{item.label}</strong>
                  <span>
                    <code>{item.id}</code>
                  </span>
                </div>
                <Icon name="chevron" />
              </button>
            ))
          ) : (
            <EmptyBlock title="Получателей нет" />
          )}
          {recipientId ? (
            <>
              {recipient.loading ? <LoadingBlock label="Читаем получателя…" rows={2} /> : null}
              <ErrorBlock error={recipient.error} onRetry={recipient.reload} title="Получатель недоступен" />
              {recipient.data ? (
                <div className="fact-list">
                  <div className="fact-row">
                    <span>Получатель</span>
                    <strong>{recipient.data.label}</strong>
                  </div>
                  <div className="fact-row">
                    <span>Идентификатор</span>
                    <strong>
                      <code>{recipient.data.id}</code>
                    </strong>
                  </div>
                </div>
              ) : null}
            </>
          ) : null}
        </section>

        <section className="panel">
          <h2>Отправления</h2>
          {family.data?.parcels.length ? (
            family.data.parcels.map((item) => (
              <button className="activity-row" key={item.id} type="button" onClick={() => setSelected(item.id)}>
                <Icon name="box" />
                <div>
                  <strong>{family.data?.recipients.find((r) => r.id === item.recipientId)?.label ?? item.recipientId}</strong>
                  <span>
                    {item.status === 'arrived' ? 'Ожидает получения' : 'В пути'} · {item.branchId}
                  </span>
                </div>
                <StatusPill tone={item.status === 'arrived' ? 'success' : 'neutral'}>{item.status === 'arrived' ? 'К получению' : 'В пути'}</StatusPill>
                <Icon name="chevron" />
              </button>
            ))
          ) : (
            <EmptyBlock title="Отправлений нет">За отслеживание платить не нужно — это бесплатная часть сервиса.</EmptyBlock>
          )}
        </section>
      </div>

      {selected ? (
        <section className="panel">
          <div className="section-heading">
            <h2>Отправление {selected}</h2>
            <button className="text-button" type="button" onClick={() => setSelected(null)}>
              Скрыть
            </button>
          </div>
          {parcel.loading ? <LoadingBlock label="Читаем отправление…" rows={2} /> : null}
          <ErrorBlock
            error={parcel.error}
            onRetry={parcel.reload}
            title="Отправление недоступно"
            context="Если объект принадлежит другому домохозяйству, сервер отвечает отказом — клиент не показывает такие данные."
          />
          {parcel.data ? (
            <>
              <div className="fact-list">
                <div className="fact-row">
                  <span>Получатель</span>
                  <strong>{family.data?.recipients.find((r) => r.id === parcel.data?.recipientId)?.label ?? parcel.data.recipientId}</strong>
                </div>
                <div className="fact-row">
                  <span>Отделение</span>
                  <strong>{parcel.data.branchId}</strong>
                </div>
                <div className="fact-row">
                  <span>Хранение до</span>
                  <strong>{dateLong(parcel.data.storageEndsAt)}</strong>
                </div>
                <div className="fact-row">
                  <span>Статус</span>
                  <strong>{parcel.data.status}</strong>
                </div>
              </div>
              <h3>История</h3>
              <div className="history">
                {parcel.data.timeline.map((point, index) => (
                  <div key={`${point.at}-${index}`}>
                    <Icon name="check" size={16} />
                    <p>{point.label}</p>
                    <small>{dateTime(point.at)}</small>
                  </div>
                ))}
              </div>
            </>
          ) : null}
        </section>
      ) : null}

      <FamilyActions />
    </>
  );
}
