import { useEffect, useId, useRef, type ReactNode } from 'react';
import { errorTitle } from './format';
import type { ApiError } from './api.js';

/* Icons are carried over from the approved design baseline (design-lab/ecosystem/ui.tsx). */
const paths = {
  home: 'm3 10 9-7 9 7v10h-6v-6H9v6H3z',
  box: 'm3 7 9-4 9 4v10l-9 4-9-4V7Zm0 0 9 5 9-5m-9 5v9M7.5 5l9 5',
  family: 'M15 20v-2a4 4 0 0 0-4-4H7a4 4 0 0 0-4 4v2m15-6a4 4 0 0 1 3 4v2M9 3a4 4 0 1 0 0 8 4 4 0 0 0 0-8Zm7 1a4 4 0 0 1 0 7',
  services: 'M4 4h6v6H4zM14 4h6v6h-6zM4 14h6v6H4zM14 14h6v6h-6z',
  member: 'M6 3h12v18l-6-3-6 3V3Zm3 5h6m-6 4h6',
  arrow: 'M5 12h14m-6-6 6 6-6 6',
  up: 'M6 18 18 6H7m11 0v11',
  chevron: 'm9 5 7 7-7 7',
  check: 'm5 12 5 5L20 7',
  mail: 'M3 5h18v14H3zM3 5l9 7 9-7',
  calendar: 'M4 5h16v16H4zM8 3v4m8-4v4M4 10h16m-12 4h2m4 0h2',
  pin: 'M19 10c0 5-7 11-7 11S5 15 5 10a7 7 0 1 1 14 0ZM12 7a3 3 0 1 0 0 6 3 3 0 0 0 0-6Z',
  return: 'M8 5 3 10l5 5M3 10h11a6 6 0 0 1 0 12',
  truck: 'M2 5h12v12H2zM14 9h4l4 4v4h-8M7 17a2 2 0 1 0 0 4 2 2 0 0 0 0-4Zm11 0a2 2 0 1 0 0 4 2 2 0 0 0 0-4Z',
  finance: 'M5 3h10l4 4v14H5zM14 3v5h5M8 12h8m-8 4h8',
  chart: 'M3 3v18h18M7 15l4-5 4 3 5-8',
  close: 'm6 6 12 12M18 6 6 18',
  info: 'M12 3a9 9 0 1 0 0 18 9 9 0 0 0 0-18Zm0 8v6m0-11v2',
  clock: 'M12 3a9 9 0 1 0 0 18 9 9 0 0 0 0-18Zm0 4v5l4 2',
  download: 'M12 3v12m-5-5 5 5 5-5M4 16v5h16v-5',
  search: 'M10 3a7 7 0 1 0 0 14 7 7 0 0 0 0-14Zm5 12 6 6',
  lock: 'M5 11h14v10H5zM8 11V7a4 4 0 0 1 8 0v4'
} as const;

export type IconName = keyof typeof paths;

export function Icon({ name, size = 22 }: { name: IconName; size?: number }) {
  return (
    <svg width={size} height={size} viewBox="0 0 24 24" fill="none" aria-hidden="true">
      <path d={paths[name]} stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round" />
    </svg>
  );
}

export function Brand() {
  return (
    <a className="brand" href="#/" aria-label="Почта Премиум — на главную">
      <img src="/ecosystem/assets/pochta-wordmark.png" width="269" height="39" alt="Почта России" />
      <span>Премиум</span>
    </a>
  );
}

export function ButtonLink({ to, children, secondary = false }: { to: string; children: ReactNode; secondary?: boolean }) {
  return (
    <a className={`button${secondary ? ' secondary' : ''}`} href={`#/${to}`}>
      {children}
      <Icon name="arrow" size={18} />
    </a>
  );
}

export function PageTitle({ title, children, aside }: { title: string; children?: ReactNode; aside?: ReactNode }) {
  return (
    <header className="page-title">
      <div>
        <h1 tabIndex={-1}>{title}</h1>
        {children ? <p>{children}</p> : null}
      </div>
      {aside}
    </header>
  );
}

export function Note({ children }: { children: ReactNode }) {
  return (
    <p className="note">
      <Icon name="info" size={16} />
      <span>{children}</span>
    </p>
  );
}

export function Modal({ title, children, close }: { title: string; children: ReactNode; close: () => void }) {
  const ref = useRef<HTMLDialogElement>(null);
  const id = useId();
  useEffect(() => {
    const dialog = ref.current;
    const previous = document.activeElement as HTMLElement | null;
    const overflow = document.body.style.overflow;
    dialog?.showModal();
    document.body.style.overflow = 'hidden';
    return () => {
      dialog?.close();
      document.body.style.overflow = overflow;
      previous?.focus({ preventScroll: true });
    };
  }, []);
  return (
    <dialog className="modal" ref={ref} onCancel={close} aria-labelledby={id}>
      <div className="modal-head">
        <h2 id={id}>{title}</h2>
        <button className="icon-button" type="button" aria-label="Закрыть" onClick={close}>
          <Icon name="close" />
        </button>
      </div>
      {children}
    </dialog>
  );
}

export function LoadingBlock({ label = 'Загружаем данные с сервера…', rows = 3 }: { label?: string; rows?: number }) {
  return (
    <div className="state-block loading" role="status" aria-live="polite">
      <span className="state-spinner" aria-hidden="true" />
      <div>
        <strong>{label}</strong>
        <div className="skeleton-rows">
          {Array.from({ length: rows }, (_, index) => (
            <i key={index} />
          ))}
        </div>
      </div>
    </div>
  );
}

export function ErrorBlock({
  error,
  onRetry,
  title,
  context
}: {
  error: ApiError | null;
  onRetry?: () => void;
  title?: string;
  context?: string;
}) {
  if (!error) return null;
  return (
    <div className="state-block error-box" role="alert">
      <Icon name="info" size={20} />
      <div>
        <strong>{title ?? errorTitle(error)}</strong>
        <p>{error.message}</p>
        {context ? <p className="muted">{context}</p> : null}
        <p className="muted">
          Код: <code>{error.code}</code>
          {error.status ? ` · HTTP ${error.status}` : null}
        </p>
        {onRetry ? (
          <button className="button secondary" type="button" onClick={onRetry}>
            Повторить запрос
            <Icon name="arrow" size={18} />
          </button>
        ) : null}
      </div>
    </div>
  );
}

/** Honest state for flows whose contract endpoint is not published by the backend yet. */
export function UnavailableBlock({ title, reason, request }: { title: string; reason: string; request?: string }) {
  return (
    <div className="state-block unavailable" role="status">
      <Icon name="lock" size={20} />
      <div>
        <strong>{title}</strong>
        <p>{reason}</p>
        {request ? <p className="muted">Запрос интеграции: <code>{request}</code></p> : null}
        <p className="muted">Кнопка действия недоступна, потому что сервер не подтверждает операцию. Успех не имитируется.</p>
      </div>
    </div>
  );
}

export function EmptyBlock({ title, children }: { title: string; children?: ReactNode }) {
  return (
    <div className="state-block empty">
      <Icon name="info" size={20} />
      <div>
        <strong>{title}</strong>
        {children ? <p className="muted">{children}</p> : null}
      </div>
    </div>
  );
}

export function Field({ label, children, hint }: { label: string; children: ReactNode; hint?: string }) {
  return (
    <label className="field">
      <span>{label}</span>
      {children}
      {hint ? <small className="muted">{hint}</small> : null}
    </label>
  );
}

export function StatusPill({ children, tone = 'success' }: { children: ReactNode; tone?: 'success' | 'neutral' | 'warn' }) {
  return <span className={`status${tone === 'success' ? '' : tone === 'neutral' ? ' neutral' : ' warn'}`}>{children}</span>;
}

export function FactRow({ label, children }: { label: string; children: ReactNode }) {
  return (
    <div className="fact-row">
      <span>{label}</span>
      <strong>{children}</strong>
    </div>
  );
}
