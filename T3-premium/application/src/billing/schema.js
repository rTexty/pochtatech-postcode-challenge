export const BILLING_MIGRATION_ID = '0003_e4_payment_billing';
export const BILLING_MIGRATION_TITLE = 'E4 payment intents, provider events, refunds, bindings and activation receipts';

export const BILLING_SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS payment_intent (
  id TEXT PRIMARY KEY,
  quoteId TEXT NOT NULL,
  ownerType TEXT NOT NULL CHECK (ownerType IN ('household','firm')),
  ownerId TEXT NOT NULL,
  actorId TEXT,
  scenarioKey TEXT NOT NULL CHECK (scenarioKey IN ('adjudicated-2026-11','breakthrough-2026-12-demo')),
  provider TEXT NOT NULL CHECK (provider IN ('yookassa','offline')),
  mode TEXT NOT NULL CHECK (mode IN ('sandbox','offline')),
  purpose TEXT NOT NULL CHECK (purpose IN ('membership_initial','membership_renewal','service')),
  status TEXT NOT NULL CHECK (status IN ('created','pending','authorized','succeeded','failed','canceled','refunded')),
  amountKop INTEGER NOT NULL CHECK (amountKop > 0),
  currency TEXT NOT NULL CHECK (currency = 'RUB'),
  description TEXT NOT NULL,
  idempotencyKey TEXT NOT NULL UNIQUE,
  requestHash TEXT NOT NULL,
  providerPaymentId TEXT,
  providerPaymentStatus TEXT,
  providerPaymentMethodId TEXT,
  confirmationUrl TEXT,
  returnUrl TEXT NOT NULL,
  subscriptionId TEXT,
  invoiceId TEXT,
  activationKey TEXT NOT NULL UNIQUE,
  refundedAmountKop INTEGER NOT NULL DEFAULT 0 CHECK (refundedAmountKop >= 0),
  recurringConsent INTEGER NOT NULL CHECK (recurringConsent IN (0,1)),
  metadataJson TEXT NOT NULL,
  lastErrorJson TEXT,
  createdAt INTEGER NOT NULL,
  updatedAt INTEGER NOT NULL,
  expiresAt INTEGER NOT NULL,
  verifiedAt INTEGER,
  activatedAt INTEGER,
  failedAt INTEGER,
  canceledAt INTEGER,
  refundedAt INTEGER,
  CHECK (refundedAmountKop <= amountKop),
  CHECK ((provider = 'yookassa' AND mode = 'sandbox') OR (provider = 'offline' AND mode = 'offline'))
) STRICT;

CREATE UNIQUE INDEX IF NOT EXISTS payment_intent_provider_payment_idx
  ON payment_intent(provider, providerPaymentId)
  WHERE providerPaymentId IS NOT NULL;
CREATE INDEX IF NOT EXISTS payment_intent_owner_idx ON payment_intent(ownerType, ownerId, createdAt);
CREATE INDEX IF NOT EXISTS payment_intent_quote_idx ON payment_intent(quoteId, status);
CREATE INDEX IF NOT EXISTS payment_intent_subscription_idx ON payment_intent(subscriptionId, purpose, status);

CREATE TABLE IF NOT EXISTS payment_event (
  id TEXT PRIMARY KEY,
  paymentId TEXT REFERENCES payment_intent(id) ON DELETE RESTRICT,
  provider TEXT NOT NULL,
  eventType TEXT NOT NULL,
  providerEvent TEXT,
  providerObjectId TEXT,
  status TEXT,
  trusted INTEGER NOT NULL CHECK (trusted IN (0,1)),
  occurrenceKey TEXT NOT NULL UNIQUE,
  payloadJson TEXT NOT NULL,
  processingError TEXT,
  createdAt INTEGER NOT NULL,
  processedAt INTEGER
) STRICT;

CREATE INDEX IF NOT EXISTS payment_event_payment_idx ON payment_event(paymentId, createdAt);
CREATE INDEX IF NOT EXISTS payment_event_object_idx ON payment_event(provider, providerObjectId, providerEvent);

CREATE TABLE IF NOT EXISTS payment_activation (
  paymentId TEXT PRIMARY KEY REFERENCES payment_intent(id) ON DELETE RESTRICT,
  activationKey TEXT NOT NULL UNIQUE,
  activatedAt INTEGER NOT NULL,
  resultJson TEXT NOT NULL
) STRICT;

CREATE TABLE IF NOT EXISTS payment_method_binding (
  id TEXT PRIMARY KEY,
  ownerType TEXT NOT NULL CHECK (ownerType IN ('household','firm')),
  ownerId TEXT NOT NULL,
  actorId TEXT,
  provider TEXT NOT NULL CHECK (provider IN ('yookassa','offline')),
  providerPaymentMethodId TEXT NOT NULL,
  consentVersion TEXT NOT NULL,
  consentAt INTEGER NOT NULL,
  consentEvidence TEXT NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('active','revoked','failed')),
  displayTitle TEXT,
  createdAt INTEGER NOT NULL,
  updatedAt INTEGER NOT NULL,
  revokedAt INTEGER,
  UNIQUE (provider, providerPaymentMethodId)
) STRICT;

CREATE INDEX IF NOT EXISTS payment_method_owner_idx ON payment_method_binding(ownerType, ownerId, status);

CREATE TABLE IF NOT EXISTS payment_refund (
  id TEXT PRIMARY KEY,
  paymentId TEXT NOT NULL REFERENCES payment_intent(id) ON DELETE RESTRICT,
  providerRefundId TEXT,
  status TEXT NOT NULL CHECK (status IN ('pending','succeeded','failed','canceled')),
  amountKop INTEGER NOT NULL CHECK (amountKop > 0),
  currency TEXT NOT NULL CHECK (currency = 'RUB'),
  reason TEXT,
  idempotencyKey TEXT NOT NULL UNIQUE,
  providerStatus TEXT,
  rawJson TEXT,
  createdAt INTEGER NOT NULL,
  updatedAt INTEGER NOT NULL,
  succeededAt INTEGER,
  failedAt INTEGER
) STRICT;

CREATE UNIQUE INDEX IF NOT EXISTS payment_refund_provider_idx
  ON payment_refund(providerRefundId)
  WHERE providerRefundId IS NOT NULL;
CREATE INDEX IF NOT EXISTS payment_refund_payment_idx ON payment_refund(paymentId, status, createdAt);
`;
