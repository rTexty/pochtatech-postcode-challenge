import { useRef, type ReactNode } from 'react';
import { idempotencyKey } from './api.js';
import { api } from './client';
import { useAction } from './hooks';
import { ErrorBlock } from './ui';

type Payload = Record<string, unknown>;

export const value = (form: FormData, field: string) => String(form.get(field) ?? '').trim();
export const entity = (path: string, id: string) => `${path}/${encodeURIComponent(id)}`;

export function JourneyForm<T = unknown>({ path, label, fields, children, onDone }: {
  path: string;
  label: string;
  fields?: (form: FormData) => Payload;
  children?: ReactNode;
  onDone?: (result: T) => void;
}) {
  const request = useRef<{ signature: string; key: string; body: Payload } | null>(null);
  const busy = useRef(false);
  const action = useAction(() => {
    const current = request.current!;
    return api.post(path, current.body, { idem: current.key }) as Promise<T>;
  }, { onDone: (result) => { request.current = null; onDone?.(result); } });

  return <form onSubmit={async (event) => {
    event.preventDefault();
    if (busy.current) return;
    const body = fields?.(new FormData(event.currentTarget)) ?? {};
    const signature = JSON.stringify([path, body]);
    if (request.current?.signature !== signature) request.current = { signature, key: idempotencyKey('e5'), body };
    busy.current = true;
    try { await action.run(); } finally { busy.current = false; }
  }}>
    <fieldset disabled={action.pending} className="journey-fields">
      {children}
      <button className="button secondary" type="submit">{action.pending ? 'Отправляем…' : label}</button>
    </fieldset>
    <ErrorBlock error={action.error} />
  </form>;
}

export function TextField({ label, name, max = 120, initial }: { label: string; name: string; max?: number; initial?: string }) {
  return <label className="field">{label}<input name={name} required maxLength={max} defaultValue={initial} /></label>;
}

export function NumberField({ label, name, max = 1000000, min = 0, initial }: {
  label: string; name: string; max?: number; min?: number; initial?: number;
}) {
  return <label className="field">{label}<input type="number" name={name} required min={min} max={max} step={1} defaultValue={initial} /></label>;
}
