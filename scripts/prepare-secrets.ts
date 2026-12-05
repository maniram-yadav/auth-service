/**
 * Builds and validates the production secret bundle used by the AWS and GCP deployment guides.
 *
 *   npm run secrets:prepare -- --tenants tenants.prod.json \
 *       [--play-service-account secrets/play-service-account.json] [--out secrets/auth-service-prod.json]
 *
 * Reads from the environment (only the ones you set are included):
 *   DATABASE_URL or MONGODB_URI, GOOGLE_CLIENT_SECRET, GOOGLE_REFRESH_TOKEN, ADMIN_API_KEY_HASHES,
 *   JWT_ACCESS_SECRET, RESET_CODE_SECRET
 *
 * JWT_ACCESS_SECRET / RESET_CODE_SECRET: taken from the environment, else reused from an existing --out
 * file, else generated. Re-running therefore never rotates them by accident (rotating JWT_ACCESS_SECRET
 * signs everyone out; rotating RESET_CODE_SECRET invalidates pending reset codes).
 */
import { randomBytes } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import { parseArgs } from 'node:util';

import { loadTenantConfigs } from '../src/tenancy/tenant.js';

const { values } = parseArgs({
  options: {
    tenants: { type: 'string' },
    'play-service-account': { type: 'string' },
    out: { type: 'string', default: 'secrets/auth-service-prod.json' },
  },
});

function fail(message: string): never {
  console.error(`✗ ${message}`);
  process.exit(1);
}

if (!values.tenants) fail('--tenants <file> is required');
const out = values.out!;
const previous: Record<string, string> = existsSync(out) ? JSON.parse(readFileSync(out, 'utf8')) : {};
const env = process.env;
const secret = () => randomBytes(48).toString('base64');

// Tenants: validated with the service's own loader, stored minified.
const tenantsRaw = readFileSync(values.tenants, 'utf8');
const tenants = loadTenantConfigs({ TENANTS_JSON: tenantsRaw });
if (tenantsRaw.includes('replace-with-output-of-npm-run-tenant-key')) fail('tenants file still contains example placeholders');

const jwtSecret = env.JWT_ACCESS_SECRET ?? previous.JWT_ACCESS_SECRET ?? secret();
const resetSecret = env.RESET_CODE_SECRET ?? previous.RESET_CODE_SECRET ?? secret();
if (jwtSecret === resetSecret) fail('JWT_ACCESS_SECRET and RESET_CODE_SECRET must differ');
if (jwtSecret.length < 32 || resetSecret.length < 32) fail('secrets must be at least 32 characters');

const bundle: Record<string, string> = {
  JWT_ACCESS_SECRET: jwtSecret,
  RESET_CODE_SECRET: resetSecret,
  TENANTS_JSON: JSON.stringify(JSON.parse(tenantsRaw)),
};

const db = env.DATABASE_URL ?? previous.DATABASE_URL;
const mongo = env.MONGODB_URI ?? previous.MONGODB_URI;
if (!db && !mongo) fail('set DATABASE_URL (PostgreSQL) or MONGODB_URI (MongoDB)');
if (db) {
  if (!/^postgres(ql)?:\/\//.test(db)) fail('DATABASE_URL must start with postgres://');
  bundle.DATABASE_URL = db;
}
if (mongo) {
  if (!/^mongodb(\+srv)?:\/\//.test(mongo)) fail('MONGODB_URI must start with mongodb:// or mongodb+srv://');
  bundle.MONGODB_URI = mongo;
}

for (const key of ['GOOGLE_CLIENT_SECRET', 'GOOGLE_REFRESH_TOKEN', 'ADMIN_API_KEY_HASHES'] as const) {
  const value = env[key] ?? previous[key];
  if (value) bundle[key] = value;
}
if (bundle.ADMIN_API_KEY_HASHES?.split(',').some((h) => !/^[a-f0-9]{64}$/.test(h.trim()))) {
  fail('ADMIN_API_KEY_HASHES must be comma-separated SHA-256 hashes (npm run admin:key), not the admin key itself');
}

const playFile = values['play-service-account'];
if (playFile) {
  const sa = JSON.parse(readFileSync(playFile, 'utf8')) as { client_email?: string; private_key?: string };
  if (!sa.client_email || !sa.private_key) fail(`${playFile} is not a service-account key (client_email/private_key missing)`);
  bundle.GOOGLE_PLAY_SERVICE_ACCOUNT_JSON = JSON.stringify(sa);
} else if (previous.GOOGLE_PLAY_SERVICE_ACCOUNT_JSON) {
  bundle.GOOGLE_PLAY_SERVICE_ACCOUNT_JSON = previous.GOOGLE_PLAY_SERVICE_ACCOUNT_JSON;
}

mkdirSync(dirname(out), { recursive: true });
writeFileSync(out, JSON.stringify(bundle, null, 2), { mode: 0o600 });

console.log(`✓ wrote ${out} (keep it out of git; it contains secrets)`);
console.log(`  tenants: ${tenants.map((t) => t.id).join(', ')}`);
console.log(`  keys:    ${Object.keys(bundle).join(', ')}`);
const missing = ['GOOGLE_CLIENT_SECRET', 'GOOGLE_REFRESH_TOKEN'].filter((k) => !bundle[k]);
if (missing.length) console.log(`  ! missing ${missing.join(', ')}: required for MAIL_TRANSPORT=gmail in production`);
if (!bundle.GOOGLE_PLAY_SERVICE_ACCOUNT_JSON) console.log('  ! no --play-service-account: Google Play purchases cannot be verified');
