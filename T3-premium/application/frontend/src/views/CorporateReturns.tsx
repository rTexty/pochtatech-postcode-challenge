import { useState } from 'react';
import { api } from '../client';
import { useResource, useSession } from '../hooks';
import { entity, JourneyForm, NumberField, TextField, value } from '../JourneyForm';
import { ErrorBlock, StatusPill } from '../ui';
import { dateTime, money } from '../format';

const PATH = '/api/v2/corporate/returns';
const DISPLAY_LIMIT = 20;
type Location = { id: string; label: string };
type Return = {
  id: string; sourceRef: string; sku: string; itemIdentity: string; locationId: string; scenarioKey: string;
  states: { postalAcceptance: string; merchantGoodsDecision: string; buyerRefundExternal: string; postalServiceBilling: string };
  fulfillmentPath: string; evidenceCount: number; grade: { grade: string; quarantined: boolean } | null;
  merchantDecision: { decision: string } | null;
  interception: { status: string; failureReasons: { code: string; message: string }[]; reserveExpiresAt: string | null; merchantBenefitKop: number } | null;
};

export function ScenarioField() {
  return <label className="field">Учебный сценарий<select name="scenario">
    <option value="adjudicated-2026-11">Основной · обычный маршрут</option>
    <option value="breakthrough-2026-12-demo">Breakthrough · демонстрация</option>
  </select></label>;
}

function ReturnIntake({ locations }: { locations: Location[] }) {
  return <JourneyForm path={`${PATH}/intake`} label="Принять возврат на оценку" fields={(f) => ({
    scenarioKey: value(f, 'scenario'), locationId: value(f, 'location'), sourceRef: value(f, 'source'),
    sku: value(f, 'sku'), itemIdentity: value(f, 'identity'), quantity: 1, declaredCondition: value(f, 'condition'),
    declaredWeightGram: Number(value(f, 'declared')), buyerRefundStatus: 'pending',
    postalServiceFeeKop: Number(value(f, 'fee')), acceptanceEvidenceRef: value(f, 'evidence')
  })}>
    <ScenarioField />
    <label className="field">Площадка приёмки<select name="location">{locations.map((l) => <option key={l.id} value={l.id}>{l.label}</option>)}</select></label>
    <label className="field">Источник RMA<input name="source" required maxLength={120} pattern="[A-Za-z0-9][A-Za-z0-9._:\\-]{0,119}" /></label>
    <TextField label="Артикул SKU" name="sku" />
    <TextField label="Идентификатор предмета" name="identity" max={240} />
    <label className="field">Состояние при приёмке<select name="condition">
      <option value="unknown">Неизвестно</option><option value="unopened">Не вскрыт</option>
      <option value="opened">Вскрыт</option><option value="damaged">Повреждён</option>
    </select></label>
    <NumberField label="Заявленный вес возврата, г" name="declared" />
    <NumberField label="Учебная стоимость почтовой операции, коп." name="fee" max={Number.MAX_SAFE_INTEGER} />
    <TextField label="Ссылка или код акта приёмки" name="evidence" max={240} />
  </JourneyForm>;
}

function Candidate({ path, row, locations }: { path: string; row: Return; locations: Location[] }) {
  return <JourneyForm path={`${path}/interception`} label="Проверить перехват" fields={(f) => ({
    candidateOrder: {
      orderRef: value(f, 'order'), sku: value(f, 'sku'), itemIdentity: value(f, 'identity'),
      deliveryLocationId: value(f, 'location'), requiredBy: `${value(f, 'deadline')}:00Z`,
      originalReturnCostKop: Number(value(f, 'reverse')), localFulfillmentCostKop: Number(value(f, 'local')),
      operatorCostKop: Number(value(f, 'operator')), capacityUnits: 1
    }
  })}>
    <TextField label="Номер нового заказа" name="order" />
    <TextField label="SKU нового заказа" name="sku" initial={row.sku} />
    <TextField label="Идентификатор предмета нового заказа" name="identity" initial={row.itemIdentity} max={240} />
    <label className="field">Площадка доставки<select name="location" defaultValue={row.locationId}>{locations.map((l) => <option key={l.id} value={l.id}>{l.label}</option>)}</select></label>
    <label className="field">Крайний срок доставки (UTC)<input type="datetime-local" name="deadline" required /></label>
    <NumberField label="Затраты на обычный возврат, коп." name="reverse" />
    <NumberField label="Локальные затраты мерчанта, коп." name="local" />
    <NumberField label="Локальные затраты оператора, коп." name="operator" />
  </JourneyForm>;
}

function ReturnActions({ row, locations, writable }: { row: Return; locations: Location[]; writable: boolean }) {
  const path = entity(PATH, row.id);
  const { session } = useSession();
  const state = row.states.postalAcceptance;
  const held = row.interception?.status === 'reserved';
  const expired = held && Date.parse(row.interception?.reserveExpiresAt ?? '') <= Date.parse(session?.clockAt ?? '');
  return <details className="journey-record" open>
    <summary>{row.sourceRef} · {row.locationId} · {state}</summary>
    <p>Приёмка · {state} | Товар · {row.states.merchantGoodsDecision} | Выплата покупателю · {row.states.buyerRefundExternal} | Биллинг · {row.states.postalServiceBilling}</p>
    <p>Маршрут · {row.fulfillmentPath} | Доказательств · {row.evidenceCount} | Сценарий · {row.scenarioKey}</p>
    {row.grade && <p>Класс {row.grade.grade}{row.grade.quarantined ? ' · карантин' : ''}</p>}
    {row.interception && <div>
      <p>Перехват · {row.interception.status} · выгода мерчанта {money(row.interception.merchantBenefitKop)}
        {row.interception.reserveExpiresAt && ` · резерв до ${dateTime(row.interception.reserveExpiresAt)}`}</p>
      {row.interception.failureReasons.map((reason) => <p key={reason.code}>{reason.code} · {reason.message}</p>)}
    </div>}
    {writable && state === 'accepted' && <JourneyForm path={`${path}/grade`} label="Записать оценку" fields={(f) => ({
      grade: value(f, 'grade'), measuredWeightGram: Number(value(f, 'measured')), declaredWeightGram: Number(value(f, 'declared')),
      evidenceRefs: [value(f, 'evidence')], quarantine: f.has('quarantine')
    })}>
      <label className="field">Класс<select name="grade"><option>A</option><option>B</option><option>C</option></select></label>
      <NumberField label="Измеренный вес, г" name="measured" />
      <NumberField label="Вес из декларации, г" name="declared" />
      <TextField label="Доказательство оценки" name="evidence" max={240} />
      <label className="checkbox-field"><input type="checkbox" name="quarantine" /> Карантин</label>
    </JourneyForm>}
    {writable && row.grade && !row.merchantDecision && <JourneyForm path={`${path}/merchant-decision`} label="Записать решение мерчанта"
      fields={(f) => ({ decision: value(f, 'decision'), reason: value(f, 'reason') })}>
      <label className="field">Решение<select aria-label="Решение" name="decision">
        <option value="return_to_origin">Обычный возврат</option>
        {!row.grade.quarantined && <option value="local_hold">Локальный резерв</option>}
        <option value="dispute_quarantine">Спор и карантин</option>
      </select></label>
      <TextField label="Причина решения" name="reason" max={500} />
    </JourneyForm>}
    {writable && state === 'local_hold' && !row.interception && <Candidate path={path} row={row} locations={locations} />}
    {writable && state !== 'completed' && held && !expired && <JourneyForm path={`${path}/dispatch`} label="Симулировать локальную отправку"
      fields={(f) => ({ trackingRef: value(f, 'tracking') })}>
      <TextField label="Учебный трек-номер" name="tracking" />
    </JourneyForm>}
    {writable && state !== 'completed' && (state === 'ordinary_return' || row.interception?.status === 'rejected' || expired) &&
      <JourneyForm path={`${path}/release`} label="Завершить обычный возврат" fields={(f) => ({ reason: value(f, 'reason') })}>
        <TextField label="Причина обычного возврата" name="reason" max={500} />
      </JourneyForm>}
  </details>;
}

export function CorporateReturns({ locations }: { locations: Location[] }) {
  const { session } = useSession();
  const writable = ['firm_owner', 'firm_operator'].includes(session?.role ?? '');
  const [search, setSearch] = useState('');
  const [cursor, setCursor] = useState('');
  const rows = useResource<{ rows: Return[]; nextCursor: string | null }>(
    () => api.get(`${PATH}?limit=${DISPLAY_LIMIT}&q=${encodeURIComponent(search)}&cursor=${cursor}`), [search, cursor]);
  return <section className="panel">
    <h2>Оценка и маршрут возврата</h2>
    <p>Учебная приёмка и отправка. Возврат денег покупателю учитывается отдельно.</p>
    {writable && locations.length > 0 && <details><summary>Новый возврат на оценку</summary><ReturnIntake locations={locations} /></details>}
    <ErrorBlock error={rows.error} onRetry={rows.reload} />
    <label className="field">Поиск RMA, SKU или заказа<input maxLength={120} value={search} onChange={(e) => { setSearch(e.target.value); setCursor(''); }} /></label>
    {rows.data?.rows.map((row) => <ReturnActions row={row} key={row.id} locations={locations} writable={writable} />)}
    {cursor && <button className="text-button" onClick={() => setCursor(String(Math.max(0, Number(cursor) - DISPLAY_LIMIT)))}>Назад</button>}
    {rows.data?.nextCursor && <button className="text-button" onClick={() => setCursor(rows.data?.nextCursor ?? '')}>Далее</button>}
    {rows.data?.rows.length === 0 && <StatusPill>Возвратов на оценку нет</StatusPill>}
  </section>;
}
