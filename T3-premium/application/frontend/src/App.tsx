import { useEffect, type ReactNode } from 'react';
import { SessionProvider, useHashRoute, useSession } from './hooks';
import { Brand, Icon, LoadingBlock, ErrorBlock, Note, PageTitle, type IconName } from './ui';
import { Landing } from './views/Landing';
import { Login } from './views/Login';
import { ConsumerHome } from './views/ConsumerHome';
import { Calculator } from './views/Calculator';
import { Checkout } from './views/Checkout';
import { Membership } from './views/Membership';
import { Postcards } from './views/Postcards';
import { C2c } from './views/C2c';
import { Family } from './views/Family';
import { BusinessOverview } from './views/BusinessOverview';
import { Collections } from './views/Collections';
import { Returns } from './views/Returns';
import { Finance } from './views/Finance';
import { Team } from './views/Team';
import { Admin } from './views/Admin';
import { Boundaries } from './views/Boundaries';

type NavItem = [route: string, label: string, icon: IconName];

const CONSUMER_NAV: NavItem[] = [
  ['home', 'Главная', 'home'],
  ['calculator', 'Подбор тарифа', 'chart'],
  ['membership', 'Подписка', 'member'],
  ['family', 'Семья', 'family'],
  ['postcards', 'Открытки', 'member'],
  ['c2c', 'Сделки C2C', 'check'],
  ['boundaries', 'Границы', 'check']
];

const CORPORATE_NAV: NavItem[] = [
  ['business', 'Обзор', 'home'],
  ['business/collections', 'Заборы', 'truck'],
  ['business/returns', 'Возвраты', 'return'],
  ['business/finance', 'Счета', 'finance'],
  ['business/team', 'Команда', 'family'],
  ['boundaries', 'Границы', 'check']
];

const ADMIN_NAV: NavItem[] = [
  ['admin', 'Экономика', 'chart'],
  ['boundaries', 'Границы', 'check']
];

const AUTH_ROUTES = new Set([
  'home',
  'calculator',
  'checkout',
  'membership',
  'family',
  'postcards',
  'c2c',
  'business',
  'business/collections',
  'business/returns',
  'business/finance',
  'business/team',
  'admin'
]);

function Console({ route }: { route: string }) {
  const { workspace } = useSession();
  const nav = workspace === 'corporate' ? CORPORATE_NAV : workspace === 'admin' ? ADMIN_NAV : CONSUMER_NAV;
  switch (route) {
    case 'home':
      return <ConsumerHome />;
    case 'calculator':
      return <Calculator />;
    case 'checkout':
      return <Checkout />;
    case 'membership':
      return <Membership />;
    case 'postcards':
      return <Postcards />;
    case 'c2c':
      return <C2c />;
    case 'family':
      return <Family />;
    case 'business':
      return <BusinessOverview />;
    case 'business/collections':
      return <Collections />;
    case 'business/returns':
      return <Returns />;
    case 'business/finance':
      return <Finance />;
    case 'business/team':
      return <Team />;
    case 'admin':
      return <Admin />;
    case 'boundaries':
      return <Boundaries />;
    default:
      return (
        <div className="panel panel-narrow">
          <h2>Такой страницы нет</h2>
          <p>Маршрут <code>{route}</code> не существует в портале. Вернитесь к своим делам.</p>
          <a className="button" href={`#/${nav[0][0]}`}>
            На главную
            <Icon name="arrow" size={18} />
          </a>
        </div>
      );
  }
}

function Shell({ route, children }: { route: string; children: ReactNode }) {
  const { session, workspace, logout, notice, dismiss, status } = useSession();
  const nav = workspace === 'corporate' ? CORPORATE_NAV : workspace === 'admin' ? ADMIN_NAV : CONSUMER_NAV;
  const roleLabel =
    workspace === 'corporate'
      ? { firm_owner: 'Владелец компании', firm_operator: 'Оператор площадки', firm_finance: 'Финансы' }[session?.role ?? ''] ?? session?.role ?? ''
      : workspace === 'admin'
        ? 'Администратор продукта'
        : workspace === 'consumer'
          ? 'Домохозяйство'
          : 'Гость';

  useEffect(() => {
    const heading = document.querySelector('h1');
    document.title = `${heading?.textContent?.slice(0, 60) || 'Почта Премиум'} · Портал`;
    heading?.focus?.({ preventScroll: true });
  }, [route, status]);

  return (
    <>
      <div className="demo-bar">
        <span>Учебная среда · цены и права рассчитывает сервер · платежи симулированы</span>
        <div>
          <a href="#/boundaries">Границы готовности</a>
          {session?.actorId ? (
            <span className="session-chip">
              <b>{session.fixtureKey ?? session.role}</b>
              <button
                type="button"
                className="text-button"
                onClick={() => {
                  void logout().then(() => {
                    location.hash = '#/';
                  });
                }}
              >
                Выйти
              </button>
            </span>
          ) : (
            <a href="#/login">Войти в демо-профиль</a>
          )}
        </div>
      </div>
      <header className="app-header">
        <Brand />
        <div className="workspace-switch">
          <a aria-current={workspace === 'consumer' ? 'page' : undefined} href="#/home">
            Личное
          </a>
          <a aria-current={workspace === 'corporate' ? 'page' : undefined} href="#/business">
            Бизнес
          </a>
          <a aria-current={workspace === 'admin' ? 'page' : undefined} href="#/admin">
            Управление
          </a>
        </div>
        <div className="profile-avatar" aria-label={roleLabel}>
          {roleLabel.slice(0, 1)}
        </div>
      </header>
      <div className="app-layout">
        <aside className="app-sidebar">
          <div className="workspace-context">
            <strong>{workspace === 'corporate' ? 'Рабочее пространство' : workspace === 'admin' ? 'Управление продуктом' : 'Личный кабинет'}</strong>
            <span>{roleLabel}</span>
          </div>
          <nav aria-label="Разделы портала">
            {nav.map(([to, label, icon]) => (
              <a href={`#/${to}`} key={to} aria-current={route === to ? 'page' : undefined}>
                <Icon name={icon} />
                <span>{label}</span>
              </a>
            ))}
          </nav>
          <div className="sidebar-bottom">
            <a href="#/boundaries">Учебные данные и ограничения</a>
            <a href="/ecosystem/index.html">Перезагрузить портал</a>
          </div>
        </aside>
        <main className="workspace-main" tabIndex={-1}>
          {children}
          <footer className="workspace-footer">
            <span>Почта России · Премиум · учебный интеграционный портал</span>
            <a href="#/boundaries">
              Границы готовности <Icon name="arrow" size={14} />
            </a>
          </footer>
        </main>
      </div>
      {notice ? (
        <div className={`toast${notice.kind === 'error' ? ' error' : ''}`} role={notice.kind === 'error' ? 'alert' : 'status'}>
          <Icon name={notice.kind === 'error' ? 'info' : 'check'} />
          <p>{notice.message}</p>
          <button className="icon-button" type="button" aria-label="Скрыть уведомление" onClick={dismiss}>
            <Icon name="close" size={18} />
          </button>
        </div>
      ) : null}
    </>
  );
}

function Gate({ route, children }: { route: string; children: ReactNode }) {
  const { status, session, error, reload, workspace } = useSession();
  if (status === 'loading') return <LoadingBlock label="Проверяем сессию на сервере…" rows={2} />;
  if (status === 'error') {
    return (
      <>
        <PageTitle title="Сессия недоступна">Сервер не ответил на запрос сессии. Вход не выполнен.</PageTitle>
        <ErrorBlock error={error as never} onRetry={() => void reload()} context="Портал не подменяет состояние сессии локальными данными." />
      </>
    );
  }
  if (!session?.actorId) {
    return (
      <>
        <PageTitle title="Нужен вход">Эта страница показывает данные вашего профиля. Войдите в демонстрационный профиль.</PageTitle>
        <Login next={route} />
      </>
    );
  }
  // «Оплата» живёт в обоих пространствах: расчёт и покупка зависят от роли, а не от раздела.
  const expected = route === 'admin' ? 'admin' : route.startsWith('business') ? 'corporate' : route === 'checkout' ? workspace : 'consumer';
  if (workspace !== expected) {
    return (
      <>
        <PageTitle title="Доступ закрыт">Сервер не подтверждает право этого профиля на раздел.</PageTitle>
        <div className="state-block error-box" role="alert">
          <Icon name="info" size={20} />
          <div>
            <strong>Недостаточно прав для раздела</strong>
            <p>
              Профиль <code>{session.fixtureKey ?? session.role}</code> работает в пространстве{' '}
              <b>{workspace === 'consumer' ? 'Личное' : workspace === 'corporate' ? 'Бизнес' : 'Управление'}</b>.
            </p>
            <p className="muted">Смена профиля выполняется только входом. Клиент не повышает роль самостоятельно.</p>
            <a className="button secondary" href={workspace === 'admin' ? '#/admin' : workspace === 'corporate' ? '#/business' : '#/home'}>
              Перейти в своё пространство
              <Icon name="arrow" size={18} />
            </a>
          </div>
        </div>
        <Note>Любая попытка открыть чужой раздел остаётся без данных: клиент не отображает ответы, которые сервер отклонил.</Note>
      </>
    );
  }
  return <>{children}</>;
}

function Root() {
  const { route } = useHashRoute();
  if (route === '' || route === 'start') return <Landing />;
  if (route === 'login') {
    return (
      <div className="mode-consumer">
        <div className="demo-bar">
          <span>Учебная среда · платёжные операции симулированы</span>
          <div>
            <a href="#/">На главную</a>
          </div>
        </div>
        <main className="workspace-main" tabIndex={-1}>
          <Login next="" />
        </main>
      </div>
    );
  }
  return (
    <div className={`eco-root ${route.startsWith('business') ? 'mode-operations corporate' : route === 'admin' ? 'mode-operations' : 'mode-consumer'}`} data-route={route}>
      <a
        className="skip-link"
        href="#main"
        onClick={(event) => {
          event.preventDefault();
          document.getElementById('main')?.focus();
        }}
      >
        Перейти к содержимому
      </a>
      <Shell route={route}>
        <div id="main">
          {AUTH_ROUTES.has(route) ? (
            <Gate route={route}>
              <Console route={route} />
            </Gate>
          ) : (
            <Console route={route} />
          )}
        </div>
      </Shell>
    </div>
  );
}

export default function App() {
  return (
    <SessionProvider>
      <Root />
    </SessionProvider>
  );
}
