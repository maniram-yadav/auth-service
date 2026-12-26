import type { StorageProvider } from '../persistence/types.js';
import { parseTenantConfigs, type TenantConfig } from './tenant.js';

/**
 * Creates or replaces the given tenants in the database, matched by id. Tenants that are only in the
 * database are left alone. The combined set is validated first, so nothing is written when the import
 * would leave a configuration the service refuses to start with (e.g. a key shared by two tenants).
 */
export async function importTenants(storage: StorageProvider, incoming: readonly TenantConfig[]): Promise<TenantConfig[]> {
  const merged = new Map((await storage.tenantConfigs.list()).map((t) => [t.id, t]));
  incoming.forEach((t) => merged.set(t.id, t));
  const all = parseTenantConfigs({ tenants: [...merged.values()] }, 'the database after this import');
  await storage.tenantConfigs.upsert(incoming);
  return all;
}
