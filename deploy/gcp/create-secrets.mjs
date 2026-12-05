#!/usr/bin/env node
/**
 * Loads the secret bundle into Google Secret Manager (one secret per key), grants the Cloud Run
 * service account access, and writes the matching `--set-secrets` value for `gcloud run deploy`.
 *
 *   node deploy/gcp/create-secrets.mjs --file secrets/auth-service-prod.json \
 *     --service-account auth-service-run@<project>.iam.gserviceaccount.com [--dry-run]
 *
 * Existing secrets get a new version (Cloud Run reads ":latest" when a new revision starts).
 */
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { parseArgs } from 'node:util';

const { values: a } = parseArgs({
  options: {
    file: { type: 'string', default: 'secrets/auth-service-prod.json' },
    'service-account': { type: 'string' },
    prefix: { type: 'string', default: 'auth-service' },
    out: { type: 'string', default: 'deploy/gcp/secrets.flag' },
    'dry-run': { type: 'boolean', default: false },
  },
});
if (!a['service-account']) {
  console.error('✗ --service-account is required');
  process.exit(1);
}

const bundle = JSON.parse(readFileSync(a.file, 'utf8'));
const dir = mkdtempSync(join(tmpdir(), 'auth-secrets-'));

const isWindows = process.platform === 'win32';

/**
 * Runs gcloud. Windows needs a shell to start gcloud.cmd, so arguments are quoted there;
 * elsewhere no shell is used. Arguments never contain secret values (those go via --data-file).
 */
function gcloud(args, { allowFail = false } = {}) {
  if (a['dry-run']) {
    console.log(`  gcloud ${args.join(' ')}`);
    return { status: allowFail ? 1 : 0 };
  }
  const res = isWindows
    ? spawnSync('gcloud', args.map((x) => `"${x}"`), { shell: true, encoding: 'utf8' })
    : spawnSync('gcloud', args, { encoding: 'utf8' });
  if (res.error) {
    console.error(`✗ could not run gcloud: ${res.error.message}`);
    process.exit(1);
  }
  if (res.status !== 0 && !allowFail) {
    console.error(res.stderr);
    process.exit(res.status ?? 1);
  }
  return res;
}

const mappings = [];
try {
  for (const [key, value] of Object.entries(bundle)) {
    const name = `${a.prefix}-${key.toLowerCase().replace(/_/g, '-')}`;
    const file = join(dir, key);
    writeFileSync(file, String(value), { mode: 0o600 }); // value passed via file, never on the command line
    const exists = gcloud(['secrets', 'describe', name], { allowFail: true }).status === 0;
    if (exists) gcloud(['secrets', 'versions', 'add', name, `--data-file=${file}`]);
    else gcloud(['secrets', 'create', name, '--replication-policy=automatic', `--data-file=${file}`]);
    gcloud([
      'secrets', 'add-iam-policy-binding', name,
      `--member=serviceAccount:${a['service-account']}`,
      '--role=roles/secretmanager.secretAccessor',
      '--condition=None',
    ]);
    mappings.push(`${key}=${name}:latest`);
    console.log(`✓ ${key} → ${name}${exists ? ' (new version)' : ''}`);
  }
} finally {
  rmSync(dir, { recursive: true, force: true });
}

writeFileSync(a.out, mappings.join(','));
console.log(`✓ wrote ${a.out} — use: --set-secrets="$(cat ${a.out})"`);
