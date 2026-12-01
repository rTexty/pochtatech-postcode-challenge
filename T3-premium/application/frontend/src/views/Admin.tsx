import { useState } from 'react';
import { useResource, useSession } from '../hooks';
import { api } from '../client';
import { idempotencyKey } from '../api.js';
import { NumberField, value } from '../JourneyForm';
import { ErrorBlock, Icon, LoadingBlock, Note, PageTitle, StatusPill } from '../ui';
import { dateLong, money, percentFromBp, dateTime } from '../format';
import type { AdminModel, Catalog, FunnelView } from '../types';

const EXPERIMENTS = [
  { key: 'g3-reconstructed-six', label: 'Воронка G3 · шесть шагов', cycle: 'cycle-1' },
  { key: 'demo-census', label: 'Демо-перепись', cycle: 'demo' }
] as const;

const SCALES = [1000, 10000, 100000] as const;

export function Admin() {
  const { session } = useSession();
  const [experiment, setExperiment] = useState<(typeof EXPERIMENTS)[number]['key']>('g3-reconstructed-six');
  const [units, setUnits] = useState<number>(1000);
  const [missBp, setMissBp] = useState(200);
  const cycle = EXPERIMENTS.find((item) => item.key === experiment)?.cycle ?? 'cycle-1';

  const funnel = useResource<FunnelView>(() => api.get(`/api/admin/funnel?experiment=${experiment}&cycle=${cycle}`), [experiment, cycle]);
  const model = useResource<AdminModel>(
    () => api.post('/api/admin/model', { units, missBp }, { idem: idempotencyKey('model') }),
    [units, missBp, session?.actorId]
  );
  const catalog = useResource<Catalog>(() => api.get('/api/catalog'), []);

  return (
    <>
      <PageTitle title="Экономика и воронка" aside={<span className="date-label">Только администратор продукта</span>}>
        Модель показывает входные допущения и результат. Это не наблюдаемая выручка: классы доказательности указаны рядом с суммами.
      </PageTitle>

      <div className="panel-grid">
        <section className="panel">
          <h2>Воронка</h2>
          <label className="field">
            Эксперимент
            <select value={experiment} onChange={(event) => setExperiment(event.target.value as typeof experiment)}>
              {EXPERIMENTS.map((item) => (
                <option value={item.key} key={item.key}>
                  {item.label}
                </option>
              ))}
            </select>
          </label>
          {funnel.loading ? <LoadingBlock label="Считаем воронку…" rows={3} /> : null}
          <ErrorBlock error={funnel.error} onRetry={funnel.reload} title="Воронка недоступна" context={funnel.error?.status === 403 ? 'Доступ только для роли post_admin.' : undefined} />
          {funnel.data ? (
            <>
              <div className="fact-list">
                <div className="fact-row">
                  <span>Назначено</span>
                  <strong>{funnel.data.assigned}</strong>
                </div>
                <div className="fact-row">
                  <span>Увидели оффер</span>
                  <strong>{funnel.data.exposed}</strong>
                </div>
                <div className="fact-row">
                  <span>Открыли условия</span>
                  <strong>{funnel.data.termsViewed}</strong>
                </div>
                <div className="fact-row">
                  <span>Начали оформление</span>
                  <strong>{funnel.data.started}</strong>
                </div>
                <div className="fact-row">
                  <span>Учебные оплаты</span>
                  <strong>{funnel.data.simulatedPays}</strong>
                </div>
                <div className="fact-row">
                  <span>Продления (модель)</span>
                  <strong>{funnel.data.simulatedRenewals}</strong>
                </div>
                <div className="fact-row">
                  <span>Покупатели без возвратов</span>
                  <strong>{funnel.data.netBuyers ?? '—'}</strong>
                </div>
                <div className="fact-row">
                  <span>Отмены / паузы</span>
                  <strong>
                    {funnel.data.canceled} / {funnel.data.paused}
                  </strong>
                </div>
                <div className="fact-row">
                  <span>Активации льгот</span>
                  <strong>
                    {funnel.data.activated} / {funnel.data.redeemed}
                  </strong>
                </div>
              </div>
              <p className="muted">
                Источник: <code>{funnel.data.source.experimentId}</code> · {funnel.data.source.cycle} · реальные расчёты:{' '}
                {funnel.data.source.realSettlement ?? 'нет'}
              </p>
              <Note>Учебные оплаты не являются подтверждённым спросом. Воронка показывает поведение в синтетическом контуре.</Note>
            </>
          ) : null}
        </section>

        <section className="panel">
          <h2>Модель при масштабе</h2>
          <div className="inline-actions">
            {SCALES.map((scale) => (
              <button
                className={`button${units === scale ? '' : ' secondary'}`}
                type="button"
                key={scale}
                onClick={() => setUnits(scale)}
                aria-pressed={units === scale}
              >
                {scale.toLocaleString('ru-RU')} аккаунтов
              </button>
            ))}
          </div>
          <form onSubmit={(event) => {
            event.preventDefault();
            const next = Number(value(new FormData(event.currentTarget), 'miss'));
            if (next === missBp) model.reload();
            else setMissBp(next);
          }}>
            <NumberField label="Доля срывов, базисные пункты" name="miss" initial={200} max={10000} />
            <button className="button secondary" type="submit">Пересчитать модель</button>
          </form>
          {model.loading ? <LoadingBlock label="Считаем модель…" rows={4} /> : null}
          <ErrorBlock error={model.error} onRetry={model.reload} title="Модель недоступна" />
          {model.data ? (
            <>
              <div className="price-hero">
                <b>{money(model.data.profitKop ?? 0)}</b>
                <span>расчётный вклад при {Number(model.data.units ?? units).toLocaleString('ru-RU')} аккаунтах</span>
              </div>
              <div className="fact-list">
                <div className="fact-row">
                  <span>Абонентская выручка (MRR)</span>
                  <strong>{money(model.data.grossSubscriptionMrrKop ?? 0)}</strong>
                </div>
                <div className="fact-row">
                  <span>Кредиты без ограничения</span>
                  <strong>{money(model.data.uncappedKop ?? 0)}</strong>
                </div>
                <div className="fact-row">
                  <span>Ожидаемые кредиты</span>
                  <strong>{money(model.data.cappedExpectedCreditKop ?? 0)}</strong>
                </div>
                <div className="fact-row">
                  <span>Худший случай</span>
                  <strong>{money(model.data.worstCreditKop ?? 0)}</strong>
                </div>
                <div className="fact-row">
                  <span>Резерв политики</span>
                  <strong>{money(model.data.reserveKop ?? 0)}</strong>
                </div>
              </div>
              <Note>
                Модель отделяет экономию клиента от вклада оператора и не считает обычную почтовую выручку новой. Нулевое проникновение даёт отрицательный
                результат — это показано отдельно.
              </Note>
            </>
          ) : null}
        </section>
      </div>

      <section className="panel">
        <h2>Прайс-лист</h2>
        {catalog.loading ? <LoadingBlock label="Читаем каталог…" rows={3} /> : null}
        <ErrorBlock error={catalog.error} onRetry={catalog.reload} title="Каталог недоступен" />
        {catalog.data ? (
          <>
            <div className="inline-actions">
              <StatusPill tone="neutral">версия {catalog.data.version}</StatusPill>
              <span className="muted">действует с {dateLong(catalog.data.effectiveAt)}</span>
              <span className="muted">условия {catalog.data.termsVersion}</span>
            </div>
            <div className="table-scroll">
              <table className="data-table">
                <thead>
                  <tr>
                    <th>Строка</th>
                    <th>Услуга</th>
                    <th className="num">Сумма</th>
                    <th>Класс</th>
                    <th>Область</th>
                  </tr>
                </thead>
                <tbody>
                  {catalog.data.priceRows.map((row) => (
                    <tr key={row.id}>
                      <td>
                        <code>{row.id}</code>
                      </td>
                      <td>{row.service}</td>
                      <td className="num">{money(row.amountKop)}</td>
                      <td>{row.assumptionClass}</td>
                      <td>{row.scope}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </>
        ) : null}
      </section>

      <section className="panel">
        <h2>Состояние среды</h2>
        <div className="fact-list">
          <div className="fact-row">
            <span>Роль</span>
            <strong>{session?.role}</strong>
          </div>
          <div className="fact-row">
            <span>Часы среды (сервер)</span>
            <strong>{dateTime(session?.clockAt)}</strong>
          </div>
          <div className="fact-row">
            <span>Публикация нового прайс-листа</span>
            <strong>
              <Icon name="lock" size={16} /> доступна только через API с подтверждением версии
            </strong>
          </div>
        </div>
        <Note>
          Публикация прайс-листа и перевод часов — операции с финансовыми последствиями. В портале они не вызываются из браузера без явной формы и
          подтверждения.
        </Note>
      </section>
    </>
  );
}
