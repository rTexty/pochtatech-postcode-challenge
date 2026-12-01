import { activeGrants, hasCapability } from './auth.js';
import { caseRecommendation } from './case-evidence.js';
import { getMeta } from './db.js';
import { networkRows, financeScope, lineContext } from './services.js';
import { exactMoneySum, nowIso } from './util.js';

const openCaseStates = ['new', 'triage', 'evidence_requested', 'evidenced', 'decision_pending', 'approved', 'posted', 'declined'];

function scopeForCase(row, region) {
  return { region, facilityId: row.facility_id, accountId: row.account_id, resource: row.resource };
}

function facilityNames(db) {
  return new Map(db.prepare(`SELECT f.id, v.name, v.address FROM facilities f
    JOIN facility_versions v ON v.facility_id=f.id AND v.version=f.current_version`).all()
    .map((row) => [row.id, row]));
}

function meterVisible(db, user, meter, region) {
  const scope = { region, facilityId: meter.facility_id, accountId: meter.account_id, resource: meter.resource };
  return ['reading.submit', 'meter.read', 'meter.manage'].some((capability) => hasCapability(db, user.id, capability, scope)) ||
    (meter.account_id && ['post', 'landlord'].every((payer) => hasCapability(db, user.id, 'accounts.read', { ...scope, payer })));
}

export function operationalBrief(db, user, options = {}) {
  const now = getMeta(db, 'demoClock', nowIso());
  const region = user.region;
  const briefResource = ['water', 'electricity', 'heat', 'gas'].includes(options.resource) ? options.resource : 'water';
  const names = facilityNames(db);
  const actions = [];
  const facts = [];
  const narrative = [];
  const grants = activeGrants(db, user.id);
  const has = (capability, scope = { region }) => hasCapability(db, user.id, capability, scope) || grants.some((grant) => grant.capability === capability);

  if (has('network.read') || has('case.manage') || has('triage.read') || has('triage.queue.read')) {
    const rows = networkRows(db,user,{resource:briefResource,all:'1'}).items;
    const cases = db.prepare(`SELECT c.*, f.region FROM cases c JOIN facilities f ON f.id=c.facility_id
      WHERE f.region=? AND c.status IN (${openCaseStates.map(() => '?').join(',')})`).all(region, ...openCaseStates)
      .filter(row => ['case.manage','triage.read','triage.queue.read'].some(cap => hasCapability(db,user.id,cap,scopeForCase(row,region))));
    const detailed = cases.filter((row) => hasCapability(db, user.id, 'case.manage', scopeForCase(row, region)))
      .sort((a, b) => {
      const priority = (row) => (row.payer === 'unknown' ? 2 : 0) + (row.status === 'evidence_requested' ? 1 : 0);
      return priority(b) - priority(a) || Math.abs(b.delta_k || 0) - Math.abs(a.delta_k || 0);
    });
    const top = detailed[0];
    const coverageGaps = rows.filter((row) => row.coverage && !row.coverage.valid).length;
    const increases = rows.filter((row) => row.increaseFlag).length;
    if (top) {
      const facility = names.get(top.facility_id);
      const recommendation = caseRecommendation(db, top);
      const evidenceCount = db.prepare("SELECT COUNT(*) AS n FROM evidence WHERE parent_kind='case' AND parent_id=?").get(top.id).n;
      actions.push({
        kind: 'case', id: top.id, severity: Math.abs(top.delta_k || 0) >= 100000 ? 'high' : 'medium',
        title: `Разобрать рост ${top.resource === 'water' ? 'воды' : 'ресурса'} в ${facility?.name || top.facility_id}`,
        amountK: top.delta_k, state: top.status, payer: top.payer, facilityId: top.facility_id, facilityName: facility?.name,
        ownerId: top.owner_id, dueAt: top.due_at, evidenceCount,
        why: top.payer === 'unknown'
          ? 'Плательщик пока не доказан: деньги нельзя отнести ни к Почте, ни к арендодателю без документов.'
          : 'Расхождение уже имеет доказуемую финансовую часть и требует решения.',
        next: top.status === 'evidence_requested'
          ? 'Допустить поступившие документы, затем выбрать экономически обоснованное действие.'
          : recommendation?.eligibility === 'propose_physical' ? 'Назначить физическое устранение и проверку эффекта.' : 'Проверить состав расхождения и зафиксировать решение.',
        cta: { label: 'Открыть разбор', path: `/cases/${top.id}` },
      });
      narrative.push(`Главный экономический вопрос сейчас — ${facility?.name || top.facility_id}: расхождение требует доказательства, прежде чем его можно признать экономией, потерей или чужой ответственностью.`);
    }
    const verification = db.prepare(`SELECT w.*, f.region FROM work w JOIN facilities f ON f.id=w.facility_id
      WHERE f.region=? AND w.state IN ('awaiting_verification','verification_insufficient') ORDER BY w.due_at`).all(region).find(row => ['work.review','work.verify'].some(cap => hasCapability(db,user.id,cap,{region,facilityId:row.facility_id})));
    if (verification) {
      const facility = names.get(verification.facility_id);
      actions.push({
        kind: 'verification', id: verification.id, severity: 'medium', title: `Проверить эффект работы в ${facility?.name || verification.facility_id}`,
        state: verification.state, facilityId: verification.facility_id, facilityName: facility?.name, dueAt: verification.due_at,
        why: 'Работа завершена, но экономия не считается доказанной, пока независимые измерения не согласованы.',
        next: 'Открыть проверку эффекта и убедиться, что доверительный интервал проходит материальный порог.',
        cta: { label: 'Открыть проверку', path: `/work/${verification.id}` },
      });
    }
    if (!top && cases.length) narrative.push('В сети есть активные дела, но текущая роль видит только очередь без финансовых деталей.');
    if (!cases.length) narrative.push('Активных финансовых расхождений в доступном контуре сейчас нет.');
    facts.push({ label: 'объекты в срезе', value: rows.length || '—' }, { label: 'рост к прошлому периоду', value: increases, tone: increases ? 'warn' : 'ok' },
      { label: 'активные дела', value: cases.length, tone: cases.length ? 'info' : 'ok' }, { label: 'пробелы покрытия', value: coverageGaps, tone: coverageGaps ? 'bad' : 'ok' });
  }

  if (has('reading.submit')) {
    const facilityIds = [...new Set(grants.flatMap((grant) => [grant.scope.facilityId, ...(Array.isArray(grant.scope.facilities) ? grant.scope.facilities : [])].filter(Boolean)))];
    const facilities = facilityIds.length ? facilityIds : db.prepare('SELECT id FROM facilities WHERE region=? ORDER BY id LIMIT 20').all(region).map((row) => row.id);
    const meters = db.prepare(`SELECT * FROM meters WHERE facility_id IN (${facilities.map(() => '?').join(',') || "''"})`).all(...facilities)
      .filter((meter) => meter.state === 'active' && meterVisible(db, user, meter, region));
    const workRows = db.prepare('SELECT * FROM work WHERE assignee_id=? AND state NOT IN (?,?,?,?) ORDER BY due_at').all(user.id, 'reviewed', 'awaiting_verification', 'verified', 'verification_insufficient');
    if (meters.length) actions.unshift({
      kind: 'readings', id: 'readings', severity: 'medium', title: `Передать показания по ${meters.length} ресурсам`,
      facilityId: meters[0].facility_id, facilityName: names.get(meters[0].facility_id)?.name,
      why: 'Эти показания станут основанием следующего расчёта; ошибка здесь потом превращается в финансовое расхождение.',
      next: 'Проверить расчётное влияние перед отправкой, затем передать только подтверждённые значения.',
      cta: { label: 'Перейти к показаниям', path: '/today' }, count: meters.length,
    });
    if (workRows[0]) {
      const facility = names.get(workRows[0].facility_id);
      actions.push({
        kind: 'work', id: workRows[0].id, severity: workRows[0].due_at < now ? 'high' : 'medium', title: `Выполнить назначенную работу в ${facility?.name || workRows[0].facility_id}`,
        state: workRows[0].state, facilityId: workRows[0].facility_id, facilityName: facility?.name, dueAt: workRows[0].due_at,
        why: 'Работа связана с доказательной цепочкой; фото и факт выполнения нужны для последующей проверки эффекта.',
        next: 'Принять работу, выполнить её и приложить фотографию результата.',
        cta: { label: 'Открыть работу', path: `/work/${workRows[0].id}` },
      });
    }
    facts.push({ label: 'показания к передаче', value: meters.length, tone: meters.length ? 'info' : 'ok' }, { label: 'назначенные работы', value: workRows.length, tone: workRows.length ? 'warn' : 'ok' });
    if (!narrative.length) narrative.push('Сегодня важнее всего не экран аналитики, а точные первичные данные: показания и подтверждение выполненных работ.');
  }

  if (['finance.propose', 'finance.approve', 'finance.post'].some((capability) => has(capability))) {
    const byState = new Map();
    const adjustments = db.prepare("SELECT * FROM adjustments WHERE state IN ('draft','approved','posted')").all();
    for (const row of adjustments) {
      const scope = financeScope(lineContext(db,row.invoice_line_id),row.payer);
      if (!hasCapability(db,user.id,'accounts.read',scope) ||
          !['finance.propose','finance.approve','finance.post'].some(cap => hasCapability(db,user.id,cap,scope))) continue;
      const prior = byState.get(row.state);
      byState.set(row.state,{state:row.state,n:(prior?.n ?? 0)+1,amount:exactMoneySum([prior?.amount ?? 0,Math.abs(row.amount_k)])});
    }
    const counts = [...byState.values()];
    const draft = counts.find((row) => row.state === 'draft');
    const approved = counts.find((row) => row.state === 'approved');
    if (draft || approved) {
      const item = draft || approved;
      actions.push({
        kind: 'finance', id: 'settlement', severity: 'medium', title: draft ? 'Проверить проект финансовой поправки' : 'Провести согласованную поправку',
        amountK: item.amount, state: item.state,
        why: 'Финансовая поправка меняет прошлый счёт, но не является физической экономией; разделение maker/checker/poster обязательно.',
        next: draft ? 'Проверить доказательство и передать независимому согласующему.' : 'Провести только при совпадении approval, документа и строки счёта.',
        cta: { label: 'Открыть финансовый контур', path: '/finance' },
      });
    }
    facts.push({ label: 'поправки в работе', value: counts.reduce((sum, row) => sum + row.n, 0), tone: counts.length ? 'info' : 'ok' });
    if (!narrative.length) narrative.push('Финансовый контур отделяет доказанную поправку прошлого счёта от физической экономии и будущей тарифной возможности.');
  }

  if (!actions.length) actions.push({
    kind: 'overview', id: 'overview', severity: 'low', title: 'Проверить текущее состояние контура',
    why: 'Для этой роли нет просроченных действий; начните с доступного операционного реестра.',
    next: 'Открыть наиболее relevantный раздел и проверить только записи, требующие решения.',
    cta: { label: 'Открыть разделы', path: '/network' },
  });

  if (!narrative.length) narrative.push('Система собрала только действия, где есть операционное или финансовое основание. Остальные данные доступны по переходу, но не выводятся первым экраном.');
  return {
    generatedAt: now,
    mode: 'deterministic_evidence_synthesis',
    title: user.role === 'employee' ? 'Что сделать в этой смене' : 'Что требует решения сейчас',
    subtitle: 'Сформировано детерминированным анализом счётов, доказательств, прав доступа и назначенных работ. Это не вымышленный AI-ответ.',
    narrative,
    facts: facts.slice(0, 4),
    actions: actions.slice(0, 3),
    guidance: [
      { step: 1, label: 'Понять главный вопрос', detail: 'Прочитайте короткий вывод, а не всю таблицу.' },
      { step: 2, label: 'Открыть одно действие', detail: 'Каждая карточка ведёт в рабочий контур с нужным контекстом.' },
      { step: 3, label: 'Проверить результат', detail: 'Финансовая запись или работа не закрывает вопрос без доказательства результата.' },
    ],
  };
}
