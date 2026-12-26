import type { Logger } from 'pino';

import { AppError } from '../../lib/errors.js';
import type { PaymentProvider, PlanId, UserRecord } from '../../persistence/types.js';
import type { TenantContext, TenantRegistry } from '../../tenancy/tenant-registry.js';
import type { Plan } from '../subscriptions/plans.js';
import { toAppError, type SubscriptionService } from '../subscriptions/subscription.service.js';
import { PurchaseVerificationError, type PaymentFlow, type PurchaseVerifier, type WebhookNotice } from '../subscriptions/verifiers/verifier.js';
import { PAYMENT_ROUTING_KEY, paymentRoutingSchema, routePayment, type PaymentRouting, type Route } from './payment-routing.js';

export interface PaymentServiceDeps {
  verifiers: PurchaseVerifier[];
  subscriptions: SubscriptionService;
  tenants: TenantRegistry;
  plans: Plan[];
  /** Order used until an admin stores a routing for the tenant. */
  defaultProviders: PaymentProvider[];
  appName: string;
  logger: Logger;
}

export interface Checkout {
  provider: PaymentProvider;
  flow: PaymentFlow;
  planId: PlanId;
  /** Hosted flow: open [url], then redeem [purchaseToken] with POST /subscriptions/purchase. */
  url: string | null;
  purchaseToken: string | null;
  expiresAt: string | null;
  /** Play Billing flow: pass as obfuscatedAccountId. */
  accountToken: string;
}

/** Chooses the provider for a payment, starts it, and handles what providers report afterwards. */
export class PaymentService {
  private readonly verifiers: Map<PaymentProvider, PurchaseVerifier>;

  constructor(private readonly deps: PaymentServiceDeps) {
    this.verifiers = new Map(deps.verifiers.map((v) => [v.provider, v]));
  }

  // ---------------------------------------------------------------- routing

  async getRouting(tenant: TenantContext): Promise<{ routing: PaymentRouting; source: 'stored' | 'default' }> {
    const stored = await tenant.store.settings.get<unknown>(PAYMENT_ROUTING_KEY);
    if (stored !== null) {
      const parsed = paymentRoutingSchema.safeParse(stored);
      if (parsed.success) return { routing: parsed.data, source: 'stored' };
      this.deps.logger.error({ tenant: tenant.id, issues: parsed.error.issues }, 'stored payment routing is invalid; using the default');
    }
    return { routing: { rules: [], defaultProviders: this.deps.defaultProviders, disabledProviders: [] }, source: 'default' };
  }

  async setRouting(tenant: TenantContext, routing: PaymentRouting) {
    await tenant.store.settings.set(PAYMENT_ROUTING_KEY, routing);
    this.deps.logger.info({ tenant: tenant.id, routing }, 'payment routing updated');
    return this.describeRouting(tenant);
  }

  async describeRouting(tenant: TenantContext) {
    const { routing, source } = await this.getRouting(tenant);
    const unusable = [
      ...routing.rules.filter((r) => r.enabled).map((r) => ({ where: `Rule "${r.id}"`, provider: r.provider })),
      ...routing.defaultProviders.map((p) => ({ where: 'defaultProviders', provider: p })),
    ].filter(({ provider }) => !this.verifiers.has(provider) || routing.disabledProviders.includes(provider));
    return {
      routing,
      source,
      providers: [...this.verifiers.values()].map((v) => ({
        id: v.provider,
        displayName: v.displayName,
        flow: v.flow,
        enabled: !routing.disabledProviders.includes(v.provider),
      })),
      warnings: unusable.map(({ where, provider }) =>
        `${where}: ${provider} is ${this.verifiers.has(provider) ? 'disabled' : 'not configured on this server'}, so it is skipped`,
      ),
    };
  }

  /** What a user from [country] would get; [userId] only matters for rules with rolloutPercent. */
  async preview(tenant: TenantContext, country: string, userId: string) {
    const { routing } = await this.getRouting(tenant);
    return {
      country,
      plans: this.deps.plans.map(({ id }) => {
        const route = routePayment(routing, { country, planId: id, userId }, (p) => this.verifiers.has(p));
        return { planId: id, provider: route?.provider ?? null, ruleId: route?.ruleId ?? null };
      }),
    };
  }

  private route(routing: PaymentRouting, user: UserRecord, planId: PlanId, flows: readonly PaymentFlow[]): Route | null {
    return routePayment(routing, { country: user.country, planId, userId: user.id }, (p) => {
      const verifier = this.verifiers.get(p);
      return !!verifier && flows.includes(verifier.flow);
    });
  }

  // ---------------------------------------------------------------- paying

  /** The provider each plan would be paid with, for display before the user pays. */
  async options(tenant: TenantContext, userId: string, flows: readonly PaymentFlow[]) {
    const user = await this.user(tenant, userId);
    const { routing } = await this.getRouting(tenant);
    return {
      country: user.country,
      options: this.deps.plans.flatMap(({ id }) => {
        const route = this.route(routing, user, id, flows);
        if (!route) return [];
        const { provider, flow, displayName } = this.verifiers.get(route.provider)!;
        return [{ planId: id, provider, flow, displayName }];
      }),
    };
  }

  /** Routes again, so a switch made after the plans were shown still applies. The client can't choose the provider. */
  async checkout(tenant: TenantContext, userId: string, planId: PlanId, flows: readonly PaymentFlow[]): Promise<Checkout> {
    const plan = this.deps.plans.find((p) => p.id === planId)!;
    const user = await this.user(tenant, userId);

    // Two running subscriptions would both be charged.
    const { subscription } = await this.deps.subscriptions.status(tenant, userId);
    if (subscription.status === 'active' && (subscription.lifetime || plan.durationMonths !== null)) {
      throw new AppError(409, 'ALREADY_SUBSCRIBED', 'You already have an active plan');
    }

    const { routing } = await this.getRouting(tenant);
    const route = this.route(routing, user, planId, flows);
    if (!route) {
      this.deps.logger.error({ tenant: tenant.id, country: user.country, planId, flows }, 'no payment provider available');
      throw new AppError(503, 'PAYMENT_PROVIDER_UNAVAILABLE', 'No payment method is available for your country right now');
    }

    const verifier = this.verifiers.get(route.provider)!;
    const accountToken = this.deps.subscriptions.accountToken(tenant, userId);
    const hosted = await this.providerCall(async () =>
      verifier.createCheckout?.({
        tenantId: tenant.id,
        userId,
        email: user.email,
        appName: tenant.config.mail.appName ?? this.deps.appName,
        accountId: accountToken,
        plan,
      }),
    );
    this.deps.logger.info({ tenant: tenant.id, userId, planId, country: user.country, ...route }, 'checkout started');
    return {
      provider: verifier.provider,
      flow: verifier.flow,
      planId,
      url: hosted?.url ?? null,
      purchaseToken: hosted?.purchaseToken ?? null,
      expiresAt: hosted?.expiresAt.toISOString() ?? null,
      accountToken,
    };
  }

  /** Page of the provider that sold the current plan, whatever new payments are routed to now. */
  async manage(tenant: TenantContext, userId: string): Promise<{ provider: PaymentProvider; url: string }> {
    const sub = await tenant.store.subscriptions.get(userId);
    const verifier = sub && this.verifiers.get(sub.provider);
    if (!sub || !verifier?.manageUrl) throw AppError.notFound('There is no subscription to manage here');
    return { provider: sub.provider, url: await this.providerCall(() => verifier.manageUrl!(sub.purchaseToken)) };
  }

  private async user(tenant: TenantContext, userId: string): Promise<UserRecord> {
    const user = await tenant.store.users.findById(userId);
    if (!user) throw AppError.unauthorized('Session is no longer valid', 'INVALID_TOKEN');
    return user;
  }

  private async providerCall<T>(call: () => Promise<T>): Promise<T> {
    try {
      return await call();
    } catch (e) {
      throw e instanceof PurchaseVerificationError ? toAppError(e) : e;
    }
  }

  // ---------------------------------------------------------------- webhooks

  /** Throws only when the provider should send the event again. */
  async webhook(providerId: string, rawBody: Buffer, header: (name: string) => string | undefined): Promise<void> {
    const verifier = this.verifiers.get(providerId as PaymentProvider);
    if (!verifier?.parseWebhook) throw AppError.notFound();
    const notice = await verifier.parseWebhook(rawBody, header);
    if (notice) await this.apply(verifier.provider, notice);
  }

  private async apply(provider: PaymentProvider, notice: WebhookNotice): Promise<void> {
    const { tenantId, userId } = notice;
    const config = this.deps.tenants.get(tenantId);
    const tenant = config && (await this.deps.tenants.context(config));
    if (!tenant || !(await tenant.store.users.findById(userId))) {
      this.deps.logger.warn({ provider, tenantId, userId }, 'webhook for an unknown tenant or user ignored');
      return;
    }
    if (notice.type === 'refresh') return this.deps.subscriptions.refreshFromProvider(tenant, userId, provider);
    try {
      await this.deps.subscriptions.purchase(tenant, userId, { planId: notice.planId, provider, purchaseToken: notice.purchaseToken });
    } catch (e) {
      // Sending it again would not help: a delayed payment has its own event, and the rest is final.
      if (!(e instanceof AppError) || e.status >= 500) throw e;
      this.deps.logger.warn({ provider, tenantId, userId, code: e.code }, 'webhook purchase not granted');
    }
  }
}
