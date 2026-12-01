import { quantityForInterval, replayInvoice } from './domain.js';
import { addDecimal, decimalToString, exactMoneySum, localDateToUtcInstant, parseDecimal, rational } from './util.js';

function periodDays(from, to) {
  return (Date.parse(to) - Date.parse(from)) / 86400000;
}

export function networkOverrides(db, region, resource, from, to) {
  const facilities = db.prepare(`WITH observed(facility_id) AS (
    SELECT facility_id FROM accounts WHERE resource=?
    UNION SELECT facility_id FROM meters WHERE resource=?
    UNION SELECT facility_id FROM visitors WHERE period_from=? AND period_to=?
  ) SELECT f.id,f.type_key FROM observed JOIN facilities f ON f.id=observed.facility_id WHERE f.region=?`)
    .all(resource,resource,from,to,region);
  const results = new Map();
  for (const { id, type_key } of facilities) {
    const versions = db.prepare(`SELECT * FROM facility_versions WHERE facility_id=? AND state='published'
      AND effective_from<? AND (effective_to IS NULL OR effective_to>?) ORDER BY effective_from`).all(id, to, from);
    const days = versions.map((version) => periodDays(version.effective_from > from ? version.effective_from : from,
      version.effective_to && version.effective_to < to ? version.effective_to : to));
    const area = days.reduce((total, value) => total + value, 0) === periodDays(from, to)
      ? versions.reduce((total, version, index) => total + Number(version.area_m2) * days[index], 0) / periodDays(from, to) : undefined;
    const visitors = db.prepare('SELECT * FROM visitors WHERE facility_id=? AND period_from=? AND period_to=? ORDER BY version DESC LIMIT 1').get(id, from, to);
    const invoices = db.prepare(`SELECT i.id, i.account_id FROM invoices i JOIN accounts a ON a.id=i.account_id
      WHERE a.facility_id=? AND a.resource=? AND i.period_from=? AND i.period_to=?`).all(id, resource, from, to);
    const cases = db.prepare('SELECT id,status,payer,delta_k,account_id FROM cases WHERE facility_id=? AND resource=? AND period_from=? AND period_to=? ORDER BY seq DESC LIMIT 1').get(id, resource, from, to);
    const changes = { area, visitors, cases, versions, type: type_key };
    if (invoices.length) {
      const replays = invoices.map((invoice) => replayInvoice(db, invoice.id));
      const lines = replays.flatMap((row) => row.lines);
      const valid = new Set(invoices.map((row) => row.account_id)).size === invoices.length &&
        new Set(lines.map((line) => line.unit)).size === 1 &&
        replays.every((row) => row.reproductionState === 'replayed');
      changes.usage = { quantity: valid ? sumQuantities(lines.map((line) => line.quantity)) : null,
        payableK: valid ? exactMoneySum(replays.map((row) => row.replayedK)) : null, unit: lines[0]?.unit,
        accountIds: invoices.map((row) => row.account_id),
        valid, sources: replays.flatMap((row) => row.sourceRefs) };
    } else if (versions[0]?.time_zone) {
      const start = localDateToUtcInstant(from, versions[0].time_zone);
      const end = localDateToUtcInstant(to, versions[0].time_zone);
      const meters = db.prepare(`SELECT m.* FROM meters m LEFT JOIN meter_retirements r ON r.meter_id=m.id
        WHERE m.facility_id=? AND m.resource=? AND (m.state='active' OR r.effective_at>?)`).all(id, resource, start);
      const intervals = [];
      let touched = false;
      for (const meter of meters) {
        const readings = db.prepare('SELECT * FROM readings WHERE meter_id=? AND observed_at>=? AND observed_at<=? ORDER BY observed_at')
          .all(meter.id, start, end);
        touched ||= readings.some((row) => row.seq > 1);
        const left = readings.find((row) => row.observed_at === start && row.status === 'accepted');
        const right = readings.find((row) => row.observed_at === end && row.status === 'accepted');
        if (!left || !right) continue;
        try {
          const interval = quantityForInterval(db, { meterId: meter.id, register: meter.register, fromReadingId: left.id, toReadingId: right.id });
          intervals.push({ interval, unit: meter.unit });
        } catch (error) {
          if (!error.status) throw error;
        }
      }
      if (touched || intervals.length) {
        const valid = intervals.length === meters.length && intervals.length === 1;
        changes.usage = { quantity: valid ? decimalToString(intervals[0].interval.quantity) : null,
          payableK: null, valid, unit:meters[0]?.unit, sources: intervals.flatMap(({ interval }) => [interval.from, interval.to].map((row) => ({
            kind: 'reading', id: row.id, version: row.version, evidenceId: null,
          }))) };
      }
    }
    results.set(id, changes);
  }
  return results;
}

function sumQuantities(quantities) {
  return decimalToString(quantities.reduce((total, quantity) => addDecimal(total, parseDecimal(quantity)), rational(0n)));
}

export function nullableMoneySum(values) {
  const available = values.filter((value) => value !== null);
  return available.length ? exactMoneySum(available) : null;
}
