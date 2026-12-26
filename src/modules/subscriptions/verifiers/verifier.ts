import type { PaymentProvider, PlanId } from '../../../persistence/types.js';
import type { Plan } from '../plans.js';

export interface VerifyRequest {
  plan: Plan;
  purchaseToken: string;
  /** Opaque per-user value the app passed to the store (obfuscatedAccountId); checked when present. */
  expectedAccountId: string;
}

/** What a store confirmed about a purchase. */
export interface VerifiedPurchase {
  orderId: string | null;
  purchasedAt: Date;
  /** null for lifetime. For sandbox timed plans the service computes the expiry. */
  expiresAt: Date | null;
  autoRenewing: boolean;
}

export class PurchaseVerificationError extends Error {
  constructor(
    message: string,
    /**
     * expired = the provider confirms that access has ended (cancelled, refunded, lapsed); it revokes a stored plan.
     * incomplete = the user has not finished the checkout; pending = paid, but the money has not arrived yet.
     */
    readonly reason: 'invalid' | 'pending' | 'incomplete' | 'expired' | 'account_mismatch' | 'unavailable',
  ) {
    super(message);
    this.name = 'PurchaseVerificationError';
  }
}

/**
 * How the client pays. Clients implement flows, not providers, so a new "hosted" provider needs no app update.
 * - hosted:       open a payment page in the browser
 * - play_billing: Google Play's purchase sheet
 * - sandbox:      no payment (development)
 */
export const PAYMENT_FLOWS = ['hosted', 'play_billing', 'sandbox'] as const;
export type PaymentFlow = (typeof PAYMENT_FLOWS)[number];

export interface CheckoutRequest {
  tenantId: string;
  userId: string;
  email: string;
  appName: string;
  accountId: string;
  plan: Plan;
}

export interface HostedCheckout {
  /** Redeemed later as the purchase token. */
  purchaseToken: string;
  url: string;
  expiresAt: Date;
}

/** What an authentic webhook asks for. It is only a trigger: the state is always read from the provider again. */
export type WebhookNotice =
  | { type: 'purchase'; tenantId: string; userId: string; planId: PlanId; purchaseToken: string }
  | { type: 'refresh'; tenantId: string; userId: string };

export class WebhookSignatureError extends Error {}

/**
 * One payment provider. To add one: implement this, add its id to PAYMENT_PROVIDERS and register it in
 * createVerifiers(). Hosted providers also implement createCheckout() and parseWebhook().
 */
export interface PurchaseVerifier {
  readonly provider: PaymentProvider;
  readonly flow: PaymentFlow;
  /** Shown to the user, e.g. "Google Play". */
  readonly displayName: string;
  /** @throws PurchaseVerificationError */
  verify(request: VerifyRequest): Promise<VerifiedPurchase>;
  /** Starts a payment (flow "hosted"). @throws PurchaseVerificationError */
  createCheckout?(request: CheckoutRequest): Promise<HostedCheckout>;
  /** Page where the user can cancel or change the card. @throws PurchaseVerificationError */
  manageUrl?(purchaseToken: string): Promise<string>;
  /** Stops future charges; access lasts until the end of the paid period. */
  cancelRenewal?(purchaseToken: string): Promise<void>;
  /** Null for events that don't concern this service. @throws WebhookSignatureError */
  parseWebhook?(rawBody: Buffer, header: (name: string) => string | undefined): Promise<WebhookNotice | null>;
}
