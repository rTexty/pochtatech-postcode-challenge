export const CORPORATE_SCHEMA_ID = '0003_e3_corporate_logistics';

export const CORPORATE_SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS corporate_return (
  id TEXT PRIMARY KEY,
  firmId TEXT NOT NULL REFERENCES firm(id) ON DELETE RESTRICT,
  locationId TEXT NOT NULL REFERENCES location(id) ON DELETE RESTRICT,
  scenarioKey TEXT NOT NULL CHECK (scenarioKey IN ('adjudicated-2026-11','breakthrough-2026-12-demo')),
  priceVersion TEXT NOT NULL REFERENCES price_book(version) ON DELETE RESTRICT,
  sourceRef TEXT NOT NULL,
  orderRef TEXT,
  sku TEXT NOT NULL,
  itemIdentity TEXT NOT NULL,
  quantity INTEGER NOT NULL CHECK (quantity BETWEEN 1 AND 1000),
  declaredCondition TEXT NOT NULL CHECK (declaredCondition IN ('unopened','opened','damaged','unknown')),
  buyerRefundStatus TEXT NOT NULL CHECK (buyerRefundStatus IN ('none','pending','paid','disputed','refused')),
  postalAcceptanceStatus TEXT NOT NULL CHECK (postalAcceptanceStatus IN ('initiated','accepted','graded','local_hold','local_dispatch','ordinary_return','completed','quarantined','exception')),
  merchantDecisionState TEXT NOT NULL CHECK (merchantDecisionState IN ('pending','local_hold','return_to_origin','dispute_quarantine')),
  fulfillmentPath TEXT NOT NULL CHECK (fulfillmentPath IN ('undecided','local_interception','ordinary_return','quarantine')),
  postalBillingState TEXT NOT NULL CHECK (postalBillingState IN ('unbilled','billed','reconciled','reversed')),
  postalServiceFeeKop INTEGER NOT NULL CHECK (postalServiceFeeKop >= 0),
  serviceCompletedAt INTEGER,
  financialReconciledAt INTEGER,
  createdAt INTEGER NOT NULL,
  updatedAt INTEGER NOT NULL,
  UNIQUE (firmId, locationId, sourceRef)
) STRICT;

CREATE INDEX IF NOT EXISTS corporate_return_queue_idx ON corporate_return(firmId, locationId, postalAcceptanceStatus, updatedAt, id);
CREATE INDEX IF NOT EXISTS corporate_return_sku_idx ON corporate_return(firmId, sku, itemIdentity);

CREATE TABLE IF NOT EXISTS return_status_event (
  id TEXT PRIMARY KEY,
  returnId TEXT NOT NULL REFERENCES corporate_return(id) ON DELETE RESTRICT,
  fromStatus TEXT,
  toStatus TEXT NOT NULL,
  actorId TEXT REFERENCES actor(id) ON DELETE RESTRICT,
  reason TEXT NOT NULL,
  detailsJson TEXT NOT NULL,
  createdAt INTEGER NOT NULL
) STRICT;

CREATE INDEX IF NOT EXISTS return_status_event_idx ON return_status_event(returnId, createdAt);

CREATE TABLE IF NOT EXISTS return_evidence (
  id TEXT PRIMARY KEY,
  returnId TEXT NOT NULL REFERENCES corporate_return(id) ON DELETE RESTRICT,
  kind TEXT NOT NULL CHECK (kind IN ('acceptance','condition','weight','photo','decision','interception','financial','exception')),
  ref TEXT NOT NULL,
  note TEXT,
  evidenceHash TEXT NOT NULL,
  actorId TEXT REFERENCES actor(id) ON DELETE RESTRICT,
  createdAt INTEGER NOT NULL,
  UNIQUE (returnId, kind, ref)
) STRICT;

CREATE TABLE IF NOT EXISTS return_grade (
  returnId TEXT PRIMARY KEY REFERENCES corporate_return(id) ON DELETE RESTRICT,
  grade TEXT NOT NULL CHECK (grade IN ('A','B','C')),
  measuredWeightGram INTEGER NOT NULL CHECK (measuredWeightGram >= 0),
  declaredWeightGram INTEGER CHECK (declaredWeightGram >= 0),
  discrepancyGram INTEGER,
  quarantined INTEGER NOT NULL CHECK (quarantined IN (0,1)),
  evidenceJson TEXT NOT NULL,
  gradedBy TEXT NOT NULL REFERENCES actor(id) ON DELETE RESTRICT,
  gradedAt INTEGER NOT NULL
) STRICT;

CREATE TABLE IF NOT EXISTS merchant_decision (
  id TEXT PRIMARY KEY,
  returnId TEXT NOT NULL UNIQUE REFERENCES corporate_return(id) ON DELETE RESTRICT,
  decision TEXT NOT NULL CHECK (decision IN ('local_hold','return_to_origin','dispute_quarantine')),
  reason TEXT NOT NULL,
  actorId TEXT NOT NULL REFERENCES actor(id) ON DELETE RESTRICT,
  createdAt INTEGER NOT NULL
) STRICT;

CREATE TABLE IF NOT EXISTS return_interception (
  id TEXT PRIMARY KEY,
  returnId TEXT NOT NULL REFERENCES corporate_return(id) ON DELETE RESTRICT,
  firmId TEXT NOT NULL REFERENCES firm(id) ON DELETE RESTRICT,
  candidateOrderRef TEXT NOT NULL,
  candidateSku TEXT NOT NULL,
  candidateItemIdentity TEXT NOT NULL,
  deliveryLocationId TEXT NOT NULL REFERENCES location(id) ON DELETE RESTRICT,
  scenarioKey TEXT NOT NULL CHECK (scenarioKey IN ('adjudicated-2026-11','breakthrough-2026-12-demo')),
  status TEXT NOT NULL CHECK (status IN ('candidate','reserved','rejected','released','expired','dispatched')),
  eligibilityJson TEXT NOT NULL,
  failureReasonsJson TEXT NOT NULL,
  merchantBenefitKop INTEGER NOT NULL,
  operatorContributionKop INTEGER NOT NULL,
  originalReturnCostKop INTEGER NOT NULL CHECK (originalReturnCostKop >= 0),
  localFulfillmentCostKop INTEGER NOT NULL CHECK (localFulfillmentCostKop >= 0),
  interceptionFeeKop INTEGER NOT NULL CHECK (interceptionFeeKop >= 0),
  reserveExpiresAt INTEGER,
  createdAt INTEGER NOT NULL,
  updatedAt INTEGER NOT NULL,
  dispatchedAt INTEGER
) STRICT;

CREATE UNIQUE INDEX IF NOT EXISTS return_interception_active_idx ON return_interception(returnId)
  WHERE status IN ('candidate','reserved');
CREATE INDEX IF NOT EXISTS return_interception_capacity_idx ON return_interception(deliveryLocationId, status, reserveExpiresAt);

CREATE TABLE IF NOT EXISTS return_tracking_link (
  id TEXT PRIMARY KEY,
  returnId TEXT NOT NULL REFERENCES corporate_return(id) ON DELETE RESTRICT,
  direction TEXT NOT NULL CHECK (direction IN ('original_reverse','local_forward')),
  status TEXT NOT NULL CHECK (status IN ('open','closed','simulated')),
  trackingRef TEXT NOT NULL,
  integrationMode TEXT NOT NULL,
  createdAt INTEGER NOT NULL,
  closedAt INTEGER,
  UNIQUE (returnId, direction)
) STRICT;

CREATE TABLE IF NOT EXISTS flexibility_offer (
  id TEXT PRIMARY KEY,
  firmId TEXT NOT NULL REFERENCES firm(id) ON DELETE RESTRICT,
  locationId TEXT NOT NULL REFERENCES location(id) ON DELETE RESTRICT,
  slotId TEXT NOT NULL REFERENCES slot(id) ON DELETE RESTRICT,
  scenarioKey TEXT NOT NULL CHECK (scenarioKey IN ('adjudicated-2026-11','breakthrough-2026-12-demo')),
  priceVersion TEXT NOT NULL REFERENCES price_book(version) ON DELETE RESTRICT,
  status TEXT NOT NULL CHECK (status IN ('offered','committed_no_credit','credit_settled','expired','cancelled','rejected')),
  creditAmountKop INTEGER NOT NULL CHECK (creditAmountKop >= 0),
  qualifyingEventType TEXT CHECK (qualifyingEventType IS NULL OR qualifyingEventType IN ('route_consolidation','capacity_redistribution','cutoff_extension')),
  qualifyingEventRef TEXT,
  qualifyingEventAt INTEGER,
  evidenceRef TEXT,
  createdAt INTEGER NOT NULL,
  committedAt INTEGER,
  settledAt INTEGER,
  updatedAt INTEGER NOT NULL
) STRICT;

CREATE INDEX IF NOT EXISTS flexibility_offer_scope_idx ON flexibility_offer(firmId, locationId, status, createdAt);

CREATE TABLE IF NOT EXISTS flexibility_credit (
  id TEXT PRIMARY KEY,
  offerId TEXT NOT NULL UNIQUE REFERENCES flexibility_offer(id) ON DELETE RESTRICT,
  reservationId TEXT NOT NULL REFERENCES reservation(id) ON DELETE RESTRICT,
  amountKop INTEGER NOT NULL CHECK (amountKop > 0),
  status TEXT NOT NULL CHECK (status IN ('posted','reversed','excluded')),
  periodId TEXT NOT NULL REFERENCES period(id) ON DELETE RESTRICT,
  createdAt INTEGER NOT NULL,
  UNIQUE (reservationId, offerId)
) STRICT;

CREATE TABLE IF NOT EXISTS corporate_billing_link (
  id TEXT PRIMARY KEY,
  invoiceId TEXT NOT NULL REFERENCES invoice(id) ON DELETE RESTRICT,
  invoiceLineId TEXT NOT NULL UNIQUE REFERENCES invoice_line(id) ON DELETE RESTRICT,
  sourceOperationType TEXT NOT NULL,
  sourceOperationId TEXT NOT NULL,
  operationKind TEXT NOT NULL CHECK (operationKind IN ('postal_service','grading','interception','flexibility_credit','correction','reversal')),
  amountKop INTEGER NOT NULL,
  priceRowId TEXT,
  priceVersion TEXT NOT NULL,
  evidenceClass TEXT NOT NULL CHECK (evidenceClass IN ('verified','design','assumption','synthetic')),
  createdAt INTEGER NOT NULL,
  UNIQUE (sourceOperationType, sourceOperationId, operationKind)
) STRICT;

CREATE INDEX IF NOT EXISTS corporate_billing_invoice_idx ON corporate_billing_link(invoiceId, operationKind);

CREATE TRIGGER IF NOT EXISTS corporate_issued_invoice_line_no_update
BEFORE UPDATE ON invoice_line
WHEN EXISTS (SELECT 1 FROM invoice WHERE invoice.id = OLD.invoiceId AND invoice.status = 'issued')
BEGIN
  SELECT RAISE(ABORT, 'Issued invoice lines are immutable');
END;

CREATE TRIGGER IF NOT EXISTS corporate_issued_invoice_line_no_delete
BEFORE DELETE ON invoice_line
WHEN EXISTS (SELECT 1 FROM invoice WHERE invoice.id = OLD.invoiceId AND invoice.status = 'issued')
BEGIN
  SELECT RAISE(ABORT, 'Issued invoice lines are immutable');
END;

CREATE TRIGGER IF NOT EXISTS corporate_billing_link_no_update
BEFORE UPDATE ON corporate_billing_link
BEGIN
  SELECT RAISE(ABORT, 'Corporate billing links are immutable');
END;

CREATE TRIGGER IF NOT EXISTS corporate_billing_link_no_delete
BEFORE DELETE ON corporate_billing_link
BEGIN
  SELECT RAISE(ABORT, 'Corporate billing links are immutable');
END;
`;
