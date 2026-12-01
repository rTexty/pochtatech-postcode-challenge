import {
  PaymentProviderError,
  assertNoProductionMode,
  kopToAmount,
  normalizeProviderPayment,
  normalizeProviderRefund,
  requireCurrency
} from './provider.js';

const DEFAULT_API_BASE_URL = 'https://api.yookassa.ru/v3';
const DEFAULT_TIMEOUT_MS = 10000;

function trimDescription(value) {
  const description = String(value ?? 'Почта Премиум').replace(/\s+/g, ' ').trim();
  return (description || 'Почта Премиум').slice(0, 128);
}

function requireCredential(value, name) {
  if (typeof value !== 'string' || value.trim() === '') {
    throw new PaymentProviderError('YOOKASSA_CREDENTIALS_MISSING', `YooKassa ${name} is not configured`, { details: { field: name } });
  }
  return value.trim();
}


function validateProviderIdempotencyKey(value) {
  if (typeof value !== 'string' || value.length < 1 || value.length > 64) {
    throw new PaymentProviderError('IDEMPOTENCY_KEY_INVALID', 'YooKassa Idempotence-Key must be 1–64 characters');
  }
  return value;
}

function validateReturnUrl(returnUrl) {
  let url;
  try { url = new URL(returnUrl); } catch {
    throw new PaymentProviderError('RETURN_URL_INVALID', 'YooKassa return_url must be an absolute URL');
  }
  const loopback = ['localhost', '127.0.0.1', '::1'].includes(url.hostname);
  if (url.protocol !== 'https:' && !(url.protocol === 'http:' && loopback)) {
    throw new PaymentProviderError('RETURN_URL_INVALID', 'YooKassa return_url must use HTTPS except on a local loopback demo host');
  }
  return url.toString();
}

export class YooKassaSandboxProvider {
  constructor({ shopId, secretKey, apiBaseUrl = DEFAULT_API_BASE_URL, fetchImpl = globalThis.fetch, timeoutMs = DEFAULT_TIMEOUT_MS, mode = 'sandbox' }) {
    assertNoProductionMode(mode);
    if (mode !== 'sandbox') throw new PaymentProviderError('PAYMENT_MODE_INVALID', 'YooKassa requires PAYMENT_MODE=sandbox for this integration');
    this.shopId = requireCredential(shopId, 'shop id');
    this.secretKey = requireCredential(secretKey, 'secret key');
    this.apiBaseUrl = apiBaseUrl.replace(/\/$/, '');
    this.fetchImpl = fetchImpl;
    this.timeoutMs = timeoutMs;
    if (typeof this.fetchImpl !== 'function') throw new PaymentProviderError('FETCH_UNAVAILABLE', 'Node fetch is unavailable');
  }

  descriptor() {
    return {
      provider: 'yookassa',
      mode: 'sandbox',
      label: 'YooKassa official test merchant sandbox',
      selected: true,
      available: true,
      production: false,
      hostedConfirmation: true,
      recurringSupported: true,
      unavailableReason: null
    };
  }

  authorizationHeader() {
    return `Basic ${Buffer.from(`${this.shopId}:${this.secretKey}`, 'utf8').toString('base64')}`;
  }

  async request(method, path, { idempotencyKey, body } = {}) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), this.timeoutMs);
    let response;
    try {
      response = await this.fetchImpl(`${this.apiBaseUrl}${path}`, {
        method,
        headers: {
          authorization: this.authorizationHeader(),
          accept: 'application/json',
          ...(body === undefined ? {} : { 'content-type': 'application/json' }),
          ...(idempotencyKey ? { 'idempotence-key': idempotencyKey } : {})
        },
        body: body === undefined ? undefined : JSON.stringify(body),
        signal: controller.signal
      });
    } catch (error) {
      throw new PaymentProviderError('YOOKASSA_NETWORK_ERROR', 'YooKassa API request failed before a response was received', { retryable: true, details: { method, path, timeoutMs: this.timeoutMs, aborted: error?.name === 'AbortError' } });
    } finally {
      clearTimeout(timer);
    }

    let payload = null;
    const text = await response.text();
    if (text) {
      try { payload = JSON.parse(text); } catch {
        throw new PaymentProviderError('YOOKASSA_RESPONSE_INVALID', 'YooKassa returned non-JSON content', { status: response.status, retryable: response.status >= 500 });
      }
    }
    if (!response.ok) {
      const code = typeof payload?.code === 'string' ? payload.code : 'YOOKASSA_API_ERROR';
      const description = typeof payload?.description === 'string' ? payload.description : `YooKassa API returned HTTP ${response.status}`;
      throw new PaymentProviderError(code, description, { status: response.status, retryable: response.status === 429 || response.status >= 500, details: { method, path, parameter: payload?.parameter } });
    }
    return payload;
  }

  async createPayment({ amountKop, currency, description, returnUrl, idempotencyKey, metadata = {}, savePaymentMethod = false, paymentMethodId = null }) {
    requireCurrency(currency);
    validateProviderIdempotencyKey(idempotencyKey);
    const payload = {
      amount: { value: kopToAmount(amountKop), currency },
      capture: true,
      description: trimDescription(description),
      metadata: { ...metadata }
    };
    if (paymentMethodId) {
      payload.payment_method_id = paymentMethodId;
    } else {
      payload.confirmation = { type: 'redirect', return_url: validateReturnUrl(returnUrl) };
      if (savePaymentMethod) payload.save_payment_method = true;
    }
    const payment = await this.request('POST', '/payments', { idempotencyKey, body: payload });
    return normalizeProviderPayment(payment, 'yookassa');
  }

  async getPayment(providerPaymentId) {
    if (typeof providerPaymentId !== 'string' || providerPaymentId.length < 8) {
      throw new PaymentProviderError('PROVIDER_PAYMENT_ID_INVALID', 'Provider payment identifier is invalid');
    }
    const payment = await this.request('GET', `/payments/${encodeURIComponent(providerPaymentId)}`);
    return normalizeProviderPayment(payment, 'yookassa');
  }

  async createRefund({ providerPaymentId, amountKop, currency, reason = null, idempotencyKey }) {
    requireCurrency(currency);
    validateProviderIdempotencyKey(idempotencyKey);
    const body = {
      payment_id: providerPaymentId,
      amount: { value: kopToAmount(amountKop), currency }
    };
    if (reason) body.description = trimDescription(reason);
    const refund = await this.request('POST', '/refunds', { idempotencyKey, body });
    return normalizeProviderRefund(refund, 'yookassa');
  }

  async getRefund(providerRefundId) {
    if (typeof providerRefundId !== 'string' || providerRefundId.length < 8) {
      throw new PaymentProviderError('PROVIDER_REFUND_ID_INVALID', 'Provider refund identifier is invalid');
    }
    const refund = await this.request('GET', `/refunds/${encodeURIComponent(providerRefundId)}`);
    return normalizeProviderRefund(refund, 'yookassa');
  }
}

export function yookassaConfigFromEnv(env = process.env) {
  const missing = [];
  for (const key of ['YOOKASSA_SHOP_ID', 'YOOKASSA_SECRET_KEY', 'APP_BASE_URL']) {
    if (!env[key]) missing.push(key);
  }
  if (env.PAYMENT_MODE !== 'sandbox') missing.push('PAYMENT_MODE=sandbox');
  return {
    configured: missing.length === 0,
    missing,
    shopId: env.YOOKASSA_SHOP_ID,
    secretKey: env.YOOKASSA_SECRET_KEY,
    appBaseUrl: env.APP_BASE_URL,
    mode: env.PAYMENT_MODE
  };
}
