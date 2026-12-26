import type { Logger } from 'pino';
import Stripe from 'stripe';

import { PLAN_IDS, type PlanId } from '../../../persistence/types.js';
import {
  PurchaseVerificationError,
  WebhookSignatureError,
  type CheckoutRequest,
  type HostedCheckout,
  type PurchaseVerifier,
  type VerifiedPurchase,
  type VerifyRequest,
  type WebhookNotice,
} from './verifier.js';

export interface StripeConfig {
  secretKey: string;
  /** Without it the webhook endpoint is off (development only). */
  webhookSecret?: string | undefined;
  successUrl: string;
  cancelUrl: string;
  logger: Logger;
  /** Injectable for tests. */
  fetch?: typeof fetch;
}

const CHECKOUT_MINUTES = 60;
/** Access after a failed renewal, while Stripe retries the card. */
export const GRACE_DAYS = 3;
const SESSION_ID = /^cs_[A-Za-z0-9_]{10,200}$/;

const date = (seconds: number) => new Date(seconds * 1000);
const idOf = (ref: string | { id: string } | null | undefined) => (typeof ref === 'string' ? ref : ref?.id);

/**
 * Stripe Checkout. The purchase token is the Checkout Session id: it leads to the subscription (timed plans) or the
 * payment (lifetime), so renewals, cancellations and refunds are all read through it.
 */
export class StripeVerifier implements PurchaseVerifier {
  readonly provider = 'stripe' as const;
  readonly flow = 'hosted' as const;
  readonly displayName = 'Stripe';
  private readonly stripe: Stripe;

  constructor(private readonly config: StripeConfig) {
    this.stripe = new Stripe(config.secretKey, {
      maxNetworkRetries: 1,
      timeout: 8_000,
      ...(config.fetch ? { httpClient: Stripe.createFetchHttpClient(config.fetch) } : {}),
    });
  }

  async createCheckout({ tenantId, userId, email, appName, accountId, plan }: CheckoutRequest): Promise<HostedCheckout> {
    const metadata = { tenant_id: tenantId, user_id: userId, plan_id: plan.id };
    const timed = plan.durationMonths !== null;
    const session = await this.call(() =>
      this.stripe.checkout.sessions.create({
        mode: timed ? 'subscription' : 'payment',
        client_reference_id: accountId,
        customer_email: email,
        // Priced from the plan catalog, so the app and Stripe can't show different amounts.
        line_items: [
          {
            quantity: 1,
            price_data: {
              currency: 'usd',
              unit_amount: Math.round(plan.priceUsd * 100),
              product_data: { name: `${appName}: ${plan.title}` },
              ...(timed ? { recurring: { interval: 'month' as const, interval_count: plan.durationMonths! } } : {}),
            },
          },
        ],
        metadata,
        // Repeated on the object that later events are about.
        ...(timed ? { subscription_data: { metadata } } : { payment_intent_data: { metadata } }),
        success_url: this.config.successUrl,
        cancel_url: this.config.cancelUrl,
        expires_at: Math.floor(Date.now() / 1000) + CHECKOUT_MINUTES * 60,
      }),
    );
    if (!session.url) throw new PurchaseVerificationError('Stripe did not return a payment page', 'unavailable');
    return { purchaseToken: session.id, url: session.url, expiresAt: date(session.expires_at) };
  }

  async verify({ plan, purchaseToken, expectedAccountId }: VerifyRequest): Promise<VerifiedPurchase> {
    const session = await this.session(purchaseToken, ['subscription', 'payment_intent.latest_charge']);
    if (session.client_reference_id !== expectedAccountId) {
      throw new PurchaseVerificationError('Purchase belongs to a different account', 'account_mismatch');
    }
    if (session.metadata?.plan_id !== plan.id) throw new PurchaseVerificationError('Purchase is not for this plan', 'invalid');
    if (session.status === 'open') throw new PurchaseVerificationError('The payment has not been completed', 'incomplete');
    if (session.status !== 'complete') throw new PurchaseVerificationError('The payment page has expired', 'invalid');
    if (session.payment_status === 'unpaid') throw new PurchaseVerificationError('Payment is still pending', 'pending');

    const base = { orderId: session.id, purchasedAt: date(session.created) };
    if (plan.durationMonths === null) {
      const charge = (session.payment_intent as Stripe.PaymentIntent | null)?.latest_charge as Stripe.Charge | null | undefined;
      if (charge?.refunded) throw new PurchaseVerificationError('Payment was refunded', 'expired');
      return { ...base, expiresAt: null, autoRenewing: false };
    }
    return { ...base, ...this.period(session.subscription as Stripe.Subscription | null) };
  }

  private period(sub: Stripe.Subscription | null): Pick<VerifiedPurchase, 'expiresAt' | 'autoRenewing'> {
    const item = sub?.items.data[0];
    if (!sub || !item) throw new PurchaseVerificationError('Purchase has no subscription', 'invalid');
    // Set by the customer portal ("cancel at period end") in either form, depending on the billing mode.
    const autoRenewing = !sub.cancel_at_period_end && sub.cancel_at === null;
    switch (sub.status) {
      case 'active':
      case 'trialing':
        return { expiresAt: date(item.current_period_end), autoRenewing };
      case 'past_due':
        // Stripe has already moved on to the new period, which is not paid yet.
        return { expiresAt: date(item.current_period_start + GRACE_DAYS * 86_400), autoRenewing };
      case 'incomplete':
        throw new PurchaseVerificationError('Payment is still pending', 'pending');
      default:
        throw new PurchaseVerificationError('Subscription is not active', 'expired');
    }
  }

  async manageUrl(purchaseToken: string): Promise<string> {
    const customer = idOf((await this.session(purchaseToken)).customer);
    if (!customer) throw new PurchaseVerificationError('There is no subscription to manage', 'invalid');
    return (await this.call(() => this.stripe.billingPortal.sessions.create({ customer, return_url: this.config.cancelUrl }))).url;
  }

  async cancelRenewal(purchaseToken: string): Promise<void> {
    const id = idOf((await this.session(purchaseToken)).subscription);
    if (id) await this.call(() => this.stripe.subscriptions.update(id, { cancel_at_period_end: true }));
  }

  async parseWebhook(rawBody: Buffer, header: (name: string) => string | undefined): Promise<WebhookNotice | null> {
    if (!this.config.webhookSecret) throw new WebhookSignatureError('STRIPE_WEBHOOK_SECRET is not set');
    let event: Stripe.Event;
    try {
      event = this.stripe.webhooks.constructEvent(rawBody, header('stripe-signature') ?? '', this.config.webhookSecret);
    } catch (e) {
      throw new WebhookSignatureError(e instanceof Error ? e.message : 'Invalid signature');
    }
    switch (event.type) {
      case 'checkout.session.completed':
      case 'checkout.session.async_payment_succeeded': {
        const { id, metadata } = event.data.object;
        const owner = this.owner(metadata);
        const planId = metadata?.plan_id as PlanId | undefined;
        return owner && planId && PLAN_IDS.includes(planId) ? { type: 'purchase', ...owner, planId, purchaseToken: id } : null;
      }
      case 'customer.subscription.updated':
      case 'customer.subscription.deleted':
        return this.refresh(event.data.object.metadata);
      case 'charge.refunded': {
        const paymentId = idOf(event.data.object.payment_intent);
        if (!paymentId) return null;
        return this.refresh((await this.call(() => this.stripe.paymentIntents.retrieve(paymentId))).metadata);
      }
      default:
        return null;
    }
  }

  private refresh(metadata: Stripe.Metadata | null): WebhookNotice | null {
    const owner = this.owner(metadata);
    return owner ? { type: 'refresh', ...owner } : null;
  }

  /** Null for payments that were not started by createCheckout (the Stripe account may have other uses). */
  private owner(metadata: Stripe.Metadata | null): { tenantId: string; userId: string } | null {
    const { tenant_id: tenantId, user_id: userId } = metadata ?? {};
    return tenantId && userId ? { tenantId, userId } : null;
  }

  private async session(id: string, expand: string[] = []) {
    if (!SESSION_ID.test(id)) throw new PurchaseVerificationError('Not a Stripe checkout', 'invalid');
    return this.call(() => this.stripe.checkout.sessions.retrieve(id, { expand }));
  }

  private async call<T>(request: () => Promise<T>): Promise<T> {
    try {
      return await request();
    } catch (e) {
      if (e instanceof Stripe.errors.StripeError && e.code === 'resource_missing') {
        throw new PurchaseVerificationError('Purchase not recognised by Stripe', 'invalid');
      }
      // Wrong key, bad request, rate limit, network: nothing the user can fix. Never log the request itself.
      const { type, code, statusCode, message } = e as Partial<Stripe.errors.StripeError>;
      this.config.logger.error({ type, stripeCode: code, statusCode, message }, 'Stripe API error');
      throw new PurchaseVerificationError('Stripe is unavailable, try again', 'unavailable');
    }
  }
}
