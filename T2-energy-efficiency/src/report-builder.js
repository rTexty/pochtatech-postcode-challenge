import { networkRows, reportingPeriods } from './services.js';
import { getMeta } from './db.js';
import { nowIso, validationError } from './util.js';

const resources = {
  water: ['вода', 'воды', 'воду', 'water'],
  electricity: ['электр', 'электроэнерг', 'electric'],
  heat: ['тепл', 'heat'],
  gas: ['газ', 'gas'],
};
const resourceTitles = { water: 'Вода', electricity: 'Электричество', heat: 'Тепло', gas: 'Газ' };
function text(prompt) { return String(prompt || '').toLowerCase(); }
function detectResource(prompt) {
  const value = text(prompt);
  for (const [resource, needles] of Object.entries(resources)) if (needles.some((needle) => value.includes(needle))) return resource;
  return null;
}
function detectKind(prompt, prior) {
  const value = text(prompt);
  if (/пропуск|пробел|missing|нет данных|не хватает|недоста/.test(value)) return 'coverage';
  if (/сравн|compare|изменени|рост|динамик/.test(value) || prior?.kind === 'compare') return 'compare';
  if (/расхожден|дельт|долг|потер/.test(value)) return 'cases';
  return prior?.kind || 'compare';
}
function detectRefinements(prompt, prior) {
  const value = text(prompt);
  const chart = /график|chart|диаграмм|столб/.test(value) || prior?.chart;
  const difference = /разниц|difference|дельт|изменени/.test(value) || prior?.difference;
  const top = Number((value.match(/(?:первы[ех]|top|топ)\s*(\d+)/i) || [])[1]) || prior?.top || null;
  return { chart: Boolean(chart), difference: Boolean(difference), top };
}
function rub(kopecks) { return kopecks === null || kopecks === undefined ? null : kopecks / 100; }
function metric(row, key) {
  if (key === 'quantity') return row.quantity === null || row.quantity === undefined ? null : Number(row.quantity);
  return rub(row.payableK);
}
function sortedRows(rows) {
  return [...rows].sort((a, b) => Math.abs(b.deltaK || 0) - Math.abs(a.deltaK || 0) || String(a.name).localeCompare(String(b.name), 'ru'));
}
export function buildReport(db, user, body) {
  const prompt = String(body.prompt || '').trim();
  if (!prompt) throw Object.assign(new Error('Введите вопрос для построения отчёта'), { status: 400 });
  const prior = body.reportState && typeof body.reportState === 'object' ? body.reportState : null;
  const kind = detectKind(prompt, prior);
  let resource = detectResource(prompt) || prior?.resource || null;
  if (!resource && kind === 'coverage') {
    return {
      status: 'clarification', kind, resource: null,
      question: 'Какой ресурс использовать для анализа пропусков данных?',
      choices: [
        { id: 'water', label: 'WATER | Вода' }, { id: 'electricity', label: 'ELECTRIC | Электричество' }, { id: 'heat', label: 'HEAT | Тепло' },
      ],
      explanation: 'Система не делает предположение вместо пользователя: от выбранного ресурса зависят счётчики, покрытие и финансовый смысл отчёта.',
    };
  }
  resource = resource || 'water';
  const refinement = detectRefinements(prompt, prior);
  if (!Object.hasOwn(resources,resource)) throw validationError('resource','unknown resource');
  const periods = Object.fromEntries(Object.entries(reportingPeriods(db)).map(([key,fallback]) =>
    [key,body.period?.[key] ?? prior?.period?.[key] ?? fallback]));
  const base = networkRows(db, user, { resource, ...periods, all: '1' }).items || [];
  let rows;
  let columns;
  let title;
  let explanation;
  if (kind === 'coverage') {
    rows = base.filter((row) => row.coverage.applicable).map((row) => ({
      object: row.name, resource: resourceTitles[resource], missingDays: row.coverage.valid ? 0 : null,
      missingPeriods: row.coverage.valid ? 0 : 1, state: row.coverage.valid ? 'данные полные' : 'пропуск периода', quantity: metric(row, 'quantity'), cost: metric(row, 'cost'),
    })).sort((a, b) => b.missingPeriods - a.missingPeriods || a.object.localeCompare(b.object, 'ru'));
    columns = [
      { key: 'missingDays', label: 'Пропущено дней', numeric: true }, { key: 'missingPeriods', label: 'Периодов с пропуском', numeric: true },
      { key: 'object', label: 'Объект' }, { key: 'state', label: 'Статус' }, { key: 'quantity', label: 'Потребление', numeric: true }, { key: 'cost', label: 'Начислено, ₽', numeric: true },
    ];
    title = `Отчёт о пропусках данных · ${resourceTitles[resource].toLowerCase()}`;
    explanation = `Показаны применимые объекты региона и выделены строки, где текущий расчётный период не имеет достаточного покрытия. Отчёт построен из фактических network facts и live overrides, а не из предположений.`;
  } else if (kind === 'cases') {
    rows = sortedRows(base.filter((row) => row.deltaK !== null)).map((row) => ({
      object: row.name, resource: resourceTitles[resource], currentCost: metric(row, 'cost'), delta: rub(row.deltaK), quantity: metric(row, 'quantity'),
      state: row.caseStatus ? 'активный разбор' : row.deltaK > 0 ? 'рост без дела' : 'без роста', payer: row.casePayer || '',
    }));
    columns = [
      ...(refinement.difference ? [{ key: 'delta', label: 'Разница, ₽', numeric: true }] : []),
      { key: 'object', label: 'Объект' }, { key: 'currentCost', label: 'Начислено, ₽', numeric: true }, { key: 'quantity', label: 'Потребление', numeric: true }, { key: 'state', label: 'Статус' },
    ];
    title = `Финансовые расхождения по объектам · ${resourceTitles[resource].toLowerCase()}`;
    explanation = 'Сравнивает начисления текущего и предыдущего периодов и связывает рост с активными делами. Плательщик показывается только там, где роль имеет право видеть экономику дела.';
  } else {
    rows = sortedRows(base.filter((row) => row.coverage.applicable)).map((row) => ({
      object: row.name, division: row.type === 'post-office' ? 'Отделения' : 'Сортировочные центры', currentCost: metric(row, 'cost'),
      delta: rub(row.deltaK), quantity: metric(row, 'quantity'), perM2: row.perM2 === null || row.perM2 === undefined ? null : Math.round(Number(row.perM2) * 100) / 100, state: row.increaseFlag ? 'рост >10%' : row.coverage.valid ? 'стабильно' : 'недостаточно данных',
    }));
    columns = [
      ...(refinement.difference ? [{ key: 'delta', label: 'Разница, ₽', numeric: true }] : []),
      { key: 'object', label: 'Объект' }, { key: 'division', label: 'Дивизион' }, { key: 'currentCost', label: 'Текущий период, ₽', numeric: true },
      { key: 'quantity', label: 'Потребление', numeric: true }, { key: 'perM2', label: 'На м²', numeric: true }, { key: 'state', label: 'Статус' },
    ];
    title = `Сравнение стоимости по объектам · ${resourceTitles[resource].toLowerCase()}`;
    explanation = `Одна строка на объект: начисления и потребление за ${periods.periodFrom.slice(0, 7)} сопоставлены с ${periods.compareFrom.slice(0, 7)}. Расчёт повторяем: один и тот же вопрос возвращает один и те же строки при неизменных данных.`;
  }
  const totalRows = rows.length;
  if (refinement.top) rows = rows.slice(0, refinement.top);
  const visibleRows = rows.slice(0, 500);
  const costKeys = ['currentCost', 'delta', 'cost'];
  const inaccessible = costKeys.filter((key) => columns.some((column) => column.key === key) && visibleRows.every((row) => row[key] === null || row[key] === undefined));
  if (inaccessible.length) {
    columns = columns.filter((column) => !inaccessible.includes(column.key));
    explanation += ' Финансовые величины недоступны этой роли, поэтому отчёт построен по физическим измерениям и состоянию данных — система не показывает пустые колонки.';
  }
  const changes = [];
  if (prior) {
    const deltaVisible = columns.some((column) => column.key === 'delta');
    if (refinement.difference && !prior.difference && deltaVisible) changes.push('добавлена колонка разницы и сортировка по ней');
    if (refinement.chart && !prior.chart) changes.push('добавлена столбчатая диаграмма');
    if (refinement.top && refinement.top !== prior.top) changes.push(`оставлены первые ${refinement.top} строк`);
  }
  const first = visibleRows[0];
  const metricKey = ['delta', 'currentCost', 'missingDays', 'quantity'].find((key) => columns.some((column) => column.key === key) && first && first[key] !== null && first[key] !== undefined);
  const metricLabel = metricKey ? columns.find((column) => column.key === metricKey)?.label : null;
  const factsLine = first && metricKey
    ? `Возвращено ${visibleRows.length} из ${totalRows} строк. Первая: ${first.object} (${metricLabel} = ${Number(first[metricKey]).toLocaleString('ru-RU', { maximumFractionDigits: 2 })}).`
    : `Возвращено ${visibleRows.length} из ${totalRows} строк.`;
  const answer = changes.length ? `Отчёт изменён: ${changes.join(', ')}. Метод и источники не изменились.` : explanation;
  return {
    status: 'report', kind, resource, title, explanation, answer, factsLine, columns, rows: visibleRows, totalRows,
    period: periods, generatedAt: getMeta(db, 'demoClock', nowIso()), chart: refinement.chart, difference: refinement.difference, top: refinement.top,
    generatedNote: `Источник: network facts, счета, показания и правила доступа текущей роли.`,
    reportState: { kind, resource, chart: refinement.chart, difference: refinement.difference, top: refinement.top, period: periods },
    actions: ['save', 'rerun', 'export_csv'],
  };
}
