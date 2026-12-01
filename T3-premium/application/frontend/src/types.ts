export type Session = {
  actorId: string | null;
  role: string | null;
  householdId: string | null;
  firmId: string | null;
  locationIds: string[];
  clockAt: string;
  csrfToken?: string;
  fixtureKey?: string;
  demo?: boolean;
};

export type CatalogPlan = {
  id: 'home' | 'business';
  title: string;
  monthlyFeeKop?: number;
  wrapperFirstKop?: number;
  wrapperAdditionalKop?: number;
  caps?: Record<string, number>;
  meter?: string;
};

export type Catalog = {
  version: string;
  effectiveAt: string;
  termsVersion: string;
  plans: CatalogPlan[];
  priceRows: Array<{
    id: string;
    service: string;
    amountKop: number;
    scope: string;
    evidence: string;
    assumptionClass: string;
    effectiveFrom: string;
    territory: string;
  }>;
  fixtureBranches: Array<{ id: string; city: string; territory: string; coverageStatus: string; rightsStatus: string }>;
};

export type Allowance = { kind: string; vintageId: string; status: string; remaining: number; costCeilingKop: number };

export type BenefitEntry = {
  id: string;
  vintageId: string;
  kind: string;
  parcelId: string | null;
  jobRef: string | null;
  units: number;
  costKop: number;
  status: string;
  originalEntryId: string | null;
  effectiveAt: number;
  ordinal: number;
};

export type Payment = { id: string; periodId: string; kind: string; amountKop: number; originalPaymentId: string | null; simulatedAt: number };

export type Period = {
  id: string;
  subscriptionId: string;
  ordinal: number;
  contractYear: number;
  dueAt: number;
  startAt: number;
  endAt: number;
  feeKop: number;
  paidAt: number | null;
  vintageStatus: string;
};

export type Subscription = {
  id: string;
  ownerId: string;
  ownerType: string;
  plan: 'home' | 'business';
  version: string;
  status: string;
  startAt: number;
  nextDueAt: number;
  cancelAt: number | null;
  pauseLength: number | null;
  pauseStartOrdinal: number | null;
  recurringConsent: number;
};

export type HomeView = {
  subscription: Subscription | null;
  period: Period | null;
  allowances: Allowance[];
  history: BenefitEntry[];
  payments: Payment[];
  reminder: { at: string; dueAt: string; text: string } | null;
  pendingRemedies: Array<{ reservationId: string; periodId: string; amountKop: number }>;
  remedyPayouts: Array<{ reservationId: string; amountKop: number; paidAt: number }>;
  hasPaidAccess: boolean;
  currentTermsVersion: string | null;
};

export type Recipient = { id: string; label: string };

export type Parcel = {
  id: string;
  recipientId: string;
  status: string;
  branchId: string;
  storageEndsAt: number;
  timeline: Array<{ at: string; status: string; label: string }>;
};

export type FamilyView = { recipients: Recipient[]; parcels: Parcel[] };

export type QuoteReason = { code: string; period: number | null; details?: Record<string, unknown> };

export type QuotePeriod = {
  period: number;
  feeKop: number;
  buyerBenefitKop: number;
  buyerNetKop: number;
  startAt: string;
  endAt: string;
  remainingByKind?: Record<string, number>;
  ordinaryGeneralizedKop?: number;
  subscribedGeneralizedKop?: number;
};

export type QuoteSlot = {
  slotId: string;
  locationId: string;
  startAt: string;
  endAt: string;
  remainingCapacity: number;
  rateKop: number;
  priceRowId: string;
  items: number;
};

export type Quote = {
  id: string;
  quoteId: string;
  plan: 'home' | 'business';
  outcome: string;
  version: string;
  expiresAt: string;
  reasons: QuoteReason[];
  feeKop: number;
  buyerNetKop: number;
  operatorNetKop: number;
  jointKop: number;
  floorKop: number | null;
  ceilingKop: number | null;
  comparator: { id: string; label: string; baselineKop: number; evidence: string } | null;
  paybackPeriod: number | null;
  periods: QuotePeriod[];
  priceRowIds: string[];
  evidence: Record<string, unknown>;
  inputSummary: {
    periodStart?: string;
    periodEnd?: string;
    windows?: number;
    locations?: number;
    itemsPerWindow?: number[];
    slots?: QuoteSlot[];
    benefitJobs?: Record<string, unknown>;
    [key: string]: unknown;
  };
  termsVersion: string;
};

export type CheckoutResult = {
  subscriptionId: string;
  periodId: string;
  paymentId: string;
  status: string;
  chargedKop: number;
  nextDueAt: string;
  invoiceId: string | null;
};

export type CompanyLocation = {
  id: string;
  branchId: string;
  label: string;
  active: number;
  authorized: number;
  collectionLimit: number;
  termsVersion: string;
};

export type CompanyWindow = {
  id: string;
  slotId: string;
  locationId: string;
  items: number;
  amountKop?: number;
  status: string;
  jobRef: string;
  startAt: number;
  endAt: number;
  actualAt: number | null;
  disposition: string | null;
  evidenceCode: string | null;
};

export type CompanyUser = { id: string; fixtureKey: string; role: string; enabled: number; locationIds: string[] };

export type CompanyInvoiceSummary = {
  id: string;
  periodId: string;
  status: string;
  totalKop: number;
  issuedAt: number | null;
  unresolvedCount: number;
  unresolvedEstimateKop: number;
};

export type CompanyReturn = { id: string; firmId: string; locationId: string; sourceRef: string; status: string; updatedAt: number };

export type CompanyView = {
  firm: { id: string; displayKey: string; contractFlag: string; verificationRef: string };
  subscription: Subscription | null;
  period: Period | null;
  locations: CompanyLocation[];
  locationIdsPurchased: string[];
  bookingSlots: QuoteSlot[];
  users: CompanyUser[];
  windows: CompanyWindow[];
  returns: CompanyReturn[];
  invoices: CompanyInvoiceSummary[];
  currentTermsVersion: string | null;
};

export type InvoiceView = {
  id: string;
  periodId: string;
  status: string;
  unresolvedCount: number;
  unresolvedEstimateKop: number;
  lines: Array<{ id: string; type: string; locationId: string | null; amountKop: number; originId: string; priceRowId: string }>;
  totalKop: number;
  vatBasis: string;
  wrapperPaidKop: number;
  netDueKop: number;
  simulatedPayoutKop: number;
  demoLabel: string;
};

export type ReportView = {
  counts: { windows: number; returns: number; credits: number };
  meteredKop: number;
  feesKop: number;
  creditsKop: number;
  totalKop: number;
  netDueKop: number;
  simulatedPayoutKop: number;
  returnsReconciled: number;
  rows: Array<{ locationId: string | null; kind: string; reference: string; occurredAt: string; amountKop: number; status: string }>;
};

export type FunnelView = {
  assigned: number;
  exposed: number;
  termsViewed: number;
  started: number;
  simulatedPays: number;
  simulatedRenewals: number;
  grossBuyers: number | null;
  netBuyers: number | null;
  mature: number | null;
  onTime: number | null;
  late: number | null;
  canceled: number;
  paused: number;
  activated: number;
  redeemed: number;
  source: { experimentId: string; cycle: string; label: string; realSettlement: string | null };
};

export type AdminModel = {
  units: number;
  firmCount: number;
  locationCount: number;
  wrapperMrrKop: number;
  homeMrrKop: number;
  grossSubscriptionMrrKop: number;
  profitKop: number;
  uncappedKop: number;
  cappedExpectedCreditKop: number;
  worstCreditKop: number;
  reserveKop: number;
  credit: Record<string, number>;
  model: Record<string, unknown>;
  [key: string]: unknown;
};
