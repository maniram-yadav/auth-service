import { createRequire } from 'node:module';

import { pino, type Logger } from 'pino';

import type { Env } from '../config/env.js';

/** Fields that must never reach logs. */
export const REDACT_PATHS = [
  'req.headers.authorization',
  'req.headers["x-api-key"]',
  'req.headers["x-admin-key"]',
  'req.headers["stripe-signature"]',
  'req.headers.cookie',
  '*.password',
  '*.confirmPassword',
  '*.newPassword',
  '*.currentPassword',
  '*.refreshToken',
  '*.accessToken',
  '*.code',
  '*.passwordHash',
];

/** pino-pretty is a dev dependency: absent in the production image, so only use it when installed. */
function prettyAvailable(): boolean {
  try {
    createRequire(import.meta.url).resolve('pino-pretty');
    return true;
  } catch {
    return false;
  }
}

export function createLogger(env: Pick<Env, 'LOG_LEVEL' | 'NODE_ENV'>): Logger {
  return pino({
    level: env.NODE_ENV === 'test' ? 'silent' : env.LOG_LEVEL,
    redact: { paths: REDACT_PATHS, censor: '[REDACTED]' },
    base: { service: 'auth-service' },
    ...(env.NODE_ENV === 'development' && prettyAvailable()
      ? { transport: { target: 'pino-pretty', options: { colorize: true, translateTime: 'SYS:standard' } } }
      : {}),
  });
}
