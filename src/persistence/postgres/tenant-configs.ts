import type pg from 'pg';

import type { TenantConfig } from '../../tenancy/tenant.js';
import type { TenantConfigRepository } from '../types.js';

export const tenantConfigDdl = (table: string) => `CREATE TABLE IF NOT EXISTS ${table} (
  id varchar(32) PRIMARY KEY,
  name varchar(100) NOT NULL,
  api_key_hashes text[] NOT NULL,
  allowed_origins text[] NOT NULL DEFAULT '{}',
  enabled boolean NOT NULL DEFAULT true,
  mail jsonb NOT NULL DEFAULT '{}',
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
)`;

/** Tenant definitions in the shared schema (PG_SCHEMA). The table is created on first use. */
export class PgTenantConfigRepository implements TenantConfigRepository {
  constructor(
    private readonly db: pg.Pool,
    private readonly table: string,
    private readonly ensureTable: () => Promise<void>,
  ) {}

  async list() {
    await this.ensureTable();
    const { rows } = await this.db.query<TenantConfig>(
      `SELECT id, name, api_key_hashes AS "apiKeyHashes", allowed_origins AS "allowedOrigins", enabled, mail
       FROM ${this.table} ORDER BY id`,
    );
    return rows;
  }

  async upsert(tenants: readonly TenantConfig[]) {
    await this.ensureTable();
    const client = await this.db.connect();
    try {
      await client.query('BEGIN');
      for (const t of tenants) {
        await client.query(
          `INSERT INTO ${this.table} (id, name, api_key_hashes, allowed_origins, enabled, mail)
           VALUES ($1, $2, $3, $4, $5, $6)
           ON CONFLICT (id) DO UPDATE SET
             name = EXCLUDED.name, api_key_hashes = EXCLUDED.api_key_hashes,
             allowed_origins = EXCLUDED.allowed_origins, enabled = EXCLUDED.enabled,
             mail = EXCLUDED.mail, updated_at = now()`,
          [t.id, t.name, t.apiKeyHashes, t.allowedOrigins, t.enabled, JSON.stringify(t.mail)],
        );
      }
      await client.query('COMMIT');
    } catch (e) {
      await client.query('ROLLBACK').catch(() => undefined);
      throw e;
    } finally {
      client.release();
    }
  }
}
