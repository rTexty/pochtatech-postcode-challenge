import { api } from '../client';
import { useResource, useSession } from '../hooks';
import { entity, JourneyForm, TextField, value } from '../JourneyForm';
import { ErrorBlock, PageTitle, StatusPill } from '../ui';

const PATH = '/api/v2/consumer/postcards';
type Card = { id: string; recipientLabel: string; text: string; status: string; proofs: {
  id: string; version: number; status: string; preview: { recipientLabel: string; text: string }
}[] };
type Entitlement = { id: string; kind: string; status: string; expiresAt: number | null };

export function Postcards() {
  const { session } = useSession();
  const cards = useResource<{ postcards: Card[] }>(() => api.get(PATH), []);
  const rights = useResource<{ entitlements: Entitlement[] }>(() => api.get('/api/v2/consumer/entitlements'), []);
  const available = rights.data?.entitlements.filter((e) => e.kind === 'physical_service' && e.status === 'available'
    && (e.expiresAt === null || e.expiresAt > Date.parse(session?.clockAt ?? ''))) ?? [];

  return <>
    <PageTitle title="Открытки">Подготовьте текст и проверьте макет перед учебной печатью.</PageTitle>
    <section className="panel">
      <h2>Новая открытка</h2>
      <JourneyForm path={PATH} label="Сохранить черновик" fields={(f) => ({ recipientLabel: value(f, 'recipient'), text: value(f, 'text') })}>
        <TextField label="Кому" name="recipient" max={200} />
        <label className="field">Текст открытки<textarea name="text" required maxLength={240} /></label>
      </JourneyForm>
    </section>
    <section className="panel">
      <h2>Ваши открытки</h2>
      <ErrorBlock error={cards.error} onRetry={cards.reload} />
      <ErrorBlock error={rights.error} onRetry={rights.reload} />
      {cards.data?.postcards.map((card) => {
        const path = entity(PATH, card.id);
        const proof = card.proofs.at(-1);
        return <div className="journey-record" key={card.id}>
          <h3>{card.recipientLabel} <StatusPill>{card.status}</StatusPill></h3>
          <p>{card.text}</p>
          {card.status === 'draft' && <JourneyForm path={`${path}/proof`} label="Подготовить макет" fields={(f) => ({ text: value(f, 'text') })}>
            <label className="field">Текст макета<textarea aria-label="Текст макета" name="text" required maxLength={240} defaultValue={card.text} /></label>
          </JourneyForm>}
          {proof && <p>Макет {proof.version} · {proof.status} · {proof.preview.recipientLabel} · {proof.preview.text}</p>}
          {card.status === 'proof_pending' && proof?.status === 'pending' && <div className="inline-actions">
            <JourneyForm path={`${path}/decision`} label="Утвердить макет" fields={() => ({ proofId: proof.id, decision: 'approved' })} />
            <JourneyForm path={`${path}/decision`} label="Отклонить макет" fields={() => ({ proofId: proof.id, decision: 'rejected' })} />
          </div>}
          {card.status === 'approved' && (available.length ? <JourneyForm path={`${path}/reserve`} label="Зарезервировать право" fields={(f) => ({ entitlementId: value(f, 'right') })}>
            <label className="field">Право на физическую услугу<select name="right">{available.map((e) => <option key={e.id}>{e.id}</option>)}</select></label>
          </JourneyForm> : <p>Для печати требуется доступное право на физическую услугу.</p>)}
          {card.status === 'reserved' && <JourneyForm path={`${path}/print`} label="Симулировать печать" />}
          {card.status === 'printed' && <JourneyForm path={`${path}/mail`} label="Симулировать отправление" />}
          {['draft', 'proof_pending', 'approved', 'reserved'].includes(card.status) &&
            <JourneyForm path={`${path}/cancel`} label="Отменить открытку" />}
        </div>;
      })}
    </section>
  </>;
}
