# Deploying auth-service

| Guide | Platform | Database | Time |
|-------|----------|----------|------|
| [LOCAL.md](LOCAL.md) | Your machine: Docker Compose, or Node + PGlite (no install), or Node + your own DB | PostgreSQL or MongoDB | 10 min |
| [AWS.md](AWS.md) | ECS Fargate + Application Load Balancer + ACM, Secrets Manager, CloudWatch | RDS PostgreSQL (or MongoDB Atlas) | 60–90 min |
| [GCP.md](GCP.md) | Cloud Run + Cloud Build + Artifact Registry, Secret Manager, Cloud Logging | Cloud SQL PostgreSQL (or MongoDB Atlas) | 30–45 min |

## Shared building blocks

| File | Purpose |
|------|---------|
| `Dockerfile` | Production image (Node 22 Alpine, non-root, health check) |
| `docker-compose.yml` | Local stack with `--profile postgres` or `--profile mongodb` |
| `npm run tenant:key -- <id>` | API key and hash for each app or website (tenant) |
| `npm run tenant:import -- <file>` | Creates or updates tenants in the database from a JSON file |
| `npm run admin:key` | Admin key and hash for the sync-interval API |
| `npm run secrets:prepare` | Builds and validates the production secret bundle (`secrets/auth-service-prod.json`) |
| `deploy/aws/` | RDS CA image layer, IAM trust policy, env template, task-definition renderer |
| `deploy/gcp/` | env template, Secret Manager uploader (writes the `--set-secrets` flag) |

## Configuration split

| Kind | Examples | Where it lives in the cloud |
|------|----------|------------------------------|
| Secrets | `JWT_ACCESS_SECRET`, `RESET_CODE_SECRET`, `DATABASE_URL` / `MONGODB_URI`, `GOOGLE_CLIENT_SECRET`, `GOOGLE_REFRESH_TOKEN`, `GOOGLE_PLAY_SERVICE_ACCOUNT_JSON`, `ADMIN_API_KEY_HASHES` | AWS Secrets Manager / GCP Secret Manager |
| Tenants | Ids, API-key hashes, allowed origins, mail branding | The service's database (`tenants`), via `npm run tenant:import` |
| Plain settings | `NODE_ENV`, `DB_DRIVER`, `PG_SSL`, `TRUST_PROXY`, `MAIL_TRANSPORT`, `GMAIL_USER`, `GOOGLE_CLIENT_ID`, product ids, sync-interval default | ECS task definition / Cloud Run env file |

With `NODE_ENV=production` the service refuses to start if secrets are weak or missing, mail isn't Gmail, or sandbox
payments are enabled.
