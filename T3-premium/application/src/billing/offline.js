import crypto from 'node:crypto';
import { kopToAmount, normalizeProviderPayment, normalizeProviderRefund, requireCurrency } from './provider.js';

export class OfflineSimulationProvider {
  constructor({ baseUrl = 'http://localhost/offline-checkout', idFactory = () => crypto.randomUUID() } = {}) {
    this.baseUrl = baseUrl.replace(/\/$/, '');
    this.idFactory = idFactory;
  }

  descriptor() {
    return {
      provider: 'offline',
      mode: 'offline',
      label: 'Explicit local offline payment simulation',
      selected: true,
      available: true,
      production: false,
      hostedConfirmation: false,
      recurringSupported: true,
      unavailableReason: null
    };
  }

  async createPayment({ amountKop, currency, description, returnUrl, metadata = {}, savePaymentMethod = false, paymentMethodId = null }) {
    requireCurrency(currency);
    const suffix = this.idFactory();
    const providerPaymentId = `offline-pay-${suffix}`;
    const payment = {
      id: providerPaymentId,
      status: 'pending',
      paid: false,
      amount: { value: kopToAmount(amountKop), currency },
      confirmation: paymentMethodId ? null : { type: 'redirect', confirmation_url: `${this.baseUrl}/${encodeURIComponent(providerPaymentId)}?return=${encodeURIComponent(returnUrl)}` },
      created_at: new Date().toISOString(),
      description,
      metadata: { ...metadata, offline_simulation: 'true' },
      refundable: false,
      test: true,
      payment_method: paymentMethodId || savePaymentMethod
        ? { id: paymentMethodId ?? `offline-method-${suffix}`, type: 'offline_simulation', saved: true, title: 'Offline simulation payment method' }
        : null
    };
    return normalizeProviderPayment(payment, 'offline');
  }

  async getPayment() {
    const error = new Error('Offline simulation state is local database state; there is no independent provider API to query');
    error.code = 'OFFLINE_PROVIDER_QUERY_UNSUPPORTED';
    throw error;
  }

  async createRefund({ providerPaymentId, amountKop, currency, reason = null }) {
    requireCurrency(currency);
    const refund = {
      id: `offline-refund-${this.idFactory()}`,
      payment_id: providerPaymentId,
      status: 'succeeded',
      amount: { value: kopToAmount(amountKop), currency },
      created_at: new Date().toISOString(),
      description: reason
    };
    return normalizeProviderRefund(refund, 'offline');
  }

  async getRefund() {
    const error = new Error('Offline refund state is local database state; there is no independent provider API to query');
    error.code = 'OFFLINE_PROVIDER_QUERY_UNSUPPORTED';
    throw error;
  }
}
