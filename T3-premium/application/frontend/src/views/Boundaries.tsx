import { useResource } from '../hooks';
import { api } from '../client';
import { ErrorBlock, LoadingBlock, Note, PageTitle, StatusPill } from '../ui';
import { dateTime } from '../format';
import { PaymentProviderTruth } from '../payment';

type VersionPayload = {
  service: string;
  contractVersion: string;
  schemaVersion: string;
  migrations: Array<{ id: string; title: string }>;
  commercialScenarios: Array<{ scenarioKey: string; status: string }>;
  node: string;
  databasePathShape: string;
};

type ReadyPayload = {
  status: string;
  checks: Record<string, string>;
  schemaVersion: string;
  contractVersion: string;
};

export function Boundaries() {
  const ready = useResource<ReadyPayload>(() => api.get('/api/v2/ready'), []);
  const version = useResource<VersionPayload>(() => api.get('/api/v2/meta/version'), []);

  return (
    <>
      <PageTitle title="Границы готовности" aside={<span className="date-label">Что реализовано, что симулировано, чего нет</span>}>
        Портал не выдаёт проектное намерение за работающую функцию. Ниже — фактическое состояние интеграции на этой сборке.
      </PageTitle>

      <div className="panel-grid">
        <section className="panel">
          <h2>Готовность среды</h2>
          {ready.loading ? <LoadingBlock label="Проверяем готовность…" rows={3} /> : null}
          <ErrorBlock error={ready.error} onRetry={ready.reload} title="Проверка готовности недоступна" />
          {ready.data ? (
            <>
              <div className="inline-actions">
                <StatusPill tone={ready.data.status === 'ready' ? 'success' : 'warn'}>{ready.data.status}</StatusPill>
                <span className="muted">контракт {ready.data.contractVersion}</span>
              </div>
              <div className="fact-list">
                {Object.entries(ready.data.checks).map(([check, value]) => (
                  <div className="fact-row" key={check}>
                    <span>{check}</span>
                    <strong>{value}</strong>
                  </div>
                ))}
              </div>
            </>
          ) : null}
        </section>

        <section className="panel">
          <h2>Версия и сценарии</h2>
          {version.loading ? <LoadingBlock label="Читаем метаданные сборки…" rows={3} /> : null}
          <ErrorBlock error={version.error} onRetry={version.reload} title="Метаданные недоступны" />
          {version.data ? (
            <>
              <div className="fact-list">
                <div className="fact-row">
                  <span>Схема</span>
                  <strong>{version.data.schemaVersion}</strong>
                </div>
                <div className="fact-row">
                  <span>Контракт</span>
                  <strong>{version.data.contractVersion}</strong>
                </div>
                <div className="fact-row">
                  <span>Node</span>
                  <strong>{version.data.node}</strong>
                </div>
                <div className="fact-row">
                  <span>База</span>
                  <strong>{version.data.databasePathShape}</strong>
                </div>
              </div>
              <h3>Коммерческие сценарии</h3>
              <ul className="boundary-list">
                {version.data.commercialScenarios.map((scenario) => (
                  <li key={scenario.scenarioKey}>
                    <code>{scenario.scenarioKey}</code> — {scenario.status}
                  </li>
                ))}
              </ul>
            </>
          ) : null}
        </section>
      </div>

      <section className="panel">
        <h2>Реализовано и проверено в браузере</h2>
        <ul className="boundary-list">
          <li>Вход по детерминированному профилю, сессия в HttpOnly-cookie, выход, проверка сессии на сервере</li>
          <li>Серверный расчёт подписки Home и Business с честным отказом и порогами</li>
          <li>Оплата учебной подписки: расчёт фиксируется на сервере, сумма не передаётся из браузера</li>
          <li>Льготы периода: продление хранения и упаковка с проверкой права</li>
          <li>Управление подпиской: пауза, снятие паузы, отключение продления, расторжение с учебным возвратом</li>
          <li>Семейный контур: получение приглашения, отдельные согласия и поручения в области домохозяйства</li>
          <li>Открытки: черновик, макет, решение и симуляция физической услуги при доступном праве</li>
          <li>C2C: отдельные профили сторон, опись, контроль веса и учебное соглашение</li>
          <li>Оценка возвратов, решение мерчанта, локальный перехват или обычный маршрут</li>
          <li>Гибкое окно: учебный кредит по подтверждённым сервером условиям сценария</li>
          <li>Корпоративные площадки, лимиты заборов, места сотрудников и области выдачи</li>
          <li>Бронирование окна забора по серверным кандидатам и тарифам</li>
          <li>Приём возврата, идемпотентность по источнику</li>
          <li>Счета, строки, сверка периода и серверный CSV-экспорт</li>
          <li>Админская воронка и модель масштабирования</li>
        </ul>
      </section>

      <PaymentProviderTruth />

      <section className="panel">
        <h2>Симулировано и явно помечено</h2>
        <ul className="boundary-list">
          <li>Платежи по умолчанию идут через явный офлайн-адаптер: провайдер не вызывается, деньги не списываются, режим подписан в шапке и на странице оплаты</li>
          <li>Возвраты денег: учебный журнал, банковская операция не выполняется</li>
          <li>Почтовые операции, отделения, ёмкость и сроки — синтетические фикстуры</li>
          <li>Счета и НДС-база — демонстрационные, без налогового значения</li>
          <li>Корпоративные платежи и выплаты — симуляция, не подтверждённые расчёты</li>
        </ul>
      </section>

      <section className="panel">
        <h2>Не реализовано и недоступно в интерфейсе</h2>
        <ul className="boundary-list">
          <li>
            Реальная оплата через YooKassa sandbox: адаптер и серверная сверка реализованы, внешняя проверка заблокирована отсутствием тестовых ключей —
            <code>/api/v2/billing/*</code>. Состояния различаются на странице оплаты и в журнале адаптера.
          </li>
          <li>Публикация прайс-листа и перевод часов из интерфейса — операции с финансовыми последствиями не автоматизированы в UI</li>
          <li>Реальная интеграция с Почтой России, ЭСИА, страхование, фискализация, юридические подписи</li>
        </ul>
        <Note>
          Для каждого недоступного или не вынесенного в UI контракта интерфейс показывает честное состояние с указанием эндпоинта — и никогда не изображает успех без серверной записи.
        </Note>
      </section>

      <section className="panel">
        <h2>Профили входа</h2>
        <p>
          Профили созданы детерминированными сидами и не являются аутентификацией личности. Роль, домохозяйство, компания и площадки выдаются сервером по
          ключу профиля. Смена роли возможна только повторным входом.
        </p>
        <p className="muted">Проверено: {dateTime(new Date().toISOString())} · модель, которой доверяет интерфейс, — ответы сервера.</p>
      </section>
    </>
  );
}
