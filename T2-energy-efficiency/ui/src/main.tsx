import React, { useEffect, useState } from 'react';
import { createRoot } from 'react-dom/client';
import { getSession, setSession, api, hasCapability } from './api';
import { AuditPage, BranchPage, BriefPage, CasePage, CasesPage, ConfigPage, FinancePage, LoginPage, NetworkPage, StartPage, TodayPage, WorkPage } from './pages';
import { BranchDirectory, ConsumptionPage, RadarPage, ScenarioPage } from './enterprise';
import { PosthornMark } from './ui';
import './styles.css';
import './enterprise.css';

const iconPaths = {
  home: <><path d="M4 11.2 12 4l8 7.2"/><path d="M6 10v9.4h12V10"/><path d="M10 19.4v-5h4v5"/></>,
  clock: <><circle cx="12" cy="12" r="9"/><path d="M12 7v5l3 2"/></>,
  building: <><path d="M3 21h18"/><path d="M5 21V5a2 2 0 0 1 2-2h10a2 2 0 0 1 2 2v16"/><path d="M9 7h2M13 7h2M9 11h2M13 11h2M9 15h2M13 15h2"/></>,
  alert: <><path d="M10.3 3.9 1.8 18a2 2 0 0 0 1.7 3h17a2 2 0 0 0 1.7-3L13.7 3.9a2 2 0 0 0-3.4 0z"/><path d="M12 9v4"/><path d="M12 17h.01"/></>,
  receipt: <><path d="M4 2v20l2-1 2 1 2-1 2 1 2-1 2 1 2-1 2 1V2l-2 1-2-1-2 1-2-1-2 1-2-1-2 1z"/><path d="M8 8h8M8 12h8M8 16h5"/></>,
  check: <><rect x="3" y="3" width="18" height="18" rx="2"/><path d="m8 12 3 3 6-6"/></>,
  sliders: <><path d="M4 21v-7M4 10V3M12 21v-9M12 8V3M20 21v-5M20 12V3M1 14h6M9 8h6M17 16h6"/></>,
  shield: <><path d="M12 22s8-4 8-10V5l-8-3-8 3v7c0 6 8 10 8 10z"/></>,
  reports: <><path d="M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z"/><path d="M14 2v6h6"/><path d="M9 13h6"/><path d="M9 17h6"/></>,
  plus: <><path d="M12 5v14M5 12h14"/></>,
} as const;
export function Icon({ name }: { name: keyof typeof iconPaths }) {
  return <svg className="icon" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">{iconPaths[name]}</svg>;
}

/* Почта России: фирменный синий #1A34E8, шрифт Golos — токены в стилях */

type NavItem = readonly [string, string, keyof typeof iconPaths];
const navSections: { label: string; items: NavItem[] }[] = [
  { label: '', items: [['/start', 'Старт', 'home']] },
  { label: 'Смена', items: [['/shift', 'Показания и работы', 'clock'], ['/work', 'ТОиР и активы', 'check']] },
  { label: 'Сеть', items: [['/network', 'Обзор сети', 'building'], ['/branches', 'ОПС', 'building'], ['/consumption', 'Потребление', 'sliders']] },
  { label: 'Деньги и решения', items: [['/cases', 'Разбор отклонений', 'alert'], ['/finance', 'Сверка счетов', 'receipt'], ['/radar', 'Радар эффектов', 'alert'], ['/scenario', 'What-if и ROI', 'sliders']] },
  { label: 'Служебное', items: [['/today', 'Отчёты', 'reports'], ['/config', 'Настройки', 'sliders'], ['/audit', 'Аудит', 'shield']] },
];
const navigation = navSections.flatMap((section) => section.items) as NavItem[];

function visibleNavigation(session: any) {
  const finance = ['finance.propose', 'finance.approve', 'finance.post', 'accounts.read'].some((capability) => hasCapability(capability));
  const cases = ['case.manage', 'triage.read', 'triage.queue.read'].some((capability) => hasCapability(capability));
  return navigation.filter(([href]) => {
    if (href === '/start') return true;
    if (href === '/today') return true;
    if (href === '/shift') return hasCapability('reading.submit') || session.role === 'employee';
    if (href === '/radar' || href === '/scenario') return hasCapability('planning.read');
    if (href === '/branches' || href === '/consumption') return hasCapability('branch.read');
    if (href === '/network') return hasCapability('network.read');
    if (href === '/cases') return cases;
    if (href === '/finance') return finance;
    if (href === '/work') return hasCapability('work.review') || hasCapability('work.create') || hasCapability('work.verify') || hasCapability('reading.submit') || session.role === 'operations';
    if (href === '/config') return hasCapability('config.write');
    if (href === '/audit') return hasCapability('audit.read') || hasCapability('grant.manage') || finance;
    return true;
  });
}

function hashPath() {
  const value = location.hash.replace(/^#/, '') || '/start';
  return value.startsWith('/') ? value : `/${value}`;
}

function navigate(path: string) { location.hash = path; }

function useHash() {
  const [path, setPath] = useState(hashPath());
  useEffect(() => {
    const update = () => setPath(hashPath());
    addEventListener('hashchange', update);
    return () => removeEventListener('hashchange', update);
  }, []);
  return path;
}

function App() {
  const [logoutError, setLogoutError] = useState('');
  const [starting, setStarting] = useState(!getSession());
  const [sessionTick, setSessionTick] = useState(0);
  const path = useHash();
  const session = getSession();
  useEffect(() => {
    const expired = () => setSessionTick(x => x + 1);
    addEventListener('balance-session-expired', expired);
    if (!getSession()) {
      api('/session').then((data: any) => { setSession(data); setSessionTick(x => x + 1); })
        .catch(() => undefined).finally(() => setStarting(false));
    }
    return () => removeEventListener('balance-session-expired', expired);
  }, []);
  if (starting && !session) return <main className="loading" role="status">Проверяем сессию…</main>;
  if (!session) return <LoginPage onLogin={() => {
    setLogoutError(''); setSessionTick(x => x + 1);
    navigate('/start');
  }} />;
  const region = session.region || session.capabilities?.find((grant) => grant.scope?.region)?.scope?.region || 'north';
  const page = (() => {
    const parts = path.split('/').filter(Boolean);
    if (parts[0] === 'start') return <StartPage session={session} />;
    if (parts[0] === 'network') return <NetworkPage session={session} />;
    if (parts[0] === 'radar') return <RadarPage region={region} />;
    if (parts[0] === 'scenario') return <ScenarioPage region={region} />;
    if (parts[0] === 'consumption') return <ConsumptionPage id={parts[1] ? decodeURIComponent(parts[1]) : undefined} />;
    if (parts[0] === 'branches' && !parts[1]) return <BranchDirectory />;
    if (parts[0] === 'cases' && parts[1]) return <CasePage id={decodeURIComponent(parts[1])} />;
    if (parts[0] === 'cases') return <CasesPage />;
    if (parts[0] === 'branches' && parts[1]) return <BranchPage id={decodeURIComponent(parts[1])} />;
    if (parts[0] === 'finance') return <FinancePage />;
    if (parts[0] === 'shift') return <TodayPage />;
    if (parts[0] === 'work') return <WorkPage id={parts[1] ? decodeURIComponent(parts[1]) : undefined} />;
    if (parts[0] === 'config') return <ConfigPage />;
    if (parts[0] === 'audit') return <AuditPage />;
    return <StartPage session={session} />;
  })();
  const visible = visibleNavigation(session);
  return <div className="app-shell enterprise-shell">
    <header className="topbar">
      <a className="product-brand" href="#/start"><PosthornMark size={22} /><span className="brand-name">Баланс</span><small>Почта России</small></a>
      <div className="topbar-right"><span className="region-name">{region === 'south' ? 'Южный регион' : region === 'north' ? 'Архангельская сеть' : region}</span>
        <span className="user-dot" title={session.name || session.login}>{String(session.name || session.login).slice(0, 1)}</span>
        <span className="user-name">{session.name || session.login}</span>
        <button onClick={async () => { try {
          await api('/session', { method: 'DELETE' }); setSession(null); setSessionTick(x => x + 1);
        } catch { setLogoutError('Не удалось завершить сессию. Повторите выход.'); } }}>Выйти</button></div>
    </header>
    <aside className="side-rail">
      <nav aria-label="Разделы">{navSections.map((section, index) => {
        const items = section.items.filter(([href]) => visible.some(([visibleHref]) => visibleHref === href));
        if (!items.length) return null;
        return <React.Fragment key={section.label || `section-${index}`}>
          {section.label && <div className="rail-label" aria-hidden="true">{section.label}</div>}
          {items.map(([href, label, icon]) => <a key={href} href={`#${href}`} aria-current={path.startsWith(href) ? 'page' : undefined} className={path.startsWith(href) ? 'nav-item active' : 'nav-item'}><Icon name={icon} /><span>{label}</span></a>)}
        </React.Fragment>;
      })}</nav>
      <div className="rail-foot">{session.name || session.login}</div>
    </aside>
    <div className="workspace">
      <main className="content" key={path}>{logoutError && <p role="alert">{logoutError}</p>}{page}</main>
    </div>
  </div>;
}

(window as any).__balanceModuleStarted = true;
document.getElementById('app')?.setAttribute('hidden', '');
window.dispatchEvent(new Event('balance-app-booted'));
createRoot(document.getElementById('root')!).render(<React.StrictMode><App /></React.StrictMode>);
