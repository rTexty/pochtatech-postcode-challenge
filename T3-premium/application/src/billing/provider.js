export class PaymentProviderError extends Error {
  constructor(code, message, { status = null, retryable = false, details = {} } = {}) {
    super(message);
    this.name = 'PaymentProviderError';
    this.code = code;
    this.status = status;
    this.retryable = retryable;
    this.details = details;
  }
}

export function kopToAmount(amountKop) {
  if (!Number.isSafeInteger(amountKop) || amountKop <= 0) {
    throw new PaymentProviderError('INVALID_AMOUNT', 'Amount must be a positive integer number of kopecks', { details: { amountKop } });
  }
  return `${Math.floor(amountKop / 100)}.${String(amountKop % 100).padStart(2, '0')}`;
}

export function amountToKop(value) {
  if (typeof value !== 'string' || !/^\d+\.\d{2}$/.test(value)) {
    throw new PaymentProviderError('PROVIDER_AMOUNT_INVALID', 'Provider returned an invalid monetary amount', { details: { shape: typeof value } });
  }
  const [rub, kop] = value.split('.').map(Number);
  const amountKop = rub * 100 + kop;
  if (!Number.isSafeInteger(amountKop)) throw new PaymentProviderError('PROVIDER_AMOUNT_INVALID', 'Provider amount is outside the safe integer range');
  return amountKop;
}

export function requireCurrency(currency) {
  if (currency !== 'RUB') throw new PaymentProviderError('UNSUPPORTED_CURRENCY', 'Only RUB is supported for this integration', { details: { currency } });
  return currency;
}

export function sanitizeProviderPayment(payment) {
  if (!payment || typeof payment !== 'object') return null;
  const method = payment.payment_method && typeof payment.payment_method === 'object'
    ? {
        id: payment.payment_method.id ?? null,
        type: payment.payment_method.type ?? null,
        saved: payment.payment_method.saved === true,
        title: payment.payment_method.title ?? null
      }
    : null;
  return {
    id: payment.id ?? null,
    status: payment.status ?? null,
    paid: payment.paid === true,
    test: payment.test === true,
    amount: payment.amount ?? null,
    confirmation: payment.confirmation ? { type: payment.confirmation.type ?? null, confirmation_url: payment.confirmation.confirmation_url ?? null } : null,
    created_at: payment.created_at ?? null,
    description: payment.description ?? null,
    metadata: payment.metadata && typeof payment.metadata === 'object' ? { ...payment.metadata } : {},
    recipient: payment.recipient ? { account_id: payment.recipient.account_id ?? null, gateway_id: payment.recipient.gateway_id ?? null } : null,
    refundable: payment.refundable === true,
    payment_method: method,
    cancellation_details: payment.cancellation_details ?? null
  };
}

export function normalizeProviderPayment(payment, provider) {
  if (!payment || typeof payment !== 'object' || typeof payment.id !== 'string' || typeof payment.status !== 'string') {
    throw new PaymentProviderError('PROVIDER_RESPONSE_INVALID', 'Provider returned a malformed payment object');
  }
  const amountKop = amountToKop(payment.amount?.value);
  requireCurrency(payment.amount?.currency);
  return {
    provider,
    providerPaymentId: payment.id,
    status: payment.status,
    paid: payment.paid === true,
    amountKop,
    currency: payment.amount.currency,
    test: payment.test === true,
    confirmationUrl: payment.confirmation?.confirmation_url ?? null,
    paymentMethodId: payment.payment_method?.id ?? null,
    paymentMethodSaved: payment.payment_method?.saved === true,
    paymentMethodTitle: payment.payment_method?.title ?? null,
    refundable: payment.refundable === true,
    cancellationDetails: payment.cancellation_details ?? null,
    recipientAccountId: payment.recipient?.account_id ?? null,
    metadata: payment.metadata && typeof payment.metadata === 'object' ? { ...payment.metadata } : {},
    raw: sanitizeProviderPayment(payment)
  };
}

export function normalizeProviderRefund(refund, provider) {
  if (!refund || typeof refund !== 'object' || typeof refund.id !== 'string' || typeof refund.payment_id !== 'string' || typeof refund.status !== 'string') {
    throw new PaymentProviderError('PROVIDER_RESPONSE_INVALID', 'Provider returned a malformed refund object');
  }
  const amountKop = amountToKop(refund.amount?.value);
  requireCurrency(refund.amount?.currency);
  return {
    provider,
    providerRefundId: refund.id,
    providerPaymentId: refund.payment_id,
    status: refund.status,
    amountKop,
    currency: refund.amount.currency,
    createdAt: refund.created_at ?? null,
    raw: {
      id: refund.id,
      payment_id: refund.payment_id,
      status: refund.status,
      amount: refund.amount ?? null,
      created_at: refund.created_at ?? null,
      description: refund.description ?? null
    }
  };
}

export function assertNoProductionMode(mode) {
  if (mode !== 'sandbox' && mode !== 'offline') {
    throw new PaymentProviderError('PRODUCTION_PAYMENTS_DISABLED', 'Production/live-money payment processing is disabled in this MVP', { details: { mode } });
  }
}
