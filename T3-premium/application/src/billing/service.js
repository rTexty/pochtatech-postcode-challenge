import { all, get, run, tx } from '../db.js';
import { badInput, canonicalize, conflict, exactFields, notFound, randomId, requireBool, requireEnum, requireInt, requireString, sha256, validateIdempotencyKey } from '../util.js';

const PAYMENT_STATUSES = ['created', 'pending', 'authorized', 'succeeded', 'failed', 'canceled', 'refunded'];
const FINAL_STATUSES = new Set(['succeeded', 'failed', 'canceled', 'refunded']);
const SCENARIO_KEYS = ['adjudicated-2026-11', 'breakthrough-2026-12-demo'];

function billingTx(db, fn) {
  return db.isTransaction ? fn() : tx(db, fn);
}

function safeJson(text, fallback = {}) {
  try { return JSON.parse(text); } catch { return fallback; }
}

function providerOperationKey(key) {
  return key.length <= 64 ? key : `pay-${sha256(key).slice(0, 60)}`;
}

function publicError(error) {
  return {
    code: error?.code ?? 'PAYMENT_PROVIDER_ERROR',
    message: error?.message ?? 'Payment provider error',
    retryable: error?.retryable === true,
    status: error?.status ?? null
  };
}

function paymentRow(db, id) {
  return get(db, 'SELECT * FROM payment_intent WHERE id = ?', id);
}

function mustPayment(db, id) {
  const row = paymentRow(db, id);
  if (!row) throw notFound('Платёж не найден');
  return row;
}

export function toPublicPayment(row) {
  if (!row) return null;
  return {
    paymentId: row.id,
    quoteId: row.quoteId,
    provider: row.provider,
    mode: row.mode,
    providerSelected: `${row.provider}:${row.mode}`,
    purpose: row.purpose,
    status: row.status,
    amountKop: row.amountKop,
    currency: row.currency,
    description: row.description,
    confirmationUrl: row.confirmationUrl,
    returnUrl: row.returnUrl,
    providerPaymentId: row.providerPaymentId,
    providerPaymentStatus: row.providerPaymentStatus,
    providerPaymentMethodId: row.providerPaymentMethodId,
    subscriptionId: row.subscriptionId,
    invoiceId: row.invoiceId,
    scenarioKey: row.scenarioKey,
    refundedAmountKop: row.refundedAmountKop,
    recurringConsent: row.recurringConsent === 1,
    activated: row.activatedAt !== null,
    createdAt: new Date(row.createdAt).toISOString(),
    updatedAt: new Date(row.updatedAt).toISOString(),
    expiresAt: new Date(row.expiresAt).toISOString(),
    verifiedAt: row.verifiedAt === null ? null : new Date(row.verifiedAt).toISOString(),
    activatedAt: row.activatedAt === null ? null : new Date(row.activatedAt).toISOString(),
    refundedAt: row.refundedAt === null ? null : new Date(row.refundedAt).toISOString(),
    offlineSimulation: row.provider === 'offline',
    production: false
  };
}

function validateServerQuote(serverQuote) {
  exactFields(serverQuote, ['id', 'amountKop', 'currency', 'scenarioKey', 'ownerType', 'ownerId', 'description', 'expiresAt', 'termsVersion', 'priceVersion']);
  requireString(serverQuote.id, 'serverQuote.id', 1, 120);
  requireInt(serverQuote.amountKop, 'serverQuote.amountKop', 1, Number.MAX_SAFE_INTEGER);
  if (serverQuote.currency !== 'RUB') throw badInput('Server quote currency must be RUB', { field: 'serverQuote.currency', rule: 'currency' });
  requireEnum(serverQuote.scenarioKey, 'serverQuote.scenarioKey', SCENARIO_KEYS);
  requireEnum(serverQuote.ownerType, 'serverQuote.ownerType', ['household', 'firm']);
  requireString(serverQuote.ownerId, 'serverQuote.ownerId', 1, 120);
  requireString(serverQuote.description, 'serverQuote.description', 1, 128);
  requireInt(serverQuote.expiresAt, 'serverQuote.expiresAt', 1, Number.MAX_SAFE_INTEGER);
  requireString(serverQuote.termsVersion, 'serverQuote.termsVersion', 1, 120);
  requireString(serverQuote.priceVersion, 'serverQuote.priceVersion', 1, 120);
  return serverQuote;
}

function checkoutRequestHash(input, serverQuote) {
  return sha256(canonicalize({
    quoteId: serverQuote.id,
    amountKop: serverQuote.amountKop,
    currency: serverQuote.currency,
    ownerType: serverQuote.ownerType,
    ownerId: serverQuote.ownerId,
    actorId: input.actorId,
    purpose: input.purpose,
    scenarioKey: serverQuote.scenarioKey,
    subscriptionId: input.subscriptionId,
    invoiceId: input.invoiceId,
    recurringConsent: input.recurringConsent,
    activationKey: input.activationKey
  }));
}

function insertEvent(db, { paymentId = null, provider, eventType, providerEvent = null, providerObjectId = null, status = null, trusted, occurrenceKey, payload = {}, processingError = null, createdAt, processedAt = null }) {
  run(db, `INSERT OR IGNORE INTO payment_event(id, paymentId, provider, eventType, providerEvent, providerObjectId, status, trusted, occurrenceKey, payloadJson, processingError, createdAt, processedAt)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`, [
    randomId('payevt'), paymentId, provider, eventType, providerEvent, providerObjectId, status, trusted ? 1 : 0,
    occurrenceKey, JSON.stringify(payload), processingError, createdAt, processedAt
  ]);
}

function providerStatusToLocal(providerStatus) {
  if (providerStatus === 'pending') return 'pending';
  if (providerStatus === 'waiting_for_capture') return 'authorized';
  if (providerStatus === 'succeeded') return 'succeeded';
  if (providerStatus === 'canceled') return 'canceled';
  return null;
}

function assertProviderPaymentMatches(row, verified) {
  if (!verified || verified.providerPaymentId !== row.providerPaymentId) {
    throw conflict('PAYMENT_VERIFICATION_MISMATCH', 'Provider payment identifier does not match the local checkout', { paymentId: row.id });
  }
  if (verified.amountKop !== row.amountKop || verified.currency !== row.currency) {
    throw conflict('PAYMENT_VERIFICATION_MISMATCH', 'Provider amount or currency does not match the frozen server quote', {
      paymentId: row.id,
      expectedAmountKop: row.amountKop,
      actualAmountKop: verified.amountKop,
      expectedCurrency: row.currency,
      actualCurrency: verified.currency
    });
  }
  if (verified.metadata?.checkoutId !== row.id) {
    throw conflict('PAYMENT_VERIFICATION_MISMATCH', 'Provider metadata does not match the local checkout association', { paymentId: row.id });
  }
  if (row.provider === 'yookassa' && verified.test !== true) {
    throw conflict('PRODUCTION_PAYMENTS_DISABLED', 'A non-test YooKassa payment object was rejected; production payment processing is disabled', { paymentId: row.id });
  }
  const expectedShopId = verified.expectedShopId ?? null;
  if (row.provider === 'yookassa' && expectedShopId && (!verified.recipientAccountId || String(verified.recipientAccountId) !== String(expectedShopId))) {
    throw conflict('PAYMENT_VERIFICATION_MISMATCH', 'Provider merchant account does not match the configured sandbox shop', { paymentId: row.id });
  }
  if (!PAYMENT_STATUSES.includes(row.status)) throw conflict('PAYMENT_STATE_INVALID', 'Local payment state is invalid', { paymentId: row.id });
}

function updatePaymentMethodBinding(db, row, verified, at) {
  if (!verified.paymentMethodId || row.recurringConsent !== 1) return null;
  const existing = get(db, 'SELECT * FROM payment_method_binding WHERE provider = ? AND providerPaymentMethodId = ?', row.provider, verified.paymentMethodId);
  if (existing) {
    if (existing.ownerType !== row.ownerType || existing.ownerId !== row.ownerId) {
      throw conflict('PAYMENT_METHOD_OWNER_MISMATCH', 'Saved payment method belongs to a different owner', { paymentId: row.id });
    }
    if (existing.status === 'active') run(db, 'UPDATE payment_method_binding SET displayTitle = ?, updatedAt = ? WHERE id = ?', [verified.paymentMethodTitle, at, existing.id]);
    return existing.id;
  }
  const id = randomId('paymethod');
  run(db, `INSERT INTO payment_method_binding(id, ownerType, ownerId, actorId, provider, providerPaymentMethodId, consentVersion, consentAt, consentEvidence, status, displayTitle, createdAt, updatedAt, revokedAt)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'active', ?, ?, ?, NULL)`, [
    id, row.ownerType, row.ownerId, row.actorId, row.provider, verified.paymentMethodId,
    `checkout-consent:${row.quoteId}`, at, `explicit checkout consent for payment_intent ${row.id}`,
    verified.paymentMethodTitle, at, at
  ]);
  return id;
}

export function createBillingService({ provider, activationHandler }) {
  if (!provider || typeof provider.createPayment !== 'function') throw new Error('A payment provider adapter is required');
  if (activationHandler !== undefined && typeof activationHandler !== 'function') throw new Error('activationHandler must be a function');

  function activateOnce(db, row, at) {
    const existing = get(db, 'SELECT * FROM payment_activation WHERE paymentId = ?', row.id);
    if (existing) return { alreadyActivated: true, result: safeJson(existing.resultJson, null) };
    if (!activationHandler) {
      throw conflict('PAYMENT_ACTIVATION_UNCONFIGURED', 'No entitlement activation hook is configured for verified payments', { paymentId: row.id });
    }
    const result = activationHandler({ db, payment: { ...row, metadata: safeJson(row.metadataJson) }, now: at });
    if (!result || result.activated !== true) throw conflict('PAYMENT_ACTIVATION_FAILED', 'Activation hook did not return affirmative entitlement evidence', { paymentId: row.id });
    run(db, 'INSERT INTO payment_activation(paymentId, activationKey, activatedAt, resultJson) VALUES (?, ?, ?, ?)', [row.id, row.activationKey, at, JSON.stringify(result)]);
    run(db, 'UPDATE payment_intent SET activatedAt = ?, subscriptionId = COALESCE(?, subscriptionId), invoiceId = COALESCE(?, invoiceId), updatedAt = ? WHERE id = ?', [at, result.domain?.subscriptionId ?? null, result.domain?.invoiceId ?? null, at, row.id]);
    return { alreadyActivated: false, result };
  }

  function applyVerifiedPayment(db, paymentId, verified, { eventType = 'provider_reconciled', trusted = true, at = Date.now() } = {}) {
    return billingTx(db, () => {
      const row = mustPayment(db, paymentId);
      if (row.provider === 'yookassa') verified.expectedShopId = provider.shopId ?? null;
      assertProviderPaymentMatches(row, verified);
      const localStatus = providerStatusToLocal(verified.status);
      if (!localStatus) throw conflict('PAYMENT_STATUS_UNKNOWN', 'Provider returned an unsupported payment status', { paymentId, status: verified.status });
      if (row.status === 'succeeded' && localStatus !== 'succeeded') throw conflict('PAYMENT_STATE_INVALID', 'A succeeded payment cannot regress to a non-success provider state', { paymentId, status: verified.status });
      if (localStatus === 'succeeded') updatePaymentMethodBinding(db, row, verified, at);
      const fields = [verified.status, verified.confirmationUrl, verified.paymentMethodId, at, paymentId];
      run(db, `UPDATE payment_intent SET providerPaymentStatus = ?, confirmationUrl = COALESCE(?, confirmationUrl), providerPaymentMethodId = COALESCE(?, providerPaymentMethodId), updatedAt = ? WHERE id = ?`, fields);
      let activation = null;
      if (row.status === 'refunded') {
        activation = { alreadyActivated: get(db, 'SELECT 1 AS yes FROM payment_activation WHERE paymentId = ?', paymentId)?.yes === 1, result: null, refundTerminalPreserved: true };
      } else if (localStatus === 'succeeded') {
        run(db, `UPDATE payment_intent SET status = 'succeeded', verifiedAt = COALESCE(verifiedAt, ?), updatedAt = ? WHERE id = ?`, [at, at, paymentId]);
        activation = activateOnce(db, row, at);
      } else if (localStatus === 'canceled') {
        run(db, `UPDATE payment_intent SET status = 'canceled', canceledAt = COALESCE(canceledAt, ?), updatedAt = ? WHERE id = ?`, [at, at, paymentId]);
      } else {
        run(db, 'UPDATE payment_intent SET status = ?, updatedAt = ? WHERE id = ?', [localStatus, at, paymentId]);
      }
      insertEvent(db, {
        paymentId,
        provider: row.provider,
        eventType,
        providerEvent: `payment.${verified.status}`,
        providerObjectId: verified.providerPaymentId,
        status: verified.status,
        trusted,
        occurrenceKey: `${eventType}:${paymentId}:${verified.status}`,
        payload: verified.raw ?? verified,
        createdAt: at,
        processedAt: at
      });
      const updated = mustPayment(db, paymentId);
      return { payment: toPublicPayment(updated), activation, providerStatus: verified.status };
    });
  }

  async function createCheckoutSession(db, input, { at = Date.now() } = {}) {
    exactFields(input, ['serverQuote', 'actorId', 'returnUrl', 'idempotencyKey', 'recurringConsent', 'purpose', 'subscriptionId', 'invoiceId', 'activationKey', 'metadata', 'paymentMethodId']);
    const serverQuote = validateServerQuote(input.serverQuote);
    requireString(input.actorId, 'actorId', 1, 120);
    requireString(input.returnUrl, 'returnUrl', 8, 1000);
    validateIdempotencyKey(input.idempotencyKey);
    requireBool(input.recurringConsent, 'recurringConsent');
    const purpose = requireEnum(input.purpose, 'purpose', ['membership_initial', 'membership_renewal', 'service']);
    const activationKey = requireString(input.activationKey, 'activationKey', 1, 160);
    if (serverQuote.expiresAt <= at) throw conflict('STALE_QUOTE', 'Frozen server quote expired before checkout creation', { quoteId: serverQuote.id });
    if ((input.paymentMethodId ?? null) !== null && purpose !== 'membership_renewal') throw badInput('paymentMethodId is only valid for a renewal charge', { field: 'paymentMethodId', rule: 'renewal_only' });
    if (purpose === 'membership_renewal') requireString(input.subscriptionId, 'subscriptionId', 1, 120);
    if ((input.paymentMethodId ?? null) !== null) {
      const binding = get(db, `SELECT * FROM payment_method_binding WHERE provider = ? AND providerPaymentMethodId = ? AND ownerType = ? AND ownerId = ? AND status = 'active'`, provider.descriptor().provider, input.paymentMethodId, serverQuote.ownerType, serverQuote.ownerId);
      if (!binding) throw conflict('RECURRING_CONSENT_REQUIRED', 'The supplied payment method is not an active consented binding for this owner', { ownerType: serverQuote.ownerType });
    }

    const request = {
      actorId: input.actorId,
      purpose,
      subscriptionId: input.subscriptionId ?? null,
      invoiceId: input.invoiceId ?? null,
      recurringConsent: input.recurringConsent,
      activationKey
    };
    const requestHash = checkoutRequestHash(request, serverQuote);
    const existing = get(db, 'SELECT * FROM payment_intent WHERE idempotencyKey = ?', input.idempotencyKey);
    if (existing) {
      if (existing.requestHash !== requestHash) throw conflict('IDEMPOTENCY_CONFLICT', 'Idempotency key was already used with different checkout content', { paymentId: existing.id });
      if (existing.providerPaymentId || !['created'].includes(existing.status)) return { payment: toPublicPayment(existing), idempotentReplay: true, providerError: null };
    } else {
      const liveForQuote = get(db, `SELECT * FROM payment_intent WHERE quoteId = ? AND status IN ('created','pending','authorized','succeeded') ORDER BY createdAt DESC LIMIT 1`, serverQuote.id);
      if (liveForQuote) throw conflict('CHECKOUT_ALREADY_EXISTS', 'A live checkout already exists for this immutable quote', { paymentId: liveForQuote.id, quoteId: serverQuote.id });
      const paymentId = randomId('payintent');
      run(db, `INSERT INTO payment_intent(id, quoteId, ownerType, ownerId, actorId, scenarioKey, provider, mode, purpose, status, amountKop, currency, description, idempotencyKey, requestHash, providerPaymentId, providerPaymentStatus, providerPaymentMethodId, confirmationUrl, returnUrl, subscriptionId, invoiceId, activationKey, refundedAmountKop, recurringConsent, metadataJson, lastErrorJson, createdAt, updatedAt, expiresAt, verifiedAt, activatedAt, failedAt, canceledAt, refundedAt)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'created', ?, ?, ?, ?, ?, NULL, NULL, NULL, NULL, ?, ?, ?, ?, 0, ?, ?, NULL, ?, ?, ?, NULL, NULL, NULL, NULL, NULL)`, [
        paymentId, serverQuote.id, serverQuote.ownerType, serverQuote.ownerId, input.actorId, serverQuote.scenarioKey,
        provider.descriptor().provider, provider.descriptor().mode, purpose, serverQuote.amountKop, serverQuote.currency,
        serverQuote.description, input.idempotencyKey, requestHash, input.returnUrl, input.subscriptionId ?? null,
        input.invoiceId ?? null, activationKey, input.recurringConsent ? 1 : 0,
        JSON.stringify({ ...(input.metadata ?? {}), termsVersion: serverQuote.termsVersion, priceVersion: serverQuote.priceVersion }),
        at, at, serverQuote.expiresAt
      ]);
    }

    const row = mustPayment(db, existing?.id ?? get(db, 'SELECT id FROM payment_intent WHERE idempotencyKey = ?', input.idempotencyKey).id);
    const metadata = { ...(input.metadata ?? {}), checkoutId: row.id, quoteId: serverQuote.id, scenarioKey: serverQuote.scenarioKey };
    let providerPayment = null;
    let providerError = null;
    try {
      providerPayment = await provider.createPayment({
        amountKop: row.amountKop,
        currency: row.currency,
        description: row.description,
        returnUrl: row.returnUrl,
        idempotencyKey: providerOperationKey(row.idempotencyKey),
        metadata,
        savePaymentMethod: row.recurringConsent === 1,
        paymentMethodId: input.paymentMethodId ?? null
      });
    } catch (error) {
      providerError = publicError(error);
      const retryable = error?.retryable === true;
      const status = retryable ? 'created' : 'failed';
      run(db, 'UPDATE payment_intent SET status = ?, failedAt = CASE WHEN ? THEN failedAt ELSE COALESCE(failedAt, ?) END, lastErrorJson = ?, updatedAt = ? WHERE id = ?', [
        status, retryable ? 1 : 0, at, JSON.stringify(providerError), at, row.id
      ]);
      insertEvent(db, {
        paymentId: row.id,
        provider: row.provider,
        eventType: 'provider_create_error',
        status: null,
        trusted: true,
        occurrenceKey: `provider-create-error:${row.id}:${sha256(JSON.stringify(providerError)).slice(0, 24)}`,
        payload: providerError,
        createdAt: at,
        processedAt: at
      });
      return { payment: toPublicPayment(mustPayment(db, row.id)), idempotentReplay: Boolean(existing), providerError };
    }

    const localStatus = providerStatusToLocal(providerPayment.status);
    if (!localStatus) {
      providerError = { code: 'PAYMENT_STATUS_UNKNOWN', message: 'Provider returned an unsupported payment status', retryable: true, status: null };
      run(db, 'UPDATE payment_intent SET lastErrorJson = ?, updatedAt = ? WHERE id = ?', [JSON.stringify(providerError), at, row.id]);
      return { payment: toPublicPayment(mustPayment(db, row.id)), idempotentReplay: Boolean(existing), providerError };
    }
    run(db, `UPDATE payment_intent SET providerPaymentId = ?, providerPaymentStatus = ?, confirmationUrl = ?, providerPaymentMethodId = ?, status = ?, lastErrorJson = NULL, updatedAt = ? WHERE id = ?`, [
      providerPayment.providerPaymentId, providerPayment.status, providerPayment.confirmationUrl, providerPayment.paymentMethodId, localStatus, at, row.id
    ]);
    insertEvent(db, {
      paymentId: row.id,
      provider: row.provider,
      eventType: 'provider_payment_created',
      providerEvent: `payment.${providerPayment.status}`,
      providerObjectId: providerPayment.providerPaymentId,
      status: providerPayment.status,
      trusted: true,
      occurrenceKey: `provider-created:${row.id}`,
      payload: providerPayment.raw,
      createdAt: at,
      processedAt: at
    });
    if (providerPayment.status === 'succeeded') {
      const completed = applyVerifiedPayment(db, row.id, providerPayment, { eventType: 'provider_payment_immediately_succeeded', at });
      return { payment: completed.payment, activation: completed.activation, idempotentReplay: Boolean(existing), providerError: null };
    }
    return { payment: toPublicPayment(mustPayment(db, row.id)), idempotentReplay: Boolean(existing), providerError: null };
  }

  async function reconcilePayment(db, paymentId, { at = Date.now(), eventType = 'provider_reconciled' } = {}) {
    const row = mustPayment(db, paymentId);
    if (!row.providerPaymentId) throw conflict('PAYMENT_NOT_CREATED', 'Provider payment has not been created for this checkout intent', { paymentId });
    if (row.provider === 'offline') {
      return { payment: toPublicPayment(row), activation: null, providerStatus: row.providerPaymentStatus, offlineSimulation: true };
    }
    const verified = await provider.getPayment(row.providerPaymentId);
    return applyVerifiedPayment(db, paymentId, verified, { eventType, trusted: true, at });
  }

  function simulateOfflinePayment(db, paymentId, input, { at = Date.now() } = {}) {
    exactFields(input, ['outcome']);
    const outcome = requireEnum(input.outcome, 'outcome', ['succeeded', 'failed', 'canceled']);
    const row = mustPayment(db, paymentId);
    if (row.provider !== 'offline') throw conflict('OFFLINE_SIMULATION_ONLY', 'Deterministic local simulation is available only for the explicit offline adapter', { paymentId });
    if (FINAL_STATUSES.has(row.status)) return { payment: toPublicPayment(row), activation: null, idempotentReplay: true };
    if (!row.providerPaymentId) throw conflict('PAYMENT_NOT_CREATED', 'Offline payment has not been created', { paymentId });
    if (outcome === 'succeeded') {
      const verified = {
        provider: 'offline',
        providerPaymentId: row.providerPaymentId,
        status: 'succeeded',
        paid: true,
        amountKop: row.amountKop,
        currency: row.currency,
        test: true,
        confirmationUrl: row.confirmationUrl,
        paymentMethodId: row.providerPaymentMethodId,
        paymentMethodTitle: null,
        metadata: { checkoutId: row.id, quoteId: row.quoteId, scenarioKey: row.scenarioKey, offline_simulation: 'true' },
        raw: { offlineSimulation: true, providerPaymentId: row.providerPaymentId, status: 'succeeded' }
      };
      return applyVerifiedPayment(db, paymentId, verified, { eventType: 'offline_simulation_success', trusted: true, at });
    }
    return billingTx(db, () => {
      const status = outcome === 'failed' ? 'failed' : 'canceled';
      run(db, 'UPDATE payment_intent SET status = ?, failedAt = CASE WHEN ? = \'failed\' THEN COALESCE(failedAt, ?) ELSE failedAt END, canceledAt = CASE WHEN ? = \'canceled\' THEN COALESCE(canceledAt, ?) ELSE canceledAt END, updatedAt = ? WHERE id = ?', [status, status, at, status, at, at, paymentId]);
      insertEvent(db, {
        paymentId,
        provider: row.provider,
        eventType: `offline_simulation_${outcome}`,
        providerObjectId: row.providerPaymentId,
        status: outcome,
        trusted: true,
        occurrenceKey: `offline-${outcome}:${paymentId}`,
        payload: { offlineSimulation: true, outcome },
        createdAt: at,
        processedAt: at
      });
      return { payment: toPublicPayment(mustPayment(db, paymentId)), activation: null, idempotentReplay: false };
    });
  }

  async function handleWebhook(db, payload, { at = Date.now() } = {}) {
    if (!payload || payload.type !== 'notification' || typeof payload.event !== 'string' || !payload.object || typeof payload.object.id !== 'string') {
      throw badInput('Malformed provider notification', { rule: 'yookassa_notification_shape' });
    }
    const objectId = payload.object.id;
    const refundRow = get(db, 'SELECT * FROM payment_refund WHERE providerRefundId = ?', objectId);
    const row = get(db, 'SELECT * FROM payment_intent WHERE providerPaymentId = ?', objectId)
      ?? (refundRow ? get(db, 'SELECT * FROM payment_intent WHERE id = ?', refundRow.paymentId) : undefined);
    const occurrenceKey = `webhook:${payload.event}:${objectId}:${sha256(canonicalize(payload)).slice(0, 32)}`;
    insertEvent(db, {
      paymentId: row?.id ?? null,
      provider: provider.descriptor().provider,
      eventType: 'provider_webhook_untrusted',
      providerEvent: payload.event,
      providerObjectId: objectId,
      status: payload.object.status ?? null,
      trusted: false,
      occurrenceKey,
      payload,
      createdAt: at,
      processedAt: null
    });
    if (!row) return { accepted: true, trusted: false, matched: false, verified: null };
    if (!payload.event.startsWith('payment.') && !payload.event.startsWith('refund.')) return { accepted: true, trusted: false, matched: true, verified: null };
    try {
      const verified = payload.event.startsWith('refund.')
        ? (refundRow ? await reconcileRefund(db, refundRow.id, { at, eventType: 'provider_refund_webhook_reconciled' }) : null)
        : await reconcilePayment(db, row.id, { at, eventType: 'provider_webhook_reconciled' });
      run(db, 'UPDATE payment_event SET processedAt = ? WHERE occurrenceKey = ?', [at, occurrenceKey]);
      return { accepted: true, trusted: false, matched: true, verified };
    } catch (error) {
      run(db, 'UPDATE payment_event SET processingError = ? WHERE occurrenceKey = ?', [error.message, occurrenceKey]);
      throw error;
    }
  }

  async function refundPayment(db, paymentId, input, { at = Date.now() } = {}) {
    exactFields(input, ['amountKop', 'reason', 'idempotencyKey']);
    const amountKop = requireInt(input.amountKop, 'amountKop', 1, Number.MAX_SAFE_INTEGER);
    validateIdempotencyKey(input.idempotencyKey);
    const row = mustPayment(db, paymentId);
    const existing = get(db, 'SELECT * FROM payment_refund WHERE idempotencyKey = ?', input.idempotencyKey);
    if (existing) {
      if (existing.paymentId !== paymentId || existing.amountKop !== amountKop) throw conflict('IDEMPOTENCY_CONFLICT', 'Refund idempotency key was already used with different content', { refundId: existing.id });
      if (existing.providerRefundId || existing.status === 'failed' || existing.status === 'canceled' || existing.status === 'succeeded') {
        return { refund: existing, payment: toPublicPayment(row), idempotentReplay: true };
      }
    }
    if (row.status !== 'succeeded') throw conflict('PAYMENT_NOT_REFUNDABLE', 'Only a verified succeeded payment can be refunded', { paymentId, status: row.status });
    if (!existing) {
      const reserved = get(db, `SELECT COALESCE(SUM(amountKop), 0) AS amount FROM payment_refund WHERE paymentId = ? AND status IN ('pending','succeeded')`, paymentId).amount;
      if (reserved + amountKop > row.amountKop) throw conflict('REFUND_AMOUNT_EXCEEDED', 'Refund exceeds the remaining verified payment amount', { paymentId, remainingKop: row.amountKop - reserved });
    }

    const refundId = existing?.id ?? randomId('refund');
    if (!existing) {
      run(db, `INSERT INTO payment_refund(id, paymentId, providerRefundId, status, amountKop, currency, reason, idempotencyKey, providerStatus, rawJson, createdAt, updatedAt, succeededAt, failedAt)
        VALUES (?, ?, NULL, 'pending', ?, 'RUB', ?, ?, NULL, NULL, ?, ?, NULL, NULL)`, [refundId, paymentId, amountKop, input.reason ?? null, input.idempotencyKey, at, at]);
    }
    try {
      const providerRefund = await provider.createRefund({
        providerPaymentId: row.providerPaymentId,
        amountKop,
        currency: row.currency,
        reason: input.reason ?? null,
        idempotencyKey: providerOperationKey(input.idempotencyKey)
      });
      if (providerRefund.providerPaymentId !== row.providerPaymentId || providerRefund.amountKop !== amountKop || providerRefund.currency !== row.currency) {
        throw conflict('REFUND_VERIFICATION_MISMATCH', 'Provider refund does not match the original payment and amount', { paymentId, refundId });
      }
      return billingTx(db, () => {
        const succeeded = providerRefund.status === 'succeeded';
        const status = succeeded ? 'succeeded' : providerRefund.status === 'canceled' ? 'canceled' : 'pending';
        run(db, 'UPDATE payment_refund SET providerRefundId = ?, status = ?, providerStatus = ?, rawJson = ?, updatedAt = ?, succeededAt = CASE WHEN ? THEN COALESCE(succeededAt, ?) ELSE succeededAt END WHERE id = ?', [
          providerRefund.providerRefundId, status, providerRefund.status, JSON.stringify(providerRefund.raw), at, succeeded ? 1 : 0, at, refundId
        ]);
        if (succeeded) {
          const nextAmount = row.refundedAmountKop + amountKop;
          const full = nextAmount >= row.amountKop;
          run(db, 'UPDATE payment_intent SET refundedAmountKop = ?, status = CASE WHEN ? THEN \'refunded\' ELSE status END, refundedAt = CASE WHEN ? THEN COALESCE(refundedAt, ?) ELSE refundedAt END, updatedAt = ? WHERE id = ?', [
            nextAmount, full ? 1 : 0, full ? 1 : 0, at, at, paymentId
          ]);
        }
        insertEvent(db, {
          paymentId,
          provider: row.provider,
          eventType: 'provider_refund_created',
          providerEvent: `refund.${providerRefund.status}`,
          providerObjectId: providerRefund.providerRefundId,
          status: providerRefund.status,
          trusted: true,
          occurrenceKey: `refund-created:${refundId}`,
          payload: providerRefund.raw,
          createdAt: at,
          processedAt: at
        });
        return { refund: get(db, 'SELECT * FROM payment_refund WHERE id = ?', refundId), payment: toPublicPayment(mustPayment(db, paymentId)), idempotentReplay: false };
      });
    } catch (error) {
      if (error?.code === 'REFUND_VERIFICATION_MISMATCH') throw error;
      const details = publicError(error);
      run(db, 'UPDATE payment_refund SET status = ?, providerStatus = ?, rawJson = ?, updatedAt = ?, failedAt = CASE WHEN ? THEN NULL ELSE ? END WHERE id = ?', [
        error?.retryable === true ? 'pending' : 'failed', error?.code ?? 'PROVIDER_ERROR', JSON.stringify(details), at, error?.retryable === true ? 1 : 0, at, refundId
      ]);
      return { refund: get(db, 'SELECT * FROM payment_refund WHERE id = ?', refundId), payment: toPublicPayment(mustPayment(db, paymentId)), providerError: details, idempotentReplay: false };
    }
  }

  async function reconcileRefund(db, refundId, { at = Date.now(), eventType = 'provider_refund_reconciled' } = {}) {
    const refund = get(db, 'SELECT * FROM payment_refund WHERE id = ?', refundId);
    if (!refund) throw notFound('Возврат не найден');
    if (!refund.providerRefundId) throw conflict('REFUND_NOT_CREATED', 'Provider refund has not been created', { refundId });
    const row = mustPayment(db, refund.paymentId);
    if (row.provider === 'offline') return { refund, payment: toPublicPayment(row), offlineSimulation: true };
    const verified = await provider.getRefund(refund.providerRefundId);
    if (verified.providerRefundId !== refund.providerRefundId || verified.providerPaymentId !== row.providerPaymentId || verified.amountKop !== refund.amountKop || verified.currency !== refund.currency) {
      throw conflict('REFUND_VERIFICATION_MISMATCH', 'Provider refund verification does not match the local refund and original payment', { refundId });
    }
    return billingTx(db, () => {
      const currentRefund = get(db, 'SELECT * FROM payment_refund WHERE id = ?', refundId);
      const succeeded = verified.status === 'succeeded';
      const status = succeeded ? 'succeeded' : verified.status === 'canceled' ? 'canceled' : currentRefund.status;
      run(db, 'UPDATE payment_refund SET status = ?, providerStatus = ?, rawJson = ?, updatedAt = ?, succeededAt = CASE WHEN ? THEN COALESCE(succeededAt, ?) ELSE succeededAt END WHERE id = ?', [
        status, verified.status, JSON.stringify(verified.raw), at, succeeded ? 1 : 0, at, refundId
      ]);
      if (succeeded) {
        const total = get(db, `SELECT COALESCE(SUM(amountKop), 0) AS amount FROM payment_refund WHERE paymentId = ? AND status = 'succeeded'`, row.id).amount;
        const full = total >= row.amountKop;
        run(db, 'UPDATE payment_intent SET refundedAmountKop = ?, status = CASE WHEN ? THEN \'refunded\' ELSE status END, refundedAt = CASE WHEN ? THEN COALESCE(refundedAt, ?) ELSE refundedAt END, updatedAt = ? WHERE id = ?', [
          total, full ? 1 : 0, full ? 1 : 0, at, at, row.id
        ]);
      }
      insertEvent(db, {
        paymentId: row.id,
        provider: row.provider,
        eventType,
        providerEvent: `refund.${verified.status}`,
        providerObjectId: verified.providerRefundId,
        status: verified.status,
        trusted: true,
        occurrenceKey: `${eventType}:${refundId}:${verified.status}`,
        payload: verified.raw,
        createdAt: at,
        processedAt: at
      });
      return { refund: get(db, 'SELECT * FROM payment_refund WHERE id = ?', refundId), payment: toPublicPayment(mustPayment(db, row.id)) };
    });
  }

  async function createRenewalCharge(db, input, { at = Date.now() } = {}) {
    exactFields(input, ['serverQuote', 'actorId', 'returnUrl', 'subscriptionId', 'periodKey', 'metadata']);
    requireString(input.subscriptionId, 'subscriptionId', 1, 120);
    requireString(input.periodKey, 'periodKey', 1, 80);
    const serverQuote = validateServerQuote(input.serverQuote);
    const binding = get(db, `SELECT * FROM payment_method_binding WHERE ownerType = ? AND ownerId = ? AND provider = ? AND status = 'active' ORDER BY createdAt DESC LIMIT 1`, serverQuote.ownerType, serverQuote.ownerId, provider.descriptor().provider);
    if (!binding) throw conflict('RECURRING_CONSENT_REQUIRED', 'No active saved payment method consent exists for this owner', { subscriptionId: input.subscriptionId });
    const natural = `renewal:${input.subscriptionId}:${input.periodKey}`;
    const digest = sha256(natural);
    const idempotencyKey = `renewal-${digest.slice(0, 56)}`;
    return createCheckoutSession(db, {
      serverQuote,
      actorId: input.actorId,
      returnUrl: input.returnUrl,
      idempotencyKey,
      recurringConsent: true,
      purpose: 'membership_renewal',
      subscriptionId: input.subscriptionId,
      invoiceId: null,
      activationKey: `renewal:${digest}`,
      metadata: { ...(input.metadata ?? {}), renewalPeriodKey: input.periodKey, paymentMethodBindingId: binding.id },
      paymentMethodId: binding.providerPaymentMethodId
    }, { at });
  }

  function revokePaymentMethod(db, input, { at = Date.now() } = {}) {
    exactFields(input, ['ownerType', 'ownerId', 'bindingId']);
    requireEnum(input.ownerType, 'ownerType', ['household', 'firm']);
    requireString(input.ownerId, 'ownerId', 1, 120);
    const binding = get(db, 'SELECT * FROM payment_method_binding WHERE id = ? AND ownerType = ? AND ownerId = ?', input.bindingId, input.ownerType, input.ownerId);
    if (!binding) throw notFound('Сохранённый способ оплаты не найден');
    if (binding.status !== 'revoked') {
      run(db, `UPDATE payment_method_binding SET status = 'revoked', revokedAt = ?, updatedAt = ? WHERE id = ?`, [at, at, binding.id]);
    }
    return get(db, 'SELECT * FROM payment_method_binding WHERE id = ?', binding.id);
  }

  function paymentHistory(db, { ownerType, ownerId, limit = 50 }) {
    requireEnum(ownerType, 'ownerType', ['household', 'firm']);
    requireString(ownerId, 'ownerId', 1, 120);
    const capped = Math.min(Math.max(Number(limit) || 50, 1), 100);
    return all(db, 'SELECT * FROM payment_intent WHERE ownerType = ? AND ownerId = ? ORDER BY createdAt DESC LIMIT ?', ownerType, ownerId, capped).map(toPublicPayment);
  }

  return {
    createCheckoutSession,
    reconcilePayment,
    simulateOfflinePayment,
    handleWebhook,
    refundPayment,
    reconcileRefund,
    createRenewalCharge,
    revokePaymentMethod,
    paymentHistory,
    getPayment(db, paymentId) {
      return toPublicPayment(mustPayment(db, paymentId));
    },
    applyVerifiedPayment
  };
}
