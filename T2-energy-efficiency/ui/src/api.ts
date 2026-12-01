export type Session = {
  userId: string;
  login: string;
  name?: string;
  role?: string;
  region?: string;
  landing?: string;
  capabilities: { capability: string; scope?: Record<string, any> }[];
  csrfToken: string;
};

export type ApiError = Error & { status?: number; payload?: any };

let session: Session | null = null;
export const setSession = (value: Session | null) => { session = value; };
export const getSession = () => session;

export async function api<T = any>(path: string, options: { method?: string; body?: any; raw?: boolean } = {}): Promise<T> {
  const headers: Record<string, string> = {};
  if (options.body !== undefined) headers['content-type'] = 'application/json';
  if (session?.csrfToken) headers['x-csrf-token'] = session.csrfToken;
  const response = await fetch(`/api${path}`, {
    method: options.method || 'GET',
    headers,
    credentials: 'same-origin',
    body: options.body === undefined ? undefined : JSON.stringify(options.body),
    cache: 'no-store',
  });
  if (options.raw) return response as T;
  const type = response.headers.get('content-type') || '';
  const payload = type.includes('json') ? await response.json() : null;
  if (!response.ok) {
    if (response.status === 401 && path !== '/session' && session) {
      setSession(null);
      window.dispatchEvent(new Event('balance-session-expired'));
    }
    const error: ApiError = new Error(payload?.error?.message || `HTTP ${response.status}`);
    error.status = response.status;
    error.payload = payload?.error;
    throw error;
  }
  return payload?.data as T;
}

export function operation(fields: Record<string, any>, expectedVersion = 0) {
  return { operationId: `re-ui-${crypto.randomUUID()}`, expectedVersion, ...fields };
}

const pending = new Map<string, any>();
export async function mutate(path: string, fields: Record<string, any>, expectedVersion = 0) {
  const key = JSON.stringify([session?.userId, path, expectedVersion, fields]);
  const body = pending.get(key) ?? operation(fields, expectedVersion);
  pending.set(key, body);
  try {
    const result = await api(path, { method: 'POST', body });
    pending.delete(key);
    return result;
  } catch (error: any) {
    if (error.status >= 400 && error.status < 500) pending.delete(key);
    throw error;
  }
}

export function useQueryString(params: Record<string, any>) {
  const search = new URLSearchParams();
  Object.entries(params).forEach(([key, value]) => {
    if (value !== undefined && value !== null && value !== '') search.set(key, String(value));
  });
  const text = search.toString();
  return text ? `?${text}` : '';
}

export const moneyK = (kopecks?: number | null) => {
  if (!Number.isFinite(kopecks as number)) return 'н/д';
  const value = Math.abs(Number(kopecks));
  return `${Number(kopecks) < 0 ? '−' : ''}${Math.floor(value / 100).toLocaleString('ru-RU')},${String(value % 100).padStart(2, '0')} ₽`;
};

export const quantity = (value: any, unit?: string | null) => {
  if (value === null || value === undefined || value === '') return 'н/д';
  const numeric = Number(value);
  const rendered = Number.isFinite(numeric) ? numeric.toLocaleString('ru-RU', { maximumFractionDigits: 2 }) : String(value);
  return `${rendered}${unit ? ` ${unitName(unit)}` : ''}`;
};

export const unitName = (unit?: string | null) => ({ m3: 'м³', kWh: 'кВт·ч', Gcal: 'Гкал', GJ: 'ГДж' } as Record<string, string>)[unit || ''] || unit || '';

export const dateTime = (value?: string | null) => {
  if (!value) return 'н/д';
  try { return new Date(value).toLocaleString('ru-RU', { dateStyle: 'short', timeStyle: 'short' }); }
  catch { return value; }
};

export const day = (value?: string | null) => {
  if (!value) return 'н/д';
  try { return new Date(value).toLocaleDateString('ru-RU'); }
  catch { return value; }
};

export const resourceName = (key?: string | null) => ({ electricity: 'Электричество', water: 'Вода', heat: 'Тепло', gas: 'Газ' } as Record<string, string>)[key || ''] || key || '—';
export const payerName = (key?: string | null) => ({ post: 'Почта России', landlord: 'Арендодатель', unknown: 'Не определён' } as Record<string, string>)[key || ''] || key || 'не определён';
export const branchTypeName = (key?: string | null) => ({ 'post-office': 'отделение', 'sorting-center': 'сортировочный центр' } as Record<string,string>)[key || ''] || key || '—';
export const regionName = (key?: string | null) => ({ north: 'северный регион', south: 'южный регион' } as Record<string,string>)[key || ''] || key || '—';
export const evidenceSourceName = (key?: string | null) => ({ meter_registry: 'реестр счётчиков', contract: 'договор', inspection: 'обследование' } as Record<string,string>)[key || ''] || key || 'нет источника';
export const stateName = (key?: string | null) => ({
  frozen: 'зафиксировано', received: 'получен', replayed: 'воспроизведён', new: 'новое', triage: 'разбор', evidence_requested: 'запрошены доказательства', evidenced: 'есть доказательства',
  decision_pending: 'решение', approved: 'одобрено', declined: 'отклонено', referred: 'передано', closed: 'закрыто',
  planned: 'запланировано', acknowledged: 'принято', completed: 'выполнено', reviewed: 'проверено',
  awaiting_verification: 'ждёт проверки эффекта', verified: 'эффект подтверждён', verification_insufficient: 'недостаточно данных',
  draft: 'черновик', published: 'опубликовано', retired: 'выведено', active: 'активно', proposed: 'проект', posted: 'проведено', disputed: 'спор', accepted: 'принято', held: 'удержано', rejected: 'отклонено', insufficient: 'недостаточно данных', unknown: 'неизвестно', applicable: 'применим', not_applicable: 'не применим'
} as Record<string, string>)[key || ''] || key || '—';

export function errorText(error: any) {
  const fields = error?.payload?.details?.fields?.map((f: any) => `${f.field}: ${f.reason}`).join(' · ');
  if (error?.status === 409) return `Конфликт версии или состояния. ${error?.payload?.message || error.message}`;
  return [error?.payload?.message || error?.message || 'Ошибка', fields].filter(Boolean).join(' · ');
}

export function hasCapability(capability: string, scope?: Record<string, any>) {
  return Boolean(session?.capabilities?.some((grant) => {
    if (grant.capability !== capability) return false;
    if (!scope) return true;
    return Object.entries(grant.scope || {}).every(([key, value]) => {
      const actualKey = ({ facilities: 'facilityId', accounts: 'accountId' } as Record<string, string>)[key] || key;
      const actual = scope[actualKey];
      return value == null || (Array.isArray(value) ? value.includes(actual) : actual === value);
    });
  }));
}
