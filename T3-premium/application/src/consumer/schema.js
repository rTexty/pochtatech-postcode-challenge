// E2 consumer domain schema. E1 owns executable migrations; this module is the
// single DDL source requested in migration-requests/E2-consumer-v2.md.
// ensureConsumerSchema() is idempotent and is used by consumer tests and may be
// invoked by the platform migrator.

export const CONSUMER_SCHEMA_VERSION = 'consumer-schema-2026-12-01-e2-1';

export const CONSUMER_SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS consumer_quote (
  id TEXT PRIMARY KEY,
  ownerKey TEXT NOT NULL,
  actorId TEXT,
  householdId TEXT,
  scenarioKey TEXT NOT NULL,
  catalogVersion TEXT NOT NULL,
  inputJson TEXT NOT NULL,
  inputHash TEXT NOT NULL,
  outputJson TEXT NOT NULL,
  outcome TEXT NOT NULL CHECK (outcome IN ('buy','decline','conditional')),
  recommendedPlan TEXT,
  expiresAt INTEGER NOT NULL,
  consumedAt INTEGER,
  createdAt INTEGER NOT NULL
) STRICT;

CREATE INDEX IF NOT EXISTS consumer_quote_owner_idx ON consumer_quote(ownerKey, createdAt);

CREATE TABLE IF NOT EXISTS membership (
  id TEXT PRIMARY KEY,
  householdId TEXT NOT NULL REFERENCES household(id) ON DELETE RESTRICT,
  planKey TEXT NOT NULL CHECK (planKey IN ('start','family')),
  billingPeriod TEXT NOT NULL CHECK (billingPeriod IN ('month','year')),
  scenarioKey TEXT NOT NULL,
  catalogVersion TEXT NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('pending_payment','active','paused','cancel_scheduled','canceled','withdrawn','expired')),
  startAt INTEGER NOT NULL,
  currentPeriodStart INTEGER,
  nextDueAt INTEGER,
  cancelAt INTEGER,
  pauseUntil INTEGER,
  createdAt INTEGER NOT NULL,
  updatedAt INTEGER NOT NULL
) STRICT;

CREATE UNIQUE INDEX IF NOT EXISTS membership_one_live ON membership(householdId)
  WHERE status IN ('pending_payment','active','paused','cancel_scheduled');

CREATE TABLE IF NOT EXISTS membership_period (
  id TEXT PRIMARY KEY,
  membershipId TEXT NOT NULL REFERENCES membership(id) ON DELETE RESTRICT,
  ordinal INTEGER NOT NULL,
  startAt INTEGER NOT NULL,
  endAt INTEGER NOT NULL,
  feeKop INTEGER NOT NULL CHECK (feeKop >= 0),
  paidAt INTEGER,
  status TEXT NOT NULL CHECK (status IN ('paid','open','void')),
  UNIQUE (membershipId, ordinal),
  CHECK (startAt < endAt)
) STRICT;

CREATE INDEX IF NOT EXISTS membership_period_member_idx ON membership_period(membershipId, ordinal);

CREATE TABLE IF NOT EXISTS consumer_checkout (
  id TEXT PRIMARY KEY,
  quoteId TEXT REFERENCES consumer_quote(id) ON DELETE RESTRICT,
  householdId TEXT NOT NULL REFERENCES household(id) ON DELETE RESTRICT,
  membershipId TEXT REFERENCES membership(id) ON DELETE RESTRICT,
  purpose TEXT NOT NULL CHECK (purpose IN ('membership','once_package','early_activation','c2c_access')),
  planKey TEXT,
  amountKop INTEGER NOT NULL CHECK (amountKop >= 0),
  currency TEXT NOT NULL DEFAULT 'RUB',
  paymentId TEXT,
  provider TEXT,
  status TEXT NOT NULL CHECK (status IN ('created','pending','succeeded','failed','canceled','refunded')),
  idempotencyKey TEXT NOT NULL,
  payloadJson TEXT NOT NULL DEFAULT '{}',
  createdAt INTEGER NOT NULL,
  settledAt INTEGER,
  UNIQUE (householdId, idempotencyKey)
) STRICT;

CREATE INDEX IF NOT EXISTS consumer_checkout_payment_idx ON consumer_checkout(paymentId);
CREATE INDEX IF NOT EXISTS consumer_checkout_household_idx ON consumer_checkout(householdId, createdAt);

CREATE TABLE IF NOT EXISTS token_ledger (
  id TEXT PRIMARY KEY,
  membershipId TEXT NOT NULL REFERENCES membership(id) ON DELETE RESTRICT,
  periodId TEXT REFERENCES membership_period(id) ON DELETE RESTRICT,
  kind TEXT NOT NULL CHECK (kind IN ('vest','early_copay','activate','consume','expire','adjust')),
  milliTokens INTEGER NOT NULL,
  balanceAfter INTEGER NOT NULL,
  refType TEXT,
  refId TEXT,
  createdAt INTEGER NOT NULL
) STRICT;

CREATE INDEX IF NOT EXISTS token_ledger_member_idx ON token_ledger(membershipId, createdAt);

CREATE TABLE IF NOT EXISTS service_entitlement (
  id TEXT PRIMARY KEY,
  householdId TEXT NOT NULL REFERENCES household(id) ON DELETE RESTRICT,
  membershipId TEXT REFERENCES membership(id) ON DELETE RESTRICT,
  checkoutId TEXT REFERENCES consumer_checkout(id) ON DELETE RESTRICT,
  kind TEXT NOT NULL CHECK (kind IN ('physical_service','storage_extension','forwarding','c2c_access','care_visit','postcard','packaging_kit','beacon')),
  units INTEGER NOT NULL CHECK (units >= 0),
  unit TEXT NOT NULL DEFAULT 'count',
  status TEXT NOT NULL CHECK (status IN ('available','reserved','used','void','expired')),
  reservedByType TEXT,
  reservedById TEXT,
  expiresAt INTEGER,
  createdAt INTEGER NOT NULL,
  updatedAt INTEGER NOT NULL
) STRICT;

CREATE INDEX IF NOT EXISTS service_entitlement_household_idx ON service_entitlement(householdId, status, kind);

CREATE TABLE IF NOT EXISTS family_member (
  id TEXT PRIMARY KEY,
  householdId TEXT NOT NULL REFERENCES household(id) ON DELETE RESTRICT,
  memberKind TEXT NOT NULL CHECK (memberKind IN ('recipient','external')),
  recipientId TEXT,
  displayLabel TEXT NOT NULL,
  inviteTokenHash TEXT,
  inviteExpiresAt INTEGER,
  status TEXT NOT NULL CHECK (status IN ('pending','active','paused','revoked')),
  privacyScopeJson TEXT NOT NULL DEFAULT '{}',
  beaconThresholdKop INTEGER,
  createdAt INTEGER NOT NULL,
  respondedAt INTEGER,
  UNIQUE (householdId, id),
  FOREIGN KEY (householdId, recipientId) REFERENCES household_recipient(householdId, id) DEFERRABLE INITIALLY DEFERRED
) STRICT;

CREATE INDEX IF NOT EXISTS family_member_household_idx ON family_member(householdId, status);

CREATE TABLE IF NOT EXISTS family_consent (
  id TEXT PRIMARY KEY,
  memberId TEXT NOT NULL REFERENCES family_member(id) ON DELETE RESTRICT,
  purpose TEXT NOT NULL CHECK (purpose IN ('missions','postcards','care','beacon','tracking_visibility')),
  scopeJson TEXT NOT NULL DEFAULT '{}',
  granted INTEGER NOT NULL CHECK (granted IN (0,1)),
  version TEXT NOT NULL,
  supersededAt INTEGER,
  createdAt INTEGER NOT NULL
) STRICT;

CREATE INDEX IF NOT EXISTS family_consent_member_idx ON family_consent(memberId, purpose, createdAt);

CREATE TABLE IF NOT EXISTS family_mission (
  id TEXT PRIMARY KEY,
  memberId TEXT NOT NULL REFERENCES family_member(id) ON DELETE RESTRICT,
  householdId TEXT NOT NULL REFERENCES household(id) ON DELETE RESTRICT,
  kind TEXT NOT NULL CHECK (kind IN ('pickup_proxy','care_visit','postcard_for','errand')),
  parcelId TEXT,
  label TEXT NOT NULL,
  cod INTEGER NOT NULL DEFAULT 0 CHECK (cod IN (0,1)),
  amountKop INTEGER,
  consentId TEXT REFERENCES family_consent(id) ON DELETE RESTRICT,
  status TEXT NOT NULL CHECK (status IN ('requested','cooling_hold','accepted','in_progress','completed','cancelled','rejected')),
  holdUntil INTEGER,
  resultJson TEXT,
  createdAt INTEGER NOT NULL,
  updatedAt INTEGER NOT NULL
) STRICT;

CREATE INDEX IF NOT EXISTS family_mission_member_idx ON family_mission(memberId, status, createdAt);
CREATE INDEX IF NOT EXISTS family_mission_household_idx ON family_mission(householdId, status);

CREATE TABLE IF NOT EXISTS postcard_order (
  id TEXT PRIMARY KEY,
  householdId TEXT NOT NULL REFERENCES household(id) ON DELETE RESTRICT,
  membershipId TEXT REFERENCES membership(id) ON DELETE RESTRICT,
  entitlementId TEXT REFERENCES service_entitlement(id) ON DELETE RESTRICT,
  earlyCheckoutId TEXT REFERENCES consumer_checkout(id) ON DELETE RESTRICT,
  recipientLabel TEXT NOT NULL,
  text TEXT NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('draft','proof_pending','approved','reserved','printed','mailed','canceled','failed')),
  cancelReason TEXT,
  createdAt INTEGER NOT NULL,
  updatedAt INTEGER NOT NULL,
  version INTEGER NOT NULL DEFAULT 1 CHECK (version >= 1)
) STRICT;

CREATE INDEX IF NOT EXISTS postcard_order_household_idx ON postcard_order(householdId, status, createdAt);

CREATE TABLE IF NOT EXISTS postcard_proof (
  id TEXT PRIMARY KEY,
  orderId TEXT NOT NULL REFERENCES postcard_order(id) ON DELETE RESTRICT,
  version INTEGER NOT NULL,
  textHash TEXT NOT NULL,
  previewJson TEXT NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('pending','approved','rejected')),
  decidedByActorId TEXT,
  decidedAt INTEGER,
  createdAt INTEGER NOT NULL,
  UNIQUE (orderId, version)
) STRICT;

CREATE TABLE IF NOT EXISTS c2c_session (
  id TEXT PRIMARY KEY,
  sellerHouseholdId TEXT NOT NULL REFERENCES household(id) ON DELETE RESTRICT,
  sellerActorId TEXT,
  buyerHouseholdId TEXT REFERENCES household(id) ON DELETE RESTRICT,
  buyerActorId TEXT,
  inviteTokenHash TEXT,
  status TEXT NOT NULL CHECK (status IN ('draft','invited','accepted','declared','weighed','agreed','closed','cancelled','disputed')),
  itemJson TEXT NOT NULL DEFAULT '{}',
  evidenceJson TEXT NOT NULL DEFAULT '[]',
  declarationJson TEXT NOT NULL DEFAULT '{}',
  weightJson TEXT,
  agreementJson TEXT,
  draftVersion INTEGER NOT NULL DEFAULT 1,
  entitlementId TEXT REFERENCES service_entitlement(id) ON DELETE RESTRICT,
  createdAt INTEGER NOT NULL,
  updatedAt INTEGER NOT NULL
) STRICT;

CREATE INDEX IF NOT EXISTS c2c_session_seller_idx ON c2c_session(sellerHouseholdId, status);
CREATE INDEX IF NOT EXISTS c2c_session_buyer_idx ON c2c_session(buyerHouseholdId, status);

CREATE TABLE IF NOT EXISTS c2c_event (
  id TEXT PRIMARY KEY,
  sessionId TEXT NOT NULL REFERENCES c2c_session(id) ON DELETE RESTRICT,
  actorId TEXT,
  type TEXT NOT NULL,
  dataJson TEXT NOT NULL DEFAULT '{}',
  createdAt INTEGER NOT NULL
) STRICT;

CREATE INDEX IF NOT EXISTS c2c_event_session_idx ON c2c_event(sessionId, createdAt);

CREATE TABLE IF NOT EXISTS consumer_refund (
  id TEXT PRIMARY KEY,
  householdId TEXT NOT NULL REFERENCES household(id) ON DELETE RESTRICT,
  membershipId TEXT REFERENCES membership(id) ON DELETE RESTRICT,
  checkoutId TEXT REFERENCES consumer_checkout(id) ON DELETE RESTRICT,
  amountKop INTEGER NOT NULL CHECK (amountKop >= 0),
  reason TEXT NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('pending','settled','rejected')),
  settledAt INTEGER,
  createdAt INTEGER NOT NULL
) STRICT;
`;

export function ensureConsumerSchema(db) {
  db.exec(CONSUMER_SCHEMA_SQL);
}
