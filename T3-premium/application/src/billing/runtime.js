import { OfflineSimulationProvider } from './offline.js';
import { YooKassaSandboxProvider } from './yookassa.js';

export const PAYMENT_PROVIDERS = ['simulated', 'yookassa'];


function offlineCheckoutBaseUrl(payment, offlineBaseUrl) {
  const candidate = payment.appBaseUrl ? new URL('/offline-checkout', payment.appBaseUrl).toString() : offlineBaseUrl;
  if (!candidate) return '/offline-checkout';
  let url;
  try { url = new URL(candidate); } catch {
    throw new Error('Offline checkout base URL must be an absolute trusted HTTP(S) URL');
  }
  if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password) {
    throw new Error('Offline checkout base URL must be an absolute trusted HTTP(S) URL without credentials');
  }
  return url.toString().replace(/\/$/, '');
}

export function createBillingProvider(config, { fetchImpl = globalThis.fetch, offlineBaseUrl, env = process.env } = {}) {
  const payment = config?.payment;
  if (!payment) throw new Error('Payment runtime configuration is missing');
  if (payment.productionEnabled === true || ['production', 'live', 'real'].includes(payment.mode)) {
    throw new Error('Production payment processing is disabled');
  }
  if (payment.provider === 'simulated' || payment.provider === 'offline') {
    if (!['offline_simulation', 'offline'].includes(payment.mode)) throw new Error('PAYMENT_MODE must be offline_simulation for the explicit offline adapter');
    return new OfflineSimulationProvider({ baseUrl: offlineCheckoutBaseUrl(payment, offlineBaseUrl) });
  }
  if (payment.provider === 'yookassa') {
    if (payment.mode !== 'sandbox') throw new Error('PAYMENT_MODE must be sandbox when PAYMENT_PROVIDER=yookassa');
    if (!payment.yookassaConfigured) {
      const error = new Error('YooKassa sandbox is selected but required test credentials/configuration are missing');
      error.code = 'PAYMENT_CONFIGURATION';
      error.missingConfigurationKeys = payment.missingPaymentKeys ?? [];
      throw error;
    }
    return new YooKassaSandboxProvider({
      shopId: env.YOOKASSA_SHOP_ID,
      secretKey: env.YOOKASSA_SECRET_KEY,
      fetchImpl
    });
  }
  throw new Error(`Unsupported PAYMENT_PROVIDER ${payment.provider}`);
}

export function billingAvailability(config) {
  const payment = config?.payment ?? {};
  return {
    selectedProvider: payment.provider ?? null,
    selectedMode: payment.mode ?? null,
    productionEnabled: false,
    silentFallback: false,
    explicitOfflineSimulation: payment.provider === 'simulated',
    yookassaMissingConfigurationKeys: payment.yookassaMissingKeys ?? []
  };
}
