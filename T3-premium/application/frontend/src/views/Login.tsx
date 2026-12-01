import { useState } from 'react';
import { useSession } from '../hooks';
import { ErrorBlock, Icon, Note, PageTitle } from '../ui';
import { ApiError } from '../api.js';
import { errorTitle } from '../format';

const PROFILES: Array<{ key: string; title: string; detail: string; workspace: string }> = [
  { key: 'home-demo', title: 'Домохозяйство · Анна', detail: 'Домашний кабинет: подписка, льготы, семья, история', workspace: 'Личное' },
  { key: 'ledger-owner', title: 'Компания «Северный шкаф» · владелец', detail: 'Корпоративный кабинет: площади, заборы, счета, команда', workspace: 'Бизнес' },
  { key: 'seller-dispatch', title: 'Диспетчер площадки · Север', detail: 'Ограниченный доступ: только своя площадка, без финансов', workspace: 'Бизнес' },
  { key: 'seller-finance', title: 'Финансы компании', detail: 'Счета и экспорт, без операций по площадкам', workspace: 'Бизнес' },
  { key: 'seller-admin', title: 'Фирма-проспект · владелец', detail: 'Покупка корпоративной подписки с нуля', workspace: 'Бизнес' },
  { key: 'post-admin', title: 'Администратор продукта', detail: 'Экономика, воронка, прайс-лист, часы', workspace: 'Управление' },
  { key: 'home-guest', title: 'Домохозяйство · приглашённый', detail: 'Принятие семейного приглашения и участие в C2C-сделке', workspace: 'Личное' }
];

export function Login({ next }: { next: string }) {
  const { login } = useSession();
  const [pending, setPending] = useState<string | null>(null);
  const [error, setError] = useState<ApiError | null>(null);

  const submit = (fixtureKey: string) => {
    setPending(fixtureKey);
    setError(null);
    login(fixtureKey)
      .then((session) => {
        const workspace = session.role === 'post_admin' ? 'admin' : session.firmId ? 'business' : 'home';
        const targetWorkspace = next.startsWith('business') ? 'business' : next === 'admin' ? 'admin' : 'home';
        // Deep links may only be honoured inside the workspace the server just
        // granted; otherwise the profile would land on a page it cannot see.
        const target = next && next !== 'login' && targetWorkspace === workspace ? next : workspace;
        location.hash = `#/${target}`;
      })
      .catch((caught) => setError(caught instanceof ApiError ? caught : new ApiError(0, 'INTERNAL', String(caught))))
      .finally(() => setPending(null));
  };

  return (
    <>
      <PageTitle title="Вход в демонстрационный профиль" aside={<span className="date-label">Фиксация входа — на сервере</span>}>
        Профили созданы как детерминированные сиды. Пароля нет: вход фиксируется в базе, сессия живёт в HttpOnly-cookie и сохраняется после обновления
        страницы.
      </PageTitle>
      <ErrorBlock error={error} title={error ? errorTitle(error) : undefined} onRetry={undefined} />
      <div className="panel-grid">
        {PROFILES.map((profile) => (
          <article className="panel" key={profile.key}>
            <span className="status neutral">{profile.workspace}</span>
            <h2>{profile.title}</h2>
            <p className="muted">{profile.detail}</p>
            <p className="muted">
              Ключ профиля: <code>{profile.key}</code>
            </p>
            <button className="button" type="button" disabled={pending === profile.key} onClick={() => submit(profile.key)}>
              {pending === profile.key ? 'Проверяем на сервере…' : 'Войти'}
              <Icon name="arrow" size={18} />
            </button>
          </article>
        ))}
      </div>
      <Note>
        Смена профиля выполняется только повторным входом. Роль, права и области видимости определяет сервер; клиент не может повысить их через интерфейс.
      </Note>
    </>
  );
}
