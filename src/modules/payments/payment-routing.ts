import { z } from 'zod';

import { sha256 } from '../../lib/crypto.js';
import { isCountryCode } from '../../lib/phone.js';
import { PAYMENT_PROVIDERS, PLAN_IDS, type PaymentProvider, type PlanId } from '../../persistence/types.js';

/**
 * Which provider takes a payment. Stored per tenant in app_settings under PAYMENT_ROUTING_KEY and read for every
 * checkout, so a change applies to the next payment without a deployment or an app update.
 */
export const PAYMENT_ROUTING_KEY = 'payments.routing';

const provider = z.enum(PAYMENT_PROVIDERS, { error: `provider must be one of: ${PAYMENT_PROVIDERS.join(', ')}` });
const countries = z
  .array(
    z.string().trim().toUpperCase().refine(isCountryCode, { error: 'Use ISO 3166-1 alpha-2 codes, e.g. "US" or "GB"' }),
  )
  .min(1)
  .max(250);

/** Every condition that is present must hold. A rule without conditions always matches. */
const conditions = z.strictObject({
  countries: countries.optional(),
  excludeCountries: countries.optional(),
  planIds: z.array(z.enum(PLAN_IDS)).min(1).optional(),
  /** Share of users, 0-100. A user always gets the same answer for the same rule id. */
  rolloutPercent: z.number().min(0).max(100).optional(),
});

const rule = z.strictObject({
  id: z.string().regex(/^[a-z0-9][a-z0-9_-]{0,49}$/, 'id must be lower-case letters, digits, "-" or "_"'),
  provider,
  enabled: z.boolean().default(true),
  when: conditions.default({}),
});

export const paymentRoutingSchema = z
  .strictObject({
    /** First match wins. */
    rules: z.array(rule).max(100).default([]),
    /** Tried in this order when no rule gives a usable provider. */
    defaultProviders: z.array(provider).max(PAYMENT_PROVIDERS.length),
    /** Switched off for new payments. Existing subscriptions keep working. */
    disabledProviders: z.array(provider).default([]),
  })
  .refine((r) => new Set(r.rules.map((x) => x.id)).size === r.rules.length, { error: 'Rule ids must be unique', path: ['rules'] });

export type PaymentRouting = z.output<typeof paymentRoutingSchema>;

export interface RouteQuery {
  country: string;
  planId: PlanId;
  /** Decides rolloutPercent. */
  userId: string;
}

export interface Route {
  provider: PaymentProvider;
  /** Id of the rule that decided, or null for a default provider. */
  ruleId: string | null;
}

/** Stable number in [0, 100) for a user and rule. */
export const rolloutBucket = (ruleId: string, userId: string): number =>
  (parseInt(sha256(`${ruleId}:${userId}`).slice(0, 8), 16) % 10_000) / 100;

/** [usable] says whether the server and the client can both use a provider; others are skipped. */
export function routePayment(routing: PaymentRouting, query: RouteQuery, usable: (p: PaymentProvider) => boolean): Route | null {
  const available = (p: PaymentProvider) => !routing.disabledProviders.includes(p) && usable(p);

  for (const { id, enabled, provider: candidate, when } of routing.rules) {
    const matches =
      enabled &&
      (!when.countries || when.countries.includes(query.country as never)) &&
      (!when.excludeCountries || !when.excludeCountries.includes(query.country as never)) &&
      (!when.planIds || when.planIds.includes(query.planId)) &&
      (when.rolloutPercent === undefined || rolloutBucket(id, query.userId) < when.rolloutPercent);
    if (matches && available(candidate)) return { provider: candidate, ruleId: id };
  }
  const fallback = routing.defaultProviders.find(available);
  return fallback ? { provider: fallback, ruleId: null } : null;
}
