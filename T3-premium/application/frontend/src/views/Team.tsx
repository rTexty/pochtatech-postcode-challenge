import { idempotencyKey } from '../api.js';
import { useState } from 'react';
import { useResource, useSession } from '../hooks';
import { api } from '../client';
import { ApiError } from '../api.js';
import { EmptyBlock, ErrorBlock, Icon, LoadingBlock, Modal, Note, PageTitle, StatusPill } from '../ui';
import type { CompanyUser, CompanyView } from '../types';

const ROLE_LABEL: Record<string, string> = {
  firm_owner: 'Владелец',
  firm_operator: 'Оператор',
  firm_finance: 'Финансы'
};

export function Team() {
  const { session, invalidate, notify } = useSession();
  const company = useResource<CompanyView>(() => api.get('/api/company'), []);
  const [editing, setEditing] = useState<CompanyUser | null>(null);
  const [role, setRole] = useState<'firm_operator' | 'firm_finance'>('firm_operator');
  const [enabled, setEnabled] = useState(true);
  const [grants, setGrants] = useState<string[]>([]);
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<ApiError | null>(null);

  const isOwner = session?.role === 'firm_owner';

  const open = (user: CompanyUser) => {
    setEditing(user);
    setRole(user.role === 'firm_finance' ? 'firm_finance' : 'firm_operator');
    setEnabled(Boolean(user.enabled));
    setGrants(user.locationIds);
    setError(null);
  };

  const save = async () => {
    if (!editing) return;
    setPending(true);
    setError(null);
    try {
      const result = (await api.post(`/api/company/users/${encodeURIComponent(editing.id)}`, {
        role,
        enabled,
        locationIds: role === 'firm_finance' ? [] : grants
      }, { idem: idempotencyKey('seat') })) as { role: string; enabled: boolean; locationIds: string[] };
      invalidate();
      company.reload();
      notify(`Сид ${editing.id} обновлён: ${ROLE_LABEL[result.role] ?? result.role}, ${result.enabled ? 'доступен' : 'заблокирован'}.`);
      setEditing(null);
    } catch (caught) {
      setError(caught instanceof ApiError ? caught : new ApiError(0, 'INTERNAL', String(caught)));
    } finally {
      setPending(false);
    }
  };

  return (
    <>
      <PageTitle title="Команда" aside={<span className="date-label">Места и области выдачи доступов</span>}>
        Роли и grants меняет только владелец компании, и только на сервере. Отключённое место теряет доступ к кабинету при следующем запросе.
      </PageTitle>

      {company.loading ? <LoadingBlock label="Читаем сотрудников…" /> : null}
      <ErrorBlock error={company.error} onRetry={company.reload} title="Команда недоступна" context={company.error?.status === 403 ? 'Список мест доступен только владельцу.' : undefined} />

      <section className="panel">
        <h2>Места</h2>
        {company.data?.users.length ? (
          <div className="table-scroll">
            <table className="data-table">
              <thead>
                <tr>
                  <th>Сотрудник</th>
                  <th>Роль</th>
                  <th>Доступ</th>
                  <th>Площадки</th>
                  <th />
                </tr>
              </thead>
              <tbody>
                {company.data.users.map((user) => (
                  <tr key={user.id}>
                    <td>
                      {user.fixtureKey}
                      <br />
                      <small>
                        <code>{user.id}</code>
                      </small>
                    </td>
                    <td>{ROLE_LABEL[user.role] ?? user.role}</td>
                    <td>{user.enabled ? <StatusPill tone="success">Активно</StatusPill> : <StatusPill tone="neutral">Заблокировано</StatusPill>}</td>
                    <td>{user.locationIds.length ? user.locationIds.join(', ') : '—'}</td>
                    <td>
                      {isOwner && user.role !== 'firm_owner' ? (
                        <button className="text-button" type="button" onClick={() => open(user)}>
                          Изменить
                        </button>
                      ) : (
                        <span className="muted">—</span>
                      )}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        ) : company.data ? (
          <EmptyBlock title="Список мест недоступен">Сервер возвращает места только владельцу компании.</EmptyBlock>
        ) : null}
        <Note>Владелец не может изменить своё место: сервер блокирует это как неизменяемое.</Note>
      </section>

      {editing ? (
        <Modal title={`Место ${editing.fixtureKey}`} close={() => setEditing(null)}>
          <label className="field">
            Роль
            <select value={role} onChange={(event) => setRole(event.target.value as 'firm_operator' | 'firm_finance')}>
              <option value="firm_operator">Оператор площадки</option>
              <option value="firm_finance">Финансы</option>
            </select>
          </label>
          <label className="checkbox">
            <input type="checkbox" checked={enabled} onChange={(event) => setEnabled(event.target.checked)} />
            <span>Доступ к кабинету включён</span>
          </label>
          {role === 'firm_operator' ? (
            <>
              <h3>Площадки</h3>
              {(company.data?.locations ?? []).map((location) => (
                <label className="checkbox" key={location.id}>
                  <input
                    type="checkbox"
                    checked={grants.includes(location.id)}
                    onChange={(event) =>
                      setGrants((current) => (event.target.checked ? [...current, location.id] : current.filter((id) => id !== location.id)))
                    }
                  />
                  <span>
                    {location.label} · <code>{location.id}</code>
                  </span>
                </label>
              ))}
            </>
          ) : (
            <p className="muted">Финансовая роль не привязывается к площадкам: сервер требует пустой список.</p>
          )}
          <ErrorBlock error={error} title="Изменение отклонено сервером" />
          <div className="modal-actions">
            <button className="button secondary" type="button" onClick={() => setEditing(null)}>
              Отмена
            </button>
            <button className="button" type="button" disabled={pending} onClick={() => void save()}>
              {pending ? 'Сохраняем…' : 'Сохранить на сервере'}
            </button>
          </div>
        </Modal>
      ) : null}

      <section className="panel">
        <h2>Как проверяются права</h2>
        <ul className="boundary-list">
          <li>Каждый запрос проходит серверную проверку роли и области площадок</li>
          <li>Оператор видит только свои площадки и не видит суммы счетов</li>
          <li>Финансовая роль видит счета, но не операции по площадкам</li>
          <li>Отключённое место теряет доступ без изменения клиента</li>
        </ul>
        <p className="muted">
          <Icon name="lock" size={16} /> Интерфейс не скрывает данные вместо сервера: он лишь не показывает кнопки, которые сервер всё равно отклонит.
        </p>
      </section>
    </>
  );
}
