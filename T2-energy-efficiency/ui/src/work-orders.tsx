import React, { useState } from 'react';
import { errorText, hasCapability, mutate } from './api';
import { Empty, ErrorBox, Field, Loading, Section, useApi } from './ui';

export function AssetsRegister() {
  const assets = useApi('/equipment?limit=100');
  return <Section title="Инженерные активы">
    <ErrorBox error={assets.error} />
    {assets.loading ? <Loading /> : assets.data?.items?.length ?
      <div className="enterprise-cards">{assets.data.items.map((asset: any) =>
        <a className="object-link" key={asset.id} href={`#/branches/${encodeURIComponent(asset.facilityId)}`}><b>{asset.id}</b><small>{asset.facilityId} · {asset.typeVersionId}</small></a>)}</div> :
      !assets.error && <Empty title="В доступных объектах активы не зарегистрированы" />}
  </Section>;
}

export function WorkOrderForm({region, facilityId, caseId, onCreated}: {
  region?: string; facilityId?: string; caseId?:string; onCreated:(id:string)=>void;
}) {
  const [facility, setFacility] = useState(facilityId || '');
  const [kind, setKind] = useState('');
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const options = useApi('/work-options');
  const sites = useApi(facilityId ? null : '/branches?limit=100');
  const types: any[] = options.data?.types ?? [];
  const type = types.find(item => item.id === kind) || types[0];
  const defaults = options.data?.defaults;
  const allowed = facility && hasCapability('work.create', {region, facilityId:facility});
  if (options.loading || sites.loading) return <Loading />;
  if (!defaults) return <ErrorBox error={options.error || 'Нет доступных типов работ'} />;
  return <form className="work-create" onSubmit={async event => {
    event.preventDefault();
    const fields = new FormData(event.currentTarget);
    setBusy(true); setError('');
    try {
      const receipt = await mutate('/work', {
        facilityId:facility, caseId:caseId || null, typeVersionId:type?.id, teamId:fields.get('team'),
        assigneeId:fields.get('assignee'), skill:fields.get('skill'), minutes:Number(fields.get('minutes')),
        scheduledAt:new Date(String(fields.get('start'))+'Z').toISOString(),
        dueAt:new Date(String(fields.get('end'))+'Z').toISOString(), customValues:{}
      });
      onCreated(receipt.result.workId);
    } catch (err) {setError(errorText(err));}
    finally {setBusy(false);}
  }}>
    {!facilityId && <Field label="Объект"><select aria-label="Объект" value={facility} onChange={e => setFacility(e.target.value)} required>
      <option value="">Выберите объект</option>{sites.data?.items?.filter((site: any) => hasCapability('work.create',{region:site.region,facilityId:site.id})).map((site: any) =>
        <option key={site.id} value={site.id}>{site.name} · {site.id}</option>)}</select></Field>}
    <div className="work-create-grid">
      <Field label="Тип заявки"><select aria-label="Тип заявки" value={type?.id || ''} onChange={e => setKind(e.target.value)} required>
        {types.map(item => <option key={item.id} value={item.id}>{item.label}</option>)}</select></Field>
      <Field label="Навык"><select key={type?.id} name="skill" aria-label="Навык" required>
        {(type?.skills?.length ? type.skills : ['general']).map((skill:string) => <option key={skill}>{skill}</option>)}</select></Field>
      <Field label="Команда"><select name="team" aria-label="Команда" required defaultValue={defaults.teamId}>
        {options.data.teams.map((team:string) => <option key={team}>{team}</option>)}</select></Field>
      <Field label="Исполнитель"><select name="assignee" aria-label="Исполнитель" required defaultValue={defaults.assigneeId}>
        {options.data.assignees.map((user:any) => <option key={user.id} value={user.id}>{user.name}</option>)}</select></Field>
      <Field label="Начало (UTC)"><input type="datetime-local" name="start" defaultValue={defaults.scheduledAt.slice(0,16)} required /></Field>
      <Field label="Срок (UTC)"><input type="datetime-local" name="end" defaultValue={defaults.dueAt.slice(0,16)} required /></Field>
      <Field label="Длительность, мин."><input name="minutes" type="number" min="1" defaultValue={defaults.minutes} required /></Field>
    </div>
    <ErrorBox error={error || sites.error} />
    <button className="button primary" disabled={!allowed || busy || !type}>Создать заявку ТОиР</button>
  </form>;
}
