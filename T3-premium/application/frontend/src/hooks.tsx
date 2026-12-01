import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode
} from 'react';
import { api } from './client';
import { ApiError } from './api.js';

export type Session = {
  actorId: string | null;
  role: string | null;
  householdId: string | null;
  firmId: string | null;
  locationIds: string[];
  clockAt: string;
  csrfToken?: string;
};

export type Workspace = 'anonymous' | 'consumer' | 'corporate' | 'admin';

export function workspaceOf(session: Session | null): Workspace {
  if (!session?.actorId) return 'anonymous';
  if (session.role === 'post_admin') return 'admin';
  if (session.householdId) return 'consumer';
  if (session.firmId) return 'corporate';
  return 'anonymous';
}

type SessionState = {
  status: 'loading' | 'ready' | 'error';
  session: Session | null;
  error: Error | null;
  workspace: Workspace;
  revision: number;
  login: (fixtureKey: string) => Promise<Session>;
  logout: () => Promise<void>;
  reload: () => Promise<void>;
  invalidate: () => void;
  notify: (message: string, kind?: 'status' | 'error') => void;
  notice: { message: string; kind: 'status' | 'error' } | null;
  dismiss: () => void;
};

const SessionContext = createContext<SessionState | null>(null);

export function SessionProvider({ children }: { children: ReactNode }) {
  const [status, setStatus] = useState<'loading' | 'ready' | 'error'>('loading');
  const [session, setSession] = useState<Session | null>(null);
  const [error, setError] = useState<Error | null>(null);
  const [revision, setRevision] = useState(0);
  const [notice, setNotice] = useState<{ message: string; kind: 'status' | 'error' } | null>(null);
  const mounted = useRef(true);

  const applySession = useCallback((next: Session | null) => {
    setSession(next);
    setStatus('ready');
    setError(null);
  }, []);

  const reload = useCallback(async () => {
    try {
      const next = (await api.session()) as unknown as Session;
      if (!mounted.current) return;
      applySession(next);
    } catch (caught) {
      if (!mounted.current) return;
      // A failing session probe means the API itself is not reachable. We keep
      // the previous identity instead of pretending the user is logged out.
      setError(caught as Error);
      setStatus(session ? 'ready' : 'error');
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [applySession, session]);

  useEffect(() => {
    mounted.current = true;
    void reload();
    return () => {
      mounted.current = false;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const login = useCallback(async (fixtureKey: string) => {
    const next = (await api.login(fixtureKey)) as unknown as Session;
    applySession(next);
    setRevision((value) => value + 1);
    return next;
  }, [applySession]);

  const logout = useCallback(async () => {
    await api.logout();
    applySession(null);
    setRevision((value) => value + 1);
  }, [applySession]);

  const invalidate = useCallback(() => setRevision((value) => value + 1), []);
  const notify = useCallback((message: string, kind: 'status' | 'error' = 'status') => setNotice({ message, kind }), []);
  const dismiss = useCallback(() => setNotice(null), []);

  const value = useMemo<SessionState>(
    () => ({
      status,
      session,
      error,
      workspace: workspaceOf(session),
      revision,
      login,
      logout,
      reload,
      invalidate,
      notify,
      notice,
      dismiss
    }),
    [status, error, session, revision, login, logout, reload, invalidate, notify, notice, dismiss]
  );

  return <SessionContext.Provider value={value}>{children}</SessionContext.Provider>;
}

export function useSession() {
  const context = useContext(SessionContext);
  if (!context) throw new Error('useSession must be used inside SessionProvider');
  return context;
}

export type Resource<T> = {
  data: T | null;
  error: ApiError | null;
  loading: boolean;
  reload: () => void;
  /** true while a background refresh runs and previous data is still shown */
  refreshing: boolean;
};

/**
 * Server-driven read. Keeps the last successful payload visible during a
 * background refresh so the UI never flashes empty, and exposes the real error
 * object so callers can render access-denied or unavailable states honestly.
 */
export function useResource<T>(
  loader: () => Promise<T>,
  deps: unknown[],
  { enabled = true, refreshOnMutation = true }: { enabled?: boolean; refreshOnMutation?: boolean } = {}
): Resource<T> {
  const { revision } = useSession();
  const [data, setData] = useState<T | null>(null);
  const [error, setError] = useState<ApiError | null>(null);
  const [loading, setLoading] = useState(enabled);
  const [ticket, setTicket] = useState(0);
  const loaderRef = useRef(loader);
  loaderRef.current = loader;
  const revisionSeen = useRef(revision);
  const [hasData, setHasData] = useState(false);

  useEffect(() => {
    if (!enabled) return undefined;
    let cancelled = false;
    setLoading(true);
    loaderRef
      .current()
      .then((result) => {
        if (cancelled) return;
        setData(result);
        setError(null);
        setHasData(true);
      })
      .catch((caught) => {
        if (cancelled) return;
        setError(caught instanceof ApiError ? caught : new ApiError(0, 'INTERNAL', String(caught?.message ?? caught), {}));
      })
      .finally(() => {
        if (!cancelled) setLoading(false);
      });
    return () => {
      cancelled = true;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [enabled, ticket, ...deps, refreshOnMutation ? revision : 0]);

  useEffect(() => {
    revisionSeen.current = revision;
  }, [revision]);

  const reload = useCallback(() => setTicket((value) => value + 1), []);
  return { data, error, loading: loading && !hasData, reload, refreshing: loading && hasData };
}

export type Action<T> = {
  run: () => Promise<T | null>;
  pending: boolean;
  error: ApiError | null;
  data: T | null;
  reset: () => void;
};

/**
 * A write with a stable idempotency key. Retrying the same action reuses the key
 * so the server replays its receipt instead of charging or granting twice.
 */
export function useAction<T>(executor: (idem: string) => Promise<T>, { onDone }: { onDone?: (result: T) => void } = {}): Action<T> {
  const { invalidate } = useSession();
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<ApiError | null>(null);
  const [data, setData] = useState<T | null>(null);
  const keyRef = useRef<string | null>(null);
  const executorRef = useRef(executor);
  executorRef.current = executor;
  const doneRef = useRef(onDone);
  doneRef.current = onDone;

  const run = useCallback(async () => {
    if (!keyRef.current) {
      keyRef.current = globalThis.crypto?.randomUUID?.() ?? `${Date.now()}`;
    }
    setPending(true);
    setError(null);
    try {
      const result = await executorRef.current(keyRef.current);
      setData(result);
      invalidate();
      doneRef.current?.(result);
      keyRef.current = null;
      return result;
    } catch (caught) {
      setError(caught instanceof ApiError ? caught : new ApiError(0, 'INTERNAL', String(caught?.message ?? caught), {}));
      return null;
    } finally {
      setPending(false);
    }
  }, [invalidate]);

  const reset = useCallback(() => {
    setError(null);
    setData(null);
    keyRef.current = null;
  }, []);

  return { run, pending, error, data, reset };
}

export function useHashRoute() {
  const read = () => decodeURIComponent(location.hash.replace(/^#\/?/, '').split('?')[0].replace(/\/$/, ''));
  const [route, setRoute] = useState(read);
  const [query, setQuery] = useState(() => new URLSearchParams(location.hash.split('?')[1] ?? ''));
  useEffect(() => {
    const onChange = () => {
      setRoute(read());
      setQuery(new URLSearchParams(location.hash.split('?')[1] ?? ''));
      window.scrollTo(0, 0);
    };
    window.addEventListener('hashchange', onChange);
    return () => window.removeEventListener('hashchange', onChange);
  }, []);
  return { route, query, navigate: (to: string) => { location.hash = `#/${to}`; } };
}
