import { useResource } from '../hooks';
import { api } from '../client';
import { Brand, ButtonLink, ErrorBlock, Icon, LoadingBlock, Note } from '../ui';
import { money, dateLong, EVIDENCE_CLASS } from '../format';
import type { Catalog } from '../types';

function PriceCards({ catalog }: { catalog: Catalog }) {
  const home = catalog.plans.find((plan) => plan.id === 'home');
  const business = catalog.plans.find((plan) => plan.id === 'business');
  return (
    <div className="panel-grid">
      <article className="panel">
        <span className="status neutral">Для себя и близких</span>
        <h2>{home?.title ?? 'Премиум Дом'}</h2>
        <div className="price-hero">
          <b>{home?.monthlyFeeKop ? money(home.monthlyFeeKop) : '—'}</b>
          <span>/ месяц</span>
        </div>
        <p>
          Право на одну физическую услугу за оплаченный месяц: продление хранения, упаковка, слот забора или сервисная гарантия. Отслеживание и подготовка
          бесплатны всегда.
        </p>
        <ul className="boundary-list">
          {(Object.entries(home?.caps ?? {}) as Array<[string, number]>).map(([kind, cap]) => (
            <li key={kind}>
              Лимит покрытия «{kind}» — <b>{money(cap)}</b>
            </li>
          ))}
        </ul>
        <a className="button" href="#/calculator">
          Рассчитать выгоду
          <Icon name="arrow" size={18} />
        </a>
      </article>
      <article className="panel">
        <span className="status neutral">Для компаний</span>
        <h2>{business?.title ?? 'Премиум Бизнес'}</h2>
        <div className="price-hero">
          <b>{business?.wrapperFirstKop ? money(business.wrapperFirstKop) : '—'}</b>
          <span>/ первая площадка в месяц</span>
        </div>
        <p>
          Дополнительная площадка — <b>{business?.wrapperAdditionalKop ? money(business.wrapperAdditionalKop) : '—'}</b>. Заборы и другие почтовые операции
          тарифицируются отдельно по действующему прайс-листу.
        </p>
        <p className="muted">{business?.meter}</p>
        <a className="button" href="#/business">
          Кабинет компании
          <Icon name="arrow" size={18} />
        </a>
      </article>
    </div>
  );
}

export function Landing() {
  const catalog = useResource<Catalog>(() => api.get('/api/catalog'), []);

  return (
    <div className="public-site">
      <header className="public-header">
        <Brand />
        <nav aria-label="О продукте">
          <a href="#/home">Для себя</a>
          <a href="#/business">Для бизнеса</a>
          <a href="#/calculator">Расчёт выгоды</a>
          <a href="#/boundaries">Границы</a>
        </nav>
        <a className="text-link" href="#/login">
          Войти в демо <Icon name="up" size={18} />
        </a>
      </header>
      <main id="main" tabIndex={-1}>
        <section className="public-hero">
          <div className="hero-title">
            <h1>
              Больше поводов
              <br />
              быть ближе.
            </h1>
            <div>
              <p>
                Подписка на почтовые дела.
                <br />
                Для себя, близких
                <br />
                и вашего бизнеса.
              </p>
              <ButtonLink to="calculator">Подобрать свой вариант</ButtonLink>
              <span className="hero-footnote">Бесплатно, разово или по подписке — решает расчёт, а не баннер</span>
            </div>
          </div>
          <div className="hero-image">
            <img src="/ecosystem/assets/postal-wide.png" alt="Почтовые отправления в белой упаковке с синей лентой" />
            <div className="hero-caption">
              <span>
                Расстояния остаются.
                <br />
                Заботы становятся ближе.
              </span>
              <span>
                Почта России
                <br />
                Премиум
              </span>
            </div>
          </div>
        </section>

        <section className="public-intro public-width">
          <h2>
            Цены и решения
            <br />
            считает сервер.
          </h2>
          <div>
            <p className="lead">
              Этот портал работает на реальном API: калькулятор, подписка, семейные льготы, возвраты и счета приходят из одной базы данных. Ни одна цена не
              рисуется в браузере.
            </p>
            <p>
              Мы показываем отказ так же честно, как и покупку: если подписка невыгодна, расчёт так и скажет. Платежи в демонстрационной среде симулированы,
              банковская операция не выполняется — и интерфейс об этом прямо сообщает.
            </p>
          </div>
        </section>

        <section className="public-width stack-20" aria-label="Тарифы из действующего прайс-листа">
          {catalog.loading ? <LoadingBlock label="Читаем действующий прайс-лист…" /> : null}
          <ErrorBlock error={catalog.error} onRetry={catalog.reload} title="Прайс-лист недоступен" context="Тарифы не подставляются из шаблона." />
          {catalog.data ? (
            <>
              <div className="section-heading">
                <h2>Действующий каталог</h2>
                <span className="muted">
                  версия {catalog.data.version} · с {dateLong(catalog.data.effectiveAt)}
                </span>
              </div>
              <PriceCards catalog={catalog.data} />
            </>
          ) : null}
        </section>

        <section className="editorial-features public-width" aria-label="Что даёт подписка">
          <article>
            <div className="feature-number">01</div>
            <div>
              <h3>
                Доли услуг,
                <br />
                а не обещания.
              </h3>
              <p>
                Каждый оплаченный месяц открывает измеримую льготу с лимитом покрытия. В кабинете видно остаток и историю использования — из базы, а не из
                макета.
              </p>
              <a className="text-link" href="#/membership">
                Открыть подписку <Icon name="arrow" />
              </a>
            </div>
          </article>
          <article>
            <div className="feature-number">02</div>
            <div>
              <h3>
                Забор по расписанию,
                <br />
                с проверкой прав.
              </h3>
              <p>
                Компания видит только те окна, которые сервер признал доступными: проверенные отделения, остаток ёмкости и тариф на момент расчёта.
              </p>
              <a className="text-link" href="#/business/collections">
                Планировать забор <Icon name="arrow" />
              </a>
            </div>
          </article>
          <article>
            <div className="feature-number">03</div>
            <div>
              <h3>
                Каждое списание —
                <br />
                строкой в счёте.
              </h3>
              <p>
                Операции превращаются в неизменяемые строки счёта. Экспорт CSV формируется сервером из тех же записей, что видит бухгалтерия.
              </p>
              <a className="text-link" href="#/business/finance">
                Посмотреть счета <Icon name="arrow" />
              </a>
            </div>
          </article>
        </section>

        {catalog.data ? (
          <section className="public-width stack-20">
            <div className="section-heading">
              <h2>Состав прайс-листа</h2>
              <span className="muted">класс доказательности указан для каждой строки</span>
            </div>
            <div className="table-scroll">
              <table className="data-table">
                <thead>
                  <tr>
                    <th>Строка</th>
                    <th>Услуга</th>
                    <th className="num">Сумма</th>
                    <th>Доказательность</th>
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
                      <td>{EVIDENCE_CLASS[row.assumptionClass] ?? row.assumptionClass}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
            <Note>
              Каталог отдаётся сервером вместе с версией и классом доказательности. Сценарий «adjudicated-2026-11» — действующий коммерческий контракт. Более поздняя
              продуктовая лестница (0 / 79 / 29 / 149 ₽) в этом каталоге не реализована и поэтому не показывается как действующая.
            </Note>
          </section>
        ) : null}

        <section className="public-business">
          <div className="public-width business-editorial">
            <div>
              <h2>
                Ваш бизнес.
                <br />
                В полном порядке.
              </h2>
              <p>
                Возврат не должен теряться между покупателем, складом и бухгалтерией. Один процесс связывает товар, решение продавца и строку счёта — все
                переходы выполняет сервер.
              </p>
              <ButtonLink to="business">Открыть кабинет компании</ButtonLink>
            </div>
            <div className="business-spine">
              <div>
                <span>01</span>
                <strong>Возврат принят</strong>
                <p>Идемпотентный приём по source-ref площадки</p>
              </div>
              <div>
                <span>02</span>
                <strong>Окно забора</strong>
                <p>Только подтверждённые слоты и проверенные отделения</p>
              </div>
              <div>
                <span>03</span>
                <strong>Строка счёта</strong>
                <p>Одна операция — одна неизменяемая строка</p>
              </div>
            </div>
          </div>
        </section>

        <section className="public-width stack-20">
          <Note>
            Демонстрационная среда. Реальные платежи, аквайринг, юридически значимые подписи, государственные интеграции и исполнение почтовых операций не
            выполняются. Полный перечень границ — на странице «Границы готовности».
          </Note>
        </section>
      </main>
    </div>
  );
}
