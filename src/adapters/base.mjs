/**
 * Provider-agnostic BillingAdapter interface for Pesut.
 *
 * All audit rules, global tax/net-earnings calculations, exception suppression,
 * and action drafting operate exclusively on these normalized domain models—
 * allowing Pesut to run live on Paddle today and plug in Stripe or Lemon Squeezy
 * adapters without changing a single line of agent logic.
 *
 * Normalized shapes:
 * - Customer: { id, email, name, status, createdAt }
 * - Subscription: {
 *     id, customerId, customerEmail, status, createdAt, updatedAt,
 *     nextBilledAt, pastDueSince, currencyCode, discountId, discountCode,
 *     items: [{ priceId, productId, planKey, quantity, unitAmountCents, billingCycle }]
 *   }
 * - Discount: { id, code, description, type, amount, status, expiresAt, recur, maximumRecurringIntervals }
 * - CompletedTransaction: {
 *     id, customerId, subscriptionId, status, billedAt, currencyCode,
 *     countryCode, subtotalCents, taxCents, feeCents, earningsCents,
 *     taxRates: [{ taxRate, totalCents, taxCents }]
 *   }
 */
export class BillingAdapter {
  constructor(name) {
    this.name = name;
  }

  async fetchSnapshot() {
    throw new Error(`${this.name}: fetchSnapshot() not implemented`);
  }

  async introspectPermissions() {
    throw new Error(`${this.name}: introspectPermissions() not implemented`);
  }

  async probeBlockedWrite() {
    throw new Error(`${this.name}: probeBlockedWrite() not implemented`);
  }
}
