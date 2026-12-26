import { Schema, type Connection, type Model } from 'mongoose';

import type { TenantConfig } from '../../tenancy/tenant.js';
import type { TenantConfigRepository } from '../types.js';

type TenantDoc = Omit<TenantConfig, 'id'> & { _id: string };

const tenantSchema = new Schema<TenantDoc>(
  {
    _id: { type: String, required: true },
    name: { type: String, required: true },
    apiKeyHashes: { type: [String], required: true },
    allowedOrigins: { type: [String], default: [] },
    enabled: { type: Boolean, default: true },
    mail: { appName: String, from: String },
  },
  { timestamps: true, strict: 'throw' },
);

/** Tenant definitions in the shared database (the one named in MONGODB_URI), keyed by tenant id. */
export class MongoTenantConfigRepository implements TenantConfigRepository {
  private readonly tenants: Model<TenantDoc>;

  constructor(connection: Connection, collection: string) {
    this.tenants =
      (connection.models.TenantConfig as Model<TenantDoc> | undefined) ??
      connection.model<TenantDoc>('TenantConfig', tenantSchema, collection);
  }

  async list() {
    const docs = await this.tenants.find().sort({ _id: 1 }).lean<TenantDoc[]>();
    return docs.map(({ _id, name, apiKeyHashes, allowedOrigins, enabled, mail }) => ({
      id: _id,
      name,
      apiKeyHashes,
      allowedOrigins,
      enabled,
      mail: mail ?? {}, // Mongoose drops empty sub-documents
    }));
  }

  async upsert(tenants: readonly TenantConfig[]) {
    for (const { id, ...config } of tenants) {
      await this.tenants.replaceOne({ _id: id }, config, { upsert: true });
    }
  }
}
