import { useState } from 'react';
import { CorporateReturns } from './CorporateReturns';
import { JourneyForm } from '../JourneyForm';
import { useResource, useSession } from '../hooks';
import { api } from '../client';
import { EmptyBlock, ErrorBlock, Icon, LoadingBlock, Note, PageTitle, StatusPill } from '../ui';
import { RETURN_STATUS, dateTime } from '../format';
import type { CompanyView } from '../types';

export function Returns() {
  const { notify, session } = useSession();
  const company = useResource<CompanyView>(() => api.get('/api/company'), []);
  const [locationId, setLocationId] = useState('');
  const [sourceRef, setSourceRef] = useState('fixture-return-001');
  const [status, setStatus] = useState<'received' | 'reconciled'>('received');
  const [receipt, setReceipt] = useState<Record<string, unknown> | null>(null);

  const locations = company.data?.locations ?? [];
  const effectiveLocation = locationId || locations[0]?.id || '';

  return (
    <>
      <PageTitle title="Возвраты" aside={<span className="date-label">Площадки в области видимости роли</span>}>
        Приём возврата идемпотентен по источнику: повторный запрос с тем же источником не создаёт дубль.
      </PageTitle>

      <ErrorBlock error={company.error} onRetry={company.reload} title="Возвраты недоступны" />

      {company.loading ? <LoadingBlock label="Читаем очередь возвратов…" /> : null}

      <div className="panel-grid">
        <section className="panel">
          <h2>Очередь</h2>
          {company.data?.returns.length ? (
            <div className="table-scroll">
              <table className="data-table">
                <thead>
                  <tr>
                    <th>Источник</th>
                    <th>Площадка</th>
                    <th>Статус</th>
                    <th>Обновлён</th>
                  </tr>
                </thead>
                <tbody>
                  {company.data.returns.map((item) => (
                    <tr key={item.id}>
                      <td>
                        {item.sourceRef}
                        <br />
                        <small>
                          <code>{item.id}</code>
                        </small>
                      </td>
                      <td>{item.locationId}</td>
                      <td>{RETURN_STATUS[item.status] ?? item.status}</td>
                      <td>{dateTime(item.updatedAt)}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          ) : company.data ? (
            <EmptyBlock title="Возвратов нет">Очередь пуста — это честный ответ сервера, а не заглушка.</EmptyBlock>
          ) : null}
        </section>

        <section className="panel">
          <h2>Приём возврата</h2>
          <JourneyForm<Record<string, unknown>> path="/api/returns" label="Подтвердить"
            fields={() => ({ locationId: effectiveLocation, sourceRef: sourceRef.trim(), status })}
            onDone={(result) => {
              setReceipt(result);
              notify(`Возврат ${sourceRef}: ${RETURN_STATUS[String(result.status)] ?? result.status}.`);
            }}>
          <label className="field">
            Площадка
            <select required value={effectiveLocation} onChange={(event) => setLocationId(event.target.value)}>
              {locations.map((location) => (
                <option value={location.id} key={location.id}>
                  {location.label} · {location.id}
                </option>
              ))}
            </select>
          </label>
          <label className="field" >
            Источник (source-ref)
            <input required type="text" value={sourceRef} onChange={(event) => setSourceRef(event.target.value)} placeholder="fixture-return-001" />
            <small className="muted">Учебные источники имеют вид fixture-return-…; сервер проверяет существование источника.</small>
          </label>
          <label className="field">
            Действие
            <select aria-label="Действие" value={status} onChange={(event) => setStatus(event.target.value as 'received' | 'reconciled')}>
              <option value="received">Принять возврат</option>
              <option value="reconciled">Отметить сверку</option>
            </select>
          </label>
          </JourneyForm>
          {receipt ? (
            <div className="fact-list">
              <div className="fact-row">
                <span>Запись</span>
                <strong>
                  <code>{String(receipt.id)}</code>
                </strong>
              </div>
              <div className="fact-row">
                <span>Статус</span>
                <strong>
                  <StatusPill tone="success">{RETURN_STATUS[String(receipt.status)] ?? String(receipt.status)}</StatusPill>
                </strong>
              </div>
              <div className="fact-row">
                <span>Создан впервые</span>
                <strong>{receipt.created ? 'да' : 'нет · идемпотентный повтор'}</strong>
              </div>
            </div>
          ) : null}
          <Note>
            Роль <code>{session?.role}</code> получает отказ, если площадка вне выданного grant. Это проверяет сервер, а не список в интерфейсе.
          </Note>
        </section>
      </div>

      <CorporateReturns locations={locations} />
    </>
  );
}
