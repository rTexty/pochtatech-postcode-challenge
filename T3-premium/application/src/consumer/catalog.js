// Versioned consumer plan catalog for the v2 membership engine.
// scenarioKey 'breakthrough-2026-12-demo' is the labeled demonstration ladder.
// 'adjudicated-2026-11' is exposed only as a read-only descriptor pointing at
// the legacy /api/checkout contract; this engine never reprices it.

export const CONSUMER_CATALOG_VERSION = 'consumer-catalog-2026-12-01-e2-1';
export const BREAKTHROUGH_SCENARIO = 'breakthrough-2026-12-demo';
export const ADJUDICATED_SCENARIO = 'adjudicated-2026-11';

export const PHYSICAL_SERVICE_COST_KOP = 4650; // 42.00 print+delivery + 4.50 digital handling (scenario assumption)
export const EARLY_ACTIVATION_COPAY_KOP = 3000;
export const TOKEN_MILLI_PER_SERVICE = 3000;
export const TOKEN_MILLI_PER_START_PERIOD = 1000; // 1/3 of a physical service per paid month
export const TOKEN_MILLI_PER_FAMILY_PERIOD = 3000; // one physical service per paid month
export const C2C_ACCESS_PRICE_KOP = 9900;
export const QUOTE_TTL_MS = 30 * 60 * 1000;
export const MAX_POSTCARD_TEXT = 240;
export const WEIGHT_TOLERANCE_BP = 500; // ±5 % control-weight rule

const E = (evidenceClass, source) => ({ evidenceClass, source });

export const BREAKTHROUGH_PLANS = [
  {
    id: 'free', name: 'Базовый Почта ID', priceKop: 0, period: 'none',
    rights: [], recurring: false,
    detail: 'Обычный личный кабинет: отслеживание, ПЭП, электронные письма. Подписка не нужна.',
    evidence: E('design', 'breakthrough KF-T3-03 · baseline trajectory'),
  },
  {
    id: 'once', name: 'По случаю', priceKop: 7900, period: 'one_time',
    rights: [
      { kind: 'storage_extension', units: 30, unit: 'days' },
      { kind: 'forwarding', units: 1, unit: 'batch' },
    ],
    recurring: false,
    detail: 'Разовый пакет к отъезду или переезду: продление хранения и пакетная переадресация. Физическая открытка и C2C-защита — отдельно.',
    evidence: E('design', 'breakthrough KF-T3-03 · 79 ₽ one-time package'),
  },
  {
    id: 'start', name: 'Премиум Старт', priceKop: 2900, period: 'month',
    billingPeriods: ['month'],
    rights: [{ kind: 'physical_service', vestingMilliPerPeriod: TOKEN_MILLI_PER_START_PERIOD }],
    earlyActivationCopayKop: EARLY_ACTIVATION_COPAY_KOP,
    recurring: true,
    detail: '1/3 физической услуги (открытка / визит / упаковка) за каждый оплаченный месяц. Досрочный выпуск в первом месяце — с доплатой 30 ₽. Отмена в любой день по ст. 32 ЗоЗПП.',
    evidence: E('design', 'breakthrough KF-T3-03 · vesting 1/3 + early co-pay'),
  },
  {
    id: 'family', name: 'Семья и Сделки C2C', priceKop: 14900, period: 'month',
    billingPeriods: ['month', 'year'],
    yearPriceKop: 149000,
    maxMembers: 4,
    rights: [
      { kind: 'physical_service', vestingMilliPerPeriod: TOKEN_MILLI_PER_FAMILY_PERIOD },
      { kind: 'c2c_access', unitsPerPeriod: 1 },
      { kind: 'care_visit', unitsPerPeriod: 1 },
      { kind: 'beacon', unitsPerPeriod: 1 },
    ],
    recurring: true,
    detail: 'Одна физическая услуга в месяц, цифровая опись ф. 107 для C2C-сделок, семейный круг заботы до 4 близких, анти-мошеннический маячок. Плательщик и получатель — разные роли с раздельными согласиями.',
    evidence: E('design', 'breakthrough KF-T3-01/KF-T3-02 · 149 ₽ family+C2C'),
  },
];

export const ADJUDICATED_PLANS = [
  {
    id: 'home', name: 'Премиум Дом', priceKop: 2900, period: 'month',
    engine: 'legacy',
    detail: 'Действующий согласованный тариф: 29 ₽/мес, льготы хранения/упаковки/забора по винтажам. Оформление — через действующий /api/checkout.',
    evidence: E('verified', 'adjudicated-2026-11 backend contract'),
  },
  {
    id: 'business', name: 'Премиум Бизнес', priceKop: 90000, period: 'month',
    additionalLocationKop: 45000,
    engine: 'legacy',
    detail: 'Действующий согласованный корпоративный тариф: 900 ₽ первый филиал + 450 ₽ каждый следующий.',
    evidence: E('verified', 'adjudicated-2026-11 backend contract'),
  },
];

export function plansForScenario(scenarioKey) {
  if (scenarioKey === BREAKTHROUGH_SCENARIO) return BREAKTHROUGH_PLANS;
  if (scenarioKey === ADJUDICATED_SCENARIO) return ADJUDICATED_PLANS;
  return null;
}

export function planById(scenarioKey, planId) {
  return plansForScenario(scenarioKey)?.find((p) => p.id === planId) ?? null;
}

// Dimensional weight per Приказ № 308-п: billable = max(physical, volume * 200 kg/m³).
// Inputs in integer grams / integer centimeters; returns integer grams, half-up.
export function billableWeightGrams(weightGrams, dimsCm) {
  if (!Number.isSafeInteger(weightGrams) || weightGrams <= 0) {
    const err = new Error('weightGrams must be a positive safe integer');
    err.code = 'INVALID_INPUT'; err.field = 'weightGrams'; throw err;
  }
  if (dimsCm === null || dimsCm === undefined) return weightGrams;
  if (!Array.isArray(dimsCm) || dimsCm.length !== 3 || !dimsCm.every((d) => Number.isSafeInteger(d) && d > 0 && d <= 400)) {
    const err = new Error('dimsCm must be [length,width,height] positive integer centimeters');
    err.code = 'INVALID_INPUT'; err.field = 'dimsCm'; throw err;
  }
  const volumeCm3 = dimsCm[0] * dimsCm[1] * dimsCm[2];
  // grams = volumeCm3 * 200 kg/m³ → cm3 / 5 grams, rounded half up
  const dimGrams = Math.floor(volumeCm3 / 5) + (volumeCm3 % 5 >= 3 ? 1 : 0);
  return Math.max(weightGrams, dimGrams);
}
