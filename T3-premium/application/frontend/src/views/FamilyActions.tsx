import { useState } from 'react';
import { useResource } from '../hooks';
import { api } from '../client';
import { entity, JourneyForm, TextField, value } from '../JourneyForm';
import { ErrorBlock, StatusPill } from '../ui';

const PATH = '/api/v2/consumer/family';
const PURPOSES = { missions: 'Поручения', postcards: 'Открытки', care: 'Забота', beacon: 'Семейный маячок', tracking_visibility: 'Видимость отправлений' };
type Member = { id: string; displayLabel: string; status: string; consents: { id: string; purpose: keyof typeof PURPOSES; granted: boolean; supersededAt: string | null }[] };
type Mission = { id: string; memberId: string; label: string; status: string };
type Family = { members: Member[]; missions: Mission[] };

export function FamilyActions() {
  const family = useResource<Family>(() => api.get(PATH), []);
  const [invite, setInvite] = useState<{ inviteToken: string; inviteExpiresAt: string } | null>(null);
  const [accepted, setAccepted] = useState<Member | null>(null);
  const eligible = family.data?.members.filter((member) =>
    member.status === 'active' && member.consents.some((c) => !c.supersededAt && c.granted && c.purpose === 'missions')) ?? [];

  return <section className="panel">
    <h2>Семейный круг и поручения</h2>
    <ErrorBlock error={family.error} onRetry={family.reload} />
    <div className="panel-grid">
      <div>
        <h3>Приглашение</h3>
        <JourneyForm path={`${PATH}/invitations`} label="Создать приглашение" fields={(f) => ({ displayLabel: value(f, 'name') })} onDone={setInvite}>
          <TextField label="Имя близкого" name="name" />
        </JourneyForm>
        {invite && <p role="status">Код для приглашённого до {new Date(invite.inviteExpiresAt).toLocaleDateString('ru-RU')} <code className="journey-token">{invite.inviteToken}</code></p>}
      </div>
      <div>
        <h3>Принятие приглашения</h3>
        <JourneyForm<{ member: Member }> path={`${PATH}/invitations/accept`} label="Принять приглашение"
          fields={(f) => ({ token: value(f, 'token'), consents: Object.keys(PURPOSES).map((purpose) => ({ purpose, granted: f.has(purpose) })) })}
          onDone={(result) => setAccepted(result.member)}>
          <TextField label="Код приглашения" name="token" max={200} />
          {Object.entries(PURPOSES).map(([purpose, label]) => <label className="checkbox-field" key={purpose}>
            <input type="checkbox" name={purpose} /> {label}
          </label>)}
        </JourneyForm>
        {accepted && <p role="status">Приглашение принято для профиля «{accepted.displayLabel}».</p>}
      </div>
    </div>
    {family.data?.members.map((member) => <div className="journey-record" key={member.id}>
      <h3>{member.displayLabel} <StatusPill>{member.status}</StatusPill></h3>
      {member.consents.filter((c) => !c.supersededAt).map((c) => <div key={c.id}>
        <p>{PURPOSES[c.purpose]} · {c.granted ? 'разрешено' : 'нет согласия'}</p>
        {c.granted && <JourneyForm path={`${entity(`${PATH}/members`, member.id)}/consent`} label={`Отозвать согласие · ${PURPOSES[c.purpose]}`}
          fields={() => ({ purpose: c.purpose, granted: false })} />}
      </div>)}
    </div>)}
    <h3>Новое поручение</h3>
    {eligible.length ? <JourneyForm path={`${PATH}/missions`} label="Назначить поручение" fields={(f) => ({
      memberId: value(f, 'memberId'), kind: value(f, 'kind'), label: value(f, 'label'), cod: false
    })}>
      <label className="field">Исполнитель<select name="memberId">{eligible.map((m) => <option key={m.id} value={m.id}>{m.displayLabel}</option>)}</select></label>
      <label className="field">Вид поручения<select name="kind"><option value="errand">Поручение</option><option value="care_visit">Визит</option><option value="postcard_for">Подготовить открытку</option></select></label>
      <TextField label="Описание поручения" name="label" max={200} />
    </JourneyForm> : <p>Для поручения нужен участник с действующим согласием.</p>}
    {family.data?.missions.map((mission) => <div className="journey-record" key={mission.id}>
      <strong>{mission.label}</strong> · {family.data?.members.find((m) => m.id === mission.memberId)?.displayLabel} · <StatusPill>{mission.status}</StatusPill>
      {(mission.status === 'requested' || mission.status === 'accepted' || mission.status === 'in_progress') &&
        <JourneyForm path={`${entity(`${PATH}/missions`, mission.id)}/respond`} label="Отменить поручение" fields={() => ({ action: 'cancel' })} />}
    </div>)}
  </section>;
}
