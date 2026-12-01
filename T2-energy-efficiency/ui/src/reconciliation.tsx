import React, { useState } from 'react';
import { day, errorText, moneyK, mutate, payerName, resourceName, stateName } from './api';
import { DecisionFact, Empty, ErrorBox, Field, Loading, Section, useApi } from './ui';

export function InvoiceRegistry() {
  const [cursor, setCursor] = useState('');
  const [accountId, setAccount] = useState('');
  const accounts = useApi(`/accounts?limit=100${cursor ? '&cursor='+encodeURIComponent(cursor) : ''}`);
  return <>
    <ErrorBox error={accounts.error} />
    <div className="filter-strip">
      <Field label="Лицевой счёт"><select aria-label="Лицевой счёт" value={accountId} onChange={e => setAccount(e.target.value)}>
        <option value="">Выберите лицевой счёт</option>
        {accounts.data?.items?.map((account: any) => <option key={account.id} value={account.id}>
          {account.id} · {account.facilityId} · {resourceName(account.resource)} · {account.supplier}
        </option>)}
      </select></Field>
      {cursor && <button className="button" onClick={() => {setCursor('');setAccount('');}}>В начало</button>}
      {accounts.data?.nextCursor && <button className="button" onClick={() => {setCursor(accounts.data.nextCursor);setAccount('');}}>Следующие счета</button>}
    </div>
    {accounts.loading ? <Loading /> : accountId ? <AccountInvoices key={accountId} accountId={accountId} /> :
      <Empty title={accounts.data?.items?.length ? 'Выберите лицевой счёт для сверки' : 'Нет доступных лицевых счетов'} />}
  </>;
}

function AccountInvoices({accountId}: {accountId:string}) {
  const [cursor, setCursor] = useState('');
  const invoices = useApi(`/accounts/${encodeURIComponent(accountId)}/invoices?limit=100${cursor ? '&cursor='+encodeURIComponent(cursor) : ''}`);
  const [selected, setSelected] = useState('');
  return <div className="two-col wide-left">
    <Section title="Реестр счетов">
      <ErrorBox error={invoices.error} />
      {invoices.loading ? <Loading /> : invoices.data?.items?.length ?
        <div className="scroll-table"><table className="data-table mobile-records">
          <thead><tr><th>Документ</th><th>Период</th><th>Статус</th></tr></thead>
          <tbody>{invoices.data.items.map((invoice: any) => <tr key={invoice.id}>
            <td><button className="link-button" aria-pressed={selected === invoice.id} onClick={() => setSelected(invoice.id)}>{invoice.invoiceNumber || invoice.id}</button><small>{invoice.id}</small></td>
            <td data-label="Период">{day(invoice.periodFrom)} — {day(invoice.periodTo)}</td><td data-label="Статус">{stateName(invoice.status)}</td>
          </tr>)}</tbody>
        </table></div> : !invoices.error && <Empty title="Счетов нет" />}
      <div className="button-row">{cursor && <button className="button" onClick={() => {setCursor('');setSelected('');}}>В начало</button>}
        {invoices.data?.nextCursor && <button className="button" onClick={() => {setCursor(invoices.data.nextCursor);setSelected('');}}>Следующая страница</button>}</div>
    </Section>
    {selected ? <InvoiceDetail key={selected} id={selected} /> : <Section title="Акт сверки"><Empty title="Откройте счёт из реестра" /></Section>}
  </div>;
}

function InvoiceDetail({id}: {id:string}) {
  const invoice = useApi(`/invoices/${encodeURIComponent(id)}`);
  const data = invoice.data;
  return <Section title={`Сверка · ${id}`}>
    <ErrorBox error={invoice.error} />
    {invoice.loading ? <Loading /> : data && <div className="stack">
      <p>{day(data.periodFrom)} — {day(data.periodTo)} · {stateName(data.reproductionState)}</p>
      {Object.keys(data.allocations?.billed || {}).map(payer => <section key={payer}>
        <h3>{payerName(payer)}</h3>
        <DecisionFact label="Выставлено" value={moneyK(data.allocations.billed[payer])} />
        <DecisionFact label="Воспроизведено" value={moneyK(data.allocations.replayed?.[payer])} />
        <DecisionFact label="Расхождение" value={moneyK(Number.isSafeInteger(data.allocations.replayed?.[payer]) ?
          data.allocations.billed[payer] - data.allocations.replayed[payer] : null)} />
      </section>)}
      {!!data.lines?.length && <div><h3>Строки счёта</h3>{data.lines.map((line:any) => <p key={line.id}><code>{line.id}</code></p>)}</div>}
      {!!data.rejections?.length && <p>Удержания: {data.rejections.map((hold: any) => typeof hold === 'string' ? hold : hold.code || hold.reason).join(', ')}</p>}
      {!!data.entries?.length && <div><h3>Проводки</h3>{data.entries.map((entry: any) => <p key={entry.id}>
        {entry.id} · {moneyK(entry.amountK)} · {payerName(entry.payer)}
      </p>)}</div>}
    </div>}
  </Section>;
}

export function AdjustmentProposal({onCreated}: {onCreated:(id:string)=>void}) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  return <details className="finance-workflows">
    <summary>Подготовить корректировку</summary>
    <form className="stack" onSubmit={async event => {
      event.preventDefault();
      const fields = new FormData(event.currentTarget);
      const text = (key:string) => String(fields.get(key) ?? '').trim();
      setBusy(true); setError('');
      try {
        const receipt = await mutate('/adjustments', {
          invoiceLineId:text('line'), payer:text('payer'), amountK:Number(text('amount')),
          evidenceIds:text('evidence').split(/[\s,]+/).filter(Boolean),
          reason:text('reason'), reversesEntryId:text('original') || null, caseId:text('case') || null
        });
        onCreated(receipt.result.adjustmentId);
      } catch (err) {setError(errorText(err));}
      finally {setBusy(false);}
    }}>
      <Field label="ID строки счёта"><input name="line" required /></Field>
      <Field label="Плательщик"><select name="payer" aria-label="Плательщик">
        <option value="post">Почта России</option><option value="landlord">Арендодатель</option>
      </select></Field>
      <Field label="Сумма со знаком, коп."><input name="amount" type="number" min="-9007199254740991" max="9007199254740991" step="1" required /></Field>
      <Field label="ID документа-основания"><input name="evidence" required /></Field>
      <Field label="ID исходной проводки для сторно"><input name="original" /></Field>
      <Field label="ID одобренного дела"><input name="case" /></Field>
      <Field label="Причина"><textarea name="reason" required /></Field>
      <ErrorBox error={error} />
      <button className="button primary" disabled={busy}>Сохранить проект корректировки</button>
    </form>
  </details>;
}
