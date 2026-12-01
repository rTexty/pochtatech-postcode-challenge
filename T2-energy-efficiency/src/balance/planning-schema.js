export function migrate(db) {
  db.exec(`
CREATE TABLE IF NOT EXISTS planning_proposals (
  id TEXT PRIMARY KEY,
  version INTEGER NOT NULL,
  region TEXT NOT NULL,
  facility_id TEXT NOT NULL REFERENCES facilities(id),
  account_id TEXT REFERENCES accounts(id),
  resource TEXT NOT NULL,
  measure TEXT NOT NULL,
  contractor TEXT NOT NULL,
  title TEXT NOT NULL,
  capex_k INTEGER NOT NULL,
  baseline_annual_k INTEGER NOT NULL,
  promised_effect_percent TEXT NOT NULL,
  team_minutes INTEGER NOT NULL,
  mandatory INTEGER NOT NULL,
  required_skill TEXT NOT NULL,
  verification_pairs INTEGER NOT NULL,
  materiality_percent TEXT NOT NULL,
  state TEXT NOT NULL,
  evidence_json TEXT NOT NULL,
  created_by TEXT NOT NULL,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  seq INTEGER NOT NULL
) STRICT;
CREATE INDEX IF NOT EXISTS planning_proposals_region_state ON planning_proposals(region, state);
CREATE INDEX IF NOT EXISTS planning_proposals_facility ON planning_proposals(facility_id, measure);

CREATE TABLE IF NOT EXISTS planning_programs (
  id TEXT PRIMARY KEY,
  version INTEGER NOT NULL,
  region TEXT NOT NULL,
  title TEXT NOT NULL,
  budget_k INTEGER NOT NULL,
  teams INTEGER NOT NULL,
  team_hours_per_month INTEGER NOT NULL,
  holdback_percent TEXT NOT NULL,
  horizon_years INTEGER NOT NULL,
  state TEXT NOT NULL,
  pinned_json TEXT NOT NULL DEFAULT '{}',
  created_by TEXT NOT NULL,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  seq INTEGER NOT NULL
) STRICT;
CREATE INDEX IF NOT EXISTS planning_programs_region ON planning_programs(region, state);

CREATE TABLE IF NOT EXISTS planning_waves (
  id TEXT PRIMARY KEY,
  program_id TEXT NOT NULL REFERENCES planning_programs(id),
  wave INTEGER NOT NULL,
  proposal_ids_json TEXT NOT NULL,
  capex_k INTEGER NOT NULL,
  base_k INTEGER NOT NULL,
  holdback_k INTEGER NOT NULL,
  released_k INTEGER NOT NULL,
  state TEXT NOT NULL,
  seq INTEGER NOT NULL,
  UNIQUE(program_id, wave)
) STRICT;

CREATE TABLE IF NOT EXISTS planning_agreements (
  id TEXT PRIMARY KEY,
  version INTEGER NOT NULL,
  program_id TEXT NOT NULL REFERENCES planning_programs(id),
  proposal_id TEXT NOT NULL REFERENCES planning_proposals(id),
  region TEXT NOT NULL,
  facility_id TEXT NOT NULL,
  account_id TEXT,
  resource TEXT NOT NULL,
  approved_amount_k INTEGER NOT NULL,
  holdback_percent TEXT NOT NULL,
  holdback_k INTEGER NOT NULL,
  base_k INTEGER NOT NULL,
  evidence_id TEXT NOT NULL REFERENCES evidence(id),
  state TEXT NOT NULL,
  created_by TEXT NOT NULL,
  approved_by TEXT,
  created_at TEXT NOT NULL,
  approved_at TEXT,
  updated_at TEXT NOT NULL,
  seq INTEGER NOT NULL,
  UNIQUE(proposal_id)
) STRICT;
CREATE INDEX IF NOT EXISTS planning_agreements_program ON planning_agreements(program_id, state);

CREATE TABLE IF NOT EXISTS planning_verifications (
  id TEXT PRIMARY KEY,
  proposal_id TEXT NOT NULL REFERENCES planning_proposals(id),
  program_id TEXT NOT NULL REFERENCES planning_programs(id),
  wave INTEGER NOT NULL,
  basis TEXT NOT NULL DEFAULT 'self_reported_estimate',
  state TEXT NOT NULL,
  effect_mean_percent TEXT,
  lower_percent TEXT,
  upper_percent TEXT,
  materiality_percent TEXT NOT NULL,
  mds_json TEXT NOT NULL,
  pairs_json TEXT NOT NULL,
  confounded INTEGER NOT NULL,
  work_id TEXT,
  work_verification_id TEXT REFERENCES verifications(id),
  agreement_id TEXT REFERENCES planning_agreements(id),
  release_eligible INTEGER NOT NULL DEFAULT 0,
  realized_annual_k INTEGER,
  actor_id TEXT NOT NULL,
  created_at TEXT NOT NULL,
  seq INTEGER NOT NULL
) STRICT;
CREATE INDEX IF NOT EXISTS planning_verifications_proposal ON planning_verifications(proposal_id, seq);

CREATE TABLE IF NOT EXISTS planning_releases (
  id TEXT PRIMARY KEY,
  program_id TEXT NOT NULL REFERENCES planning_programs(id),
  proposal_id TEXT NOT NULL REFERENCES planning_proposals(id),
  verification_id TEXT NOT NULL REFERENCES planning_verifications(id),
  agreement_id TEXT REFERENCES planning_agreements(id),
  agreement_version INTEGER NOT NULL DEFAULT 0,
  work_id TEXT,
  work_verification_id TEXT REFERENCES verifications(id),
  amount_k INTEGER NOT NULL,
  approver_id TEXT NOT NULL,
  verifier_id TEXT NOT NULL,
  evidence_json TEXT NOT NULL,
  reason TEXT NOT NULL,
  created_at TEXT NOT NULL,
  seq INTEGER NOT NULL,
  UNIQUE(proposal_id)
) STRICT;

CREATE TABLE IF NOT EXISTS planning_rho (
  region TEXT NOT NULL,
  measure TEXT NOT NULL,
  contractor TEXT NOT NULL,
  samples INTEGER NOT NULL,
  confirmed INTEGER NOT NULL,
  failed INTEGER NOT NULL,
  promised_k INTEGER NOT NULL,
  realized_k INTEGER NOT NULL,
  rho TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  seq INTEGER NOT NULL,
  PRIMARY KEY(region, measure, contractor)
) STRICT;
`);
  ensureColumn(db, 'planning_programs', 'pinned_json', "TEXT NOT NULL DEFAULT '{}'");
  for (const [column, definition] of [
    ['basis', "TEXT NOT NULL DEFAULT 'self_reported_estimate'"],
    ['work_id', 'TEXT'],
    ['work_verification_id', 'TEXT'],
    ['agreement_id', 'TEXT'],
    ['release_eligible', 'INTEGER NOT NULL DEFAULT 0'],
    ['realized_annual_k', 'INTEGER'],
  ]) ensureColumn(db, 'planning_verifications', column, definition);
  for (const [column, definition] of [
    ['agreement_id', 'TEXT'],
    ['agreement_version', 'INTEGER NOT NULL DEFAULT 0'],
    ['work_id', 'TEXT'],
    ['work_verification_id', 'TEXT'],
  ]) ensureColumn(db, 'planning_releases', column, definition);
  migrateVerifications(db);
  migrateRho(db);
}

function migrateVerifications(db) {
  const schema = db.prepare("SELECT sql FROM sqlite_schema WHERE name='planning_verifications'").get()?.sql ?? '';
  if (!/UNIQUE\s*\(\s*proposal_id\s*\)/i.test(schema)) return;
  db.exec('PRAGMA foreign_keys=OFF');
  try {
    db.exec('BEGIN IMMEDIATE');
    db.exec(`CREATE TABLE planning_verifications_new (
      id TEXT PRIMARY KEY,
      proposal_id TEXT NOT NULL REFERENCES planning_proposals(id),
      program_id TEXT NOT NULL REFERENCES planning_programs(id),
      wave INTEGER NOT NULL,
      basis TEXT NOT NULL DEFAULT 'self_reported_estimate',
      state TEXT NOT NULL,
      effect_mean_percent TEXT,
      lower_percent TEXT,
      upper_percent TEXT,
      materiality_percent TEXT NOT NULL,
      mds_json TEXT NOT NULL,
      pairs_json TEXT NOT NULL,
      confounded INTEGER NOT NULL,
      work_id TEXT,
      work_verification_id TEXT REFERENCES verifications(id),
      agreement_id TEXT REFERENCES planning_agreements(id),
      release_eligible INTEGER NOT NULL DEFAULT 0,
      realized_annual_k INTEGER,
      actor_id TEXT NOT NULL,
      created_at TEXT NOT NULL,
      seq INTEGER NOT NULL
    ) STRICT;`);
    db.exec(`INSERT INTO planning_verifications_new(id,proposal_id,program_id,wave,state,effect_mean_percent,
      lower_percent,upper_percent,materiality_percent,mds_json,pairs_json,confounded,actor_id,created_at,seq)
      SELECT id,proposal_id,program_id,wave,state,effect_mean_percent,lower_percent,upper_percent,materiality_percent,
      mds_json,pairs_json,confounded,actor_id,created_at,seq FROM planning_verifications;`);
    db.exec('DROP TABLE planning_verifications');
    db.exec('ALTER TABLE planning_verifications_new RENAME TO planning_verifications');
    db.exec('CREATE INDEX IF NOT EXISTS planning_verifications_proposal ON planning_verifications(proposal_id, seq)');
    if (db.prepare('PRAGMA foreign_key_check').all().length) {
      throw new Error('planning verification migration violates foreign keys');
    }
    db.exec('COMMIT');
  } catch (error) {
    try { db.exec('ROLLBACK'); } catch { /* already rolled back */ }
    throw error;
  } finally {
    db.exec('PRAGMA foreign_keys=ON');
  }
}

function ensureColumn(db, table, column, definition) {
  const columns = db.prepare(`PRAGMA table_info(${table})`).all();
  if (!columns.some((row) => row.name === column)) db.exec(`ALTER TABLE ${table} ADD COLUMN ${column} ${definition}`);
}

function migrateRho(db) {
  const columns = db.prepare('PRAGMA table_info(planning_rho)').all();
  if (columns.length && !columns.some((row) => row.name === 'region')) {
    db.exec('ALTER TABLE planning_rho RENAME TO planning_rho_legacy');
  }
  db.exec(`CREATE TABLE IF NOT EXISTS planning_rho (
    region TEXT NOT NULL,
    measure TEXT NOT NULL,
    contractor TEXT NOT NULL,
    samples INTEGER NOT NULL,
    confirmed INTEGER NOT NULL,
    failed INTEGER NOT NULL,
    promised_k INTEGER NOT NULL,
    realized_k INTEGER NOT NULL,
    rho TEXT NOT NULL,
    updated_at TEXT NOT NULL,
    seq INTEGER NOT NULL,
    PRIMARY KEY(region, measure, contractor)
  ) STRICT;`);
  for (const [column, definition] of [['confirmed', 'INTEGER NOT NULL DEFAULT 0'], ['failed', 'INTEGER NOT NULL DEFAULT 0']]) {
    ensureColumn(db, 'planning_rho', column, definition);
  }
}
