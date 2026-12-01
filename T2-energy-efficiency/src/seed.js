import { snapshotCase } from './case-evidence.js';
import { entitlementPin, lineContext } from './services.js';
import fs from 'node:fs';
import { assetPath } from './assets.js';
import { getMeta, setMeta } from './db.js';
import { makePasswordRecord } from './auth.js';
import { FIXED_NOW, sha256 } from './util.js';

export const SEED_VERSION = 't2-balance-seed-2026-11-27.4';
const COMPATIBLE_LEGACY_SEED_VERSIONS = new Set(['t2-balance-seed-2026-11-27.1']);

function recognizedLegacyFixture(db) {
  try {
    const coreUsers = ['u-employee-n', 'u-employee-s', 'u-manager-n', 'u-ops-n', 'u-regional-n', 'u-hr-n', 'u-maker-n', 'u-checker-n', 'u-poster-n', 'u-poster2-n', 'u-it-n', 'u-security-n'];
    const coreFacilities = ['N-03', 'N-05', 'N-FIN', 'N-A', 'N-B', 'N-14', 'N-TWIN', 'S-01'];
    const coreAccounts = ['P1', 'P2', 'P3', 'P4', 'OCT-1', 'ACC-N03-E', 'ACC-N03-W', 'ACC-N03-H', 'ACC-N03-G'];
    const coreMeters = ['m-n03-water', 'm-n03-e', 'm-n03-heat', 'm-n03-gas'];
    const inList = (ids) => ids.map(() => '?').join(',');
    const countIn = (table, column, ids) => db.prepare(`SELECT COUNT(*) AS n FROM ${table} WHERE ${column} IN (${inList(ids)})`).get(...ids).n;
    return getMeta(db, 'fixtureId') === 'T2-FIXTURE-2026-11-27'
      && countIn('users', 'id', coreUsers) === coreUsers.length
      && countIn('facilities', 'id', coreFacilities) === coreFacilities.length
      && countIn('accounts', 'id', coreAccounts) === coreAccounts.length
      && countIn('meters', 'id', coreMeters) === coreMeters.length;
  } catch {
    return false;
  }
}

function pdfBytes(text) {
  const stream = `BT /F1 10 Tf 40 760 Td (${text.replace(/[()\\]/g, '')}) Tj ET`;
  const objects = [
    '1 0 obj<</Type/Catalog/Pages 2 0 R>>endobj\n',
    '2 0 obj<</Type/Pages/Kids[3 0 R]/Count 1>>endobj\n',
    '3 0 obj<</Type/Page/Parent 2 0 R/MediaBox[0 0 595 842]/Resources<</Font<</F1 4 0 R>>>>/Contents 5 0 R>>endobj\n',
    '4 0 obj<</Type/Font/Subtype/Type1/BaseFont/Helvetica>>endobj\n',
    `5 0 obj<</Length ${stream.length}>>stream\n${stream}\nendstream\nendobj\n`,
  ];
  let out = '%PDF-1.4\n';
  const offsets = [0];
  for (const object of objects) {
    offsets.push(Buffer.byteLength(out, 'utf8'));
    out += object;
  }
  const xref = Buffer.byteLength(out, 'utf8');
  out += `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n`;
  for (let i = 1; i <= objects.length; i += 1) out += `${String(offsets[i]).padStart(10, '0')} 00000 n \n`;
  out += `trailer<</Size ${objects.length + 1}/Root 1 0 R>>\nstartxref\n${xref}\n%%EOF\n`;
  return Buffer.from(out, 'utf8');
}

function hoursWeekdays() {
  return JSON.stringify({
    mon: [{ from: '09:00', to: '18:00' }],
    tue: [{ from: '09:00', to: '18:00' }],
    wed: [{ from: '09:00', to: '18:00' }],
    thu: [{ from: '09:00', to: '18:00' }],
    fri: [{ from: '09:00', to: '18:00' }],
    sat: [],
    sun: [],
  });
}

export function seedIfNeeded(db, productRoot, { scale = 38000 } = {}) {
  const existingSeedVersion = getMeta(db, 'seedVersion');
  if (existingSeedVersion === SEED_VERSION) return false;
  if (existingSeedVersion) {
    if (COMPATIBLE_LEGACY_SEED_VERSIONS.has(existingSeedVersion) && recognizedLegacyFixture(db)) return false;
    throw new Error(`unsupported or incomplete seed version: ${existingSeedVersion}`);
  }
  db.exec('BEGIN IMMEDIATE');
  try {
    const now = FIXED_NOW;
    const seqSeed = 1;
    const insertUser = db.prepare('INSERT INTO users(id,login,name,role,password_hash,salt,region,created_at) VALUES(?,?,?,?,?,?,?,?)');
    const users = [
      ['u-employee-n', 'employee-n', 'Иван Соколов', 'employee'],
      ['u-employee-s', 'employee-s', 'Мария Югова', 'employee'],
      ['u-manager-n', 'manager-n', 'Ольга Крылова', 'manager'],
      ['u-ops-n', 'ops-n', 'Павел Ершов', 'operations'],
      ['u-regional-n', 'regional-n', 'Наталья Вершинина', 'regional'],
      ['u-hr-n', 'hr-n', 'Елена Миронова', 'hr'],
      ['u-maker-n', 'maker-n', 'Антон Киселёв', 'finance'],
      ['u-checker-n', 'checker-n', 'Вера Лебедева', 'finance'],
      ['u-poster-n', 'poster-n', 'Игорь Самарин', 'finance'],
      ['u-poster2-n', 'poster2-n', 'Софья Глебова', 'finance'],
      ['u-it-n', 'it-n', 'Роман Ефимов', 'administrator'],
      ['u-security-n', 'security-n', 'Дарья Волкова', 'security'],
    ];
    for (const [id, login, name, role] of users) {
      const pass = makePasswordRecord(login);
      insertUser.run(id, login, name, role, pass.hash, pass.salt, login.endsWith('-s') ? 'south' : 'north', now);
    }

    const insertGrant = db.prepare('INSERT INTO grants(id,user_id,capability,scope_json,valid_from,valid_to,revoked_at,revoked_reason,created_by,created_at,seq) VALUES(?,?,?,?,?,?,?,?,?,?,?)');
    let grantIndex = 0;
    const grant = (userId, capability, scope = {}) => {
      grantIndex += 1;
      insertGrant.run(`gr-${String(grantIndex).padStart(3, '0')}`, userId, capability, JSON.stringify(scope), '2026-01-01T00:00:00.000Z', null, null, null, 'seed', now, seqSeed);
    };
    grant('u-employee-n', 'branch.read', { facilityId: 'N-03' });
    grant('u-employee-n', 'reading.submit', { facilityId: 'N-03' });
    grant('u-employee-n', 'evidence.write', { facilityId: 'N-03' });
    grant('u-employee-n', 'evidence.read', { facilityId: 'N-03' });
    grant('u-employee-n', 'work.complete', { facilityId: 'N-03' });
    grant('u-employee-n', 'work.acknowledge', { facilityId: 'N-03' });
    grant('u-employee-s', 'branch.read', { facilityId: 'S-01' });
    grant('u-employee-s', 'reading.submit', { facilityId: 'S-01' });
    grant('u-employee-s', 'evidence.write', { facilityId: 'S-01' });
    grant('u-manager-n', 'branch.read', { region: 'north' });
    grant('u-manager-n', 'network.read', { region: 'north' });
    grant('u-manager-n', 'meter.read', { region: 'north' });
    grant('u-manager-n', 'branch.create', { region: 'north' });
    grant('u-manager-n', 'branch.edit', { region: 'north' });
    grant('u-manager-n', 'visitors.write', { region: 'north' });
    grant('u-manager-n', 'work.create', { region: 'north' });
    grant('u-manager-n', 'work.review', { region: 'north' });
    grant('u-manager-n', 'case.manage', { region: 'north' });
    grant('u-manager-n', 'case.refer', { region: 'north' });
    grant('u-manager-n', 'evidence.write', { region: 'north' });
    grant('u-manager-n', 'evidence.read', { region: 'north' });
    grant('u-manager-n', 'explain.read', { region: 'north' });
    grant('u-ops-n', 'branch.read', { region: 'north' });
    grant('u-ops-n', 'meter.manage', { region: 'north' });
    grant('u-ops-n', 'reading.submit', { region: 'north' });
    grant('u-ops-n', 'import.write', { region: 'north' });
    grant('u-ops-n', 'work.create', { region: 'north' });
    grant('u-ops-n', 'work.schedule', { region: 'north' });
    grant('u-ops-n', 'work.verify', { region: 'north' });
    grant('u-ops-n', 'evidence.write', { region: 'north' });
    grant('u-ops-n', 'evidence.read', { region: 'north' });
    grant('u-ops-n', 'triage.read', { region: 'north' });
    grant('u-regional-n', 'network.read', { region: 'north' });
    grant('u-regional-n', 'branch.read', { region: 'north' });
    grant('u-regional-n', 'branch.publish', { region: 'north' });
    grant('u-regional-n', 'report.create', { region: 'north' });
    grant('u-regional-n', 'export', { region: 'north' });
    grant('u-regional-n', 'finance.settlements.export', { region: 'north' });
    grant('u-regional-n', 'replay.read', { region: 'north' });
    grant('u-regional-n', 'replay.export', { region: 'north' });
    grant('u-regional-n', 'evidence.read', { region: 'north' });
    grant('u-regional-n', 'terms.publish', { region: 'north' });
    grant('u-hr-n', 'workload.read', { region: 'north' });
    grant('u-hr-n', 'branch.read', { region: 'north' });
    const financeAccounts = ['P1', 'P2', 'P3', 'P4', 'OCT-1'];
    grant('u-maker-n', 'terms.write', { accounts: financeAccounts });
    grant('u-maker-n', 'finance.propose', { accounts: financeAccounts });
    grant('u-checker-n', 'finance.approve', { accounts: financeAccounts });
    grant('u-poster-n', 'finance.post', { accounts: financeAccounts });
    grant('u-poster2-n', 'finance.post', { accounts: financeAccounts });
    for (const uid of ['u-maker-n', 'u-checker-n', 'u-poster-n', 'u-poster2-n']) {
      grant(uid, 'accounts.read', { accounts: financeAccounts });
      grant(uid, 'evidence.read', { accounts: financeAccounts });
    }
    grant('u-it-n', 'config.write', { region: 'north' });
    grant('u-it-n', 'config.publish', { region: 'north' });
    grant('u-it-n', 'equipment.write', { region: 'north' });
    grant('u-it-n', 'demo.clock', { region: 'north' });
    grant('u-it-n', 'grant.manage', { region: 'north' });
    grant('u-security-n', 'grant.manage', { region: 'north' });
    grant('u-security-n', 'grant.manage', { region: 'north', accounts: financeAccounts });
    grant('u-security-n', 'audit.read', { region: 'north' });
    grant('u-regional-n', 'accounts.read', { region: 'north', accounts: ['P1', 'P2', 'P3', 'P4', 'OCT-1', 'ACC-NH1-H', 'ACC-NH2-H'] });
    grant('u-regional-n', 'triage.queue.read', { region: 'north' });

    const insertConfig = db.prepare(`INSERT INTO config_versions(id,kind,key,version,label,effective_from,effective_to,definition_json,reason,state,actor_id,approver_id,preview_hash,created_at,published_at,retired_at,seq)
      VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`);
    const configRows = [
      ['cv-branch-post-1', 'branch', 'post-office', 1, 'Отделение почтовой связи', '2026-01-01', null, {
        target: 'branch', type: 'object', fields: [
          { id: 'fv-access-note-1', key: 'access_note', label: 'Заметка о доступе', scalar: 'text', required: false, roles: ['manager', 'operations'] },
          { id: 'fv-capacity-limit-1', key: 'capacity_limit', label: 'Лимит вместимости', scalar: 'number', required: false, roles: ['manager'] },
          { id: 'fv-next-review-1', key: 'next_review', label: 'Дата следующей ревизии', scalar: 'date', required: false, roles: ['manager'] },
          { id: 'fv-landlord-access-1', key: 'landlord_access', label: 'Доступ арендодателя', scalar: 'boolean', required: false, roles: ['manager'] },
        ],
      }],
      ['cv-equipment-submeter-1', 'equipment', 'submeter', 1, 'Субучётчик', '2026-01-01', null, { target: 'equipment', type: 'object', fields: [] }],
      ['cv-resource-electricity-1', 'resource', 'electricity', 1, 'Электроэнергия', '2026-01-01', null, { unit: 'kWh', applicability: 'all' }],
      ['cv-resource-heat-1', 'resource', 'heat', 1, 'Тепловая энергия', '2026-01-01', null, { unit: 'Gcal', applicability: 'all' }],
      ['cv-resource-water-1', 'resource', 'water', 1, 'Вода', '2026-01-01', null, { unit: 'm3', applicability: 'all' }],
      ['cv-resource-gas-1', 'resource', 'gas', 1, 'Газ', '2026-01-01', null, { unit: 'm3', applicability: 'explicit' }],
      ['cv-work-cleaning-1', 'work', 'cleaning', 1, 'Уборка', '2026-01-01', null, { target: 'work', type: 'object', mandatory: false, skills: ['cleaning'], fields: [] }],
      ['cv-work-maintenance-1', 'work', 'maintenance', 1, 'Техническое обслуживание', '2026-01-01', null, { target: 'work', type: 'object', mandatory: false, skills: ['electrical'], fields: [] }],
      ['cv-work-verification-1', 'work', 'pressure-verification', 1, 'Поверка давления', '2026-01-01', null, { target: 'work', type: 'object', mandatory: true, skills: ['pressure'], fields: [] }],
      ['cv-work-repair-1', 'work', 'repair', 1, 'Ремонт', '2026-01-01', null, { target: 'work', type: 'object', mandatory: false, skills: ['plumbing'], fields: [] }],
    ];
    for (const [id, kind, key, version, label, from, to, definition] of configRows) {
      insertConfig.run(id, kind, key, version, label, from, to, JSON.stringify(definition), 'seed', 'published', 'u-it-n', 'u-it-n', `seed-${id}`, now, now, null, seqSeed);
    }

    const insertFacility = db.prepare('INSERT INTO facilities(id,region,type_key,status,current_version,created_at,created_seq) VALUES(?,?,?,?,?,?,?)');
    const insertFv = db.prepare(`INSERT INTO facility_versions(id,facility_id,version,name,climate_band,type_version_id,address,area_m2,floors,hours_json,time_zone,responsible_json,photo_id,effective_from,effective_to,state,reason,actor_id,approver_id,custom_values_json,created_at,seq,supersedes_version)
      VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`);
    const facility = (id, region, type, version, name, area, address, photo = null, versionIdSuffix = '1', effectiveFrom = '2026-01-01', state = 'published') => {
      insertFacility.run(id, region, type, state === 'published' ? 'active' : 'draft', version, now, seqSeed);
      insertFv.run(`fv-${id}-${versionIdSuffix}`, id, version, name, 'Dfb', 'cv-branch-post-1', address, String(area), 1, hoursWeekdays(), 'Europe/Moscow', JSON.stringify(['u-manager-n', 'u-employee-n']), photo, effectiveFrom, null, state, 'seed fixture', 'u-manager-n', state === 'published' ? 'u-regional-n' : null, '{}', now, seqSeed, null);
    };

    const insertEvidence = db.prepare(`INSERT INTO evidence(id,parent_kind,parent_id,kind,date,file_name,mime,bytes,digest,signer,document_ref,scope_json,claims_json,reviewed_by,reviewed_at,created_at)
      VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`);
    const evidence = (id, parentKind, parentId, kind, date, fileName, mime, bytes, scope, claims = [], signer = 'Алексей Громов', documentRef = null, reviewedBy = 'u-ops-n') => {
      insertEvidence.run(id, parentKind, parentId, kind, date, fileName, mime, bytes, sha256(bytes), signer, documentRef, JSON.stringify(scope), JSON.stringify(claims), reviewedBy, now, now);
    };

    const branchFile = assetPath(productRoot, 'branch.jpg');
    if (!branchFile) throw Error('Missing fixture photograph');
    const branchBytes = fs.readFileSync(branchFile);
    evidence('ev-branch-photo-n03', 'branch', 'N-03', 'photo', '2026-11-01', 'branch.jpg', 'image/jpeg', branchBytes, { region: 'north', facilityId: 'N-03' }, [], 'Павел Ершов');

    facility('N-03', 'north', 'post-office', 2, 'ОПС Архангельск 3', 200, 'ул. Воскресенская, 14, Архангельск', 'ev-branch-photo-n03', '2', '2026-11-01');
    insertFv.run('fv-N-03-1', 'N-03', 1, 'ОПС Архангельск 3', 'Dfb', 'cv-branch-post-1', 'ул. Воскресенская, 14, Архангельск', '100', 1, hoursWeekdays(), 'Europe/Moscow', JSON.stringify(['u-manager-n', 'u-employee-n']), 'ev-branch-photo-n03', '2026-01-01', '2026-11-01', 'published', 'initial area', 'u-manager-n', 'u-regional-n', '{}', now, seqSeed, null);
    facility('N-05', 'north', 'post-office', 1, 'ОПС Архангельск 5', 80, 'пр. Обводный канал, 118, Архангельск', null, '1');
    facility('S-01', 'south', 'post-office', 1, 'ОПС Ростов-на-Дону 1', 120, 'пр. Буденновский, 21, Ростов-на-Дону', null, '1');
    facility('N-FIN', 'north', 'post-office', 1, 'ОПС Архангельск 21', 150, 'ул. Карла Маркса, 6, Архангельск', null, '1');
    facility('N-A', 'north', 'post-office', 1, 'ОПС Архангельск 8', 100, 'пр. Троицкий, 52, Архангельск', null, '1');
    facility('N-B', 'north', 'post-office', 1, 'ОПС Архангельск 12', 140, 'ул. Поморская, 27, Архангельск', null, '1');
    facility('N-14', 'north', 'post-office', 1, 'ОПС Архангельск 14', 95, 'ул. Урицкого, 44, Архангельск', null, '1');
    facility('N-TWIN', 'north', 'post-office', 1, 'ОПС Архангельск 15', 140, 'наб. Северной Двины, 31, Архангельск', null, '1');
    facility('N-H1', 'north', 'post-office', 1, 'ОПС Северодвинск 2', 120, 'ул. Ломоносова, 18, Северодвинск', null, '1');
    facility('N-H2', 'north', 'post-office', 1, 'ОПС Новодвинск 4', 160, 'ул. Доватора, 9, Новодвинск', null, '1');
    for (const id of ['COH-A', 'COH-B', 'COH-C', 'COH-D']) {
      facility(id, 'north', 'post-office', 1, `ОПС Архангельск ${id.slice(-1)}2`, 100, `ул. Комсомольская, ${id.slice(-1)}2, Архангельск`, null, '1');
    }

    const insertVisitors = db.prepare('INSERT INTO visitors(id,facility_id,period_from,period_to,count,reason,evidence_json,version,actor_id,created_at,seq) VALUES(?,?,?,?,?,?,?,?,?,?,?)');
    for (const [id, facilityId, from, to, count] of [
      ['vis-n03-oct', 'N-03', '2026-10-01', '2026-11-01', 100],
      ['vis-n03-nov', 'N-03', '2026-11-01', '2026-12-01', 100],
      ['vis-n05-nov', 'N-05', '2026-11-01', '2026-12-01', 0],
      ['vis-nh1-nov', 'N-H1', '2026-11-01', '2026-12-01', 120],
      ['vis-nh2-nov', 'N-H2', '2026-11-01', '2026-12-01', 80],
    ]) insertVisitors.run(id, facilityId, from, to, count, null, '[]', 1, 'u-manager-n', now, seqSeed);

    const insertAccount = db.prepare('INSERT INTO accounts(id,facility_id,resource,supplier,contract,state,version,created_at) VALUES(?,?,?,?,?,?,?,?)');
    for (const [id, facilityId, resource, supplier, contract] of [
      ['P1', 'N-FIN', 'electricity', 'СевЭнерго', 'P1/2026'],
      ['P2', 'N-FIN', 'electricity', 'СевЭнерго', 'P2/2026'],
      ['P3', 'N-FIN', 'electricity', 'СевЭнерго', 'P3/2026'],
      ['P4', 'N-FIN', 'electricity', 'СевЭнерго', 'P4/2026'],
      ['OCT-1', 'N-FIN', 'electricity', 'СевЭнерго', 'OCT/2026'],
      ['ACC-A-W', 'N-A', 'water', 'Водоканал', 'A/2026'],
      ['ACC-B-W', 'N-B', 'water', 'Водоканал', 'B/2026'],
      ['ACC-14-W', 'N-14', 'water', 'Водоканал', '14/2026'],
      ['ACC-TWIN-W', 'N-TWIN', 'water', 'Водоканал', 'TWIN/2026'],
      ['ACC-N03-E', 'N-03', 'electricity', 'СевЭнерго', 'N03-E/2026'],
      ['ACC-N03-W', 'N-03', 'water', 'Водоканал', 'N03-W/2026'],
      ['ACC-N03-H', 'N-03', 'heat', 'Теплосеть', 'N03-H/2026'],
      ['ACC-N03-G', 'N-03', 'gas', 'Газснаб', 'N03-G/2026'],
      ['ACC-NH1-H', 'N-H1', 'heat', 'Теплосеть', 'NH1-H/2026'],
      ['ACC-NH2-H', 'N-H2', 'heat', 'Теплосеть', 'NH2-H/2026'],
    ]) insertAccount.run(id, facilityId, resource, supplier, contract, 'active', 1, now);

    const insertTerms = db.prepare(`INSERT INTO terms_versions(id,account_id,kind,version,effective_from,effective_to,evidence_json,terms_json,reason,state,actor_id,approver_id,created_at,seq)
      VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?)`);
    const tariffTerms = (rateK, eligibility = true) => JSON.stringify({
      menuId: `menu-${rateK}`,
      category: 'small-business',
      unit: 'kWh',
      energy: { accumulation: 'slice', registers: [{ register: 'day', tiers: [{ through: null, rateK: String(rateK) }] }] },
      fixedK: '0',
      demand: null,
      vat: { mode: 'inclusive', rate: '0', taxableGroup: 'energy' },
      eligibility: eligibility ? { evidenceIds: ['ev-terms-generic'], zoneScheduleId: 'zone-none', transmissionId: 'transmission-none', noticeSatisfiedOn: '2026-10-20', switchCostK: 0 } : null,
    });
    const waterTariff = (rateK) => JSON.stringify({
      menuId: `water-${rateK}`,
      category: 'water',
      unit: 'm3',
      energy: { accumulation: 'slice', registers: [{ register: 'main', tiers: [{ through: null, rateK: String(rateK) }] }] },
      fixedK: '0',
      demand: null,
      vat: { mode: 'inclusive', rate: '0', taxableGroup: 'energy' },
      eligibility: null,
    });
    evidence('ev-terms-generic', 'account', 'P1', 'terms', '2026-10-28', 'prilozhenie-tarify-2026.pdf', 'application/pdf', pdfBytes('synthetic signed tariff terms'), { region: 'north', accounts: ['P1', 'P2', 'P3', 'P4', 'OCT-1', 'ACC-NH1-H', 'ACC-NH2-H'] }, [], 'Марина Орлова');
    evidence('ev-terms-OCT-1', 'account', 'OCT-1', 'terms', '2026-09-20', 'oct-zones.pdf', 'application/pdf',
      pdfBytes('Synthetic signed October 60 kWh day and 40 kWh night comparison profile'),
      { region: 'north', accountId: 'OCT-1' }, [], 'u-regional-n');
    for (const account of ['P1', 'P2', 'P3', 'P4']) {
      evidence(`ev-terms-${account}`, 'account', account, 'terms', '2026-10-28', `${account}-terms.pdf`, 'application/pdf',
        pdfBytes(`Synthetic signed account terms: ${account}`), { region: 'north', accountId: account }, [], 'Марина Орлова');
    }
    for (const account of ['P1', 'P2', 'P3']) {
      insertTerms.run(`tv-${account}-tariff-1`, account, 'tariff', 1, '2026-11-01', '2026-11-15', JSON.stringify([`ev-terms-${account}`]), tariffTerms(525), 'dated amendment', 'published', 'u-maker-n', 'u-regional-n', now, seqSeed);
      insertTerms.run(`tv-${account}-tariff-2`, account, 'tariff', 2, '2026-11-15', '2026-12-01', JSON.stringify([`ev-terms-${account}`]), tariffTerms(610), 'dated amendment', 'published', 'u-maker-n', 'u-regional-n', now, seqSeed);
      insertTerms.run(`tv-${account}-rights-1`, account, 'rights', 1, '2026-11-01', '2026-12-01', JSON.stringify([`ev-terms-${account}`]), JSON.stringify({
        boundary: 'meter', lease: 'variable', payers: [
          { payer: 'post', share: '0.75', canAdjust: true, canPost: true, canSwitch: true, canRepair: true },
          { payer: 'landlord', share: '0.25', canAdjust: true, canPost: true, canSwitch: false, canRepair: false },
        ],
      }), 'signed allocation', 'published', 'u-maker-n', 'u-regional-n', now, seqSeed);
    }
    insertTerms.run('tv-P4-tariff-1', 'P4', 'tariff', 1, '2026-11-01', '2026-12-01', JSON.stringify(['ev-terms-P4']), tariffTerms(610), 'landlord-only rider', 'published', 'u-maker-n', 'u-regional-n', now, seqSeed);
    insertTerms.run('tv-P4-rights-1', 'P4', 'rights', 1, '2026-11-01', '2026-12-01', JSON.stringify(['ev-terms-P4']), JSON.stringify({
      boundary: 'meter', lease: 'fixed', payers: [
        { payer: 'landlord', share: '1', canAdjust: true, canPost: false, canSwitch: false, canRepair: true },
      ],
    }), 'landlord-only rider', 'published', 'u-maker-n', 'u-regional-n', now, seqSeed);

    for (const [account, rate1, rate2] of [['ACC-A-W', 10000, 13000], ['ACC-B-W', 10000, 10000], ['ACC-14-W', 10000, 10000], ['ACC-TWIN-W', 10000, 10000]]) {
      insertTerms.run(`tv-${account}-tariff-1`, account, 'tariff', 1, '2026-10-01', '2026-11-01', '[]', waterTariff(rate1), 'prior water tariff', 'published', 'u-manager-n', 'u-regional-n', now, seqSeed);
      insertTerms.run(`tv-${account}-tariff-2`, account, 'tariff', 2, '2026-11-01', '2026-12-01', '[]', waterTariff(rate2), 'current water tariff', 'published', 'u-manager-n', 'u-regional-n', now, seqSeed);
    }
    insertTerms.run('tv-ACC-B-W-rights-1', 'ACC-B-W', 'rights', 1, '2026-10-01', '2026-12-01', JSON.stringify(['ev-b-lease']), JSON.stringify({
      boundary: 'meter', lease: 'fixed', payers: [{ payer: 'landlord', share: '1', canAdjust: true, canPost: false, canSwitch: false, canRepair: true }],
    }), 'signed landlord-only lease', 'published', 'u-manager-n', 'u-regional-n', now, seqSeed);
    insertTerms.run('tv-ACC-TWIN-W-rights-1', 'ACC-TWIN-W', 'rights', 1, '2026-10-01', '2026-12-01', '[]', JSON.stringify({
      boundary: 'meter', lease: 'variable', payers: [{ payer: 'post', share: '1', canAdjust: true, canPost: true, canSwitch: true, canRepair: true }],
    }), 'signed postal variable lease', 'published', 'u-manager-n', 'u-regional-n', now, seqSeed);

    const insertMeter = db.prepare('INSERT INTO meters(id,facility_id,account_id,resource,register,unit,boundary,verification_due,state,version,created_at) VALUES(?,?,?,?,?,?,?,?,?,?,?)');
    const insertSegment = db.prepare('INSERT INTO meter_segments(id,meter_id,from_instant,to_instant,factor,rollover_modulus,closing_evidence_id,opening_evidence_id,state,version) VALUES(?,?,?,?,?,?,?,?,?,?)');
    const insertReading = db.prepare('INSERT INTO readings(id,meter_id,register,observed_at,value,unit,source,evidence_json,status,hold_code,actor_id,supersedes_id,version,created_at,seq) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)');
    const meter = (id, facilityId, accountId, resource, register, unit, boundary = 'own') => {
      insertMeter.run(id, facilityId, accountId, resource, register, unit, boundary, '2027-01-15', 'active', 1, now);
      insertSegment.run(`seg-${id}-1`, id, '2026-01-01T00:00:00.000Z', null, '1', register === 'main' ? '1000' : null, null, null, 'active', 1);
    };
    const reading = (id, meterId, register, observedAt, value, unit, source = 'manual', actor = 'u-ops-n') => {
      insertReading.run(id, meterId, register, observedAt, String(value), unit, source, '[]', 'accepted', null, actor, null, 1, now, seqSeed);
    };

    for (const account of ['P1', 'P2', 'P3', 'P4', 'OCT-1']) meter(`m-${account}-e`, 'N-FIN', account, 'electricity', 'day', 'kWh');
    for (const account of ['P1', 'P2', 'P3', 'P4']) {
      const meterId = `m-${account}-e`;
      reading(`rd-${account}-1101`, meterId, 'day', '2026-10-31T21:00:00.000Z', 1000, 'kWh');
      reading(`rd-${account}-1115`, meterId, 'day', '2026-11-14T21:00:00.000Z', 1040, 'kWh');
      reading(`rd-${account}-1201`, meterId, 'day', '2026-11-30T21:00:00.000Z', 1100, 'kWh');
    }
    reading('rd-OCT-1-1001', 'm-OCT-1-e', 'day', '2026-09-30T21:00:00.000Z', 0, 'kWh');
    reading('rd-OCT-1-1031', 'm-OCT-1-e', 'day', '2026-10-31T21:00:00.000Z', 100, 'kWh');
    for (const [register, quantity] of [['day', 60], ['night', 40]]) {
      meter(`m-OCT-zone-${register}`, 'N-FIN', 'OCT-1', 'electricity', register, 'kWh');
      reading(`rd-OCT-zone-${register}-from`, `m-OCT-zone-${register}`, register, '2026-09-30T21:00:00.000Z', 0, 'kWh');
      reading(`rd-OCT-zone-${register}-to`, `m-OCT-zone-${register}`, register, '2026-10-31T21:00:00.000Z', quantity, 'kWh');
    }

    meter('m-n03-water', 'N-03', 'ACC-N03-W', 'water', 'main', 'm3');
    meter('m-n03-e', 'N-03', 'ACC-N03-E', 'electricity', 'day', 'kWh');
    meter('m-n03-heat', 'N-03', 'ACC-N03-H', 'heat', 'main', 'Gcal');
    meter('m-n03-gas', 'N-03', 'ACC-N03-G', 'gas', 'main', 'm3');
    reading('rd-n03-water-1000', 'm-n03-water', 'main', '2026-11-01T00:00:00.000Z', 1000, 'm3');
    reading('rd-n03-gas-0', 'm-n03-gas', 'main', '2026-11-01T00:00:00.000Z', 0, 'm3');
    reading('rd-n03-electricity-0', 'm-n03-e', 'day', '2026-11-01T00:00:00.000Z', 0, 'kWh');
    reading('rd-n03-heat-0', 'm-n03-heat', 'main', '2026-11-01T00:00:00.000Z', 0, 'Gcal');
    for (const [suffix, resource, register, unit, rateK] of [
      ['W', 'water', 'main', 'm3', '10000'],
      ['E', 'electricity', 'day', 'kWh', '500'],
      ['H', 'heat', 'main', 'Gcal', '200000'],
      ['G', 'gas', 'main', 'm3', '700'],
    ]) {
      const accountId = `ACC-N03-${suffix}`;
      const evidenceId = `ev-n03-reading-terms-${suffix}`;
      const from = '2026-11-01';
      const to = '2027-01-01';
      evidence(evidenceId, 'account', accountId, 'terms', from, `${accountId}-reading-demo.pdf`, 'application/pdf',
        pdfBytes(`Synthetic N-03 ${resource} demo, ${register} register, ${rateK} kopecks per ${unit}, ${from} to ${to} local dates`),
        { region: 'north', facilityId: 'N-03', accountId, resource }, [], 'Алексей Громов', evidenceId, 'u-regional-n');
      insertTerms.run(`tv-${accountId}-reading-demo`, accountId, 'tariff', 1, from, to, JSON.stringify([evidenceId]), JSON.stringify({
        synthetic: true, menuId: `n03-reading-${resource}`, category: resource, unit,
        energy: { accumulation: 'slice', registers: [{ register, tiers: [{ through: null, rateK }] }] },
        fixedK: '0', demand: null, vat: { mode: 'inclusive', rate: '0', taxableGroup: 'energy' }, eligibility: null,
      }), 'synthetic daily reading demonstration', 'published', 'u-maker-n', 'u-regional-n', now, seqSeed);
    }


    for (const [prefix, account, facilityId] of [['a', 'ACC-A-W', 'N-A'], ['b', 'ACC-B-W', 'N-B'], ['14', 'ACC-14-W', 'N-14'], ['twin', 'ACC-TWIN-W', 'N-TWIN']]) {
      const meterId = `m-${prefix}-water`;
      meter(meterId, facilityId, account, 'water', 'main', 'm3');
      if (prefix === 'a') {
        reading('rd-a-1000', meterId, 'main', '2026-09-30T21:00:00.000Z', 1030, 'm3');
        reading('rd-a-1100', meterId, 'main', '2026-10-31T21:00:00.000Z', 1130, 'm3');
        reading('rd-a-1200', meterId, 'main', '2026-11-30T21:00:00.000Z', 1230, 'm3');
      } else {
        reading(`rd-${prefix}-1000`, meterId, 'main', '2026-09-30T21:00:00.000Z', 1000, 'm3');
        reading(`rd-${prefix}-1100`, meterId, 'main', '2026-10-31T21:00:00.000Z', 1100, 'm3');
        reading(`rd-${prefix}-1230`, meterId, 'main', '2026-11-30T21:00:00.000Z', 1230, 'm3');
      }
    }

    const insertInvoice = db.prepare('INSERT INTO invoices(id,account_id,period_from,period_to,invoice_number,evidence_id,status,version,received_at,seq) VALUES(?,?,?,?,?,?,?,?,?,?)');
    const insertLine = db.prepare('INSERT INTO invoice_lines(id,invoice_id,line_key,quantity,unit,amount_k,interval_refs_json,prior_corrections_json,component,created_at) VALUES(?,?,?,?,?,?,?,?,?,?)');
    const fLineRefs = (account) => JSON.stringify([
      { meterId: `m-${account}-e`, register: 'day', fromReadingId: `rd-${account}-1101`, toReadingId: `rd-${account}-1115` },
      { meterId: `m-${account}-e`, register: 'day', fromReadingId: `rd-${account}-1115`, toReadingId: `rd-${account}-1201` },
    ]);
    for (const account of ['P1', 'P2', 'P3', 'P4']) {
      insertInvoice.run(`inv-${account}-202611`, account, '2026-11-01', '2026-12-01', `INV-${account}-202611`, `ev-terms-${account}`, 'received', 1, now, seqSeed);
      insertLine.run(`il-${account}-energy`, `inv-${account}-202611`, '1', '100', 'kWh', 61000, fLineRefs(account), '[]', 'energy', now);
    }
    insertInvoice.run('inv-OCT-1-202610', 'OCT-1', '2026-10-01', '2026-11-01', 'INV-OCT-1-202610', 'ev-terms-generic', 'received', 1, now, seqSeed);
    insertLine.run('il-OCT-1-energy', 'inv-OCT-1-202610', '1', '100', 'kWh', 57000, JSON.stringify([{ meterId: 'm-OCT-1-e', register: 'day', fromReadingId: 'rd-OCT-1-1001', toReadingId: 'rd-OCT-1-1031' }]), JSON.stringify([{ payer: 'post', amountK: -500, evidenceId: 'ev-oct-prior', documentLineKey: 'prior-1' }]), 'energy', now);
    insertTerms.run('tv-OCT-1-tariff-1', 'OCT-1', 'tariff', 1, '2026-10-01', '2026-11-01', JSON.stringify(['ev-terms-OCT-1']), JSON.stringify({
      menuId: 'oct-tier', category: 'small-business', unit: 'kWh',
      energy: { accumulation: 'billing_period', registers: [{ register: 'day', tiers: [{ through: 60, rateK: '500' }, { through: null, rateK: '550' }] }] },
      fixedK: '0', demand: null, vat: { mode: 'inclusive', rate: '0', taxableGroup: 'energy' },
      eligibility: { evidenceIds: ['ev-terms-OCT-1'], zoneScheduleId: 'zone-none', transmissionId: 'tr-none', noticeSatisfiedOn: '2026-09-20', switchCostK: 0 },
    }), 'october tier reproduction', 'published', 'u-maker-n', 'u-regional-n', now, seqSeed);
    insertTerms.run('tv-OCT-1-tariff-alt', 'OCT-1', 'tariff', 2, '2026-10-01', '2026-11-01', JSON.stringify(['ev-terms-OCT-1']), JSON.stringify({
      menuId: 'oct-zoned', category: 'small-business', unit: 'kWh', compareOnly: true,
      comparisonProfile: { 1: ['day', 'night'].map((register) => ({ meterId: `m-OCT-zone-${register}`, register,
        fromReadingId: `rd-OCT-zone-${register}-from`, toReadingId: `rd-OCT-zone-${register}-to` })) },
      energy: { accumulation: 'slice', registers: [{ register: 'day', tiers: [{ through: null, rateK: '550' }] },
        { register: 'night', tiers: [{ through: null, rateK: '210' }] }] },
      fixedK: '0', demand: null, vat: { mode: 'inclusive', rate: '0', taxableGroup: 'energy' },
      eligibility: { evidenceIds: ['ev-terms-OCT-1'], zoneScheduleId: 'zone-signed', transmissionId: 'tr-signed', noticeSatisfiedOn: '2026-09-20', switchCostK: 0 },
    }), 'separately signed zoned alternative', 'published', 'u-checker-n', 'u-regional-n', now, seqSeed);
    insertTerms.run('tv-OCT-1-rights-1', 'OCT-1', 'rights', 1, '2026-10-01', '2026-11-01', JSON.stringify(['ev-terms-OCT-1']), JSON.stringify({
      boundary: 'meter', lease: 'variable', payers: [{ payer: 'post', share: '1', canAdjust: true, canPost: true, canSwitch: true, canRepair: true }],
    }), 'signed branch-only rights', 'published', 'u-maker-n', 'u-regional-n', now, seqSeed);

    const heatTariff = (rateK) => JSON.stringify({
      menuId: `heat-${rateK}`, category: 'heat', unit: 'Gcal', synthetic: true,
      energy: { accumulation: 'slice', registers: [{ register: 'main', tiers: [{ through: null, rateK: String(rateK) }] }] },
      fixedK: '0', demand: null, vat: { mode: 'inclusive', rate: '0', taxableGroup: 'energy' }, eligibility: null,
    });
    for (const [suffix, facilityId, account, start, end, quantity, amountK] of [
      ['nh1', 'N-H1', 'ACC-NH1-H', 10, 12, '2', 400000],
      ['nh2', 'N-H2', 'ACC-NH2-H', 20, 21.5, '1.5', 300000],
    ]) {
      const meterId = `m-${suffix}-heat`;
      const termsEvidence = `ev-${account}-heat-terms`;
      evidence(termsEvidence, 'account', account, 'terms', '2026-10-28', `${account}-heat-terms.pdf`, 'application/pdf',
        pdfBytes(`Synthetic signed heat tariff and invoice basis for ${account}`), { region: 'north', facilityId, accountId: account, resource: 'heat' }, [], 'Марина Орлова');
      insertTerms.run(`tv-${account}-tariff-1`, account, 'tariff', 1, '2026-11-01', '2026-12-01', JSON.stringify([termsEvidence]), heatTariff(200000), 'dated synthetic heat tariff', 'published', 'u-maker-n', 'u-regional-n', now, seqSeed);
      insertTerms.run(`tv-${account}-rights-1`, account, 'rights', 1, '2026-11-01', '2026-12-01', JSON.stringify([termsEvidence]), JSON.stringify({
        boundary: 'meter', lease: 'variable', payers: [{ payer: 'post', share: '1', canAdjust: true, canPost: true, canSwitch: true, canRepair: true }],
      }), 'signed heat payer rights', 'published', 'u-maker-n', 'u-regional-n', now, seqSeed);
      meter(meterId, facilityId, account, 'heat', 'main', 'Gcal');
      reading(`rd-${suffix}-heat-start`, meterId, 'main', '2026-10-31T21:00:00.000Z', start, 'Gcal');
      reading(`rd-${suffix}-heat-end`, meterId, 'main', '2026-11-30T21:00:00.000Z', end, 'Gcal');
      const invoiceId = `inv-${account}-202611`;
      evidence(`ev-${account}-invoice`, 'account', account, 'invoice', '2026-12-01', `${account}-invoice.pdf`, 'application/pdf',
        pdfBytes(`Synthetic heat invoice ${quantity} Gcal at 200000 kopecks per Gcal`), { region: 'north', facilityId, accountId: account, resource: 'heat' }, [], 'Марина Орлова');
      insertInvoice.run(invoiceId, account, '2026-11-01', '2026-12-01', `INV-${account}-202611`, `ev-${account}-invoice`, 'received', 1, now, seqSeed);
      insertLine.run(`il-${account}-heat`, invoiceId, '1', quantity, 'Gcal', amountK, JSON.stringify([{ meterId, register: 'main', fromReadingId: `rd-${suffix}-heat-start`, toReadingId: `rd-${suffix}-heat-end` }]), '[]', 'energy', now);
    }

    const waterInvoice = (id, account, periodFrom, periodTo, number, amount, qty, meterId, fromReading, toReading) => {
      insertInvoice.run(id, account, periodFrom, periodTo, number, null, 'received', 1, now, seqSeed);
      insertLine.run(`il-${id}`, id, '1', String(qty), 'm3', amount, JSON.stringify([{ meterId, register: 'main', fromReadingId: fromReading, toReadingId: toReading }]), '[]', 'energy', now);
    };
    waterInvoice('inv-a-prior', 'ACC-A-W', '2026-10-01', '2026-11-01', 'A-PRIOR', 1000000, 100, 'm-a-water', 'rd-a-1000', 'rd-a-1100');
    waterInvoice('inv-a-current', 'ACC-A-W', '2026-11-01', '2026-12-01', 'A-CURRENT', 1300000, 100, 'm-a-water', 'rd-a-1100', 'rd-a-1200');
    waterInvoice('inv-b-prior', 'ACC-B-W', '2026-10-01', '2026-11-01', 'B-PRIOR', 1000000, 100, 'm-b-water', 'rd-b-1000', 'rd-b-1100');
    waterInvoice('inv-b-current', 'ACC-B-W', '2026-11-01', '2026-12-01', 'B-CURRENT', 1300000, 130, 'm-b-water', 'rd-b-1100', 'rd-b-1230');
    waterInvoice('inv-14-current', 'ACC-14-W', '2026-11-01', '2026-12-01', '14-CURRENT', 1000000, 100, 'm-14-water', 'rd-14-1100', 'rd-14-1230');
    waterInvoice('inv-twin-prior', 'ACC-TWIN-W', '2026-10-01', '2026-11-01', 'TWIN-PRIOR', 1000000, 100, 'm-twin-water', 'rd-twin-1000', 'rd-twin-1100');
    waterInvoice('inv-twin-current', 'ACC-TWIN-W', '2026-11-01', '2026-12-01', 'TWIN-CURRENT', 1300000, 130, 'm-twin-water', 'rd-twin-1100', 'rd-twin-1230');

    const docClaims = (account, lineId, payer, amountK, doc, lineKey = '1') => [{
      issuerId: 'supplier-n', documentNumber: doc, documentVersion: '1', lineKey,
      accountId: account, invoiceLineId: lineId, periodFrom: '2026-11-01', periodTo: '2026-12-01', payer,
      quantity: '100', unit: 'kWh', amountK,
    }];
    for (const [id, account, lineId, payer, amountK, doc] of [
      ['ev-p1-credit-post', 'P1', 'il-P1-energy', 'post', 2550, 'P1-CR-001'],
      ['ev-p1-credit-landlord', 'P1', 'il-P1-energy', 'landlord', 850, 'P1-CR-002'],
      ['ev-p1-debit', 'P1', 'il-P1-energy', 'post', -1050, 'P1-REV-001'],
      ['ev-p2-credit-post', 'P2', 'il-P2-energy', 'post', 2550, 'P2-CR-001'],
      ['ev-p2-credit-landlord', 'P2', 'il-P2-energy', 'landlord', 850, 'P2-CR-002'],
      ['ev-p2-debit', 'P2', 'il-P2-energy', 'post', -1050, 'P2-REV-001'],
      ['ev-p3-credit-post', 'P3', 'il-P3-energy', 'post', 2550, 'P3-CR-001'],
      ['ev-p3-credit-landlord', 'P3', 'il-P3-energy', 'landlord', 850, 'P3-CR-002'],
      ['ev-p3-debit-landlord', 'P3', 'il-P3-energy', 'landlord', -350, 'P3-REV-001'],
    ]) {
      evidence(id, 'invoice_line', lineId, 'signed_instrument', '2026-12-01', `${doc}.pdf`, 'application/pdf', pdfBytes(`${doc} synthetic signed instrument`), { region: 'north', accountId: account, payer }, docClaims(account, lineId, payer, amountK, doc), 'Марина Орлова', doc);
    }
    evidence('ev-oct-prior', 'invoice_line', 'il-OCT-1-energy', 'prior_correction', '2026-10-15', 'correction-october-2026.pdf', 'application/pdf', pdfBytes('prior applied correction'), { region: 'north', accountId: 'OCT-1', payer: 'post' }, [{
      issuerId: 'supplier-n', documentNumber: 'OCT-PRIOR', documentVersion: '1', lineKey: 'prior-1', accountId: 'OCT-1',
      invoiceLineId: 'il-OCT-1-energy', periodFrom: '2026-10-01', periodTo: '2026-11-01', payer: 'post', quantity: '100', unit: 'kWh', amountK: -500,
    }], 'Марина Орлова');
    evidence('ev-b-flow', 'case', 'case-b-water', 'flow_evidence', '2026-11-28', 'akt-zamery-raskhoda-2811.pdf', 'application/pdf', pdfBytes('independent flow evidence'), { region: 'north', facilityId: 'N-B' }, [], 'Алексей Громов');
    evidence('ev-b-lease', 'account', 'ACC-B-W', 'lease', '2026-10-20', 'dogovor-arendy-12-2026.pdf', 'application/pdf', pdfBytes('signed landlord-only lease'), { region: 'north', facilityId: 'N-B', accountId: 'ACC-B-W' }, [], 'Сергей Мельников');
    evidence('ev-twin-repair-plan', 'case', 'case-twin-water', 'counterfactual_plan', '2026-11-19', 'plan-ustanenia-utechek-1911.pdf', 'application/pdf',
      pdfBytes('C04 synthetic variable payer plan: 130 to 100 m3 over November, incremental cost 140000 kopecks'),
      { region: 'north', facilityId: 'N-TWIN', accountId: 'ACC-TWIN-W' },
      [{ periodFrom: '2026-11-01', periodTo: '2026-12-01', unit: 'm3', counterfactualQuantity: '100', incrementalCostK: 140000,
        serviceParity: true, qualified: true, safetyEligible: true, capacityAvailable: true }], 'u-ops-n');
    evidence('ev-completion-photo', 'work', 'work-cleaning-1', 'completion_photo', '2026-12-05', 'completion.jpg', 'image/jpeg', branchBytes, { region: 'north', facilityId: 'N-03' }, [], 'employee-n');

    const insertEntry = db.prepare(`INSERT INTO entries(id,adjustment_id,approval_id,invoice_line_id,account_id,period_from,period_to,payer,amount_k,reverses_entry_id,posted_at,evidence_id,document_identity,issuer_id,document_number,document_version,document_line_key,seq)
      VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`);
    const entry = (id, adjustmentId, approvalId, lineId, account, payer, amount, reverses, evidenceId, doc, lineKey = '1', seq = 2) => {
      const identity = JSON.stringify(['supplier-n', doc.toLowerCase(), '1', lineKey, account.toLowerCase(), '2026-11-01', '2026-12-01', payer]);
      insertEntry.run(id, adjustmentId, approvalId, lineId, account, '2026-11-01', '2026-12-01', payer, amount, reverses, reverses ? '2026-12-05T09:00:00.000Z' : '2026-12-01T09:00:00.000Z', evidenceId, identity, 'supplier-n', doc, '1', lineKey, seq);
    };
    const insertAdjustment = db.prepare(`INSERT INTO adjustments(id,version,case_id,invoice_line_id,payer,amount_k,evidence_json,reason,reverses_entry_id,state,dispute_reason,maker_id,created_at,seq)
      VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?)`);
    const insertApproval = db.prepare('INSERT INTO approvals(id,adjustment_id,evidence_json,checker_id,pin_json,created_at,seq) VALUES(?,?,?,?,?,?,?)');
    insertAdjustment.run('p1-rev-01', 2, null, 'il-P1-energy', 'post', -1050, JSON.stringify(['ev-p1-debit']), 'partial signed postal reversal', 'en-p1-credit', 'approved', null, 'u-maker-n', now, 3);
    insertApproval.run('ap-p1-rev-01', 'p1-rev-01', JSON.stringify(['ev-p1-debit']), 'u-checker-n', JSON.stringify({ amountK: -1050, payer: 'post', invoiceLineId: 'il-P1-energy', rightsVersion: 1, makerId: 'u-maker-n', reversesEntryId: 'en-p1-credit', entitlement: entitlementPin(db, lineContext(db, 'il-P1-energy')) }), now, 3);
    const settlementHistory = [];
    const historicalEntry = (id, account, payer, amountK, reversesEntryId, evidenceId, document) => {
      const line = `il-${account}-energy`;
      const adjustmentId = `adj-${id}`;
      const approvalId = `ap-${id}`;
      insertAdjustment.run(adjustmentId, 3, null, line, payer, amountK, JSON.stringify([evidenceId]), 'synthetic signed settlement',
        reversesEntryId, 'posted', null, 'u-maker-n', now, 2);
      insertApproval.run(approvalId, adjustmentId, JSON.stringify([evidenceId]), 'u-checker-n',
        JSON.stringify({ amountK, payer, invoiceLineId: line, reversesEntryId, entitlement: entitlementPin(db, lineContext(db, line)) }), now, 2);
      entry(id, adjustmentId, approvalId, line, account, payer, amountK, reversesEntryId, evidenceId, document);
      if (!reversesEntryId) db.prepare('INSERT INTO finance_claim_caps(invoice_line_id,payer,cap_k) VALUES(?,?,?)').run(line, payer, amountK);
      settlementHistory.push({ adjustmentId, approvalId, id, account, payer, amountK, reversesEntryId, evidenceId });
    };
    for (const account of ['P1', 'P2', 'P3']) {
      const key = account.toLowerCase();
      historicalEntry(`en-${key}-credit`, account, 'post', 2550, null, `ev-${key}-credit-post`, `${account}-CR-001`);
      historicalEntry(`en-${key}-credit-l`, account, 'landlord', 850, null, `ev-${key}-credit-landlord`, `${account}-CR-002`);
    }
    historicalEntry('en-p2-debit', 'P2', 'post', -1050, 'en-p2-credit', 'ev-p2-debit', 'P2-REV-001');
    historicalEntry('en-p3-debit-l', 'P3', 'landlord', -350, 'en-p3-credit-l', 'ev-p3-debit-landlord', 'P3-REV-001');

    const insertCost = db.prepare('INSERT INTO costs(id,payer,amount_k,evidence_id,group_key,account_id,period_from,period_to,kind,seq) VALUES(?,?,?,?,?,?,?,?,?,?)');
    insertCost.run('cost-f1-review', 'post', 400, 'ev-p1-credit-post', null, 'P1', '2026-11-01', '2026-12-01', 'standalone_review', 2);
    insertCost.run('cost-f2-shared', 'post', 600, 'ev-terms-generic', 'F2-SHARED', null, '2026-11-01', '2026-12-01', 'shared_source_check', 2);

    const insertCase = db.prepare(`INSERT INTO cases(id,version,facility_id,account_id,invoice_id,compare_invoice_id,resource,period_from,period_to,status,disposition,payer,delta_k,buckets_json,candidates_json,owner_id,due_at,created_at,updated_at,seq)
      VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`);
    const bucketJson = (physical, price, readingError, other, unresolved) => JSON.stringify([
      { key: 'physical', amountK: physical, lines: [] },
      { key: 'price', amountK: price, lines: [] },
      { key: 'reading_error', amountK: readingError, lines: [] },
      { key: 'other_payer', amountK: other, lines: [] },
      { key: 'unresolved', amountK: unresolved, lines: [] },
    ]);
    const candidates = JSON.stringify([
      { key: 'leak', label: 'Продолжающаяся утечка', stakeK: 300000, status: 'possible', sourceRefs: [{ kind: 'reading', id: 'rd-b-1230', version: 1, evidenceId: null }] },
      { key: 'typo', label: 'Ошибка в показании', stakeK: 300000, status: 'possible', sourceRefs: [{ kind: 'reading', id: 'rd-b-1230', version: 1, evidenceId: null }] },
      { key: 'shared_meter', label: 'Общий счётчик без доказанной границы', stakeK: 300000, status: 'possible', sourceRefs: [{ kind: 'meter', id: 'm-b-water', version: 1, evidenceId: null }] },
    ]);
    insertCase.run('case-a-price', 1, 'N-A', 'ACC-A-W', 'inv-a-current', 'inv-a-prior', 'water', '2026-11-01', '2026-12-01', 'evidenced', null, 'post', 300000, bucketJson(0, 300000, 0, 0, 0), candidates, 'u-manager-n', '2026-12-10T09:00:00.000Z', now, now, 4);
    insertCase.run('case-b-water', 1, 'N-B', 'ACC-B-W', 'inv-b-current', 'inv-b-prior', 'water', '2026-11-01', '2026-12-01', 'evidence_requested', null, 'unknown', 300000, bucketJson(0, 0, 0, 0, 300000), candidates, 'u-manager-n', '2026-12-10T09:00:00.000Z', now, now, 4);
    insertCase.run('case-twin-water', 1, 'N-TWIN', 'ACC-TWIN-W', 'inv-twin-current', 'inv-twin-prior', 'water', '2026-11-01', '2026-12-01', 'evidenced', null, 'post', 300000, bucketJson(300000, 0, 0, 0, 0), candidates, 'u-manager-n', '2026-12-10T09:00:00.000Z', now, now, 4);

    for (const id of ['case-a-price', 'case-b-water', 'case-twin-water']) snapshotCase(db, id, now, 4);

    const insertWork = db.prepare(`INSERT INTO work(id,version,facility_id,type_version_id,equipment_id,case_id,team_id,assignee_id,scheduled_at,due_at,minutes,skill,mandatory_reason,custom_values_json,state,created_at,seq)
      VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`);
    insertWork.run('work-cleaning-1', 1, 'N-03', 'cv-work-cleaning-1', null, null, 'team-north-1', 'u-employee-n', '2026-12-05T10:00:00.000Z', '2026-12-06T10:00:00.000Z', 60, 'cleaning', null, '{}', 'planned', now, 5);
    insertWork.run('work-maintenance-1', 1, 'N-03', 'cv-work-maintenance-1', null, null, 'team-north-1', 'u-ops-n', '2026-12-05T11:00:00.000Z', '2026-12-05T16:00:00.000Z', 60, 'electrical', null, '{}', 'planned', now, 5);
    insertWork.run('work-verification-1', 1, 'N-03', 'cv-work-verification-1', null, null, 'team-north-1', 'u-ops-n', '2026-12-05T12:00:00.000Z', '2026-12-05T13:00:00.000Z', 60, 'pressure', 'обязательный срок поверки счётчика', '{}', 'planned', now, 5);
    insertWork.run('work-repair-verified', 2, 'N-TWIN', 'cv-work-repair-1', null, 'case-twin-water', 'team-north-2', 'u-ops-n', '2026-11-20T09:00:00.000Z', '2026-11-20T12:00:00.000Z', 120, 'plumbing', null, '{}', 'awaiting_verification', now, 5);
    insertWork.run('work-repair-near-boundary', 2, 'N-TWIN', 'cv-work-repair-1', null, 'case-twin-water', 'team-north-2', 'u-ops-n',
      '2026-11-21T09:00:00.000Z', '2026-11-21T12:00:00.000Z', 120, 'plumbing', null, '{}', 'awaiting_verification', now, 5);
    const effects = [-16, -15, -14, -13, -12, -11, -11, -10, -9, -8, -7, -6];
    for (const [workId, materialityPercent] of [['work-repair-verified', 8], ['work-repair-near-boundary', 9]]) {
      const id = `ev-${workId}-s8`;
      evidence(id, 'work', workId, 'verification_fixture', '2026-11-19', 'protocol-poverki-1911.pdf', 'application/pdf',
        pdfBytes('S8 synthetic normalized matched observations; source Acceptance S8 and correction C05'),
        { region: 'north', facilityId: 'N-TWIN' }, [], 'u-manager-n');
      const protocol = { approvedAt: '2026-11-19', preFrom: '2025-12', preTo: '2026-12', postFrom: '2026-12', postTo: '2027-12',
        treatedMeterId: `${id}-treated`, controlMeterId: `${id}-control`, serviceMinimum: 1, materialityPercent, unit: 'percent', synthetic: true };
      const observations = effects.map((effect, index) => {
        const month = (year) => index === 0 ? `${year}-12` : `${year + 1}-${String(index).padStart(2, '0')}`;
        const sample = (phase, date, treated) => ({ id: `${id}-${phase}-${date}`, month: date, treated,
          control: 100, service: 1, exposure: 1, treatedMeterId: protocol.treatedMeterId, controlMeterId: protocol.controlMeterId });
        return { pre: sample('pre', month(2025), 100), post: sample('post', month(2026), 100 + effect) };
      });
      db.prepare('INSERT INTO verification_protocols(work_id,evidence_id,protocol_json,observations_json) VALUES(?,?,?,?)')
        .run(workId, id, JSON.stringify(protocol), JSON.stringify(observations));
    }
    const insertWorkEvent = db.prepare('INSERT INTO work_events(id,work_id,action,actor_id,at,reason,evidence_json,details_json,seq) VALUES(?,?,?,?,?,?,?,?,?)');
    insertWorkEvent.run('we-repair-complete', 'work-repair-verified', 'complete', 'u-ops-n', '2026-11-20T11:00:00.000Z', 'repair completed', JSON.stringify(['ev-completion-photo']), '{}', 5);
    insertWorkEvent.run('we-repair-review', 'work-repair-verified', 'review', 'u-manager-n', '2026-11-20T12:00:00.000Z', 'independent review', JSON.stringify(['ev-completion-photo']), '{}', 5);

    const insertFact = db.prepare('INSERT INTO network_facts(facility_id,period_from,period_to,resource,quantity,unit,payable_k,visitors,area_m2,applicable,valid,exclusion_reasons_json,synthetic) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?)');
    const fact = (facilityId, from, to, resource, quantity, unit, payable, visitors, area, applicable, valid, exclusions = [], synthetic = 0) => {
      insertFact.run(facilityId, from, to, resource, quantity === null ? null : String(quantity), unit, payable, visitors, area === null ? null : String(area), applicable ? 1 : 0, valid ? 1 : 0, JSON.stringify(exclusions), synthetic);
    };
    fact('N-03', '2026-10-01', '2026-11-01', 'electricity', 100, 'kWh', 50000, 100, 100, true, true);
    fact('N-03', '2026-11-01', '2026-12-01', 'electricity', 100, 'kWh', 50000, 100, 200, true, true);
    fact('N-05', '2026-11-01', '2026-12-01', 'electricity', 0, 'kWh', 0, 0, 80, true, true);
    fact('N-05', '2026-11-01', '2026-12-01', 'gas', null, 'm3', null, 0, 80, false, false, ['gas_not_applicable']);
    fact('COH-A', '2026-11-01', '2026-12-01', 'electricity', 100, 'kWh', 50000, 10, 100, true, true);
    fact('COH-B', '2026-11-01', '2026-12-01', 'electricity', 0, 'kWh', 0, 0, 200, true, true);
    fact('COH-C', '2026-11-01', '2026-12-01', 'electricity', 50, 'kWh', 25000, null, 100, true, true, ['missing_visitors']);
    fact('COH-D', '2026-11-01', '2026-12-01', 'electricity', null, 'kWh', null, 20, 100, true, false, ['missing_usage']);
    fact('N-H1', '2026-10-01', '2026-11-01', 'heat', '1.8', 'Gcal', 360000, 110, 120, true, true);
    fact('N-H1', '2026-11-01', '2026-12-01', 'heat', '2', 'Gcal', 400000, 120, 120, true, true);
    fact('N-H2', '2026-10-01', '2026-11-01', 'heat', '1.4', 'Gcal', 280000, 75, 160, true, true);
    fact('N-H2', '2026-11-01', '2026-12-01', 'heat', '1.5', 'Gcal', 300000, 80, 160, true, true);

    if (scale > 0) {
      let state = 7302;
      const next = () => {
        state = (state * 1664525 + 1013904223) >>> 0;
        return state / 0x100000000;
      };
      for (let i = 1; i <= scale; i += 1) {
        const id = `SYN-${String(i).padStart(5, '0')}`;
        const region = i % 5 === 0 ? 'south' : 'north';
        insertFacility.run(id, region, 'post-office', 'active', 1, now, seqSeed);
        const quantity = i % 37 === 0 ? null : Math.floor(next() * 220);
        const visitors = i % 41 === 0 ? null : (i % 17 === 0 ? 0 : Math.floor(next() * 180));
        const area = 45 + Math.floor(next() * 180);
        fact(id, '2026-11-01', '2026-12-01', 'electricity', quantity, 'kWh', quantity === null ? null : quantity * 500, visitors, area, true, quantity !== null, quantity === null ? ['missing_usage'] : (visitors === null ? ['missing_visitors'] : []), 1);
      }
    }

    const insertEvent = db.prepare(`INSERT INTO events(id,seq,ordinal,at,type,entity_id,entity_version,actor_id,grant,operation_id,scope_json,payload_json) VALUES(?,?,?,?,?,?,?,?,?,?,?,?)`);
    insertEvent.run('evt-seed-fixture', 1, 1, now, 'entity.created', 'fixture', 1, 'u-it-n', null, null, JSON.stringify({ region: 'north' }), JSON.stringify({ seedVersion: SEED_VERSION, synthetic: true }));

    let ordinal = 0;
    for (const item of settlementHistory) {
      const scope = JSON.stringify({ region: 'north', facilityId: 'N-FIN', accountId: item.account, payer: item.payer });
      for (const [version, type, actor, capability] of [
        [1, 'adjustment.proposed', 'u-maker-n', 'finance.propose'], [2, 'adjustment.approved', 'u-checker-n', 'finance.approve'],
        [3, item.reversesEntryId ? 'settlement.reversed' : 'settlement.posted', 'u-poster-n', 'finance.post'],
      ]) {
        ordinal += 1;
        insertEvent.run(`evt-seed-${item.id}-${version}`, 2, ordinal, now, type, item.adjustmentId, version, actor, capability, null, scope, JSON.stringify(item));
      }
    }

    setMeta(db, 'seedVersion', SEED_VERSION);
    setMeta(db, 'commitSeq', '42');
    setMeta(db, 'demoClock', '2026-12-05T09:00:00.000Z');
    setMeta(db, 'fixtureId', 'T2-FIXTURE-2026-11-27');
    db.exec('COMMIT');
    return true;
  } catch (err) {
    try { db.exec('ROLLBACK'); } catch { /* ignore */ }
    throw err;
  }
}

// Extend existing training databases as well as fresh ones, without restoring revoked grants.
export function extendDemo(db) {
  if (!getMeta(db,'fixtureId')?.startsWith('T2-FIXTURE-') || getMeta(db,'balanceDemoRevision') === '1') return;
  db.exec('BEGIN IMMEDIATE');
  try {
    const ng = db.prepare(`INSERT OR IGNORE INTO grants(id,user_id,capability,scope_json,valid_from,created_at,seq)
      SELECT ?,id,?,'{"region":"north"}','2026-01-01T00:00:00Z',?,1 FROM users WHERE id=?`);
    for (const [actor,caps] of Object.entries({
      'u-regional-n':['planning.read','planning.write'],
      'u-manager-n':['planning.read','planning.write'],
      'u-ops-n':['planning.read','planning.write','account.create'],
      'u-checker-n':['planning.read','planning.approve']
    })) for (const cap of caps) ng.run('training-'+actor+'-'+cap,cap,FIXED_NOW,actor);
    db.prepare(`INSERT INTO facility_versions(id,facility_id,version,name,climate_band,type_version_id,address,area_m2,
      floors,hours_json,time_zone,responsible_json,effective_from,state,reason,actor_id,custom_values_json,created_at,seq)
      SELECT 'fv-'||f.id||'-1',f.id,1,'Учебное отделение '||f.id,'unknown','cv-branch-post-1','Учебный адрес '||f.id,
      n.area_m2,1,?,'Europe/Moscow','[]','2026-01-01','published','synthetic fixture','seed','{}',f.created_at,f.created_seq
      FROM facilities f JOIN network_facts n ON n.facility_id=f.id AND n.synthetic=1 AND n.period_from='2026-11-01' AND n.resource='electricity'
      WHERE f.id GLOB 'SYN-[0-9]*' AND f.current_version=1 AND NOT EXISTS (SELECT 1 FROM facility_versions v WHERE v.facility_id=f.id)`)
      .run(hoursWeekdays());
    setMeta(db,'balanceDemoRevision','1');
    db.exec('COMMIT');
  } catch (error) { db.exec('ROLLBACK'); throw error; }
}
