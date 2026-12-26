# Google Cloud Deployment: auth-service

Production deployment on **Cloud Run** with **Cloud SQL for PostgreSQL**, **Secret Manager**,
**Artifact Registry** and **Cloud Logging**. A MongoDB variant is in §12.

```
Android app / websites
        │ HTTPS (https://auth-service-xxxx.run.app, or your domain via §8)
        ▼
Cloud Run service "auth-service" (autoscaling 1…10 instances, managed TLS)
  │  image: Artifact Registry auth/auth-service:<tag>     secrets: Secret Manager auth-service-*
  │  logs: Cloud Logging
  ├──► Cloud SQL for PostgreSQL 17 (Unix socket via the Cloud SQL connector, regional HA, backups + PITR)
  └──► internet egress ──► Gmail SMTP (reset emails) · Google Play API (purchase checks) · Google OAuth
```

There are no VPCs, load balancers or certificates to manage for the basic setup. Estimated time: 30–45 minutes.

---

## 0. Before you start

| Need | Notes |
|------|-------|
| Google Cloud project with billing enabled | You need *Owner* (or Editor + Security Admin) for the setup |
| Google Cloud CLI | `gcloud version`; sign in with `gcloud auth login` |
| Node.js 22 | For the helper scripts (`npm install` in `auth-service`) |
| Gmail OAuth values | `GMAIL_USER`, `GOOGLE_CLIENT_ID`, `GOOGLE_CLIENT_SECRET`, `GOOGLE_REFRESH_TOKEN` ([README](../../README.md#gmail-sending-with-google-cloud-oauth2)) |
| Google Play service-account JSON | For purchase verification ([SUBSCRIPTIONS.md §5.1](../SUBSCRIPTIONS.md)) |

Docker is **not** needed because Cloud Build builds the image in the cloud.
Run the commands in **bash** (macOS, Linux, WSL, Git Bash or Cloud Shell) from the `auth-service` folder.

> **Git Bash on Windows:** run `export MSYS_NO_PATHCONV=1` first so arguments starting with `/` are not rewritten.

```bash
export PROJECT_ID=my-project-id
export REGION=us-central1
gcloud config set project $PROJECT_ID
gcloud config set run/region $REGION
```

---

## 1. Enable APIs

```bash
gcloud services enable run.googleapis.com sqladmin.googleapis.com artifactregistry.googleapis.com \
  secretmanager.googleapis.com cloudbuild.googleapis.com iam.googleapis.com
```

---

## 2. Database: Cloud SQL for PostgreSQL

```bash
gcloud sql instances create auth-pg \
  --database-version=POSTGRES_17 --edition=ENTERPRISE --tier=db-custom-1-3840 \
  --region=$REGION --availability-type=REGIONAL \
  --storage-type=SSD --storage-size=10GB --storage-auto-increase \
  --backup-start-time=03:00 --enable-point-in-time-recovery --deletion-protection
# ~10 min. Use --availability-type=ZONAL for a cheaper test environment.

gcloud sql databases create auth_service --instance=auth-pg

DB_PASSWORD=$(node -e "console.log(require('crypto').randomBytes(24).toString('hex'))")
gcloud sql users create auth_service --instance=auth-pg --password="$DB_PASSWORD"

export INSTANCE_CONNECTION=$(gcloud sql instances describe auth-pg --format='value(connectionName)')
export DATABASE_URL="postgres://auth_service:${DB_PASSWORD}@/auth_service?host=/cloudsql/${INSTANCE_CONNECTION}"
echo $INSTANCE_CONNECTION      # PROJECT:REGION:auth-pg
```

- Cloud Run connects through the **Cloud SQL connector** (a Unix socket at `/cloudsql/<connection>`). Traffic is
  encrypted and IAM-authorized, so the service runs with `PG_SSL=false`. No public IP allow-listing is needed.
- Tables and indexes for every tenant are created automatically on first start.

---

## 3. Service account for Cloud Run

```bash
gcloud iam service-accounts create auth-service-run --display-name="auth-service (Cloud Run)"
export RUN_SA=auth-service-run@$PROJECT_ID.iam.gserviceaccount.com

gcloud projects add-iam-policy-binding $PROJECT_ID \
  --member=serviceAccount:$RUN_SA --role=roles/cloudsql.client

gcloud projects add-iam-policy-binding $PROJECT_ID \
  --member=serviceAccount:$RUN_SA  --role="roles/secretmanager.secretAccessor"
  
```

Secret access is granted per secret in the next step. The service gets no other permissions.

---

## 4. Secrets: Secret Manager

### 4.1 Production tenants file and admin key

```bash
npm run tenant:key -- callblocker_android      # keep the printed key for the Android app
cp tenants.example.json tenants.prod.json      # edit: real ids, the printed hashes, allowedOrigins for websites
npm run admin:key                              # keep the key; use the hash below
```

The tenants go into the database, not into Secret Manager. You import this file in §6.

### 4.2 Build the bundle and upload

```bash
mkdir -p secrets
cp /path/to/play-service-account.json secrets/play-service-account.json

GOOGLE_CLIENT_SECRET='...' GOOGLE_REFRESH_TOKEN='...' ADMIN_API_KEY_HASHES='<hash from 4.1>' \
npm run secrets:prepare -- --play-service-account secrets/play-service-account.json --out secrets/auth-service-prod.json

node deploy/gcp/create-secrets.mjs --file secrets/auth-service-prod.json --service-account $RUN_SA
```

- `secrets:prepare` validates everything and generates `JWT_ACCESS_SECRET` / `RESET_CODE_SECRET` once (reused on
  later runs).
- `create-secrets.mjs` creates one secret per key (`auth-service-jwt-access-secret`, `auth-service-database-url`, …).
  It adds a new version if a secret already exists, grants `$RUN_SA` the *Secret Accessor* role on each one, and
  writes `deploy/gcp/secrets.flag` for the deploy command. Values are passed as files, never on the command line.
- Preview without changing anything: add `--dry-run`.

---

## 5. Build the image: Artifact Registry + Cloud Build

```bash
gcloud artifacts repositories create auth --repository-format=docker --location=$REGION \
  --description="auth-service images"

export IMAGE=$REGION-docker.pkg.dev/$PROJECT_ID/auth/auth-service
export TAG=$(date +%Y%m%d-%H%M%S)
gcloud builds submit --tag $IMAGE:$TAG .
```

`.gcloudignore` keeps `.env`, `secrets/`, `tenants*.json` and `node_modules` out of the upload.

> If the build fails with a permissions error (newer projects run Cloud Build as the Compute Engine default
> service account), grant that account `roles/artifactregistry.writer` and `roles/logging.logWriter`. Or build
> locally: `gcloud auth configure-docker $REGION-docker.pkg.dev`, then
> `docker build --platform linux/amd64 -t $IMAGE:$TAG . && docker push $IMAGE:$TAG`.

---

## 6. Configure and deploy to Cloud Run

```bash
cp deploy/gcp/env.prod.example.yaml deploy/gcp/env.prod.yaml
```

Edit `deploy/gcp/env.prod.yaml`, which holds **non-secret** settings only. Set `GMAIL_USER`, `GOOGLE_CLIENT_ID`,
`GOOGLE_PLAY_PACKAGE_NAME` and `CORS_ORIGINS`. Keep `PG_SSL: "false"` and `TRUST_PROXY: "1"`, and **don't** add
`PORT` (Cloud Run sets it).

### Import the tenants

The service refuses to start without a tenant, so do this **before the first deploy**. With Cloud SQL, use the
[Cloud SQL Auth Proxy](https://cloud.google.com/sql/docs/postgres/connect-auth-proxy) from your workstation:

```bash
cloud-sql-proxy --port 5433 $INSTANCE_CONNECTION &
DB_DRIVER=postgres PG_SSL=false DATABASE_URL="postgres://auth_service:${DB_PASSWORD}@127.0.0.1:5433/auth_service" \
  npm run tenant:import -- tenants.prod.json
```

With MongoDB Atlas, from a machine Atlas allows:

```bash
DB_DRIVER=mongodb MONGODB_URI='<production URI>' npm run tenant:import -- tenants.prod.json
```

These variables override `.env`; the other settings still come from it.

### Deploy

```bash

   gcloud run deploy auth-service --port=8080   --image=$IMAGE:$TAG   --service-account=$RUN_SA  \ --env-vars-file=deploy/gcp/env.prod.yaml \
 --set-secrets="JWT_ACCESS_SECRET=JWT_ACCESS_SECRET:latest,RESET_CODE_SECRET=RESET_CODE_SECRET:latest,MONGODB_URI=MONGODB_URI:latest,GOOGLE_CLIENT_SECRET=GOOGLE_CLIENT_SECRET:latest,GOOGLE_REFRESH_TOKEN=GOOGLE_REFRESH_TOKEN:latest" \
 --cpu=1 --memory=512Mi  \
 --min-instances=1 --max-instances=10 \
 --concurrency=80 \
 --allow-unauthenticated
```

| Flag | Why |
|------|-----|
| `--allow-unauthenticated` | The API is called directly by the app. Access is enforced by tenant API keys, user tokens and rate limits inside the service |
| `--min-instances=1` | No cold starts for logins |
| `--max-instances=10` with `PG_POOL_MAX=5` | At most 50 DB connections. Keep this below the Cloud SQL `max_connections` (100 on `db-custom-1-3840`) |
| `--cpu=1` | Argon2 password hashing is CPU-bound |

> Organization policy *Domain restricted sharing* can block `--allow-unauthenticated`. Ask your org admin
> for an exception for this service, or front it with a load balancer (§8).

---

## 7. Verify

```bash
export URL=$(gcloud run services describe auth-service --format='value(status.url)')
curl -s $URL/health/ready
# {"status":"ok","database":"up","driver":"postgres"}

KEY=tk_callblocker_android_XXXXXXXX
curl -s $URL/api/v1/subscriptions/plans -H "X-API-Key: $KEY"
curl -s -X POST $URL/api/v1/auth/register -H "X-API-Key: $KEY" -H 'Content-Type: application/json' \
  -d '{"fullName":"Smoke Test","email":"smoke@yourdomain.com","country":"US","phone":"2125550147","password":"S3cure pass!","confirmPassword":"S3cure pass!"}'
curl -s -X POST $URL/api/v1/auth/forgot-password -H "X-API-Key: $KEY" -H 'Content-Type: application/json' \
  -d '{"email":"smoke@yourdomain.com"}'     # a real email with the code should arrive

gcloud run services logs read auth-service --limit=50
```

Look for `PostgreSQL connected`, `tenants ready`, `mail transport ready` and `auth-service listening`.

Set the subscription sync interval (stored in the database):
```bash
curl -s -X PUT $URL/api/v1/admin/subscription-sync-interval \
  -H "X-API-Key: $KEY" -H "X-Admin-Key: adm_XXXX" -H 'Content-Type: application/json' -d '{"value":1,"unit":"hour"}'
```

Android release build: `EXPO_PUBLIC_AUTH_API_URL=$URL` (or your domain) and `EXPO_PUBLIC_BILLING_MODE=play`.

---

## 8. Custom domain (optional)

**A. Cloud Run domain mapping** (simplest, available in some regions):
```bash
gcloud beta run domain-mappings create --service=auth-service --domain=auth.example.com
gcloud beta run domain-mappings describe --domain=auth.example.com   # shows the DNS records to add
```
Verify domain ownership first in Search Console if prompted. The managed certificate appears after DNS propagates.

**B. Global external Application Load Balancer** (all regions; adds Cloud Armor / CDN options):
```bash
gcloud compute network-endpoint-groups create auth-neg --region=$REGION \
  --network-endpoint-type=serverless --cloud-run-service=auth-service
gcloud compute backend-services create auth-backend --global --load-balancing-scheme=EXTERNAL_MANAGED
gcloud compute backend-services add-backend auth-backend --global \
  --network-endpoint-group=auth-neg --network-endpoint-group-region=$REGION
gcloud compute url-maps create auth-urlmap --default-service=auth-backend
gcloud compute ssl-certificates create auth-cert --domains=auth.example.com --global
gcloud compute target-https-proxies create auth-https --url-map=auth-urlmap --ssl-certificates=auth-cert
gcloud compute addresses create auth-ip --global
gcloud compute forwarding-rules create auth-https-rule --global --load-balancing-scheme=EXTERNAL_MANAGED \
  --target-https-proxy=auth-https --address=auth-ip --ports=443
gcloud compute addresses describe auth-ip --global --format='value(address)'   # create an A record to this IP
```
Then lock the service to the load balancer and account for the extra proxy hop:
```bash
gcloud run services update auth-service --ingress=internal-and-cloud-load-balancing
# deploy/gcp/env.prod.yaml: TRUST_PROXY: "2"  (one more hop) → redeploy
```
Certificate provisioning can take up to an hour after the A record exists.

---

## 9. Deploying updates

```bash
export TAG=$(date +%Y%m%d-%H%M%S)
gcloud builds submit --tag $IMAGE:$TAG .
gcloud run deploy auth-service --image=$IMAGE:$TAG     # keeps all other settings; zero-downtime rollout
```

| Change | Action |
|--------|--------|
| Code | Steps above |
| New or changed tenant | Edit `tenants.prod.json`, import it (§6), then `gcloud run services update auth-service --update-labels=tenants-rev=$(date +%s)` (new revision reloads the tenants) |
| Secret value | `npm run secrets:prepare …` → `node deploy/gcp/create-secrets.mjs …` → `gcloud run services update auth-service --update-labels=secrets-rev=$(date +%s)` (new revision reads `:latest`) |
| New secret **key** | Same, then redeploy with `--set-secrets="$(cat deploy/gcp/secrets.flag)"` |
| Plain env var | Edit `env.prod.yaml` → `gcloud run services update auth-service --env-vars-file=deploy/gcp/env.prod.yaml` |
| Rollback | `gcloud run revisions list --service=auth-service` → `gcloud run services update-traffic auth-service --to-revisions=<REVISION>=100` |

---

## 10. Production checklist

- [ ] `NODE_ENV=production`: startup refuses sandbox payments and non-Gmail mail.
- [ ] Cloud SQL: regional (HA), backups + point-in-time recovery, deletion protection; no public IP needed.
- [ ] Secrets only in Secret Manager. `secrets/`, `tenants.prod.json` and `deploy/gcp/env.prod.yaml` stay out of git.
- [ ] `TRUST_PROXY` matches the number of proxies (1 direct; 2 behind the load balancer).
- [ ] Monitoring: an **uptime check** on `/health/ready`, plus alerts on Cloud Run 5xx rate and Cloud SQL CPU/storage.
- [ ] Rate limits are kept **per instance** (in memory). For a strict global limit, add a **Cloud Armor** rate-limit rule (needs option 8B).
- [ ] Expired-token cleanup runs on a timer. With default request-based billing, the CPU is throttled between requests,
      so cleanup happens while traffic flows. Expired rows are ignored by every query regardless. Use
      `--no-cpu-throttling` if you want it on a strict schedule.
- [ ] Test a password-reset email and a Google Play test purchase (license tester) before launch.

---

## 11. Troubleshooting

| Symptom | Cause / fix |
|---------|-------------|
| Deploy fails: `Permission denied on secret` | `create-secrets.mjs` granted access to a different service account than the one passed to `gcloud run deploy` |
| Log: `Invalid environment configuration` | A required variable is missing; the log names it. Check `env.prod.yaml` and `secrets.flag` |
| Log: `No tenants in the database` | Import the tenants (§6) into the database the service uses |
| Log: `connect ENOENT /cloudsql/…/.s.PGSQL.5432` | `--add-cloudsql-instances` missing or wrong; service account lacks `roles/cloudsql.client` |
| Log: `password authentication failed` | `DATABASE_URL` password differs from `gcloud sql users create`; rebuild the bundle and push secrets again |
| Container fails to start on `PORT` | Remove `PORT` from `env.prod.yaml` (reserved) and keep `--port=4000` |
| `mail transport verification failed` | Gmail OAuth values wrong, or refresh token expired (OAuth consent screen still in *Testing*) |
| 401 `Invalid or missing API key` from the app | The key's hash isn't in the database (import it, §6), or no new revision was started after the import |
| 403 on the `run.app` URL | Ingress set to load-balancer only (§8B): use the custom domain |

---

## 12. Using MongoDB instead of PostgreSQL

**MongoDB Atlas on Google Cloud** (same region):

1. Create the Atlas cluster in `$REGION` and a database user with `readWrite` and `dbAdmin` on `auth_service`.
2. Network access, either:
   - **Private:** Atlas *Private Service Connect* plus Cloud Run *Direct VPC egress* (`--network`, `--subnet`, `--vpc-egress=private-ranges-only`), or
   - **Static IP:** Cloud Run Direct VPC egress with `--vpc-egress=all-traffic`, a Cloud NAT with a reserved IP, and that IP allow-listed in Atlas.
3. Bundle with `MONGODB_URI` (start a fresh `--out` file if the old one has `DATABASE_URL`):
   ```bash
   MONGODB_URI='mongodb+srv://auth:<password>@cluster0.xxxxx.mongodb.net/auth_service?retryWrites=true&w=majority' \
   GOOGLE_CLIENT_SECRET=… GOOGLE_REFRESH_TOKEN=… ADMIN_API_KEY_HASHES=… \
   npm run secrets:prepare -- --play-service-account secrets/play-service-account.json \
     --out secrets/auth-service-prod.json
   node deploy/gcp/create-secrets.mjs --file secrets/auth-service-prod.json --service-account $RUN_SA
   ```
4. In `env.prod.yaml` set `DB_DRIVER: "mongodb"` and remove `PG_SSL` and `PG_POOL_MAX`. Deploy without
   `--add-cloudsql-instances`, and skip §2.

---

## 13. Tear down (deletes data)

```bash
gcloud run services delete auth-service
gcloud sql instances patch auth-pg --no-deletion-protection
gcloud sql instances delete auth-pg
for s in $(gcloud secrets list --filter="name~auth-service-" --format='value(name)'); do gcloud secrets delete $s --quiet; done
gcloud artifacts repositories delete auth --location=$REGION
gcloud iam service-accounts delete $RUN_SA
# if you used §8B: delete the forwarding rule, proxy, certificate, url map, backend service, NEG and address
```
