/**
 * Creates or updates tenants in the database from a JSON file (see tenants.example.json).
 * This command is the only code that reads such a file; the service loads tenants from the database.
 *
 *   npm run tenant:import -- tenants.json                  # development / from a workstation
 *   node dist/cli/import-tenants.js - < tenants.json       # inside the container ("-" = stdin)
 *
 * Uses the same database settings as the service (.env / environment). Running instances pick up
 * the change when they are restarted.
 */
import { readFileSync } from 'node:fs';

import { loadEnv } from '../config/env.js';
import { createLogger } from '../lib/logger.js';
import { createStorage } from '../persistence/index.js';
import { importTenants } from '../tenancy/import-tenants.js';
import { parseTenantConfigs } from '../tenancy/tenant.js';

async function main() {
  const source = process.argv[2];
  if (!source) throw new Error('Usage: npm run tenant:import -- <file.json | ->');

  let json: unknown;
  try {
    json = JSON.parse(readFileSync(source === '-' ? 0 : source, 'utf8').replace(/^\uFEFF/, ''));
  } catch (e) {
    throw new Error(`Cannot read tenants from ${source}: ${(e as Error).message}`);
  }
  const incoming = parseTenantConfigs(json, source);

  const env = loadEnv();
  const storage = createStorage(env, createLogger({ ...env, LOG_LEVEL: 'warn' }));
  try {
    await storage.connect();
    const all = await importTenants(storage, incoming);
    console.log(`Imported into ${env.DB_DRIVER}: ${incoming.map((t) => t.id).join(', ')}`);
    console.log(`Tenants in database: ${all.map((t) => (t.enabled ? t.id : `${t.id} (disabled)`)).join(', ')}`);
    console.log('Restart running instances to apply the change.');
  } finally {
    await storage.disconnect();
  }
}

main().catch((err: unknown) => {
  console.error(err instanceof Error ? err.message : err);
  process.exit(1);
});
