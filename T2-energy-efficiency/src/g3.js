import fs from 'node:fs';
import path from 'node:path';
import { referenceRoot } from './assets.js';
import { sha256 } from './util.js';

function readJson(file) {
  return JSON.parse(fs.readFileSync(file, 'utf8'));
}

function firstExisting(paths) {
  return paths.find((candidate) => fs.existsSync(candidate)) || null;
}

export function g3SourcePath(productRoot, dataset) {
  const ref = referenceRoot(productRoot);
  if (dataset === 'primary') {
    return firstExisting([
      path.join(productRoot, 'data', 'g3-primary.json'),
      path.join(ref, 'tracks', 'T2', 'experiments', 'G3', 'cases.json'),
    ]);
  }
  return firstExisting([
    path.join(productRoot, 'data', 'g3-reserve.json'),
    path.join(ref, 'tracks', 'T2', 'experiments', 'G3', 'reserve', 'cases.json'),
  ]);
}

export function syntheticBillsPath(productRoot) {
  return firstExisting([
    path.join(productRoot, 'data', 'synthetic-bills.json'),
    path.join(referenceRoot(productRoot), 'synthetic-bills.json'),
  ]);
}

function validInt(line, key) {
  return Number.isInteger(line[key]);
}

function validateLine(line) {
  if (!line || typeof line !== 'object' || Array.isArray(line)) return 'line_not_object';
  for (const key of ['payer', 'units', 'night_units', 'flat', 'day', 'night', 'zoned_eligible', 'billed', 'reversal', 'group', 'proof']) {
    if (!(key in line)) return 'missing_field';
  }
  for (const key of ['units', 'night_units', 'flat', 'day', 'night', 'billed', 'reversal']) {
    if (!validInt(line, key)) return `non_integer_${key}`;
  }
  for (const key of ['units', 'night_units', 'flat', 'day', 'night', 'billed']) {
    if (line[key] < 0) return `negative_${key}`;
  }
  if (line.night_units > line.units) return 'night_units_exceeds_units';
  const hasAt = Object.hasOwn(line, 'tier_at');
  const hasRate = Object.hasOwn(line, 'tier_rate');
  if (hasAt !== hasRate) return 'incomplete_tier_bounds';
  if (hasAt) {
    if (!Number.isInteger(line.tier_at) || !Number.isInteger(line.tier_rate)) return 'non_integer_tier_bounds';
    if (line.tier_at < 0 || line.tier_rate < 0) return 'negative_tier_bounds';
  }
  if (!['branch', 'landlord', 'unknown'].includes(line.payer)) return 'unknown_payer_code';
  if (![true, false, null].includes(line.proof)) return 'proof_flag_invalid';
  if (![true, false, null].includes(line.zoned_eligible)) return 'zoned_flag_invalid';
  if (typeof line.group !== 'string' || !line.group) return 'tariff_version_missing';
  if (line.proof === true && line.payer === 'unknown') return 'signed_terms_unknown_payer';
  return null;
}

export function replayBillLine(line) {
  const invalid = validateLine(line);
  const amount = invalid ? null : currentAmount(line);
  const zoned = invalid ? null : zonedAmount(line);
  if (invalid) {
    return {
      status: 'held',
      reasonCode: invalid,
      signedAdjustmentK: null,
      futureOpportunityK: null,
      legacyFutureK: null,
      audited: false,
      amountK: amount,
      zonedK: zoned,
    };
  }
  const legacyFuture = line.payer === 'branch' && line.zoned_eligible === true ? Math.max(0, amount - zoned) : 0;
  if (line.payer !== 'branch') {
    return {
      status: 'no_right',
      reasonCode: 'other_payer',
      signedAdjustmentK: 0,
      futureOpportunityK: 0,
      legacyFutureK: legacyFuture,
      audited: false,
      amountK: amount,
      zonedK: zoned,
    };
  }
  if (line.proof !== true) {
    return {
      status: 'unsigned',
      reasonCode: 'missing_signed_terms',
      signedAdjustmentK: 0,
      futureOpportunityK: null,
      legacyFutureK: legacyFuture,
      audited: false,
      amountK: amount,
      zonedK: zoned,
    };
  }
  const signed = line.billed - amount - line.reversal;
  const future = line.zoned_eligible === true ? Math.max(0, amount - zoned) : 0;
  return {
    status: 'credit',
    reasonCode: 'signed_terms_valid',
    signedAdjustmentK: signed,
    futureOpportunityK: future,
    legacyFutureK: legacyFuture,
    audited: true,
    amountK: amount,
    zonedK: zoned,
  };
}

function currentAmount(line) {
  if (line.tier_at === undefined || line.tier_rate === undefined) return line.units * line.flat;
  const head = Math.min(line.units, line.tier_at);
  return head * line.flat + Math.max(0, line.units - line.tier_at) * line.tier_rate;
}

function zonedAmount(line) {
  return (line.units - line.night_units) * line.day + line.night_units * line.night;
}

function normalizePackets(productRoot, dataset) {
  const sourcePath = g3SourcePath(productRoot, dataset);
  if (!sourcePath) throw new Error(`G3 ${dataset} source fixture not found`);
  const rawText = fs.readFileSync(sourcePath, 'utf8');
  const raw = JSON.parse(rawText);
  const packets = [];
  if (Array.isArray(raw) && raw.length && raw[0]?.obs?.kind) {
    for (const row of raw.filter((item) => item.obs?.kind === 'bill')) {
      packets.push({
        packetId: row.id,
        accounts: row.obs.accounts,
        sharedCostK: row.obs.shared_cost,
        accountCostK: row.obs.account_cost,
        stratum: row.stratum,
      });
    }
  } else if (Array.isArray(raw)) {
    for (const row of raw.filter((item) => Array.isArray(item.accounts))) {
      packets.push({
        packetId: row.id,
        accounts: row.accounts,
        sharedCostK: row.shared_cost,
        accountCostK: row.account_cost,
        stratum: 'synthetic-bills-projection',
      });
    }
  }
  return { packets, sourcePath, digest: sha256(rawText) };
}

export function replayG3(productRoot, dataset) {
  if (!['primary', 'reserve'].includes(dataset)) throw new Error('dataset must be primary or reserve');
  const { packets, sourcePath, digest } = normalizePackets(productRoot, dataset);
  const rows = [];
  const packetSummaries = [];
  for (const packet of packets) {
    let packetSigned = 0;
    let packetCost = 0;
    let auditedCount = 0;
    const docs = [];
    packet.accounts.forEach((line, rowIndex) => {
      const replay = replayBillLine(line);
      if (replay.audited) {
        auditedCount += 1;
        if (!docs.includes(line.group)) docs.push(line.group);
      }
      packetSigned += replay.signedAdjustmentK || 0;
      rows.push({
        packetId: packet.packetId,
        rowIndex,
        groupKey: line.group,
        payer: line.payer,
        signedAdjustmentK: replay.signedAdjustmentK,
        futureOpportunityK: replay.futureOpportunityK,
        legacyFutureK: replay.legacyFutureK,
        status: replay.status,
        reasonCode: replay.reasonCode,
        proof: line.proof,
        zonedEligible: line.zoned_eligible,
        units: line.units,
        nightUnits: line.night_units,
        rates: { flat: line.flat, day: line.day, night: line.night, tierAt: line.tier_at ?? null, tierRate: line.tier_rate ?? null },
        reversalK: line.reversal,
        billedK: line.billed,
        replayedK: replay.amountK,
        zonedK: replay.zonedK,
        sourceRefs: [{ kind: 'g3_obs', id: `${packet.packetId}:${rowIndex}`, version: 1, evidenceId: null }],
      });
    });
    packetCost = packet.accountCostK * packet.accounts.length
      + packet.sharedCostK * new Set(packet.accounts.map(line => line.group)).size;
    packetSummaries.push({
      packetId: packet.packetId,
      lines: packet.accounts.length,
      auditedCount,
      uniqueDocuments: docs,
      signedK: packetSigned,
      costK: packetCost,
      eligibleCostK: packet.accountCostK * auditedCount + packet.sharedCostK * docs.length,
      independentCostK: packet.accounts.length * (packet.accountCostK + packet.sharedCostK),
    });
  }
  const signedK = rows.reduce((sum, row) => sum + (row.signedAdjustmentK || 0), 0);
  const enrolledCostK = packetSummaries.reduce((sum, packet) => sum + packet.costK, 0);
  const legacyFutureK = rows.reduce((sum, row) => sum + (row.legacyFutureK || 0), 0);
  const supportedFutureK = rows.reduce((sum, row) => sum + (row.futureOpportunityK || 0), 0);
  const suppressedRows = rows.filter((row) => row.proof !== true && (row.legacyFutureK || 0) > 0);
  const suppressedK = suppressedRows.reduce((sum, row) => sum + row.legacyFutureK, 0);
  return {
    dataset,
    fixtureId: `G3-${dataset}-2024-archive`,
    sourcePath: path.relative(productRoot, sourcePath),
    sourceDigest: digest,
    rows,
    packetSummaries,
    totals: {
      packets: packets.length,
      lines: rows.length,
      signedK,
      enrolledCostK,
      modeledNetK: signedK - enrolledCostK,
      legacyFutureK,
      supportedFutureK,
      suppressedK,
      suppressedCount: suppressedRows.length,
    },
  };
}

export function g3CsvRows(replay) {
  return replay.rows.map((row) => ({
    packetId: row.packetId,
    rowIndex: row.rowIndex,
    groupKey: row.groupKey,
    payer: row.payer,
    signedAdjustmentK: row.signedAdjustmentK,
    futureOpportunityK: row.futureOpportunityK,
    legacyFutureK: row.legacyFutureK,
    auditExcludedFutureK: Math.max(0, (row.legacyFutureK ?? 0) - (row.futureOpportunityK ?? 0)),
    status: row.status,
    reasonCode: row.reasonCode,
    sourceId: `${row.packetId}:${row.rowIndex}`,
  }));
}
