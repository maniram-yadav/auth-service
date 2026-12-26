import { sha256 } from '../lib/crypto.js';
import type { StorageProvider, TenantStore } from '../persistence/types.js';
import { parseTenantConfigs, type TenantConfig } from './tenant.js';

/** Everything a request needs to know about the tenant it belongs to. */
export interface TenantContext {
  id: string;
  config: TenantConfig;
  /** Repositories bound to this tenant's own collections / tables. */
  store: TenantStore;
}

/** In-memory index of the configured tenants, looked up by API key hash. */
export class TenantRegistry {
  private readonly byId = new Map<string, TenantConfig>();
  private readonly byKeyHash = new Map<string, TenantConfig>();

  /** Starts with [tenants] (tests); the service starts empty and calls load(). */
  constructor(
    private readonly storage: StorageProvider,
    tenants: readonly TenantConfig[] = [],
  ) {
    this.index(tenants);
  }

  /** Reads and validates every tenant from the database. Throws if there are none or any is invalid. */
  async load(): Promise<void> {
    const stored = await this.storage.tenantConfigs.list();
    if (stored.length === 0) {
      throw new Error('No tenants in the database. Add them with: npm run tenant:import -- <tenants.json>');
    }
    this.index(parseTenantConfigs({ tenants: stored }, 'the database'));
  }

  private index(tenants: readonly TenantConfig[]) {
    this.byId.clear();
    this.byKeyHash.clear();
    for (const tenant of tenants) {
      this.byId.set(tenant.id, tenant);
      tenant.apiKeyHashes.forEach((hash) => this.byKeyHash.set(hash, tenant));
    }
  }

  /** Resolves a tenant from a presented API key (only its SHA-256 is compared). */
  findByApiKey(apiKey: string): TenantConfig | undefined {
    return this.byKeyHash.get(sha256(apiKey));
  }

  get(id: string): TenantConfig | undefined {
    return this.byId.get(id);
  }

  list(): TenantConfig[] {
    return [...this.byId.values()];
  }

  /** Union of browser origins of all enabled tenants (used for the CORS pre-flight). */
  allowedOrigins(): string[] {
    return [...new Set(this.list().filter((t) => t.enabled).flatMap((t) => t.allowedOrigins))];
  }

  async context(config: TenantConfig): Promise<TenantContext> {
    return { id: config.id, config, store: await this.storage.forTenant(config.id) };
  }
}
