import express, { Router, type Request } from 'express';
import type { Logger } from 'pino';
import { z } from 'zod';

import { AppError } from '../../lib/errors.js';
import { isCountryCode } from '../../lib/phone.js';
import { requireAuth, validateBody, type RateLimiters } from '../../middleware/security.js';
import { PLAN_IDS, type PlanId } from '../../persistence/types.js';
import type { TenantContext } from '../../tenancy/tenant-registry.js';
import type { TokenService } from '../auth/token.service.js';
import { PAYMENT_FLOWS, WebhookSignatureError, type PaymentFlow } from '../subscriptions/verifiers/verifier.js';
import { paymentRoutingSchema, type PaymentRouting } from './payment-routing.js';
import type { PaymentService } from './payment.service.js';

const tenantOf = (req: Request): TenantContext => req.tenant!;

const checkoutSchema = z.strictObject({
  planId: z.enum(PLAN_IDS, { error: `planId must be one of: ${PLAN_IDS.join(', ')}` }),
  /** Payment flows this client can run; providers that need another one are skipped. */
  flows: z.array(z.string().max(30)).min(1).max(20).transform((names) => knownFlows(names)),
});

/** Unknown names are ignored, so newer clients work with older servers. */
const knownFlows = (names: readonly string[]): PaymentFlow[] => PAYMENT_FLOWS.filter((f) => names.includes(f));

/** Mounted next to the subscription router, under /api/v1/subscriptions. */
export function createPaymentRouter(payments: PaymentService, tokens: TokenService, limits: RateLimiters): Router {
  const router = Router();
  const authenticated = requireAuth(tokens);

  router.get('/payment-options', authenticated, async (req, res) => {
    res.json(await payments.options(tenantOf(req), req.auth!.userId, knownFlows(String(req.query.flows ?? '').split(','))));
  });

  router.post('/checkout', limits.checkout, authenticated, validateBody(checkoutSchema), async (req, res) => {
    const { planId, flows } = req.body as { planId: PlanId; flows: PaymentFlow[] };
    res.status(201).json(await payments.checkout(tenantOf(req), req.auth!.userId, planId, flows));
  });

  router.post('/manage', limits.checkout, authenticated, async (req, res) => {
    res.json(await payments.manage(tenantOf(req), req.auth!.userId));
  });

  return router;
}

/** Mounted inside the admin router, which has already checked X-Admin-Key. */
export function createPaymentAdminRouter(payments: PaymentService): Router {
  const router = Router();

  router.get('/', async (req, res) => {
    res.json(await payments.describeRouting(tenantOf(req)));
  });

  router.put('/', validateBody(paymentRoutingSchema), async (req, res) => {
    res.json(await payments.setRouting(tenantOf(req), req.body as PaymentRouting));
  });

  router.get('/preview', async (req, res) => {
    const country = String(req.query.country ?? '').toUpperCase();
    if (!isCountryCode(country)) {
      throw AppError.badRequest('Validation failed', [{ field: 'country', message: 'country must be an ISO code, e.g. "US"' }]);
    }
    res.json(await payments.preview(tenantOf(req), country, String(req.query.userId ?? '')));
  });

  return router;
}

/** Called by the providers themselves: no API key, the signature over the raw body proves the sender. */
export function createWebhookRouter(payments: PaymentService, logger: Logger): Router {
  const router = Router();
  router.post('/:provider', express.raw({ type: () => true, limit: '512kb' }), async (req, res) => {
    try {
      const body = Buffer.isBuffer(req.body) ? req.body : Buffer.alloc(0);
      await payments.webhook(String(req.params.provider), body, (name) => req.get(name));
    } catch (e) {
      if (!(e instanceof WebhookSignatureError)) throw e;
      logger.warn({ provider: req.params.provider, reason: e.message }, 'webhook rejected');
      throw AppError.badRequest('Invalid webhook signature');
    }
    res.json({ received: true });
  });
  return router;
}

const escapeHtml = (s: string) => s.replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);

/**
 * Page the browser lands on after a hosted payment. Providers want an http(s) address, so this one forwards to the
 * app. It proves nothing: the app asks the server whether the payment succeeded.
 */
export function createPaymentReturnRouter(appUrl: string): Router {
  const router = Router();
  router.get('/return', (req, res) => {
    const success = req.query.status === 'success';
    const target = escapeHtml(`${appUrl}?status=${success ? 'success' : 'closed'}`);
    const text = success ? 'Thank you. Return to the app to finish.' : 'You can return to the app.';
    res.set('Cache-Control', 'no-store').type('html').send(`<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<meta http-equiv="refresh" content="0;url=${target}"><title>Return to the app</title>
<style>body{font:18px system-ui;margin:20vh auto 0;max-width:22rem;padding:0 1rem;text-align:center}
a{display:block;margin-top:2rem;padding:1rem;border-radius:.75rem;background:#1f5fa8;color:#fff;text-decoration:none}</style></head>
<body><p>${text}</p><a href="${target}">Open the app</a></body></html>`);
  });
  return router;
}
