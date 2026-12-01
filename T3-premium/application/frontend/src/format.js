/** Formatting helpers. Money always arrives as integer kopecks from the server. */

const ruble = new Intl.NumberFormat('ru-RU', { maximumFractionDigits: 0 });

export function money(kop) {
  if (kop === null || kop === undefined || Number.isNaN(Number(kop))) return '—';
  const value = Number(kop) / 100;
  const sign = value < 0 ? '−' : '';
  const base = ruble.format(Math.abs(value));
  return `${sign}${base} ₽`;
}

export function moneyExact(kop) {
  if (kop === null || kop === undefined) return '—';
  return `${(Number(kop) / 100).toFixed(2).replace('.', ',')} ₽`;
}

export function kopecks(kop) {
  return `${ruble.format(Number(kop ?? 0))} коп.`;
}

const dateFmt = new Intl.DateTimeFormat('ru-RU', { day: '2-digit', month: 'long', year: 'numeric', timeZone: 'Europe/Moscow' });
const dateTimeFmt = new Intl.DateTimeFormat('ru-RU', { day: '2-digit', month: 'long', hour: '2-digit', minute: '2-digit', timeZone: 'Europe/Moscow' });
const dayFmt = new Intl.DateTimeFormat('ru-RU', { day: '2-digit', month: 'short', timeZone: 'Europe/Moscow' });

function toDate(value) {
  if (value === null || value === undefined) return null;
  if (typeof value === 'number') return new Date(value);
  const parsed = Date.parse(value);
  return Number.isNaN(parsed) ? null : new Date(parsed);
}

export function dateLong(value) {
  const date = toDate(value);
  return date ? dateFmt.format(date) : '—';
}

export function dateTime(value) {
  const date = toDate(value);
  return date ? `${dateTimeFmt.format(date)} МСК` : '—';
}

export function dateShort(value) {
  const date = toDate(value);
  return date ? dayFmt.format(date) : '—';
}

export function percentFromBp(bp) {
  if (bp === null || bp === undefined) return '—';
  return `${(Number(bp) / 100).toFixed(1).replace('.', ',')} %`;
}

export const PLAN_LABELS = { home: 'Премиум Дом', business: 'Премиум Бизнес' };

export const SUBSCRIPTION_STATUS = {
  active: 'Действует',
  paused: 'На паузе',
  canceled: 'Отменена',
  expired: 'Завершена',
  withdrawn: 'Расторгнута'
};

export const ALLOWANCE_KIND = { storage: 'Хранение', packaging: 'Упаковка', pickup: 'Забор', remedy: 'Сервисная гарантия' };

export const ALLOWANCE_STATUS = { available: 'Доступно', active: 'Активировано', exhausted: 'Израсходовано', void: 'Недоступно' };

export const RESERVATION_STATUS = {
  booked: 'Забронировано',
  served: 'Обслужено',
  operator_miss: 'Сбой оператора',
  seller_fault: 'Ошибка отправителя',
  canceled: 'Отменено'
};

export const RETURN_STATUS = {
  received: 'Принят',
  graded: 'Оценён',
  reconciled: 'Сверен'
};

export const QUOTE_OUTCOME = {
  buy: 'Подписка окупается',
  refuse: 'От подписки стоит отказаться',
  'no-subscription': 'Подписка не нужна',
  one_time: 'Разовая покупка',
  defer: 'Отложить покупку'
};

export const EVIDENCE_CLASS = {
  verified: 'проверено',
  design: 'проектное решение',
  assumption: 'допущение',
  synthetic: 'синтетические данные'
};

export const ERROR_TEXT = {
  UNAUTHENTICATED: 'Нужен вход в демонстрационный профиль',
  FORBIDDEN: 'Недостаточно прав для этого действия',
  NOT_FOUND: 'Объект не найден или недоступен вашей организации',
  STALE_QUOTE: 'Расчёт устарел. Повторите расчёт и подтвердите новую цену',
  TERMS_CHANGED: 'Условия или состояние подписки изменились. Обновите данные',
  IDEMPOTENCY_MISMATCH: 'Повтор с другим содержимым отклонён сервером',
  INVALID_INPUT: 'Проверьте заполненные поля',
  CAPACITY_FULL: 'Окно уже заполнено',
  CAP_EXHAUSTED: 'Лимит услуги в этом периоде исчерпан',
  RIGHTS_DENIED: 'Права на это действие не подтверждены',
  NOT_DUE: 'Действие недоступно в текущем состоянии подписки',
  CONFLICT: 'Состояние изменилось, обновите страницу',
  NETWORK: 'Сервер недоступен',
  INTERNAL: 'Внутренняя ошибка сервера'
};

export function errorTitle(error) {
  if (!error) return '';
  return ERROR_TEXT[error.code] ?? error.message ?? 'Операция не выполнена';
}
