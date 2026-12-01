import path from 'node:path';

export function parsePort(value, field = 'PORT') {
  const port = Number(value);
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    throw new Error(`${field} must be an integer TCP port between 1 and 65535`);
  }
  return port;
}

export function parseHost(value) {
  const host = String(value ?? '').trim();
  if (!host || /[\s/\\]/.test(host)) throw new Error('HOST must be a non-empty host name or IP address without slashes or whitespace');
  return host;
}

export function loadConfig(env = process.env, cwd = process.cwd()) {
  const port = parsePort(env.PORT ?? 7303);
  const host = parseHost(env.HOST ?? '127.0.0.1');
  const dbPath = path.resolve(cwd, env.PREMIUM_DB || env.T3_DB_PATH || path.join('data', 't3.sqlite'));
  const paymentProvider = (env.PAYMENT_PROVIDER || 'simulated').trim().toLowerCase();
  const paymentMode = (env.PAYMENT_MODE || (paymentProvider === 'simulated' ? 'offline_simulation' : 'sandbox')).trim().toLowerCase();
  if (['production', 'live', 'real'].includes(paymentMode)) throw new Error('Production payment processing is forbidden in this workspace');
  if (!['simulated', 'yookassa'].includes(paymentProvider)) throw new Error('PAYMENT_PROVIDER must be simulated or yookassa');
  if (paymentProvider === 'yookassa' && paymentMode !== 'sandbox') throw new Error('PAYMENT_MODE must be sandbox when PAYMENT_PROVIDER=yookassa');
  const yookassaMissingKeys = ['YOOKASSA_SHOP_ID', 'YOOKASSA_SECRET_KEY', 'APP_BASE_URL'].filter((key) => !env[key]);
  const missingPaymentKeys = paymentProvider === 'yookassa' ? yookassaMissingKeys : [];
  return {
    port,
    host,
    dbPath,
    accessLog: /^(1|true|yes)$/i.test(env.T3_ACCESS_LOG ?? ''),
    environment: env.NODE_ENV || 'demo',
    payment: {
      provider: paymentProvider,
      mode: paymentMode,
      appBaseUrl: env.APP_BASE_URL || null,
      yookassaConfigured: paymentProvider === 'yookassa' && missingPaymentKeys.length === 0,
      missingPaymentKeys,
      yookassaMissingKeys,
      productionEnabled: false
    }
  };
}

export function paymentProviderView(config) {
  const payment = config.payment;
  const yookassaMissing = payment.yookassaMissingKeys ?? [];
  return {
    selectedProvider: payment.provider,
    selectedMode: payment.mode,
    productionEnabled: false,
    silentFallback: false,
    providers: [
      {
        id: 'simulated',
        mode: 'offline_simulation',
        status: payment.provider === 'simulated' ? 'selected' : 'available_explicit_offline_demo',
        externalVerification: 'not_applicable',
        warning: 'Simulation is visible and must never be represented as provider-verified payment.'
      },
      {
        id: 'yookassa',
        mode: 'sandbox',
        status: payment.provider === 'yookassa' ? (payment.yookassaConfigured ? 'configured_test_sandbox' : 'configuration_error') : 'not_selected',
        missingConfigurationKeys: yookassaMissing,
        hostedCheckoutRequired: true,
        serverSideVerificationRequired: true,
        productionEnabled: false
      }
    ]
  };
}
