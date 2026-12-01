import { useState } from 'react';
import { useResource } from '../hooks';
import { api } from '../client';
import { ApiError } from '../api.js';
import { EmptyBlock, ErrorBlock, Icon, LoadingBlock, Note, PageTitle } from '../ui';
import { dateTime, money } from '../format';
import type { CompanyView, InvoiceView, ReportView } from '../types';

export function Finance() {
  const company = useResource<CompanyView>(() => api.get('/api/company'), []);
  const report = useResource<ReportView>(() => api.get('/api/reports'), []);
  const [invoiceId, setInvoiceId] = useState<string>('');
  const invoice = useResource<InvoiceView>(() => api.get(`/api/invoices/${encodeURIComponent(invoiceId)}`), [invoiceId], {
    enabled: Boolean(invoiceId)
  });
  const [exportError, setExportError] = useState<ApiError | null>(null);
  const [exporting, setExporting] = useState(false);

  const downloadCsv = async () => {
    setExporting(true);
    setExportError(null);
    try {
      const csv = await api.text('/api/reports?format=csv');
      const blob = new Blob([csv], { type: 'text/csv;charset=utf-8' });
      const url = URL.createObjectURL(blob);
      const link = document.createElement('a');
      link.href = url;
      link.download = 'finance-report.csv';
      link.click();
      setTimeout(() => URL.revokeObjectURL(url), 1500);
    } catch (caught) {
      setExportError(caught instanceof ApiError ? caught : new ApiError(0, 'INTERNAL', String(caught)));
    } finally {
      setExporting(false);
    }
  };

  const invoices = company.data?.invoices ?? [];

  return (
    <>
      <PageTitle title="Счета и сверка" aside={<span className="date-label">Суммы — целые копейки из базы</span>}>
        Строки счёта неизменяемы и создаются по операциям. Экспорт CSV формирует сервер из тех же записей.
      </PageTitle>

      {company.loading ? <LoadingBlock label="Читаем счета компании…" /> : null}
      <ErrorBlock
        error={company.error}
        onRetry={company.reload}
        title="Счета недоступны"
        context={company.error?.status === 403 ? 'Роль не имеет финансового доступа. Это ограничение сервера.' : undefined}
      />

      <div className="panel-grid">
        <section className="panel">
          <h2>Счета</h2>
          {invoices.length ? (
            invoices.map((invoice) => (
              <button
                className="activity-row"
                key={invoice.id}
                type="button"
                onClick={() => setInvoiceId(invoice.id)}
                aria-current={invoiceId === invoice.id ? 'true' : undefined}
              >
                <Icon name="finance" />
                <div>
                  <strong>{money(invoice.totalKop)}</strong>
                  <span>
                    <code>{invoice.id}</code> · {invoice.status} · не сверено {invoice.unresolvedCount} (≈ {money(invoice.unresolvedEstimateKop)})
                  </span>
                </div>
                <Icon name="chevron" />
              </button>
            ))
          ) : company.data ? (
            <EmptyBlock title="Счетов нет">Счёт появляется после оплаты корпоративной подписки.</EmptyBlock>
          ) : null}
        </section>

        <section className="panel">
          <h2>Сверка периода</h2>
          {report.loading ? <LoadingBlock label="Считаем сверку…" rows={3} /> : null}
          <ErrorBlock error={report.error} onRetry={report.reload} title="Сверка недоступна" />
          {report.data ? (
            <>
              <div className="fact-list">
                <div className="fact-row">
                  <span>Начислено по окнам</span>
                  <strong>{money(report.data.meteredKop)}</strong>
                </div>
                <div className="fact-row">
                  <span>Абонентская часть</span>
                  <strong>{money(report.data.feesKop)}</strong>
                </div>
                <div className="fact-row">
                  <span>Кредиты</span>
                  <strong>{money(report.data.creditsKop)}</strong>
                </div>
                <div className="fact-row">
                  <span>Итого</span>
                  <strong>{money(report.data.totalKop)}</strong>
                </div>
                <div className="fact-row">
                  <span>К доплате</span>
                  <strong>{money(report.data.netDueKop)}</strong>
                </div>
                <div className="fact-row">
                  <span>Симулированная выплата</span>
                  <strong>{money(report.data.simulatedPayoutKop)}</strong>
                </div>
                <div className="fact-row">
                  <span>Сверено возвратов</span>
                  <strong>
                    {report.data.returnsReconciled} из {report.data.counts.returns}
                  </strong>
                </div>
              </div>
              <button className="button secondary" type="button" disabled={exporting} onClick={() => void downloadCsv()}>
                {exporting ? 'Готовим файл…' : 'Скачать CSV с сервера'}
                <Icon name="download" size={18} />
              </button>
              <ErrorBlock error={exportError} onRetry={() => void downloadCsv()} title="Экспорт не выполнен" />
            </>
          ) : null}
        </section>
      </div>

      {invoiceId ? (
        <section className="panel">
          <div className="section-heading">
            <h2>Счёт {invoiceId}</h2>
            <button className="text-button" type="button" onClick={() => setInvoiceId('')}>
              Закрыть
            </button>
          </div>
          {invoice.loading ? <LoadingBlock label="Читаем строки счёта…" rows={4} /> : null}
          <ErrorBlock error={invoice.error} onRetry={invoice.reload} title="Счёт недоступен" context="Сервер отдаёт только счета своей фирмы." />
          {invoice.data ? (
            <>
              <div className="fact-list">
                <div className="fact-row">
                  <span>Статус</span>
                  <strong>{invoice.data.status}</strong>
                </div>
                <div className="fact-row">
                  <span>Абонентская часть оплачена</span>
                  <strong>{money(invoice.data.wrapperPaidKop)}</strong>
                </div>
                <div className="fact-row">
                  <span>К доплате</span>
                  <strong>{money(invoice.data.netDueKop)}</strong>
                </div>
                <div className="fact-row">
                  <span>Итого по строкам</span>
                  <strong>{money(invoice.data.totalKop)}</strong>
                </div>
                <div className="fact-row">
                  <span>НДС</span>
                  <strong>{invoice.data.vatBasis}</strong>
                </div>
              </div>
              <div className="table-scroll">
                <table className="data-table">
                  <thead>
                    <tr>
                      <th>Тип</th>
                      <th>Площадка</th>
                      <th>Основание</th>
                      <th>Прайс-строка</th>
                      <th className="num">Сумма</th>
                    </tr>
                  </thead>
                  <tbody>
                    {invoice.data.lines.map((line) => (
                      <tr key={line.id}>
                        <td>{line.type}</td>
                        <td>{line.locationId ?? '—'}</td>
                        <td>
                          <code>{line.originId}</code>
                        </td>
                        <td>
                          <code>{line.priceRowId}</code>
                        </td>
                        <td className="num">{money(line.amountKop)}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
              <Note>{invoice.data.demoLabel}</Note>
            </>
          ) : null}
        </section>
      ) : null}

      {report.data ? (
        <section className="panel">
          <h2>Детализация операций</h2>
          <div className="table-scroll">
            <table className="data-table">
              <thead>
                <tr>
                  <th>Тип</th>
                  <th>Площадка</th>
                  <th>Ссылка</th>
                  <th>Когда</th>
                  <th className="num">Сумма</th>
                  <th>Статус</th>
                </tr>
              </thead>
              <tbody>
                {report.data.rows.slice(0, 20).map((row) => (
                  <tr key={`${row.kind}-${row.reference}-${row.occurredAt}`}>
                    <td>{row.kind}</td>
                    <td>{row.locationId ?? '—'}</td>
                    <td>
                      <code>{row.reference}</code>
                    </td>
                    <td>{dateTime(row.occurredAt)}</td>
                    <td className="num">{money(row.amountKop)}</td>
                    <td>{row.status}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
          <p className="muted">Показаны первые 20 из {report.data.rows.length} операций — полный набор доступен в CSV.</p>
        </section>
      ) : null}
    </>
  );
}
