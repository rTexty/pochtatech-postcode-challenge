import React, { useEffect, useState } from 'react';
import { api, errorText, hasCapability, moneyK, mutate, quantity, resourceName, stateName, unitName } from './api';
import { Bars, DecisionFact, Empty, ErrorBox, EvidenceRefs, Field, Loading, PageTitle, Section, useApi } from './ui';

export const resources = ['electricity', 'heat', 'water', 'gas'];

export function ResourceOptions() {
  return <>{resources.map(resource => <option key={resource} value={resource}>{resourceName(resource)}</option>)}</>;
}

export function BranchDirectory() {
  const [cursor, setCursor] = useState('');
  const list = useApi(`/branches?limit=100${cursor ? '&cursor='+encodeURIComponent(cursor) : ''}`);
  return <><PageTitle eyebrow="Сеть" title="Объекты и счётчики" />
    <ErrorBox error={list.error} />
    {list.loading ? <Loading /> : <Section title="Отделения"><div className="enterprise-cards">{list.data?.items?.map((row: any) =>
      <a className="object-link" key={row.id} href={`#/branches/${encodeURIComponent(row.id)}`}><b>{row.name}</b><small>{row.id} · {row.address}</small></a>)}</div>
      {!list.data?.items?.length && !list.error && <Empty title="Объекты отсутствуют" />}
      {cursor && <button className="button" onClick={() => setCursor('')}>В начало</button>}
      {list.data?.nextCursor && <button className="button" onClick={() => setCursor(list.data.nextCursor)}>Следующая страница</button>}
    </Section>}
  </>;
}

export function ConsumptionPage({ id }: { id?: string }) {
  const list = useApi(id ? null : '/branches?limit=100');
  const [facility, setFacility] = useState(id || '');
  const [resource, setResource] = useState('electricity');
  const [month, setMonth] = useState('');
  const [meterId, setMeterId] = useState('');
  const branch = useApi(facility ? `/branches/${encodeURIComponent(facility)}` : null);
  const meters = branch.data?.meters?.filter((m: any) => m.resource === resource) ?? [];
  const meter = meters.find((m: any) => m.id === meterId) || meters[0];
  return <>
    <PageTitle eyebrow="Энергия" title="Энергопотребление и телеметрия">
      Журнал приборов учёта. Даты показаний указаны в UTC.
    </PageTitle>
    <div className="filter-strip">
      {id ? <a href={`#/branches/${encodeURIComponent(id)}`}>{branch.data?.current?.name || id} · {id}</a> :
        <Field label="Объект"><select aria-label="Объект" value={facility} onChange={e => {setFacility(e.target.value); setMeterId('');}}>
          <option value="">Выберите объект</option>{list.data?.items?.map((row: any) => <option key={row.id} value={row.id}>{row.name} · {row.id}</option>)}
        </select></Field>}
      <Field label="Ресурс"><select aria-label="Ресурс" value={resource} onChange={e => {setResource(e.target.value); setMeterId('');}}><ResourceOptions /></select></Field>
      <Field label="Месяц показаний"><input type="month" value={month} onChange={e => setMonth(e.target.value)} /></Field>
      {meters.length > 1 && <Field label="Счётчик"><select value={meter.id} onChange={e => setMeterId(e.target.value)}>
        {meters.map((m: any) => <option key={m.id}>{m.id}</option>)}</select></Field>}
      {!id && <a href="#/branches">Все объекты</a>}
    </div>
    <ErrorBox error={branch.error || list.error} />
    {branch.loading ? <Loading /> : meter ? <ReadingJournal key={meter.id} meter={meter} month={month} /> :
      <Empty title={facility ? 'Нет доступных счётчиков для ресурса' : 'Выберите объект'} />}
    {facility && meter && hasCapability('network.read', {region:branch.data.region,facilityId:facility,resource}) &&
      <MonthlyBenchmark key={`${facility}:${resource}`} facility={facility} resource={resource} unit={meter.unit} />}
  </>;
}

function MonthlyBenchmark({facility,resource,unit}: {facility:string;resource:string;unit:string}) {
  const [data,setData] = useState<any>(null);
  const [error,setError] = useState('');
  useEffect(() => {
    let current = true;
    api('/balance/intelligence/baseline',{method:'POST',body:{facilityId:facility,resource}})
      .then(value => {if (current) setData(value);})
      .catch(err => {if (current) setError(errorText(err));});
    return () => {current = false;};
  },[facility,resource]);
  const observed = (data?.points ?? []).filter((point:any) => point.intensity != null).slice(-6);
  const benchmark = observed.filter((point:any) => point.clusterIntensity != null);
  const intensityUnit = `${unitName(unit)} / м²`;
  return <div className="two-col">
    <Section title="Помесячная интенсивность">
      <ErrorBox error={error} />
      {!data && !error ? <Loading /> : observed.length ? <Bars rows={observed.map((point:any) => ({
        label:point.periodFrom.slice(0,7),value:point.intensity,caption:quantity(point.intensity,intensityUnit)
      }))} /> : !error && <Empty title="Нет сопоставимых месяцев" />}
    </Section>
    <Section title="Бенчмарк региона">
      {benchmark.length ? <Bars rows={benchmark.map((point:any) => ({
        label:point.periodFrom.slice(0,7),value:point.clusterIntensity,caption:quantity(point.clusterIntensity,intensityUnit)
      }))} /> : !data && !error ? <Loading /> : <Empty title="Нет доступной медианы по группе" />}
    </Section>
  </div>;
}

function ReadingJournal({ meter, month }: { meter: any; month: string }) {
  const [cursor, setCursor] = useState('');
  const history = useApi(`/meters/${encodeURIComponent(meter.id)}/readings?limit=200${cursor ? '&cursor='+encodeURIComponent(cursor) : ''}`);
  const rows: any[] = history.data?.items?.filter((row: any) => !month || row.observedAt.startsWith(month)) ?? [];
  const accepted = rows.filter(row => row.status === 'accepted');
  const latest = accepted.at(-1);
  return <>
    <ErrorBox error={history.error} />
    <div className="enterprise-kpis">
      <DecisionFact label="Счётчик" value={meter.id} detail={`${resourceName(meter.resource)} · ${meter.register}`} />
      <DecisionFact label="Последнее принятое на странице" value={latest ? `${latest.value} ${unitName(latest.unit)}` : 'Нет данных'} />
      <DecisionFact label="Принято на странице" value={accepted.length} />
      <DecisionFact label="Интервальный профиль мощности" value="Нет данных" detail="Накопительные показания, без почасовой мощности" />
    </div>
    <Section title="Журнал показаний">
      {history.loading ? <Loading /> : rows.length ? <div className="scroll-table"><table className="data-table">
        <thead><tr><th>Время (UTC)</th><th>Показание</th><th>Статус</th><th>Источник</th><th>ID записи</th></tr></thead>
        <tbody>{rows.map(row => <tr key={row.id}><td>{row.observedAt}</td>
          <td className="num">{row.value} {unitName(row.unit)}</td><td>{stateName(row.status)}{row.holdCode && <small>{row.holdCode}</small>}</td>
          <td>{row.source === 'manual' ? 'Ручной ввод' : row.source}</td><td><code>{row.id}</code></td></tr>)}</tbody>
      </table></div> : !history.error && <Empty title={month && !cursor && !history.data?.nextCursor ? 'За этот месяц показаний нет' : 'На странице показаний нет'} />}
      <div className="button-row">{cursor && <button className="button" onClick={() => setCursor('')}>В начало</button>}
        {history.data?.nextCursor && <button className="button" onClick={() => setCursor(history.data.nextCursor)}>Следующая страница</button>}</div>
    </Section>
  </>;
}

function usePlanning(operation: string, region: string) {
  const [result, setResult] = useState<any>(null);
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  async function run(fields = {}) {
    setResult(null); setError(''); setBusy(true);
    try { setResult(await api(`/balance/planning/${operation}`, { method: 'POST', body: { region, ...fields } })); }
    catch (err) { setError(errorText(err)); }
    finally { setBusy(false); }
  }
  return { result, error, busy, run, clear: () => setResult(null) };
}

export function RadarPage({ region }: { region: string }) {
  const proposals = usePlanning('proposals', region);
  const [selected, setSelected] = useState('');
  const [reason, setReason] = useState('');
  const [feedback, setFeedback] = useState('');
  const [saving, setSaving] = useState(false);
  useEffect(() => { proposals.run(); }, [region]);
  const items: any[] = proposals.result?.items ?? [];
  const item = items.find(row => row.proposalId === selected) || items[0];
  const eligible = items.filter(row => row.expectedAnnualK > 0);
  return <>
    <PageTitle eyebrow="Эффект и окупаемость" title="Радар возможностей сети" actions={<a className="button" href="#/scenario">Открыть What-if</a>} />
    <ErrorBox error={proposals.error} />
    <div className="enterprise-kpis">
      <DecisionFact label="Предложения в выборке" value={proposals.result ? items.length : '—'} />
      <DecisionFact label="Положительный годовой прогноз" value={proposals.result ? eligible.length : '—'} />
      <DecisionFact label="Одобрено" value={proposals.result ? items.filter(row => row.state === 'approved').length : '—'} />
      <DecisionFact label="Зафиксировано" value={proposals.result ? items.filter(row => row.state === 'frozen').length : '—'} />
    </div>
    {proposals.busy ? <Loading /> : <div className="two-col wide-left">
      <Section title="Приоритеты по эффекту и окупаемости">
        <OpportunityPlot items={eligible} onSelect={id => {setSelected(id);setReason('');setFeedback('');}} />
        <ProposalList items={items} onSelect={id => {setSelected(id);setReason('');setFeedback('');}} /></Section>
      <Section title={item?.title || 'Предложение'}>
        {item ? <div className="stack"><a href={`#/branches/${encodeURIComponent(item.facilityId)}`}>{item.facilityId}</a>
          <DecisionFact label="Ожидаемый эффект в год" value={moneyK(item.expectedAnnualK)} detail={`Статус: ${stateName(item.state)} · версия ${item.version}`} />
          <EvidenceRefs refs={item.evidenceIds?.map((id: string) => ({ kind: 'evidence', id, evidenceId:id }))} />
          {item.state === 'approved' && hasCapability('planning.write', {region, facilityId:item.facilityId, resource:item.resource, accountId:item.accountId}) &&
            <form className="stack" onSubmit={async e => {
              e.preventDefault(); setSaving(true); setFeedback('');
              try {
                const receipt = await mutate('/balance/planning/proposal-freeze', {proposalId:item.proposalId, reason:reason.trim()}, item.version);
                setFeedback(`Предложение зафиксировано · версия ${receipt.version}`); setReason(''); await proposals.run();
              } catch (err: any) {
                setFeedback(err.status === 409 ? 'Версия изменилась. Проверьте обновлённое предложение.' : errorText(err));
                if (err.status === 409) await proposals.run();
              } finally { setSaving(false); }
            }}><Field label="Основание фиксации"><input value={reason} onChange={e => setReason(e.target.value)} required maxLength={500} /></Field>
              <button className="button primary" disabled={saving || !reason.trim()}>Зафиксировать предложение</button></form>}
          {feedback && <p role="status">{feedback}</p>}
        </div> : <Empty title="Нет предложений в доступном регионе" />}
      </Section>
    </div>}
  </>;
}

function OpportunityPlot({items,onSelect}: {items:any[];onSelect:(id:string)=>void}) {
  if (!items.length) return null;
  const points = items.map(item => ({...item, months:item.capexK * 12 / item.expectedAnnualK}));
  const maxMonths = Math.max(6, ...points.map(item => item.months));
  const maxEffect = Math.max(...points.map(item => item.expectedAnnualK));
  return <div className="opportunity-plot">
    <div className="plot-title">Годовой прогноз · до {moneyK(maxEffect)}</div>
    <div className="plot-area">{points.map(item =>
      <button key={item.proposalId} type="button" className="plot-point"
        style={{left:`${5 + item.months/maxMonths * 90}%`, bottom:`${5 + item.expectedAnnualK/maxEffect * 85}%`}}
        title={`${item.title} · ${moneyK(item.expectedAnnualK)}`} aria-label={item.title}
        onClick={() => onSelect(item.proposalId)} />)}</div>
    <div className="plot-axis"><span>0 мес.</span><span>Окупаемость</span><span>{Math.ceil(maxMonths)} мес.</span></div>
  </div>;
}

function ProposalList({items,onSelect}: {items:any[];onSelect?:(id:string)=>void}) {
  if (!items.length) return <Empty title="Предложений нет" />;
  return <div className="scroll-table"><table className="data-table mobile-records"><thead>
    <tr><th>Решение / объект</th><th>CapEx</th><th>Прогноз в год</th><th>Окупаемость</th><th>Статус</th></tr>
    </thead><tbody>{items.map(item => <tr key={item.proposalId}><td>{onSelect ?
      <button className="link-button" onClick={() => onSelect(item.proposalId)}>{item.title}</button> : item.title}<small>{item.facilityId} · {resourceName(item.resource)}</small></td>
      <td data-label="CapEx" className="num">{moneyK(item.capexK)}</td><td data-label="Прогноз в год" className="num">{moneyK(item.expectedAnnualK)}</td>
      <td data-label="Окупаемость">{item.expectedAnnualK > 0 ? `${(item.capexK * 12 / item.expectedAnnualK).toLocaleString('ru-RU', { maximumFractionDigits: 1 })} мес.` : 'н/д'}</td>
      <td data-label="Статус">{stateName(item.state)}{item.reason && <small>{item.reason}</small>}</td></tr>)}</tbody></table></div>;
}

type ScenarioInputs = {budgetK:number; teams:number; horizonYears:number; teamHoursPerMonth:number; includeDrafts:boolean};

export function ScenarioPage({ region }: { region: string }) {
  const scenario = usePlanning('scenario', region);
  const programs = usePlanning('programs', region);
  const [inputs, setInputs] = useState<ScenarioInputs | null>(null);
  const [title,setTitle] = useState('');
  const [saving,setSaving] = useState(false);
  const [saveError,setSaveError] = useState('');
  const [saved,setSaved] = useState('');
  const result = scenario.result?.portfolio;
  const selected = result?.selected || [];
  const eligible = result?.feasible && selected.length > 0 && selected.every((item: any) =>
    item.state === 'approved' && hasCapability('planning.write', {region, facilityId:item.facilityId,
      accountId:item.accountId, resource:item.resource}));
  useEffect(() => { programs.run(); }, [region]);

  async function saveProgram(event:React.FormEvent) {
    event.preventDefault();
    if (!inputs || !eligible || !hasCapability('planning.write', {region})) return;
    setSaving(true); setSaveError(''); setSaved('');
    try {
      const fresh = await api('/balance/planning/scenario', {method:'POST',body:{region,...inputs}});
      const signature = (items: any[]) => JSON.stringify(items.map(item => [item.proposalId,item.version,item.expectedAnnualK,item.capexK]));
      if (!fresh.portfolio.feasible || signature(fresh.portfolio.selected) !== signature(selected)) {
        scenario.clear();
        setSaveError('Портфель изменился. Рассчитайте сценарий заново перед сохранением.');
        return;
      }
      const {includeDrafts, ...limits} = inputs;
      const receipt = await mutate('/balance/planning/program-create', {region, title:title.trim(), ...limits,
        proposalIds:selected.map((item: any) => item.proposalId)});
      setSaved(`Программа сохранена · ${receipt.entityId}`);
      setTitle(''); scenario.clear(); await programs.run();
    } catch (err: any) {
      setSaveError(errorText(err));
      if (err.status === 409 || err.status === 422) scenario.clear();
    } finally {setSaving(false);}
  }

  return <>
    <PageTitle eyebrow="Планирование" title="What-if и портфель решений">Прогноз по сохранённым предложениям и ограничениям команды.</PageTitle>
    <div className="two-col">
      <Section title="Параметры сценария"><form className="stack" onChange={scenario.clear} onSubmit={e => {
        e.preventDefault();
        const fields = new FormData(e.currentTarget);
        const next = {budgetK: Number(fields.get('budget')) * 100, teams: Number(fields.get('teams')),
          horizonYears: Number(fields.get('horizon')), teamHoursPerMonth: Number(fields.get('hours')),
          includeDrafts: fields.has('drafts')};
        setInputs(next); setSaveError(''); setSaved(''); void scenario.run(next);
      }}>
        <fieldset className="stack scenario-inputs" disabled={scenario.busy || saving}>
          <Field label="Бюджет, ₽"><input name="budget" type="number" min="0" max="90000000000000" step="1" defaultValue="200000" required /></Field>
          <Field label="Команды"><input name="teams" type="number" min="1" max="500" step="1" defaultValue="1" required /></Field>
          <Field label="Часов на команду в месяц"><input name="hours" type="number" min="1" max="744" defaultValue="160" required /></Field>
          <Field label="Горизонт, лет"><input name="horizon" type="number" min="1" max="30" defaultValue="3" required /></Field>
          <label><input name="drafts" type="checkbox" defaultChecked /> Включить черновики</label>
          <button className="button primary">Рассчитать сценарий</button>
        </fieldset>
      </form></Section>
      <Section title="Прогнозный эффект сценария">
        <ErrorBox error={scenario.error || saveError} />{scenario.busy && <Loading />}
        {saved && <p className="notice notice-ok" role="status">{saved}</p>}
        {result ? <div className="stack">
          {!result.feasible && <p role="status">Обязательные работы превышают ограничения сценария.</p>}
          <DecisionFact label="Экономия в год, прогноз" value={moneyK(result.totals?.expectedAnnualK)} />
          <DecisionFact label="Требуемый CapEx" value={moneyK(result.totals?.capexK)} />
          <DecisionFact label="Нетто за горизонт" value={moneyK(result.totals?.expectedNetK)} />
          <EvidenceRefs refs={result.sourceRefs} />
          {eligible && hasCapability('planning.write',{region}) && <form className="stack" onSubmit={saveProgram}>
            <Field label="Название программы"><input value={title} onChange={e => setTitle(e.target.value)} maxLength={200} required /></Field>
            <button className="button primary" disabled={saving || !title.trim()}>Сохранить программу</button>
          </form>}
          {selected.some((item:any) => item.state !== 'approved') && <p className="small-copy">Программа сохраняется из одобренных предложений. Исключите черновики из расчёта.</p>}
        </div> : !scenario.error && !scenario.busy && !saved && <Empty title="Запустите расчёт портфеля" />}
      </Section>
    </div>
    {result && <><Section title="В портфеле"><ProposalList items={selected} /></Section>
      <Section title="Отложено"><ProposalList items={result.deferred || []} /></Section></>}
    <Section title="Сохранённые программы">
      <ErrorBox error={programs.error} />
      {programs.busy ? <Loading /> : programs.result?.items?.length ? programs.result.items.map((item:any) => <details key={item.programId} className="finance-workflows">
        <summary>{item.title} · {stateName(item.state)}</summary>
        <p>{item.programId} · бюджет {moneyK(item.budgetK)}</p>
        {item.waves.map((wave:any) => <p key={wave.wave}>Этап {wave.wave} · CapEx {moneyK(wave.capexK)} · условный резерв {moneyK(wave.holdbackK)}</p>)}
      </details>) : !programs.error && <Empty title="Сохранённых программ нет" />}
    </Section>
  </>;
}
