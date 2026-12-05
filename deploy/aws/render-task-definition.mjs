#!/usr/bin/env node
/**
 * Renders the ECS Fargate task definition for auth-service.
 *
 *   node deploy/aws/render-task-definition.mjs \
 *     --image <account>.dkr.ecr.<region>.amazonaws.com/auth-service:<tag> \
 *     --secret-arn <arn of the auth-service/prod secret> \
 *     --secrets-file secrets/auth-service-prod.json \
 *     --env-file deploy/aws/env.prod.json \
 *     --account-id <id> --region <region> [--out deploy/aws/task-definition.rendered.json]
 *
 * Only keys present in the secrets file are referenced, so ECS never fails on a missing JSON key.
 * Secret values are NOT written to the output — only their ARN references.
 */
import { readFileSync, writeFileSync } from 'node:fs';
import { parseArgs } from 'node:util';

const { values: a } = parseArgs({
  options: {
    image: { type: 'string' },
    'secret-arn': { type: 'string' },
    'secrets-file': { type: 'string', default: 'secrets/auth-service-prod.json' },
    'env-file': { type: 'string', default: 'deploy/aws/env.prod.json' },
    'account-id': { type: 'string' },
    region: { type: 'string' },
    cpu: { type: 'string', default: '512' },
    memory: { type: 'string', default: '1024' },
    out: { type: 'string', default: 'deploy/aws/task-definition.rendered.json' },
  },
});

for (const required of ['image', 'secret-arn', 'account-id', 'region']) {
  if (!a[required]) {
    console.error(`✗ --${required} is required`);
    process.exit(1);
  }
}
if (!/^arn:aws:secretsmanager:/.test(a['secret-arn'])) {
  console.error('✗ --secret-arn must be a full Secrets Manager ARN (arn:aws:secretsmanager:...)');
  process.exit(1);
}

const secretKeys = Object.keys(JSON.parse(readFileSync(a['secrets-file'], 'utf8')));
const env = JSON.parse(readFileSync(a['env-file'], 'utf8'));
const clash = secretKeys.filter((k) => k in env);
if (clash.length) {
  console.error(`✗ ${clash.join(', ')} defined both as plain env and as secret — keep secrets out of ${a['env-file']}`);
  process.exit(1);
}

const port = Number(env.PORT ?? 4000);
const taskDefinition = {
  family: 'auth-service',
  networkMode: 'awsvpc',
  requiresCompatibilities: ['FARGATE'],
  cpu: a.cpu,
  memory: a.memory,
  runtimePlatform: { cpuArchitecture: 'X86_64', operatingSystemFamily: 'LINUX' },
  executionRoleArn: `arn:aws:iam::${a['account-id']}:role/authServiceTaskExecutionRole`,
  containerDefinitions: [
    {
      name: 'auth-service',
      image: a.image,
      essential: true,
      portMappings: [{ containerPort: port, protocol: 'tcp' }],
      environment: Object.entries(env).map(([name, value]) => ({ name, value: String(value) })),
      secrets: secretKeys.map((name) => ({ name, valueFrom: `${a['secret-arn']}:${name}::` })),
      logConfiguration: {
        logDriver: 'awslogs',
        options: { 'awslogs-group': '/ecs/auth-service', 'awslogs-region': a.region, 'awslogs-stream-prefix': 'app' },
      },
      healthCheck: {
        command: ['CMD-SHELL', `wget -qO- http://127.0.0.1:${port}/health/live || exit 1`],
        interval: 30,
        timeout: 5,
        retries: 3,
        startPeriod: 30,
      },
      stopTimeout: 30,
    },
  ],
};

writeFileSync(a.out, JSON.stringify(taskDefinition, null, 2));
console.log(`✓ wrote ${a.out}`);
console.log(`  image:   ${a.image}`);
console.log(`  env:     ${Object.keys(env).join(', ')}`);
console.log(`  secrets: ${secretKeys.join(', ')}`);
