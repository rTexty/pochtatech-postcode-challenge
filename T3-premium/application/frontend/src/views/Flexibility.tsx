import { useState } from 'react';
import { entity, JourneyForm, TextField, value } from '../JourneyForm';
import { StatusPill } from '../ui';
import { dateTime, money } from '../format';
import type { QuoteSlot } from '../types';
import { ScenarioField } from './CorporateReturns';

const PATH = '/api/v2/corporate/flexibility/offers';
type Offer = { id: string; slotId: string; scenarioKey: string; status: string; creditAmountKop: number;
  credit?: { amountKop: number }; creditRejectedReasons?: string[] };

export function Flexibility({ slot, reservationId }: { slot?: QuoteSlot; reservationId?: string }) {
  const [offer, setOffer] = useState<Offer | null>(null);
  const [offerId, setOfferId] = useState('');
  const [eventAvailable, setEventAvailable] = useState(false);
  return <section className="panel">
    <h2>Гибкое окно</h2>
    <p>Breakthrough — учебный сценарий. Сервер начисляет кредит только при подходящем операционном событии.</p>
    {slot && <JourneyForm<Offer> path={PATH} label="Запросить гибкое окно" fields={(f) => ({
      scenarioKey: value(f, 'scenario'), locationId: slot.locationId, slotId: slot.slotId
    })} onDone={(result) => { setOffer(result); setOfferId(result.id); }}>
      <ScenarioField />
      <p>Выбранное окно · {dateTime(slot.startAt)} · {slot.locationId}</p>
    </JourneyForm>}
    {offer && <p role="status"><StatusPill>{offer.status}</StatusPill> · окно {offer.slotId} · сценарий {offer.scenarioKey}
      {' · '}условный размер {money(offer.creditAmountKop)}{offer.credit && ` · начислено ${money(offer.credit.amountKop)}`}
      {offer.creditRejectedReasons?.length ? ` · ${offer.creditRejectedReasons.join(', ')}` : ''}</p>}
    <JourneyForm<Offer> path={`${entity(PATH, offerId.trim())}/commit`} label="Зафиксировать выбор гибкого окна" onDone={setOffer}
      fields={(f) => ({
        reservationId: value(f, 'reservation'),
        qualifyingEvent: eventAvailable ? {
          type: value(f, 'type'), ref: value(f, 'ref'), evidenceRef: value(f, 'evidence'),
          occurredAt: `${value(f, 'occurredAt')}:00Z`
        } : null
      })}>
      <label className="field">Номер предложения<input required value={offerId} maxLength={120} onChange={(e) => setOfferId(e.target.value)} /></label>
      <TextField key={reservationId ?? 'manual'} label="Номер брони гибкого окна" name="reservation" initial={reservationId} />
      <label className="checkbox-field"><input type="checkbox" checked={eventAvailable} onChange={(e) => setEventAvailable(e.target.checked)} /> Есть учебное операционное событие</label>
      {eventAvailable && <>
        <label className="field">Событие<select name="type">
          <option value="route_consolidation">Объединение маршрутов</option>
          <option value="capacity_redistribution">Перераспределение ёмкости</option>
          <option value="cutoff_extension">Продление срока приёма</option>
        </select></label>
        <TextField label="Номер события" name="ref" max={160} />
        <TextField label="Доказательство события" name="evidence" max={240} />
        <label className="field">Время события (UTC)<input type="datetime-local" name="occurredAt" required /></label>
      </>}
    </JourneyForm>
  </section>;
}
