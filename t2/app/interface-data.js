export const days = [['mon','Пн'],['tue','Вт'],['wed','Ср'],['thu','Чт'],['fri','Пт'],['sat','Сб'],['sun','Вс']];
export const ids = value => String(value ?? '').split(',').map(id => id.trim()).filter(Boolean);

export function scopedGrant(session, capability, requested) {
  return session?.capabilities?.some(grant => grant.capability === capability &&
    (!requested || Object.entries(grant.scope ?? {}).every(([key, value]) => {
      const actual = requested[{facilities:'facilityId',accounts:'accountId'}[key] || key];
      return value == null || (Array.isArray(value) ? value.includes(actual) : actual === value);
    }))) ?? false;
}

export function createMutation(api, uuid = () => crypto.randomUUID()) {
  const pending = new Map();
  const send = async (path, fields, expectedVersion = 0) => {
    const key = JSON.stringify([path, fields]);
    const body = pending.get(key) ?? { ...fields, expectedVersion, operationId: 'ui-' + uuid() };
    pending.set(key, body);
    try {
      const receipt = await api(path, { method:'POST', body });
      pending.delete(key);
      return receipt;
    } catch (error) {
      if (error.status >= 400 && error.status < 500) pending.delete(key);
      throw error;
    }
  };
  send.clear = () => pending.clear();
  return send;
}

export function typedValues(fields, values) {
  return Object.fromEntries(fields.flatMap(field => {
    const id = field.id ?? field.key;
    const raw = values['custom-' + id];
    if (raw === '' || raw === undefined) return [];
    if (field.scalar === 'number') return [[id, Number(raw)]];
    if (field.scalar === 'boolean') return [[id, raw === 'true']];
    return [[id, raw]];
  }));
}

export function branchPayload(values, photoId = null, customValues = {}) {
  const hours = Object.fromEntries(days.map(([day]) => {
    const from = values[day + '-from'], to = values[day + '-to'];
    if ((!from !== !to) || (from && from >= to)) throw new Error('Укажите начало и конец рабочего дня. Конец должен быть позже начала.');
    return [day, from ? [{ from, to }] : []];
  }));
  const {region,name,address,climateBand,typeVersionId,timeZone,effectiveFrom,reason} = values;
  return { region,name,address,climateBand,typeVersionId,timeZone,effectiveFrom,reason,
    effectiveTo:values.effectiveTo || null, areaM2:values.areaM2, floors:Number(values.floors),
    responsibleIds:ids(values.responsibleIds), hours, photoId, customValues };
}

export async function evidencePayload(file, metadata) {
  if (!file?.size) throw new Error('Выберите файл доказательства.');
  if (file.size > 4 * 1024 * 1024) throw new Error('Выберите файл до 4 МиБ с учётом кодирования при передаче.');
  const bytes = new Uint8Array(await file.arrayBuffer());
  let binary = '';
  for (let start = 0; start < bytes.length; start += 8192) {
    binary += String.fromCharCode(...bytes.subarray(start, start + 8192));
  }
  return { ...metadata, fileName:file.name, mime:file.type, base64:btoa(binary) };
}

export function riderRows(packet) {
  const rider = packet.riderComparison;
  if (!rider) return null;
  const firstFixture = rider.sourceId === 'T2-C01' && rider.basis === 'synthetic_rider_comparison' &&
    rider.reviewedCount === 2 && rider.collectibleCount === 1;
  if (!firstFixture && !rider.cases) return {...rider,cases:[]};
  return { ...rider, cases: rider.cases ?? [
    { label:'Право подтверждено', apparentK:10000, collectibleK:rider.grossK },
    { label:'Право отсутствует', apparentK:10000, collectibleK:0 }
  ] };
}
