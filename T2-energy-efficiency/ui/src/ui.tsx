import React, { useEffect, useState } from 'react';
import { api, errorText, stateName, moneyK } from './api';

/* Почта России: упрощённый почтовый рожок, фирменный синий задаётся токеном --post-blue */
export function PosthornMark({ size = 22 }: { size?: number }) {
  return <svg className="posthorn" width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
    <circle cx="4.6" cy="12" r="1.9" />
    <path d="M6.5 12h7.6" />
    <path d="M14.1 12 19.7 8.6" />
    <path d="M14.1 12 19.7 15.4" />
    <path d="M19.7 8.6q1.9 3.4 0 6.8" />
    <path d="M21.9 10.3a3.4 3.4 0 0 1 0 3.4" />
  </svg>;
}

export function useApi<T = any>(path: string | null, deps: React.DependencyList = []) {
  const [result, setResult] = useState<{path:string; data:T|null; error:string|null} | null>(null);
  const [loading, setLoading] = useState(Boolean(path));
  const [tick, setTick] = useState(0);
  useEffect(() => {
    let alive = true;
    if (!path) { setLoading(false); return; }
    setLoading(true);
    api<T>(path).then(data => { if (alive) setResult({path,data,error:null}); })
      .catch(err => { if (alive) setResult({path,data:null,error:errorText(err)}); })
      .finally(() => { if (alive) setLoading(false); });
    return () => { alive = false; };
  }, [path, tick, ...deps]);
  const current = path && result?.path === path ? result : null;
  return { data: current?.data ?? null, error: current?.error ?? null,
    loading: Boolean(path) && (loading || !current), reload: () => setTick(x => x + 1) };
}

export function classNames(...parts: Array<string | false | null | undefined>) {
  return parts.filter(Boolean).join(' ');
}

export function Badge({ children, tone = 'neutral' }: { children: React.ReactNode; tone?: 'neutral' | 'ok' | 'warn' | 'bad' | 'info' }) {
  return <span className={`badge badge-${tone}`}>{children}</span>;
}

export function Section({ title, kicker, actions, children, className, id }: { title?: React.ReactNode; kicker?: React.ReactNode; actions?: React.ReactNode; children: React.ReactNode; className?: string; id?: string }) {
  return <section className={classNames('panel', className)} id={id}>
    {(title || actions) && <header className="panel-head">
      <div>{kicker && <div className="kicker">{kicker}</div>}<h2>{title}</h2></div>
      {actions && <div className="panel-actions">{actions}</div>}
    </header>}
    {children}
  </section>;
}

export function Empty({ title, children }: { title: string; children?: React.ReactNode }) {
  return <div className="empty"><strong>{title}</strong>{children && <span>{children}</span>}</div>;
}

export function ErrorBox({ error }: { error?: string | null }) {
  if (!error) return null;
  return <div className="notice notice-error" role="alert"><b>Действие не выполнено.</b><span>{error}</span></div>;
}

export function Loading() {
  return <div className="loading"><span className="spinner" />Загружаю оперативные данные…</div>;
}

export function Field({ label, children, hint }: { label: string; children: React.ReactNode; hint?: string }) {
  return <label className="field"><span>{label}</span>{children}{hint && <small>{hint}</small>}</label>;
}

export function DecisionFact({ label, value, tone, detail }: { label: string; value: React.ReactNode; tone?: 'ok' | 'warn' | 'bad' | 'info'; detail?: React.ReactNode }) {
  return <div className={classNames('fact', tone && `fact-${tone}`)}><span>{label}</span><strong>{value}</strong>{detail && <small>{detail}</small>}</div>;
}

export function Decomposition({ buckets }: { buckets: any[] }) {
  const rows = [
    ['physical', 'Физическое потребление'],
    ['price', 'Цена и тариф'],
    ['reading_error', 'Измерение'],
    ['other_payer', 'Плательщик по договору'],
    ['unresolved', 'Недоказанный остаток'],
  ] as const;
  const map = new Map((buckets || []).map((bucket) => [bucket.key, bucket]));
  return <div className="ledger-rows">
    {rows.map(([key, label]) => {
      const bucket: any = map.get(key);
      const amount = bucket ? Number(bucket.amountK || 0) : null;
      return <div className="ledger-row" key={key}>
        <span>{label}</span>
        {amount !== null && amount !== 0
          ? <b className={`num${key === 'unresolved' ? ' num-attention' : ''}`}>{moneyK(amount)}</b>
          : <b className="num num-empty">—</b>}
      </div>;
    })}
  </div>;
}

export function EvidenceRefs({ refs }: { refs?: any[] }) {
  if (!refs?.length) return <span className="muted">источники не зафиксированы</span>;
  return <span className="refs">{refs.map((ref, index) => <code key={index}>{ref.kind}:{ref.id}{ref.version ? ` v${ref.version}` : ''}</code>)}</span>;
}

export function Bars({ rows }: { rows: { label: string; value: number; tone?: 'ok' | 'warn' | 'bad' | 'info'; caption?: string }[] }) {
  const max = Math.max(...rows.map((row) => Math.abs(row.value)), 1);
  return <div className="bars">{rows.map((row) => <div className="bar-row" key={row.label}>
    <span>{row.label}</span><svg className="bar-track" viewBox="0 0 100 9" preserveAspectRatio="none" aria-hidden="true"><rect className={`bar-${row.tone || 'info'}`} x="0" y="0" height="9" width={Math.max(2, Math.abs(row.value) / max * 100)} rx="4.5" /></svg><b>{row.caption ?? row.value.toLocaleString('ru-RU')}</b>
  </div>)}</div>;
}

export function PageTitle({ eyebrow, title, children, actions }: { eyebrow: string; title: string; children?: React.ReactNode; actions?: React.ReactNode }) {
  return <header className="page-title">
    <div><div className="eyebrow">{eyebrow}</div><h1>{title}</h1>{children && <p>{children}</p>}</div>
    {actions && <div className="page-actions">{actions}</div>}
  </header>;
}

export function StatusText({ state }: { state?: string | null }) {
  const tone = state && /closed|posted|published|verified|reviewed|accepted|approved|active/.test(state) ? 'ok'
    : state && /declined|disputed|rejected|bad/.test(state) ? 'bad'
    : state && /requested|pending|awaiting|held|draft|insufficient/.test(state) ? 'warn' : 'info';
  return <span className={`status-text status-${tone}`}><i aria-hidden="true" />{stateName(state)}</span>;
}
