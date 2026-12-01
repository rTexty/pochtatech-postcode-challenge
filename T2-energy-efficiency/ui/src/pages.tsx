import React, { useEffect, useMemo, useRef, useState } from 'react';
import { api, branchTypeName, dateTime, day, errorText, evidenceSourceName, getSession, hasCapability, moneyK, mutate, operation, payerName, quantity, regionName, resourceName, setSession, stateName, unitName, useQueryString } from './api';
import { AssetsRegister, WorkOrderForm } from './work-orders';
import { AdjustmentProposal, InvoiceRegistry } from './reconciliation';
import { Badge, DecisionFact, Decomposition, Empty, ErrorBox, EvidenceRefs, Field, Loading, PageTitle, PosthornMark, Section, StatusText, useApi } from './ui';

const nav = (path: string) => { location.hash = path; };
const eligibilityName = (value?: string | null) => ({
  propose_physical: 'физическое устранение с проверкой эффекта',
  landlord_referral: 'передать арендодателю',
  decline: 'отклонить претензию',
  adjust: 'корректировка счёта',
} as Record<string, string>)[value || ''] || value;
const splitIds = (value: string) => value.split(/[\s,]+/).map((x) => x.trim()).filter(Boolean);
const roleLabel = (role: string) => ({
  regional: 'Региональный руководитель', manager: 'Региональный операционный менеджер', employee: 'Сотрудник отделения',
  operations: 'Эксплуатация и измерения', finance: 'Финансовый контур', administrator: 'Администратор', security: 'Аудит и доступ', hr: 'Кадры'
} as Record<string, string>)[role] || role;

const roleOrder: Record<string, number> = { employee: 1, manager: 2, operations: 3, regional: 4, finance: 5, administrator: 6, hr: 7, security: 8 };
const roleShort: Record<string, string> = {
  regional: 'Региональный руководитель', manager: 'Региональный операционный менеджер', employee: 'Сотрудник отделения',
  operations: 'Эксплуатация и измерения', finance: 'Финансовый контур', administrator: 'Администратор', security: 'Аудит и доступ', hr: 'Кадры',
};

export function LoginPage({ onLogin }: { onLogin: () => void }) {
  const { data: demoContext } = useApi<any>('/demo-context');
  const demoUsers = Object.values((demoContext?.users || []).reduce((acc: Record<string, any>, user: any) => ({ ...acc, [user.role]: acc[user.role] || user }), {}))
    .sort((a: any, b: any) => (roleOrder[a.role] ?? 9) - (roleOrder[b.role] ?? 9) || String(a.login).localeCompare(String(b.login))) as any[];
  const primaryRoles = ['employee', 'manager', 'operations'];
  const [login, setLogin] = useState('');
  const [password, setPassword] = useState('');
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  useEffect(() => {
    if (!login && demoUsers.length) setLogin(demoUsers.find((user: any) => user.role === 'employee')?.login || demoUsers[0].login);
    if (!password && demoContext?.passwordHint) setPassword(demoContext.passwordHint);
  }, [demoContext, demoUsers, login, password]);
  async function submit(event: React.FormEvent) {
    event.preventDefault(); setBusy(true); setError(null);
    try {
      const data = await api<any>('/session', { method: 'POST', body: { login, password } });
      setSession(data); onLogin();
    } catch (err) { setError(errorText(err)); } finally { setBusy(false); }
  }
  const selectedRole = demoUsers.find((user: any) => user.login === login)?.role;
  return <main className="login-screen">
    <section className="login-card">
      <aside className="login-side">
        <div className="login-brand"><PosthornMark size={34} /><div><b>Баланс</b><small>энергетический контур сети отделений</small></div></div>
        <h1>Рабочее место энергослужбы Почты России</h1>
        <p>Показания, работы, счета и решения — с проверяемыми доказательствами. Выберите свою роль: первый экран подстроится под ваши задачи.</p>
        <ul className="login-points">
          <li>Сотрудник — показания и работы своего отделения</li>
          <li>Руководитель — регион, расхождения и эффекты</li>
          <li>Проверяющий — приёмка работ и результатов</li>
        </ul>
        <span className="login-foot">Демонстрационный контур · данные учебные</span>
      </aside>
      <div className="login-main">
        <h2>Кто вы сегодня?</h2>
        <div className="role-grid">
          {demoUsers.filter((user: any) => primaryRoles.includes(user.role)).map((user: any) => <button key={user.login} type="button" onClick={() => setLogin(user.login)} className={login === user.login ? 'role-card selected' : 'role-card'}>
            <b>{roleShort[user.role] || roleLabel(user.role)}</b><span>{user.name}</span><small>{user.login}</small>
          </button>)}
        </div>
        {demoUsers.some((user: any) => !primaryRoles.includes(user.role)) && <>
          <div className="login-divider"><span>Другие роли</span></div>
          <div className="role-row">
            {demoUsers.filter((user: any) => !primaryRoles.includes(user.role)).map((user: any) => <button key={user.login} type="button" onClick={() => setLogin(user.login)} className={login === user.login ? 'role-chip selected' : 'role-chip'}>
              <b>{roleShort[user.role] || roleLabel(user.role)}</b><span>{user.login}</span>
            </button>)}
          </div>
        </>}
        <form onSubmit={submit} className="login-form">
          <Field label="Учётная запись"><input value={login} onChange={(e) => setLogin(e.target.value)} autoComplete="username" spellCheck={false} /></Field>
          <Field label="Пароль" hint={demoContext?.passwordHint ? `демо-пароль: ${demoContext.passwordHint}` : undefined}><input type="password" value={password} onChange={(e) => setPassword(e.target.value)} autoComplete="current-password" /></Field>
          <button className="button primary wide" disabled={busy || !login.trim() || !password.trim()}>{busy ? 'Проверяю доступ…' : 'Войти в рабочее место'}</button>
        </form>
        <ErrorBox error={error} />
        {selectedRole && <p className="login-note">Роль «{roleLabel(selectedRole)}» — вход как <code>{login}</code></p>}
      </div>
    </section>
  </main>;
}

export function StartPage({ session }: { session: any }) {
  const { data, error, loading } = useApi<any>('/brief');
  if (loading) return <Loading />;
  const briefPath = (path?: string) => nav(path === '/today' ? '/shift' : path || '/start');
  const facts = (data?.facts || []) as { label: string; value: any; tone?: 'ok' | 'warn' | 'bad' | 'info' }[];
  const actions = (data?.actions || []) as any[];
  const quickLinks = [
    hasCapability('reading.submit') && ['/shift', 'Показания и работы'],
    hasCapability('work.review') || hasCapability('work.create') || hasCapability('work.verify') || session.role === 'operations' ? ['/work', 'ТОиР и активы'] : null,
    hasCapability('network.read') && ['/network', 'Обзор сети'],
    hasCapability('branch.read') && ['/branches', 'ОПС'],
    ['case.manage', 'triage.read', 'triage.queue.read'].some((capability) => hasCapability(capability)) && ['/cases', 'Разбор отклонений'],
    ['finance.propose', 'finance.approve', 'finance.post', 'accounts.read'].some((capability) => hasCapability(capability)) && ['/finance', 'Сверка счетов'],
    hasCapability('planning.read') && ['/radar', 'Радар эффектов'],
    ['/today', 'Отчёты'],
  ].filter(Boolean) as [string, string][];
  return <>
    <PageTitle eyebrow="Старт" title={data?.title || 'С чего начать'} actions={<span className="requisite">{dateTime(data?.generatedAt)}</span>}>
      {data?.narrative?.[0] || 'Соберите день из того, что требует решения. Остальные разделы — в одном переходе слева.'}
    </PageTitle>
    <ErrorBox error={error} />
    {!!facts.length && <div className="enterprise-kpis start-facts">{facts.map((fact, index) => <DecisionFact key={index} label={fact.label} value={fact.value ?? '—'} tone={fact.tone} />)}</div>}
    {!!actions.length && <div className="start-actions">
      {actions.map((action, index) => <article className={index === 0 ? 'start-action lead' : 'start-action'} key={`${action.kind}-${action.id}-${index}`}>
        <header>
          <span className={`severity-dot s-${action.severity || 'low'}`} aria-hidden="true" />
          <h3>{action.title}</h3>
          {action.amountK != null && <b className="num action-amount">{moneyK(action.amountK)}</b>}
          {action.count != null && <span className="action-count">{action.count}</span>}
        </header>
        <p className="action-why">{action.why}</p>
        <p className="action-next"><span>Дальше</span>{action.next}</p>
        <div className="action-foot">
          <button className={index === 0 ? 'button primary' : 'button'} onClick={() => briefPath(action.cta?.path)}>{action.cta?.label || 'Открыть'}</button>
          {action.state && <StatusText state={action.state} />}
        </div>
      </article>)}
    </div>}
    {data?.guidance && <p className="start-guidance"><span>Как идёт работа:</span>{data.guidance.map((step: any) => step.label).join(' → ')}</p>}
    <section className="start-links">
      <h4>Быстрые переходы</h4>
      <div>{quickLinks.map(([href, label]) => <button key={href} className="quick-link" onClick={() => nav(href)}>{label}</button>)}</div>
    </section>
  </>;
}

function useAction(onConflict?: () => void) {
  const [error, setError] = useState<string | null>(null);
  const [message, setMessage] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  async function run(fn: () => Promise<any>, ok = 'Действие записано') {
    setBusy(true); setError(null); setMessage(null);
    try { const receipt = await fn(); setMessage(`${ok} · ${receipt?.entityId || 'операция принята'}${receipt?.version ? ` · версия ${receipt.version}` : ''}`); return receipt; }
    catch (err: any) { if (err.status === 409) onConflict?.(); setError(errorText(err)); return null; }
    finally { setBusy(false); }
  }
  return { error, message, busy, run, setError };
}

async function encodeEvidenceFile(file: File) {
  if (file.size > 4 * 1024 * 1024) throw new Error('Выберите файл до 4 МиБ.');
  const bytes = new Uint8Array(await file.arrayBuffer());
  let binary = '';
  for (let start = 0; start < bytes.length; start += 8192) binary += String.fromCharCode(...bytes.subarray(start, start + 8192));
  return btoa(binary);
}

type BuilderMessage = { role: 'user' | 'assistant'; text: string; choices?: any[]; note?: string };
const starterPrompts = [
  'Сравни начисления по объектам за ноябрь с октябрём по воде',
  'Найди пропуски данных по объектам',
  'Покажи финансовые расхождения по объектам и активным делам',
];
function reportCell(row: any, column: any) {
  const value = row[column.key];
  if (value === null || value === undefined || value === '') return 'н/д';
  if (column.numeric) return Number(value).toLocaleString('ru-RU', { maximumFractionDigits: 2 });
  return String(value);
}
function reportCsv(report: any) {
  const escape = (value: any) => `"${String(value ?? '').replaceAll('"', '""')}"`;
  return [report.columns.map((c: any) => escape(c.label)).join(';'), ...report.rows.map((row: any) => report.columns.map((c: any) => escape(row[c.key])).join(';'))].join('\n');
}

export function BriefPage() {
  const [prompt, setPrompt] = useState('');
  const [messages, setMessages] = useState<BuilderMessage[]>([]);
  const [report, setReport] = useState<any>(null);
  const [reportState, setReportState] = useState<any>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [sort, setSort] = useState<{ key: string; dir: 1 | -1 } | null>(null);
  const [savedList, setSavedList] = useState<any[]>([]);
  const [saveFlash, setSaveFlash] = useState(false);
  const chatAreaRef = useRef<HTMLTextAreaElement | null>(null);
  const [titleDraft, setTitleDraft] = useState('');
  const cancelRef = useRef(0);

  useEffect(() => { api<any>('/reports-saved').then((data) => setSavedList(Array.isArray(data) ? data : [])).catch(() => undefined); }, []);
  useEffect(() => { if (messages.length) chatAreaRef.current?.focus(); }, [messages.length === 1]);

  async function ask(raw?: string, stateOverride?: any, echoText?: string) {
    const question = (raw ?? prompt).trim();
    if (!question || busy) return;
    const generation = ++cancelRef.current;
    setBusy(true); setError(null); setPrompt('');
    const echo = echoText ?? question;
    setMessages((items) => [...items, { role: 'user', text: echo }, { role: 'assistant', text: '', thinking: true } as any]);
    try {
      const result = await api<any>('/report-query', { method: 'POST', body: { prompt: question, reportState: stateOverride ?? reportState } });
      if (cancelRef.current !== generation) return;
      setMessages((items) => {
        const base = items.slice(0, -1);
        if (result.status === 'clarification') return [...base, { role: 'assistant', text: result.question, note: result.explanation, choices: result.choices }];
        return [...base, { role: 'assistant', text: result.answer || result.explanation, facts: result.factsLine, note: result.generatedNote } as any];
      });
      if (result.status === 'report') { setReport(result); setReportState(result.reportState); setTitleDraft(result.title); setSort(null); }
    } catch (err) {
      if (cancelRef.current !== generation) return;
      setMessages((items) => items.slice(0, -1));
      setError(errorText(err)); setPrompt(question);
    } finally { if (cancelRef.current === generation) setBusy(false); }
  }
  function cancelGeneration() {
    ++cancelRef.current; setBusy(false);
    setMessages((items) => {
      const last = items[items.length - 1] as any;
      if (!last?.thinking) return items;
      const before = items.slice(0, -1);
      const question = (before[before.length - 1] as any)?.role === 'user' ? (before[before.length - 1] as any).text : '';
      if (question) setPrompt((current) => current || question);
      return [...before, { role: 'assistant', text: 'Формирование отчёта отменено. Вопрос возвращён в поле ввода — его можно изменить и отправить снова.' }];
    });
  }
  function reset() { cancelGeneration(); setMessages([]); setReport(null); setReportState(null); setError(null); setPrompt(''); setSort(null); }
  function chooseResource(choice: any) {
    const human = choice.label.includes('|') ? choice.label.split('|')[1].trim() : choice.label;
    ask(`Используй ресурс: ${choice.id === 'water' ? 'вода' : choice.id === 'electricity' ? 'электричество' : 'тепло'}`, { ...(reportState || {}), kind: 'coverage', resource: choice.id }, human);
  }
  async function saveReport() {
    if (!report) return;
    try {
      const result = await api<any>('/reports-saved', { method: 'POST', body: { title: titleDraft || report.title, reportState, prompt: 'сохранённый отчёт' } });
      const list = await api<any>('/reports-saved').catch(() => null);
      if (Array.isArray(list)) setSavedList(list);
      setSaveFlash(true); setTimeout(() => setSaveFlash(false), 1800);
      return result;
    } catch (err) { setError(errorText(err)); }
  }
  function restoreReport(entry: any) {
    reset();
    ask(entry.prompt === 'сохранённый отчёт' ? 'Сравни начисления по объектам за ноябрь с октябрём по воде' : entry.prompt, entry.reportState);
  }
  function exportCsv() {
    if (!report) return;
    const blob = new Blob([reportCsv({ ...report, rows: sortedRows })], { type: 'text/csv;charset=utf-8' });
    const link = document.createElement('a'); link.href = URL.createObjectURL(blob); link.download = `${titleDraft || report.title}.csv`; link.click(); URL.revokeObjectURL(link.href);
  }
  function toggleSort(column: any) {
    setSort((current) => current && current.key === column.key ? (current.dir === 1 ? { key: column.key, dir: -1 } : null) : { key: column.key, dir: 1 });
  }
  const numericColumns = (report?.columns || []).filter((column: any) => column.numeric);
  const chartRows = (report?.rows || []).slice(0, 10);
  const chartColumn = numericColumns.find((column: any) => chartRows.some((row: any) => Number.isFinite(Number(row[column.key]))));
  const sortedRows = useMemo(() => {
    if (!report?.rows) return [];
    if (!sort) return report.rows;
    const column = report.columns.find((c: any) => c.key === sort.key);
    return [...report.rows].sort((a, b) => {
      const av = a[sort.key]; const bv = b[sort.key];
      if (av === null || av === undefined) return 1;
      if (bv === null || bv === undefined) return -1;
      const cmp = column?.numeric ? Number(av) - Number(bv) : String(av).localeCompare(String(bv), 'ru');
      return cmp * sort.dir;
    });
  }, [report, sort]);

  const chatPanel = <aside className="builder-chat">
    <header>Отчёты Баланса<span className="chat-meta">детерминированный контур</span></header>
    <div className="chat-log" aria-live="polite">
      {!messages.length && <div className="assistant-message"><span>Опишите отчёт обычными словами. Если ресурс или период меняют результат, система спросит, а не угадает. Ответ можно уточнять: добавить разницу, график, ограничить строки.</span></div>}
      {messages.map((message, index) => <div key={index} className={message.role === 'user' ? 'user-message' : 'assistant-message'}>
        {(message as any).thinking
          ? <span className="thinking-dots"><i /><i /><i />Баланс анализирует данные и права доступа</span>
          : <><span>{message.text}</span>{(message as any).facts && <b className="facts-line">{(message as any).facts}</b>}{message.note && <small>{message.note}</small>}</>}
        {message.choices && <div className="choice-list">{message.choices.map((choice) => <button key={choice.id} onClick={() => chooseResource(choice)}>{choice.label}</button>)}</div>}
      </div>)}
    </div>
    {savedList.length > 0 && <div className="saved-block"><span className="saved-head">Сохранённые отчёты</span>{savedList.map((entry) => <button key={entry.title} className="saved-chip" onClick={() => restoreReport(entry)} title={`сохранён ${day(entry.savedAt)}`}>{entry.title}</button>)}</div>}
    <form className="chat-input" onSubmit={(event) => { event.preventDefault(); ask(); }}>
      <div className="input-shell">
        <textarea ref={chatAreaRef} value={prompt} onChange={(event) => setPrompt(event.target.value)} placeholder={report ? 'Уточните этот отчёт: добавьте разницу, график или первые 10 строк' : 'Опишите нужный отчёт'} aria-label="Вопрос к конструктору отчётов" onKeyDown={(event) => { if (event.key === 'Enter' && !event.shiftKey) { event.preventDefault(); ask(); } if (event.key === 'Escape' && busy) cancelGeneration(); }} />
        <div className="input-foot"><span className="input-caption">Отчёты Баланса · повторяемый расчёт</span>
          {busy ? <button type="button" className="button ghost" onClick={cancelGeneration}>Отменить</button> : <button className="button primary" disabled={!prompt.trim()}>Отправить</button>}
        </div>
      </div>
    </form>
    <ErrorBox error={error} />
  </aside>;

  if (!report && !messages.length) {
    return <div className="watts-page builder-page"><main className="builder-welcome">
      <section className="welcome-panel">
        <h1>Отчёт по реестру — обычными словами</h1>
        <p>Опишите, какой отчёт нужен. Баланс задаст уточняющий вопрос, если от ответа зависит результат, затем построит повторяемую таблицу из разрешённых данных реестра — её можно уточнить, пересчитать и выгрузить.</p>
        <form onSubmit={(event) => { event.preventDefault(); ask(); }} className="ask-box">
          <div className="input-shell">
            <textarea value={prompt} onChange={(event) => setPrompt(event.target.value)} placeholder="Например: сравни начисления по объектам за ноябрь с октябрём по воде" aria-label="Вопрос к конструктору отчётов" autoFocus onKeyDown={(event) => { if (event.key === 'Enter' && !event.shiftKey) { event.preventDefault(); ask(); } }} />
            <div className="input-foot"><span className="input-caption">Отчёты Баланса · повторяемый расчёт</span><button className="button primary" disabled={busy || !prompt.trim()}>Отправить</button></div>
          </div>
        </form>
        <div className="starter-row">{starterPrompts.map((item) => <button key={item} onClick={() => ask(item)}>{item}</button>)}</div>
      </section>
    </main></div>;
  }

  return <div className="watts-page builder-page"><main className="builder-workspace">
    {chatPanel}
    <section className="report-surface">
      <header className="builder-toolbar">
        <div className="toolbar-left"><button className="toolbar-solid" onClick={reset}>Новый отчёт</button></div>
        {report && <div className="toolbar-right"><button onClick={saveReport} className={saveFlash ? 'saved-flash' : ''}>{saveFlash ? 'Сохранено' : 'Сохранить'}</button><button onClick={() => ask('Пересчитай тот же отчёт', reportState)}>Пересчитать</button><button onClick={exportCsv}>Выгрузить CSV</button></div>}
      </header>
      {!report ? <div className="report-empty">{busy ? <><span className="spinner" /><b>Формирую структуру отчёта…</b><p>Таблица появится после уточнения вопроса</p></> : <><b>Ожидаю уточнение в чате</b><p>Таблица появится после того, как вопрос станет однозначным</p></>}</div> : <>
        <div className="report-title-row">
          <input className="report-title-input" value={titleDraft} onChange={(event) => setTitleDraft(event.target.value)} aria-label="Название отчёта" />
          <span className="requisite">срез {day(report.generatedAt)} · реестр network_facts · {report.rows.length} из {report.totalRows} строк</span>
        </div>
        {report.chart && chartColumn && <ReportChart rows={chartRows} column={chartColumn} cell={reportCell} />}
        <div className="report-table-wrap"><table className="report-table"><thead><tr>{report.columns.map((column: any) => <th key={column.key} className={column.numeric ? 'numeric' : ''} aria-sort={sort?.key === column.key ? (sort!.dir === 1 ? 'ascending' : 'descending') : undefined}><button className="th-sort" onClick={() => toggleSort(column)} aria-label={`Сортировать: ${column.label}`}>{column.label}<span className="sort-mark">{sort?.key === column.key ? (sort!.dir === 1 ? '↑' : '↓') : ''}</span></button></th>)}</tr></thead><tbody>{sortedRows.map((row: any, index: number) => <tr key={`${row.object}-${index}`}>{report.columns.map((column: any) => <td key={column.key} className={column.numeric ? 'numeric' : ''}>{reportCell(row, column)}</td>)}</tr>)}</tbody></table></div>
        <div className="report-meta"><span>{report.explanation}</span><span className="row-count">{report.rows.length} строк{report.totalRows > report.rows.length ? ` из ${report.totalRows}` : ''}</span></div>
      </>}
    </section>
  </main></div>;
}

function ReportChart({ rows, column, cell }: { rows: any[]; column: any; cell: (row: any, column: any) => string }) {
  const width = 720; const height = 190; const padX = 8; const padTop = 12; const padBottom = 26;
  const values = rows.map((row) => Number(row[column.key] || 0));
  const max = Math.max(...values, 0);
  const min = Math.min(...values, 0);
  const span = max - min || 1;
  const plotH = height - padTop - padBottom;
  const zeroY = padTop + (max / span) * plotH;
  const band = (width - padX * 2) / rows.length;
  const barW = Math.min(44, band * 0.55);
  const grid = [0.25, 0.5, 0.75, 1].map((f) => padTop + f * plotH);
  return <div className="report-chart">
    <div className="chart-head"><b>{column.label}</b><span>столбчатая диаграмма · первые {rows.length} строк</span></div>
    <svg className="chart-svg" viewBox={`0 0 ${width} ${height}`} role="img" aria-label={`Диаграмма: ${column.label}`}>
      {grid.map((y) => <line key={y} x1={padX} x2={width - padX} y1={y} y2={y} className="chart-grid" />)}
      <line x1={padX} x2={width - padX} y1={zeroY} y2={zeroY} className="chart-zero" />
      {rows.map((row, index) => {
        const value = values[index];
        const x = padX + band * index + (band - barW) / 2;
        const h = Math.abs(value) / span * plotH;
        const y = value >= 0 ? zeroY - h : zeroY;
        return <g key={row.object}>
          <rect x={x} y={y} width={barW} height={Math.max(1.5, h)} className={value < 0 ? 'chart-bar-negative' : 'chart-bar'} rx="1.5"><title>{`${row.object}: ${cell(row, column)}`}</title></rect>
          <text x={x + barW / 2} y={height - 8} className="chart-label" textAnchor="middle">{String(row.object).replace('ОПС ', '').slice(0, 14)}</text>
        </g>;
      })}
    </svg>
  </div>;
}

export function TodayPage() {
  const { data, error, loading, reload } = useApi<any>('/today');
  const action = useAction(reload);
  const session = getSession();
  const [observedAt, setObservedAt] = useState('');
  const [values, setValues] = useState<Record<string, string>>({});
  const [previews, setPreviews] = useState<Record<string, any>>({});
  const [workFiles, setWorkFiles] = useState<Record<string, File | null>>({});
  const [receipt, setReceipt] = useState<any>(null);
  if (loading) return <Loading />;
  const activeWorks = data?.reminders?.length ?? 0;
  return <>
    <PageTitle eyebrow="Смена" title="Что нужно сделать сегодня" actions={<span className="requisite">{dateTime(data?.now)}</span>}>
      Показания и работы показаны вместе, потому что именно они создают или закрывают доказательную базу для расчётов.
    </PageTitle>
    <ErrorBox error={error || action.error} />{action.message && !receipt && <div className="notice notice-ok">{action.message}</div>}
    {receipt && <div className="shift-result" role="status">
      <div className="shift-result-head"><b>Показание записано</b><span>{resourceName(receipt.meter.resource)} · {receipt.meter.facilityId} · {receipt.meter.register}</span></div>
      <div className="shift-result-figures">
        {receipt.result?.delta != null && <span>Δ {quantity(receipt.result.delta, receipt.meter.unit)}</span>}
        {receipt.result?.projectedCostK != null && <span>к расчёту ≈ {moneyK(receipt.result.projectedCostK)}</span>}
      </div>
      <div className="shift-result-next">
        <span>Дальше</span>
        {receipt.remaining > 0
          ? <button className="link-button" onClick={() => { document.getElementById('shift-readings')?.scrollIntoView({ behavior: 'smooth', block: 'center' }); const inputs = Array.from(document.querySelectorAll<HTMLInputElement>('#shift-readings input[inputmode="decimal"]')); (inputs.find((input) => !input.value) || inputs[0])?.focus(); }}>следующее показание · осталось {receipt.remaining}</button>
          : <span className="muted">все показания переданы</span>}
        <button className="link-button" onClick={() => document.getElementById('shift-works')?.scrollIntoView({ behavior: 'smooth', block: 'start' })}>работы смены{activeWorks ? ` · ${activeWorks}` : ''}</button>
      </div>
    </div>}
    {!!data?.dueReadings?.length && <div className="filter-strip"><Field label="Время показания (UTC)">
      <input type="datetime-local" step="1" value={observedAt || data.now.slice(0,19)} onChange={e => {
        setObservedAt(e.target.value); setPreviews({});
      }} /></Field></div>}
    <div className="two-col wide-left">
      <Section id="shift-readings" title="Показания, влияющие на расчёт" kicker="измерения" className="ledger-panel">
        {data && !data.dueReadings?.length && <Empty title="Просроченных показаний нет">Следующие сроки появятся после обновления плана.</Empty>}
        <div className="reading-list">{data?.dueReadings?.map((meter: any) => {
          const key = meter.meterId;
          const value = values[key] ?? '';
          return <article className="reading-row" key={key}>
            <div className="reading-main"><b>{resourceName(meter.resource)} · {meter.register}</b><span>{meter.facilityId} / {meter.meterId}</span></div>
            <div className="reading-prev"><small>предыдущее</small><b>{quantity(meter.previousValue, meter.unit)}</b></div>
            {hasCapability('reading.submit', {region:session?.region, facilityId:meter.facilityId, resource:meter.resource}) ? <div className="reading-control"><form onSubmit={async (event) => {
              event.preventDefault();
              const body = { register: meter.register, observedAt: observedAt ? new Date(observedAt+'Z').toISOString() : data.now, value: value.replace(',', '.'), unit: meter.unit, source: 'manual', evidenceIds: [], supersedesId: null };
              const res = await action.run(() => mutate(`/meters/${meter.meterId}/readings`, body, meter.meterVersion), 'Показание записано');
              if (res) {
                setValues(previous => ({...previous, [key]: ''}));
                setPreviews(previous => ({...previous, [key]: res.result}));
                setReceipt({ meter, result: res.result, remaining: Math.max(0, (data?.dueReadings?.length ?? 1) - 1), works: activeWorks });
                reload();
              }
            }} className="reading-form">
              <input aria-label={`Показание ${meter.meterId}`} pattern="[0-9]+([.,][0-9]+)?" inputMode="decimal" placeholder={`новое, ${unitName(meter.unit)}`} value={value} onChange={(e) => { setValues({ ...values, [key]: e.target.value }); setPreviews(previous => ({ ...previous, [key]: null })); }} required />
              <button className="button" type="button" disabled={action.busy || !value} onClick={async () => {
                const body = { register: meter.register, observedAt: observedAt ? new Date(observedAt+'Z').toISOString() : data.now, value: value.replace(',', '.'), unit: meter.unit, source: 'manual', evidenceIds: [], supersedesId: null };
                try { setPreviews({ ...previews, [key]: await api(`/meters/${meter.meterId}/preview`, { method: 'POST', body: operation(body, meter.meterVersion) }) }); }
                catch (err) { setPreviews({ ...previews, [key]: { error: errorText(err) } }); }
              }}>Проверить</button>
              <button className="button primary" disabled={action.busy || !value.trim()}>Передать</button>
            </form>{previews[key] && <div className={previews[key].error || previews[key].holdCode ? 'reading-preview warn' : 'reading-preview'}>{previews[key].error || <>Δ {previews[key].delta ?? 'н/д'} · расчётная стоимость {moneyK(previews[key].projectedCostK)}{previews[key].holdCode ? ` · удержание: ${previews[key].holdCode}` : ''}</>}</div>}</div> : <span className="muted">ввод недоступен этой роли</span>}
          </article>;
        })}</div>
      </Section>
      <Section id="shift-works" title="Назначенные работы" kicker="ответственность">
        {data && !data.reminders?.length && <Empty title="Работ на сегодня нет" />}
        {data?.reminders?.map((work: any) => <article className="task-row" key={work.workId}>
          <div><b>{work.workId}</b><span>{work.mandatory ? 'обязательная работа' : 'плановая работа'} · срок {dateTime(work.dueAt)}</span></div>
          <StatusText state={work.state} />
          <div className="row-actions">
            {work.allowedActions?.includes('acknowledge') && <button className="button" onClick={() => action.run(() => mutate(`/work/${work.workId}/action`, { action: 'acknowledge', reason: 'Получено в смену', evidenceIds: [] }, work.version), 'Получение подтверждено').then((r) => { if (r) reload(); return r; })}>Принять</button>}
            {work.allowedActions?.includes('complete') && <><label className="file-pick"><input className="file-input" type="file" accept="image/jpeg,image/png" aria-label="Приложить доказательство" onChange={(e) => setWorkFiles({ ...workFiles, [work.workId]: e.target.files?.[0] || null })} /><span className="file-pick-button">{workFiles[work.workId] ? (workFiles[work.workId]?.name || "").slice(0, 22) : "Приложить файл"}</span></label><button className="button" disabled={action.busy || !workFiles[work.workId]} onClick={() => action.run(async () => {
              const file = workFiles[work.workId];
              let evidenceIds: string[] = [];
              if (file) {
                const evidence = await mutate('/evidence', { parentKind: 'work', parentId: work.workId, kind: 'completion_photo', date: String(data.now).slice(0, 10), fileName: file.name, mime: file.type || 'application/octet-stream', base64: await encodeEvidenceFile(file) });
                evidenceIds = [evidence.result.evidenceId];
              }
              return mutate(`/work/${work.workId}/action`, { action: 'complete', reason: 'Выполнено по факту', evidenceIds }, work.version);
            }, 'Работа отмечена выполненной').then((r) => { if (r) reload(); return r; })}>Завершить</button></>}
          </div>
        </article>)}
      </Section>
    </div>
  </>;
}

export function NetworkPage({ session }: { session: any }) {
  const [resource, setResource] = useState('water');
  const [type, setType] = useState('');
  const region = session?.region || session?.capabilities?.find((g: any) => g.scope?.region)?.scope.region || 'north';
  const [period, setPeriod] = useState<Record<string,string>>({});
  const [cursor, setCursor] = useState('');
  const params = { region, resource, type, limit: 200, ...period };
  const { data, error, loading } = useApi<any>(`/network${useQueryString({...params,cursor})}`);
  const rows = data?.items || [];
  const stats = useMemo(() => ({
    total: rows.length,
    increases: rows.filter((r: any) => r.increaseFlag).length,
    gaps: rows.filter((r: any) => !r.coverage?.valid || r.exclusionReasons?.length).length,
    openCases: rows.filter((r: any) => r.caseStatus && !['closed', 'declined'].includes(r.caseStatus)).length,
  }), [rows]);
  const action = useAction();
  async function exportNetwork(format: 'csv' | 'xlsx') {
    const receipt = await action.run(() => mutate('/reports', { kind: 'network', format, context: params }), `Отчёт ${format.toUpperCase()} сформирован`);
    if (receipt?.result?.reportId) window.open(`/api/reports/${receipt.result.reportId}/download`, '_blank');
  }
  return <>
    <PageTitle eyebrow="Региональная сеть" title="Обзор сети и факторный анализ" actions={hasCapability('report.create') && hasCapability('export') && <div className="button-row"><button className="button" onClick={() => exportNetwork('csv')}>CSV</button><button className="button" onClick={() => exportNetwork('xlsx')}>Excel</button></div>}>
      Потребление, начисления и расхождения за сопоставимые периоды.
    </PageTitle>
    <div className="filter-strip">
      <Field label="Ресурс"><select value={resource} onChange={(e) => {setResource(e.target.value);setCursor('');}}><option value="water">Вода</option><option value="electricity">Электричество</option><option value="heat">Тепло</option><option value="gas">Газ</option></select></Field>
      <Field label="Тип объекта"><select value={type} onChange={(e) => {setType(e.target.value);setCursor('');}}><option value="">Все типы</option><option value="post-office">Отделения</option><option value="sorting-center">Сортировочные центры</option></select></Field>
      <span className="requisite">{data?.context ? `период ${day(data.context.periodFrom)} — ${day(data.context.periodTo)} · база ${day(data.context.compareFrom)} — ${day(data.context.compareTo)}` : 'период вычисляется сервером'}</span>
    </div>
    <details className="finance-workflows"><summary>Выбрать периоды</summary>
      <form className="filter-strip" onSubmit={e => {
        e.preventDefault();
        setPeriod(Object.fromEntries(new FormData(e.currentTarget)) as Record<string,string>);
        setCursor('');
      }}>
        <Field label="Период с"><input type="date" name="periodFrom" required /></Field>
        <Field label="Период до"><input type="date" name="periodTo" required /></Field>
        <Field label="База с"><input type="date" name="compareFrom" required /></Field>
        <Field label="База до"><input type="date" name="compareTo" required /></Field>
        <button className="button primary">Применить периоды</button>
        <button type="reset" className="button" onClick={() => {setPeriod({});setCursor('');}}>Период по умолчанию</button>
      </form>
    </details>
    <ErrorBox error={error || action.error} />{action.message && <div className="notice notice-ok">{action.message}</div>}
    {data && !loading && !error && <div className="enterprise-kpis">
      <DecisionFact label="Начислено в доступных счетах" value={moneyK(data.totals?.payableK)} />
      <DecisionFact label="Изменение начислений к базе" value={moneyK(data.totals?.deltaK)} />
      <DecisionFact label="Потребление с покрытием" value={data.coverage?.valid ? quantity(data.totals?.quantity, rows.find((row: any) => row.unit)?.unit) : 'н/д'} />
      <DecisionFact label="Сопоставимые объекты" value={`${data.coverage?.valid ?? 0} / ${data.coverage?.applicable ?? 0}`} />
    </div>}
    {data && !loading && !error && <div className="two-col">
      <NetworkFactors rows={rows} />
      {hasCapability('planning.read') && <Section title="Решения и окупаемость"><p>Оценки инициатив и ограничения внедрения.</p><a href="#/radar">Радар эффектов</a></Section>}
    </div>}
    {loading ? <Loading /> : error ? null : !rows.length ? <Empty title="Нет данных для выбранного среза">Проверьте ресурс, регион или период.</Empty> : <section className="panel ledger-panel">
      <header className="ledger-head">
        <span className="requisite">срез: {stats.total} объектов · рост {stats.increases} · дела {stats.openCases} · пробелы покрытия {stats.gaps}</span>
        <span className="requisite">отсортировано по финансовому значению решения</span>
      </header>
      <table className="data-table ledger-table mobile-records"><thead><tr><th>Объект</th><th className="num">Потребление</th><th className="num">На м²</th><th className="num">Начислено</th><th className="num">Δ к базе</th><th>Покрытие</th><th>Дело</th><th>Источник</th></tr></thead><tbody>
        {rows.map((row: any) => <tr key={row.facilityId} onClick={() => nav(row.caseId && (row.increaseFlag || row.caseStatus) ? `/cases/${row.caseId}` : `/branches/${row.facilityId}`)} className={row.increaseFlag ? 'row-attention' : ''}>
          <td><a href={`#/branches/${encodeURIComponent(row.facilityId)}`} onClick={event => event.stopPropagation()}><b>{row.name}</b></a><small className="requisite">{row.facilityId} · {branchTypeName(row.type)}</small></td>
          <td data-label="Потребление" className="num">{quantity(row.quantity, row.unit)}{row.increaseFlag && <small className="cell-flag">рост</small>}</td>
          <td data-label="На м²" className="num">{row.perM2 == null ? <span className="num-empty">—</span> : `${Number(row.perM2).toLocaleString('ru-RU', { maximumFractionDigits: 2 })}`}</td>
          <td data-label="Начислено" className="num">{row.payableK != null ? moneyK(row.payableK) : <span className="num-empty">—</span>}</td>
          <td data-label="Δ к базе" className="num">{row.deltaK == null ? <span className="num-empty">—</span> : moneyK(row.deltaK)}</td>
          <td data-label="Покрытие"><span className={`cell-note ${row.coverage?.valid ? '' : 'cell-note-bad'}`}>{row.coverage?.valid ? 'сопоставимо' : 'недостаточно'}</span></td>
          <td data-label="Дело">{row.caseStatus ? <button className="link-button" onClick={(e) => { e.stopPropagation(); if (row.caseId) nav(`/cases/${row.caseId}`); }}>{stateName(row.caseStatus)}</button> : <span className="num-empty">—</span>}</td>
          <td data-label="Источник"><EvidenceRefs refs={row.sourceRefs?.slice(0, 1)} /></td>
        </tr>)}
      </tbody></table>
    </section>}
    <div className="button-row">{cursor && <button className="button" onClick={() => setCursor('')}>В начало</button>}
      {data?.nextCursor && !loading && !error && <button className="button" onClick={() => setCursor(data.nextCursor)}>Следующая страница</button>}</div>
  </>;
}

function NetworkFactors({rows}: {rows:any[]}) {
  const [selection,setSelection] = useState('');
  const cases = rows.filter(row => row.caseId && row.caseDeltaK != null);
  const current = cases.find(row => row.caseId === selection) || cases[0];
  const detail = useApi(current ? `/cases/${encodeURIComponent(current.caseId)}` : null);
  return <Section title="Причины отклонений">
    {current ? <>
      <Field label="Дело"><select aria-label="Дело" value={current.caseId} onChange={event => setSelection(event.target.value)}>
        {cases.map(row => <option key={row.caseId} value={row.caseId}>{row.name} · {row.facilityId}</option>)}
      </select></Field>
      <ErrorBox error={detail.error} />
      {detail.loading ? <Loading /> : detail.data && <Decomposition buckets={detail.data.buckets} />}
      <a href={`#/cases/${encodeURIComponent(current.caseId)}`}>Открыть дело</a>
    </> : <Empty title="В этом срезе нет доступных факторных разборов" />}
  </Section>;
}

export function BranchPage({ id }: { id: string }) {
  const { data, error, loading } = useApi<any>(`/branches/${encodeURIComponent(id)}`, [id]);
  if (loading) return <Loading />;
  if (!data) return <ErrorBox error={error || 'Отделение недоступно'} />;
  const applicability = Object.entries(data.applicability || {});
  return <>
    <PageTitle eyebrow={`${regionName(data.region)} · ${branchTypeName(data.type)}`} title={data.current?.name || data.id} actions={<div className="button-row"><StatusText state={data.status} /><a className="button" href={`#/consumption/${encodeURIComponent(id)}`}>Журнал показаний</a>
      {hasCapability('reading.submit', {region:data.region, facilityId:id}) && <a className="button primary" href="#/shift">Внести показания</a>}</div>}>
      {data.current?.address} · {data.current?.area_m2} м² · версия объекта {data.version} · часовой пояс {data.current?.time_zone}
    </PageTitle>
    <ErrorBox error={error} />
    <div className="branch-layout">
      <div className="branch-visual">
        {data.current?.photo_id ? <img src={`/api/evidence/${data.current.photo_id}/download`} alt={`Фотография ${data.current.name}`} /> : <div className="photo-missing">Фотография объекта не приложена</div>}
        <div className="branch-stamp"><span>карточка версии</span><b>{data.current?.version}</b></div>
      </div>
      <div className="branch-content">
        <Section title="Применимость ресурсов" kicker="что вообще должно измеряться">
          <div className="resource-matrix">{applicability.map(([resource, item]: [string, any]) => <div key={resource} className={`resource-cell state-${item.state}`}><span>{resourceName(resource)}</span><b>{stateName(item.state)}</b><small>{evidenceSourceName(item.source)}</small></div>)}</div>
        </Section>
        <div className="three-col">
          <Section title="Приборы учёта" kicker={String(data.meters?.length || 0)}>{data.meters?.length ? data.meters.map((meter: any) => <div className="mini-row" key={meter.id}><b>{meter.id}</b><span>{resourceName(meter.resource)} · {meter.register} · {meter.unit}</span><StatusText state={meter.state} /></div>) : <Empty title="Реестр пуст" />}</Section>
          <Section title="Дела" kicker={String(data.cases?.length || 0)}>{data.cases?.length ? data.cases.map((item: any) => <button className="mini-row clickable" key={item.id} onClick={() => nav(`/cases/${item.id}`)}><b>{item.id}</b><span>{resourceName(item.resource)} · {moneyK(item.delta_k)} · {payerName(item.payer)}</span><StatusText state={item.status} /></button>) : <Empty title="Открытых дел нет" />}</Section>
          <Section title="Работы" kicker={String(data.work?.length || 0)}>{data.work?.length ? data.work.map((work: any) => <button className="mini-row clickable" key={work.id} onClick={() => nav(`/work/${work.id}`)}><b>{work.id}</b><span>{dateTime(work.due_at)} · {work.skill || 'без навыка'}</span><StatusText state={work.state} /></button>) : <Empty title="Назначенных работ нет" />}</Section>
        </div>
      </div>
    </div>
  </>;
}

export function CasesPage() {
  const { data, error, loading } = useApi<any>('/triage?limit=100');
  if (loading) return <Loading />;
  const items = data?.items || [];
  return <>
    <PageTitle eyebrow="Разбор отклонений" title="Очередь дел по экономическому смыслу">
      Дело объединяет счёт, сравнение, доказательства, плательщика, решение и последующую проверку результата. Это не карточка аномалии.
    </PageTitle>
    <ErrorBox error={error} />
    <div className="fact-grid three"><DecisionFact label="Дела в очереди" value={data?.total ?? items.length} /><DecisionFact label="С доказательствами" value={items.filter((x: any) => x.status === 'evidenced').length} tone="info" /><DecisionFact label="Обязательные сроки" value={data?.mandatory?.length || 0} tone={data?.mandatory?.length ? 'warn' : 'ok'} /></div>
    <div className="two-col wide-left">
      <Section title="Очередь" className="table-panel"><table className="data-table"><thead><tr><th>Дело</th><th>Объект</th><th>Изменение</th><th>Плательщик</th><th>Статус</th><th>Следующая проверка</th></tr></thead><tbody>
        {items.map((row: any) => <tr key={row.caseId} onClick={() => row.canOpen !== false && nav(`/cases/${row.caseId}`)} className={row.canOpen === false ? 'row-muted' : ''}>
          <td><b>{row.caseId}</b><small>{row.canOpen === false ? 'недоступно текущей роли' : 'открыть разбор'}</small></td><td>{row.facilityId}</td><td className="num">{moneyK(row.deltaK)}</td><td>{payerName(row.payer)}</td><td><StatusText state={row.status} /></td><td className="num">{moneyK(row.nextCheckCostK)}</td>
        </tr>)}
      </tbody></table></Section>
      <Section title="Обязательные работы" kicker="сроки важнее рейтинга">
        {data?.mandatory?.length ? data.mandatory.map((work: any) => <button key={work.workId} className="mini-row clickable" onClick={() => nav(`/work/${work.workId}`)}><b>{work.workId}</b><span>{work.reason} · {dateTime(work.dueAt)}</span><Badge tone="warn">обязательно</Badge></button>) : <Empty title="Просроченных обязательных работ нет" />}
      </Section>
    </div>
  </>;
}

export function CasePage({ id }: { id: string }) {
  const { data: item, error, loading, reload } = useApi<any>(`/cases/${encodeURIComponent(id)}`, [id]);
  const action = useAction(reload);
  const [form, setForm] = useState({ action: 'attach_evidence', disposition: 'adjust', reason: '', evidenceIds: '', compareInvoiceId: '', recipientId: '', workId: '', ownerId: '', dueAt: '' });
  const selectedAction = item?.allowedActions?.includes(form.action) ? form.action : item?.allowedActions?.[0];
  if (loading) return <Loading />;
  if (!item) return <><PageTitle eyebrow="Дело" title={id} /><ErrorBox error={error || 'Дело недоступно текущей роли'} /></>;
  const set = (key: string, value: string) => setForm((old) => ({ ...old, [key]: value }));
  async function submit(event: React.FormEvent) {
    event.preventDefault();
    const receipt = await action.run(() => mutate(`/cases/${item.id}/action`, {
      action: selectedAction, reason: form.reason || null, evidenceIds: splitIds(form.evidenceIds), disposition: selectedAction === 'propose' ? form.disposition : null,
      recipientId: form.recipientId || null, workId: form.workId || null, compareInvoiceId: form.compareInvoiceId || null, ownerId: form.ownerId || null, dueAt: form.dueAt || null,
    }, item.version), 'Решение по делу зафиксировано');
    if (receipt) reload();
  }
  const total = Math.abs(Number(item.deltaK || 0));
  return <>
    <PageTitle eyebrow={`${item.facilityId} · ${resourceName(item.resource)} · ${day(item.periodFrom)}—${day(item.periodTo)}`} title={item.facilityName ? `Разбор отклонения · ${item.facilityName}` : `Разбор ${item.id}`} actions={<StatusText state={item.status} />}>
      Расхождение {moneyK(item.deltaK)} · плательщик: {payerName(item.payer)} · версия {item.version}. Детерминированный разбор показывает только то, что подтверждено версиями условий, показаний и документов.
    </PageTitle>
    <ErrorBox error={error || action.error} />{action.message && <div className="notice notice-ok">{action.message}</div>}
    <section className="panel ledger-panel case-summary">
      <div className="case-summary-grid">
        <div className="case-amount">
          <span className="requisite">доказуемое расхождение</span>
          <strong>{moneyK(item.deltaK)}</strong>
          <small>физическое изменение: {item.physicalQuantity == null ? 'не установлено' : quantity(item.physicalQuantity, item.resource === 'water' ? 'm3' : item.resource === 'heat' ? 'Gcal' : 'kWh')}</small>
          <span className="requisite">статус {stateName(item.status)} · документы {item.evidence?.length || 0} · работы {item.work?.length || 0}</span>
        </div>
        <div className="case-decomp">
          <span className="requisite">финансовая декомпозиция · доказанные части, не сумма сверху</span>
          <Decomposition buckets={item.buckets} />
        </div>
      </div>
      <div className="case-facts">
        <div className="ledger-rows">
          <div className="ledger-row"><span>Плательщик</span><b>{payerName(item.payer)}</b></div>
          <div className="ledger-row"><span>Рекомендация</span><b>{(item.recommendation?.eligibility ? eligibilityName(item.recommendation.eligibility) : null) || <span className="num-empty">не сформирована — недостаток доказательств не скрывается</span>}</b></div>
          <div className="ledger-row"><span>Следующее действие</span><b>{item.nextAction?.label || 'нет'}{item.nextAction?.costK ? ` · проверка ${moneyK(item.nextAction.costK)}` : ''}</b></div>
          <div className="ledger-row"><span>Ответственный</span><b>{item.ownerName || item.ownerId || <span className="num-empty">не назначен</span>}{item.dueAt ? ` · срок ${dateTime(item.dueAt)}` : ''}</b></div>
        </div>
      </div>
    </section>
    <div className="two-col wide-left">
      <div className="stack">
        <Section title="Гипотезы и допущенные доказательства" kicker="допуск и происхождение">
          {item.candidates?.length ? <div className="ledger-rows">{item.candidates.map((candidate: any, index: number) => <div className="ledger-row ledger-row-tall" key={index}>
            <span><b className="candidate-rank">{String(index + 1).padStart(2, '0')}</b> {candidate.label || candidate.kind || `кандидат ${index + 1}`}{candidate.explanation && <small className="candidate-note">{candidate.explanation}</small>}</span>
            <b className="num">{Number(candidate.score ?? candidate.amountK ?? 0).toLocaleString('ru-RU')}</b>
          </div>)}</div> : <Empty title="Кандидатные объяснения не вычислены">Приложите сравнение счёта или документы условий.</Empty>}
          {!!item.gates?.length && <div className="gate-list">{item.gates.map((gate: any, index: number) => <div key={index} className="gate"><StatusText state={gate.allowed ? 'accepted' : 'rejected'} /><span>{gate.reason || gate.code || JSON.stringify(gate)}</span></div>)}</div>}
          <EvidenceRefs refs={item.sourceRefs} />
        </Section>
        <Section title="Доказательная цепочка" kicker="документы, подписи, проверка">
          {item.evidence?.length ? <div className="evidence-chain">{item.evidence.map((evidence: any) => <article key={evidence.id} className="evidence-item">
            <div className="evidence-pin" />
            <div className="evidence-body"><header><b>{evidence.documentRef || evidence.fileName}</b><StatusText state={evidence.reviewedBy ? 'accepted' : 'draft'} /></header>
              <p>{evidence.kind} · {day(evidence.date)} · подписант {evidence.signer || 'не указан'} · проверил {evidence.reviewedBy || 'ещё не проверен'}</p>
              <footer><code>sha256 {String(evidence.digest || '').slice(0, 16)}…</code><a href={`/api/evidence/${encodeURIComponent(evidence.id)}/download`} target="_blank" rel="noreferrer">открыть файл</a></footer>
            </div>
          </article>)}</div> : <Empty title="Доказательства не допущены">Запросите акт, договор или независимое измерение. Без них система оставляет остаток недоказанным.</Empty>}
        </Section>
        <Section title="Журнал решения" kicker="почему система считает именно так">
          <ol className="decision-ledger">
            <li><b>01 · сопоставление</b><span>текущий счёт и базовый период совпадают по объекту, ресурсу и границам учёта</span></li>
            <li><b>02 · атрибуция</b><span>договорные условия определяют плательщика независимо от гипотезы об экономии</span></li>
            <li><b>03 · допуск</b><span>финансовое действие разрешено только при наличии допущенных доказательств и прав роли</span></li>
            <li><b>04 · проверка</b><span>физическое действие закрывается только после подтверждения результата, а не после отметки «выполнено»</span></li>
          </ol>
        </Section>
      </div>
      <Section title="Зафиксировать следующее решение" kicker="разделение полномочий сохраняется">
        {!!item.allowedActions?.length && <form className="decision-form" onSubmit={submit}>
          <Field label="Действие"><select value={selectedAction} onChange={(e) => set('action', e.target.value)}>{(item.allowedActions || []).map((name: string) => <option key={name} value={name}>{({ assign: 'назначить ответственного', triage: 'взять в разбор', request_evidence: 'запросить доказательства', attach_evidence: 'допустить доказательства', propose: 'предложить решение', approve: 'утвердить решение', refer: 'передать арендодателю', escalate: 'эскалировать', abandon: 'прекратить', close: 'закрыть' } as Record<string, string>)[name] || name}</option>)}</select></Field>
          {selectedAction === 'propose' && <Field label="Тип решения"><select value={form.disposition} onChange={(e) => set('disposition', e.target.value)}><option value="adjust">корректировка счёта</option><option value="tariff">тарифное действие</option><option value="physical">физическое устранение</option><option value="decline">отклонить претензию</option></select></Field>}
          {selectedAction === 'assign' && <><Field label="Ответственный за дело"><input value={form.ownerId} onChange={(e) => set('ownerId', e.target.value)} placeholder="u-manager-n" required /></Field><Field label="Срок разбора, UTC"><input value={form.dueAt} onChange={(e) => set('dueAt', e.target.value)} placeholder="2026-12-10T09:00:00.000Z" /></Field></>}
          <Field label="ID доказательств" hint="через запятую; сервер допускает только документы дела, счёта или лицевого счёта"><input value={form.evidenceIds} onChange={(e) => set('evidenceIds', e.target.value)} placeholder="ev-…" /></Field>
          {!!item.evidence?.length && <div className="evidence-picker">{item.evidence.map((ev: any) => {
            const ids = splitIds(form.evidenceIds);
            const active = ids.includes(ev.id);
            return <button type="button" key={ev.id} className={`evidence-chip${active ? ' evidence-chip-active' : ''}`} onClick={() => set('evidenceIds', active ? ids.filter((x) => x !== ev.id).join(', ') : [...ids, ev.id].join(', '))}>{ev.id}</button>;
          })}</div>}
          <Field label="Счёт сравнения"><input value={form.compareInvoiceId} onChange={(e) => set('compareInvoiceId', e.target.value)} placeholder={item.compareInvoiceId || 'inv-…'} /></Field>
          {selectedAction === 'refer' && <Field label="Получатель"><input value={form.recipientId} onChange={(e) => set('recipientId', e.target.value)} placeholder="landlord-contact" /></Field>}
          {form.disposition === 'physical' && <Field label="Проверенная работа"><input value={form.workId} onChange={(e) => set('workId', e.target.value)} placeholder="work-…" /></Field>}
          <Field label="Причина / комментарий"><textarea value={form.reason} onChange={(e) => set('reason', e.target.value)} placeholder="Что именно подтверждено и почему выбрано это действие" /></Field>
          <button className="button primary wide" disabled={action.busy}>Записать действие</button>
        </form>}
        <div className="linked-work">
          <h3>Ответственность и проверка результата</h3>
          {item.work?.length ? item.work.map((work: any) => <button className="mini-row clickable" key={work.id} onClick={() => nav(`/work/${work.id}`)}><b>{work.id}</b><span>{work.assigneeId || work.teamId || 'исполнитель не назначен'} · срок {dateTime(work.dueAt)}</span><StatusText state={work.state} /></button>) : <Empty title="Работа ещё не назначена">Для физического устранения создайте связанную работу. Её завершение не закроет дело без проверки эффекта.</Empty>}
          {hasCapability('work.create', {region:getSession()?.region, facilityId:item.facilityId}) &&
            <details><summary>Назначить работу по делу</summary>
              <WorkOrderForm region={getSession()?.region} facilityId={item.facilityId} caseId={item.id}
                onCreated={workId => nav(`/work/${encodeURIComponent(workId)}`)} />
            </details>}
        </div>
      </Section>
    </div>
  </>;
}

export function FinancePage() {
  const [group, setGroup] = useState('');
  const packet = useApi<any>(group ? `/settlement-groups/${encodeURIComponent(group)}` : null);
  const action = useAction();
  const [adjustmentId, setAdjustmentId] = useState('');
  const [adjustment, setAdjustment] = useState<any>(null);
  const [financeEvidenceIds, setFinanceEvidenceIds] = useState('');
  const [lineKey, setLineKey] = useState('');
  async function inspect(id = adjustmentId) {
    try { setAdjustment(await api(`/adjustments/${encodeURIComponent(id)}`)); action.setError(null); }
    catch (err) { setAdjustment(null); action.setError(errorText(err)); }
  }
  async function exportPacket(format: 'csv' | 'xlsx') {
    const receipt = await action.run(() => mutate('/reports', { kind: 'settlement_group', format, targetId: group, context: {} }), `Пакетный отчёт ${format.toUpperCase()} создан`);
    if (receipt?.result?.reportId) window.open(`/api/reports/${receipt.result.reportId}/download`, '_blank');
  }
  const rows = packet.error || packet.loading ? [] : packet.data?.rows || [];
  return <>
    <PageTitle eyebrow="Финансы" title="Финансовая сверка и аудит счетов">
      Выберите доступный счёт, чтобы проверить начисления и проводки.
    </PageTitle>
    <InvoiceRegistry />
    <ErrorBox error={action.error || packet.error} />{action.message && <div className="notice notice-ok">{action.message}</div>}
    <details className="finance-workflows"><summary>Корректировки и групповые расчёты</summary>
    <form className="filter-strip" onSubmit={e => {e.preventDefault(); setGroup(String(new FormData(e.currentTarget).get('group')).trim());}}>
      <Field label="ID группы расчёта"><input name="group" required /></Field><button className="button">Показать расчёт</button>
      {packet.data && !packet.error && hasCapability('finance.packet.export') && <div className="button-row">
        <button type="button" className="button" onClick={() => exportPacket('csv')}>CSV</button>
        <button type="button" className="button" onClick={() => exportPacket('xlsx')}>Excel</button>
      </div>}
    </form>
    <div className="two-col wide-left">
      <Section title={group ? `Расчёт группы ${group}` : "Расчёт группы"} className="table-panel">
        {packet.loading ? <Loading /> : rows.length ? <table className="data-table"><thead><tr><th>Счёт</th><th>Плательщик</th><th>Выставлено</th><th>Воспроизведено</th><th>Претензия</th><th>Урегулировано</th><th>Нетто после затрат</th></tr></thead><tbody>{rows.map((row: any, index: number) => <tr key={row.id || index}><td><b>{row.accountId || row.account_id || row.packetId || '—'}</b><small>{row.kind || 'расчётная строка'}</small></td><td>{payerName(row.payer)}</td><td className="num">{moneyK(row.billedShareK)}</td><td className="num">{moneyK(row.replayedShareK)}</td><td className="num">{moneyK(row.claimK)}</td><td className="num">{moneyK(row.settledK)}</td><td className="num"><b className="money-strong">{moneyK(row.netK)}</b><small>затраты {moneyK(row.costK)}</small></td></tr>)}</tbody></table> : <Empty title="Пакет недоступен или пуст" />}
        {packet.data?.riderComparison && <div className="rider-box"><b>Сравнение прав на поправку</b><span>Проверено случаев: {packet.data.riderComparison.reviewedCount}; взыскиваемо: {moneyK(packet.data.riderComparison.grossK)}; право должно доказываться по каждому счёту, а не по общему документу.</span></div>}
      </Section>
      <div className="stack">
        <Section title="Инспектор корректировки">
          {hasCapability('finance.propose') && <AdjustmentProposal onCreated={id => {setAdjustmentId(id); void inspect(id);}} />}
          <form className="inline-form" onSubmit={(e) => { e.preventDefault(); inspect(); }}><Field label="ID корректировки"><input value={adjustmentId} onChange={(e) => setAdjustmentId(e.target.value)} required /></Field><button className="button">Открыть</button></form>
          {adjustment && <div className="adjustment-card"><b>{adjustment.id}</b><span>{moneyK(adjustment.amountK ?? adjustment.amount_k)} · {payerName(adjustment.payer)} · версия {adjustment.version}</span><StatusText state={adjustment.state} /></div>}
          <Field label="ID доказательств или документа расчёта"><input value={financeEvidenceIds} onChange={(e) => setFinanceEvidenceIds(e.target.value)} /></Field>
          {hasCapability('finance.post') && <Field label="Строка расчётного документа"><input value={lineKey} onChange={e => setLineKey(e.target.value)} /></Field>}
          <div className="workflow-actions">
            <button className="button" disabled={adjustment?.state !== 'proposed' || !financeEvidenceIds.trim() || action.busy || !hasCapability('finance.approve')} onClick={() => action.run(async () => { const r = await mutate(`/adjustments/${adjustment.id}/approve`, { evidenceIds: splitIds(financeEvidenceIds), reason: 'Доказательство проверено независимым согласующим' }, adjustment.version); await inspect(); return r; }, 'Поправка согласована')}>Согласовать</button>
            <button className="button primary" disabled={!adjustment?.approval?.id || adjustment.state !== 'approved' || !lineKey.trim() || !financeEvidenceIds.trim() || action.busy || !hasCapability('finance.post')} onClick={() => action.run(async () => { const r = await mutate(`/adjustments/${adjustment.id}/post`, { approvalId: adjustment.approval.id, settlementEvidenceId: financeEvidenceIds.trim(), documentLineKey: lineKey.trim() }, adjustment.version); await inspect(); return r; }, 'Поправка проведена')}>Провести</button>
          </div>
        </Section>
        <Section title="Контроль целостности" kicker="неизменяемые инварианты">
          <ul className="invariant-list"><li>суммы в копейках, без двоичного округления валюты</li><li>операция повторяется тем же `operationId` только после неопределённого ответа</li><li>проведённая строка не редактируется; ошибка закрывается сторнированием</li><li>экспорт является снапшотом ревизии и повторно авторизуется при скачивании</li></ul>
        </Section>
      </div>
    </div></details>
  </>;
}

export function WorkPage({ id }: { id?: string }) {
  const path = id ? `/work/${encodeURIComponent(id)}` : '/work?limit=100';
  const { data, error, loading, reload } = useApi<any>(path, [id]);
  const action = useAction(reload);
  const currentUser = getSession();
  const [photo, setPhoto] = useState<File | null>(null);
  if (loading) return <Loading />;
  if (id && data) {
    const scope = {region:currentUser?.region, facilityId:data.facility_id};
    const assigned = data.assignee_id === currentUser?.userId;
    const completion = data.journal?.filter((event: any) => event.action === 'complete').at(-1);
    const actions = [
      assigned && data.state === 'planned' && hasCapability('work.acknowledge', scope) && 'acknowledge',
      assigned && ['planned','acknowledged'].includes(data.state) && hasCapability('work.complete', scope) && 'complete',
      data.state === 'completed' && completion?.actor_id !== currentUser?.userId && hasCapability('work.review', scope) && 'review',
      data.measurement?.canVerify && 'verify',
    ].filter(Boolean) as string[];
    return <><PageTitle eyebrow={`${data.facility_id || data.facilityId} · ${data.skill || 'работа'}`} title={data.id} actions={<StatusText state={data.state} />}>Срок {dateTime(data.due_at || data.dueAt)} · исполнитель {data.assignee_id || data.assigneeId || 'не назначен'}.</PageTitle>
      <ErrorBox error={error || action.error} />{action.message && <div className="notice notice-ok">{action.message}</div>}
      <div className="two-col"><Section title="Журнал выполнения">{data.journal?.length ? <ol className="decision-ledger">{data.journal.map((event: any, index: number) => <li key={index}><b>{event.action}</b><span>{event.actor_id} · {dateTime(event.at)} · {event.reason || event.details?.reason || ''}</span></li>)}</ol> : <Empty title="Журнал пуст" />}</Section>
      <div className="stack">{data.measurement && <Section title="Проверка физического эффекта" kicker="measurement & verification"><div className="fact-grid one"><DecisionFact label="Средний эффект" value={data.measurement.verification?.effectMeanPercent == null ? 'не рассчитан' : `${quantity(data.measurement.verification.effectMeanPercent)}%`} tone={data.measurement.verification?.effectMeanPercent < 0 ? 'ok' : 'warn'} detail={data.measurement.verification ? `95% интервал ${quantity(data.measurement.verification.lowerPercent)}…${quantity(data.measurement.verification.upperPercent)}% · порог ${data.measurement.verification.materialityPercent ?? 'н/д'}%` : 'план измерений ещё не завершён'} /><DecisionFact label="Допущенные документы" value={data.measurement.evidence?.length ?? 0} detail={data.measurement.protocol?.synthetic ? "Синтетический протокол проверки" : "Документы протокола"} /></div></Section>}<Section title="Действия">
      {!actions.length && <Empty title="На этом этапе действия для вашей роли недоступны" />}
      {actions.includes('complete') && <Field label="Фото выполнения"><input type="file" accept="image/jpeg,image/png" onChange={e => setPhoto(e.target.files?.[0] || null)} /></Field>}
      <div className="workflow-actions vertical">{actions.map(name => <button key={name} className="button" disabled={action.busy || (name === 'complete' && !photo)} onClick={async () => {
        const receipt = await action.run(async () => {
          let evidenceIds: string[] = [];
          if (name === 'complete' && photo) {
            const evidence = await mutate('/evidence', {parentKind:'work',parentId:data.id,kind:'completion_photo',
              date:new Date().toISOString().slice(0,10),fileName:photo.name,mime:photo.type,base64:await encodeEvidenceFile(photo)});
            evidenceIds = [evidence.result.evidenceId];
          }
          return mutate(`/work/${encodeURIComponent(data.id)}/action`, {action:name, reason:name === 'verify' ? 'Проверка эффекта' : 'Зафиксировано из рабочего места', evidenceIds},data.version);
        }, 'Действие по работе записано');
        if (receipt) setPhoto(null);
        reload();
      }}>{({ acknowledge: 'Принять', complete: 'Завершить', review: 'Проверить выполнение', verify: 'Рассчитать эффект' } as Record<string, string>)[name]}</button>)}</div>
      </Section></div></div></>;
  }
  const rows: any[] = data?.items || [];
  return <><PageTitle eyebrow="Эксплуатация"  title="Эксплуатация инженерных активов и ТОиР">Выполнение работы не означает экономию: отдельная проверка сравнивает измерения до и после вмешательства.</PageTitle><ErrorBox error={error} />
    {hasCapability('work.create') && <details className="finance-workflows"><summary>Создать заявку ТОиР</summary>
      <Section><WorkOrderForm region={currentUser?.region} onCreated={workId => nav(`/work/${encodeURIComponent(workId)}`)} /></Section></details>}
    <div className="enterprise-kpis"><DecisionFact label="Заявок в выборке" value={rows.length} />
      <DecisionFact label="Ожидают проверки эффекта" value={rows.filter(work => work.state === 'awaiting_verification').length} />
      <DecisionFact label="Эффект подтверждён" value={rows.filter(work => work.state === 'verified').length} />
      <DecisionFact label="Обязательные работы" value={rows.filter(work => work.mandatoryReason).length} /></div>
    <Section title="Реестр заявок ТОиР" className="table-panel">{!rows.length && <Empty title="Нет доступных заявок" />}<table className="data-table"><thead><tr><th>Работа</th><th>Объект</th><th>Срок</th><th>Навык</th><th>Исполнитель</th><th>Статус</th></tr></thead><tbody>{rows.map((work: any) => <tr key={work.id} onClick={() => nav(`/work/${work.id}`)}><td><a href={`#/work/${encodeURIComponent(work.id)}`}>{work.id}</a><small>{work.mandatoryReason || 'плановая'}</small></td><td>{work.facilityId}</td><td>{dateTime(work.dueAt)}</td><td>{work.skill || '—'}</td><td>{work.assigneeId || work.teamId || '—'}</td><td><StatusText state={work.state} /></td></tr>)}</tbody></table></Section><AssetsRegister /></>;
}

export function ConfigPage() {
  const action = useAction();
  const [draftForm, setDraftForm] = useState({ kind: 'work', key: 'inspection-round', label: 'Контрольный обход', effectiveFrom: '2026-12-01', definition: '{\n  "target": "work",\n  "type": "object",\n  "fields": []\n}', reason: '' });
  const [draftId, setDraftId] = useState('');
  const { data, error, loading, reload } = useApi<any>('/config');
  if (loading) return <Loading />;
  const rows = data?.versions || [];
  return <><PageTitle eyebrow="Администрирование" title="Типы, ресурсы и версии конфигурации">Конфигурация имеет дату вступления в силу, предпросмотр и публикацию. Старые версии остаются доступными для исторической реконструкции.</PageTitle><ErrorBox error={error} />
    <div className="fact-grid three"><DecisionFact label="Опубликованные версии" value={rows.filter((r: any) => r.state === 'published').length} /><DecisionFact label="Черновики" value={data?.drafts?.length || 0} tone={data?.drafts?.length ? 'warn' : 'ok'} /><DecisionFact label="Текущая ревизия" value={data?.revision ?? '—'} tone="info" /></div>
    {hasCapability('config.write') && <Section title="Управляемая версия типа" kicker="draft → typed preview → publish">
      <div className="config-editor"><form className="config-form" onSubmit={async (event) => {
        event.preventDefault();
        const receipt = await action.run(() => mutate('/config', { kind: draftForm.kind, key: draftForm.key, label: draftForm.label, effectiveFrom: draftForm.effectiveFrom, effectiveTo: null, definition: JSON.parse(draftForm.definition), reason: draftForm.reason || 'Новая управляемая конфигурация' }, 0), 'Черновик конфигурации создан');
        if (receipt) { setDraftId(receipt.entityId); reload(); }
      }}>
        <div className="config-grid"><Field label="Класс"><select value={draftForm.kind} onChange={(e) => setDraftForm({ ...draftForm, kind: e.target.value })}><option value="work">работа</option><option value="resource">ресурс</option><option value="branch">отделение</option><option value="equipment">оборудование</option></select></Field><Field label="Ключ"><input value={draftForm.key} onChange={(e) => setDraftForm({ ...draftForm, key: e.target.value })} required /></Field><Field label="Название"><input value={draftForm.label} onChange={(e) => setDraftForm({ ...draftForm, label: e.target.value })} required /></Field><Field label="Действует с"><input type="date" value={draftForm.effectiveFrom} onChange={(e) => setDraftForm({ ...draftForm, effectiveFrom: e.target.value })} required /></Field></div>
        <Field label="Типизированное определение JSON"><textarea className="definition-input" value={draftForm.definition} onChange={(e) => setDraftForm({ ...draftForm, definition: e.target.value })} /></Field><Field label="Причина"><input value={draftForm.reason} onChange={(e) => setDraftForm({ ...draftForm, reason: e.target.value })} placeholder="зачем меняется тип" /></Field><button className="button primary" disabled={action.busy}>Создать черновик</button>
      </form><form className="draft-actions" onSubmit={async (event) => {
        event.preventDefault();
        const receipt = await action.run(async () => {
          const preview = await mutate(`/config/${draftId}/action`, { action: 'preview', previewHash: null, reason: null }, 1);
          const hash = preview.result?.previewHash;
          return mutate(`/config/${draftId}/action`, { action: 'publish', previewHash: hash, reason: null }, 1);
        }, 'Черновик прошёл typed preview и опубликован');
        if (receipt) reload();
      }}><Field label="ID черновика"><input value={draftId} onChange={(e) => setDraftId(e.target.value)} placeholder="cfgd-…" required /></Field><button className="button" disabled={!draftId || action.busy}>Preview и опубликовать</button><p className="muted small-copy">Публикация невозможна без хэша предварительной типизированной проверки; backend отклонит подмену или устаревшую версию.</p></form></div>
    </Section>}
    <Section title="Реестр версий" className="table-panel"><table className="data-table"><thead><tr><th>Тип</th><th>Ключ</th><th>Название</th><th>Версия</th><th>Действует</th><th>Статус</th></tr></thead><tbody>{rows.map((row: any) => <tr key={row.id}><td>{row.kind}</td><td><code>{row.key}</code></td><td>{row.label}</td><td className="num">{row.version}</td><td>{day(row.effective_from || row.effectiveFrom)} — {row.effective_to || row.effectiveTo ? day(row.effective_to || row.effectiveTo) : 'открыто'}</td><td><StatusText state={row.state} /></td></tr>)}</tbody></table></Section></>;
}

export function AuditPage() {
  const { data, error, loading } = useApi<any>('/audit?limit=100');
  if (loading) return <Loading />;
  const rows = data?.items || [];
  return <><PageTitle eyebrow="Безопасность" title="Операционный аудит">События показывают актора, операцию, объект и последовательность. Финансовые и конфигурационные действия неотделимы от своих доказательств.</PageTitle><ErrorBox error={error} />
    <Section className="table-panel"><table className="data-table"><thead><tr><th>Seq</th><th>Событие</th><th>Сущность</th><th>Актор</th><th>Время</th><th>Операция</th></tr></thead><tbody>{rows.map((row: any) => <tr key={`${row.seq}-${row.ordinal || 0}`}><td className="num">{row.seq}</td><td><b>{row.type}</b></td><td><code>{row.entity_id || row.entityId}</code></td><td>{row.actor_id || row.actorId}</td><td>{dateTime(row.at || row.created_at)}</td><td><code>{row.operation_id || row.operationId || '—'}</code></td></tr>)}</tbody></table></Section></>;
}
