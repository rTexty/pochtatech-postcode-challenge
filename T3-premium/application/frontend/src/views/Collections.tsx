import { Flexibility } from './Flexibility';
import { idempotencyKey } from '../api.js';
import { useRef, useState } from 'react';
import { useResource, useSession } from '../hooks';
import { api } from '../client';
import { ApiError } from '../api.js';
import { EmptyBlock, ErrorBlock, Icon, LoadingBlock, Note, PageTitle, StatusPill, UnavailableBlock } from '../ui';
import { errorTitle, money, dateLong, dateTime } from '../format';
import type { CompanyView, QuoteSlot } from '../types';

export function Collections() {
  const { invalidate, notify, session } = useSession();
  const company = useResource<CompanyView>(() => api.get('/api/company'), []);
  const [locationId, setLocationId] = useState<string>('');
  const [slotId, setSlotId] = useState<string>('');
  const [pending, setPending] = useState(false);
  const [bookError, setBookError] = useState<ApiError | null>(null);
  const [receipt, setReceipt] = useState<Record<string, unknown> | null>(null);
  const booking = useRef<{ signature: string; key: string; jobRef: string } | null>(null);
  const purchased = company.data?.locationIdsPurchased ?? [];
  const slots = company.data?.bookingSlots ?? [];
  const usable = slots.filter((slot) => purchased.includes(slot.locationId));
  const locations = (company.data?.locations ?? []).filter((location) => purchased.includes(location.id));
  const currentLocation = locationId || locations[0]?.id || '';
  const byLocation = usable.filter((slot) => slot.locationId === currentLocation);
  const selectedSlot: QuoteSlot | undefined = byLocation.find((slot) => slot.slotId === slotId) ?? byLocation[0];

  const book = async () => {
    if (!selectedSlot) return;
    setPending(true);
    setBookError(null);
    setReceipt(null);
    try {
      const signature = JSON.stringify([selectedSlot.slotId, selectedSlot.locationId, selectedSlot.items]);
      if (booking.current?.signature !== signature) {
        booking.current = { signature, key: idempotencyKey('window'), jobRef: idempotencyKey('collection-job') };
      }
      const { key, jobRef } = booking.current;
      const result = (await api.post(
        '/api/windows',
        { slotId: selectedSlot.slotId, locationId: selectedSlot.locationId, parcelId: null, jobRef, items: selectedSlot.items, acceptOverage: false },
        { idem: key }
      )) as Record<string, unknown>;
      booking.current = null;
      setReceipt(result);
      invalidate();
      company.reload();
      notify(`Сервер подтвердил окно ${String(result.slotId)} · ${money(Number(result.amountKop ?? 0))}.`);
    } catch (caught) {
      const error = caught instanceof ApiError ? caught : new ApiError(0, 'INTERNAL', String(caught));
      setBookError(error);
      notify(errorTitle(error), 'error');
    } finally {
      setPending(false);
    }
  };

  return (
    <>
      <PageTitle
        title="Забор отправлений"
        aside={<span className="date-label">Окна текущего оплаченного периода</span>}
      >
        Список окон формирует сервер: он отбирает только проверенные отделения, оплаченные площадки, слоты внутри оплаченного периода и с пропуском
        prior-day cutoff.
      </PageTitle>

      <ErrorBlock error={company.error} onRetry={company.reload} title="Данные компании недоступны" />

      {company.data && !company.data.subscription ? (
        <UnavailableBlock
          title="Забор недоступен без активной подписки Business"
          reason="Сервер требует оплаченный период: вне его окна забора забронировать нельзя."
          request="POST /api/quotes/business → /api/checkout"
        />
      ) : null}

      <div className="panel-grid">
        <section className="panel">
          <h2>Доступные окна</h2>
          {company.loading ? <LoadingBlock label="Запрашиваем окна из расчёта…" rows={4} /> : null}
          {company.data ? (
            <>
              <p className="muted">
                {usable.length} окон доступно · период {dateLong(company.data.period?.startAt)} — {dateLong(company.data.period?.endAt)} · тариф за партию{' '}
                {money(usable[0]?.rateKop ?? 0)} ({usable[0]?.items ?? 0} отправлений)
              </p>
              {locations.length > 1 ? (
                <label className="field">
                  Площадка
                  <select
                    value={currentLocation}
                    onChange={(event) => {
                      setLocationId(event.target.value);
                      setSlotId('');
                    }}
                  >
                    {locations.map((location) => (
                      <option value={location.id} key={location.id}>
                        {location.label} · {location.id}
                      </option>
                    ))}
                  </select>
                </label>
              ) : null}
              {byLocation.length ? (
                <label className="field">
                  Окно
                  <select value={selectedSlot?.slotId ?? ''} onChange={(event) => setSlotId(event.target.value)}>
                    {byLocation.map((slot) => (
                      <option value={slot.slotId} key={slot.slotId}>
                        {dateTime(slot.startAt)} · {slot.locationId} · остаток {slot.remainingCapacity}
                      </option>
                    ))}
                  </select>
                </label>
              ) : (
                <EmptyBlock title="Нет окон для оплаченных площадок">
                  Сервер не вернул ни одного подходящего окна. Бронирование недоступно — это честный результат, а не сбой интерфейса.
                </EmptyBlock>
              )}
              {selectedSlot ? (
                <div className="fact-list">
                  <div className="fact-row">
                    <span>Окно</span>
                    <strong>
                      <code>{selectedSlot.slotId}</code>
                    </strong>
                  </div>
                  <div className="fact-row">
                    <span>Начало</span>
                    <strong>{dateTime(selectedSlot.startAt)}</strong>
                  </div>
                  <div className="fact-row">
                    <span>Партия</span>
                    <strong>{selectedSlot.items} отправлений</strong>
                  </div>
                  <div className="fact-row">
                    <span>Тариф сервера</span>
                    <strong>{money(selectedSlot.rateKop)}</strong>
                  </div>
                  <div className="fact-row">
                    <span>Прайс-строка</span>
                    <strong>
                      <code>{selectedSlot.priceRowId}</code>
                    </strong>
                  </div>
                  <div className="fact-row">
                    <span>Остаток ёмкости</span>
                    <strong>{selectedSlot.remainingCapacity}</strong>
                  </div>
                </div>
              ) : null}
              <button className="button" type="button" disabled={!selectedSlot || pending} onClick={() => void book()}>
                {pending ? 'Отправляем бронь…' : 'Забронировать окно'}
                <Icon name="arrow" size={18} />
              </button>
              <ErrorBlock error={bookError} onRetry={() => void book()} title="Бронь отклонена сервером" />
              <button className="text-button" type="button" onClick={company.reload}>
                Обновить доступность
              </button>
            </>
          ) : null}
        </section>

        <section className="panel">
          <h2>Что проверяет сервер</h2>
          <ul className="boundary-list">
            <li>Оплачена ли площадка в текущей подписке</li>
            <li>Проверено ли отделение и права компании на дату окна</li>
            <li>Не пропущен ли prior-day cutoff по московскому времени</li>
            <li>Не превышен ли лимит заборов площадки</li>
            <li>Свободна ли ёмкость слота</li>
            <li>Существует ли тариф для выбранной партии</li>
          </ul>
          {receipt ? (
            <>
              <h3>Ответ сервера</h3>
              <div className="fact-list">
                <div className="fact-row">
                  <span>Бронь</span>
                  <strong>
                    <code>{String(receipt.id)}</code>
                  </strong>
                </div>
                <div className="fact-row">
                  <span>Статус</span>
                  <strong>
                    <StatusPill tone="success">{String(receipt.status)}</StatusPill>
                  </strong>
                </div>
                <div className="fact-row">
                  <span>Сумма к счёту</span>
                  <strong>{money(Number(receipt.amountKop ?? 0))}</strong>
                </div>
                <div className="fact-row">
                  <span>Остаток ёмкости</span>
                  <strong>{String(receipt.remaining)}</strong>
                </div>
              </div>
              <a className="text-link" href="#/business/finance">
                Строка счёта <Icon name="arrow" size={16} />
              </a>
            </>
          ) : (
            <p className="muted">После выполнения и сверки забора сервер добавляет строку счёта.</p>
          )}
          <Note>
            Роль <code>{session?.role}</code> может бронировать только в пределах своих площадок. Оператор без grant получит отказ сервера.
          </Note>
        </section>
      </div>
      {['firm_owner', 'firm_operator'].includes(session?.role ?? '') &&
        <Flexibility slot={selectedSlot} reservationId={receipt?.id ? String(receipt.id) : undefined} />}
    </>
  );
}
