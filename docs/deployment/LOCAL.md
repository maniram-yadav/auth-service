# Local Deployment: auth-service

Run the auth service on your machine for development and for testing the Android app.

| Setup | Needs | Best for |
|-------|-------|----------|
| **A. Docker Compose** | Docker Desktop | Closest to production (real MongoDB 8 or PostgreSQL 17 + the production image) |
| **B. Node + PGlite** | Node.js 22 only | Fastest start, no database install (PostgreSQL in-process, good on Windows) |
| **C. Node + your own DB** | Node.js 22 + local MongoDB or PostgreSQL | Debugging with your usual DB tools |

All three use the same `.env`, tenants and verification steps.

> Commands are shown for **PowerShell** (Windows) and **bash** (macOS/Linux/Git Bash). Run everything from the
> `auth-service` folder.

---

## 1. Prerequisites

| Tool | Version | Check |
|------|---------|-------|
| Node.js | 22.x (≥ 22.9) | `node -v` |
| npm | 10+ | `npm -v` |
| Docker Desktop (setup A) | 4.x with Compose v2.20+ | `docker compose version` |
| MongoDB 7/8 or PostgreSQL 15+ (setup C) | — | `mongosh --version` / `psql --version` |

Ports used: **4000** (API), **27017** (MongoDB), **5432** (PostgreSQL).

---

## 2. Install dependencies

```bash
npm install
```

---

## 3. Create `.env`

```powershell
Copy-Item .env.example .env
```
```bash
cp .env.example .env
```

Generate the two secrets (different values, at least 32 characters) and paste them into `.env`:

```bash
node -e "console.log('JWT_ACCESS_SECRET=' + require('crypto').randomBytes(48).toString('base64'))"
node -e "console.log('RESET_CODE_SECRET=' + require('crypto').randomBytes(48).toString('base64'))"
```

Then set these values in `.env` (the rest of `.env.example` can stay as is):

```env
NODE_ENV=development
PORT=4000
DB_DRIVER=postgres                 # or mongodb
DATABASE_URL=postgres://postgres:postgres@127.0.0.1:5432/postgres     # setup B (PGlite)
MONGODB_URI=mongodb://127.0.0.1:27017/auth_service                    # setup C with MongoDB
MAIL_TRANSPORT=console             # reset codes are printed in the service log
PAYMENTS_SANDBOX_ENABLED=true      # lets the app "buy" plans without Google Play
RATE_LIMIT_ENABLED=true
```

> With setup **A**, Docker Compose overrides `MONGODB_URI` and `DATABASE_URL` (see
> `docker-compose.yml`). You only choose `DB_DRIVER`.

---

## 4. Create a tenant (the Android app's API key)

```powershell
Copy-Item tenants.example.json tenants.json
npm run tenant:key -- callblocker_android
```
```bash
cp tenants.example.json tenants.json
npm run tenant:key -- callblocker_android
```

Output:
```
Tenant:        callblocker_android
API key:       tk_callblocker_android_XXXXXXXX        <- give to the client, never commit
apiKeyHashes:  3f1c…(64 hex)                          <- add to tenants.json
```

Edit `tenants.json`. Keep the `callblocker_android` entry, put the **hash** in `apiKeyHashes`, and delete or
fill in the second example tenant (every tenant needs a real hash):

```json
{
  "tenants": [
    {
      "id": "callblocker_android",
      "name": "Call Blocker Android app",
      "apiKeyHashes": ["<paste the 64-hex hash>"],
      "allowedOrigins": [],
      "mail": { "appName": "Call Blocker" }
    }
  ]
}
```

The service reads tenants from the database, not from this file. You import the file in step 6, once the database
is running.

Keep the **API key** for the next steps and for the app's `EXPO_PUBLIC_AUTH_API_KEY`.

## 5. (Optional) Admin key for the sync-interval API

```bash
npm run admin:key
```
Put the printed hash into `.env` as `ADMIN_API_KEY_HASHES=<hash>`, and keep the admin key.

---

## 6. Start the database and the service

The service refuses to start until the database contains at least one tenant, so each setup below has an import
step. Repeat it, then restart the service, whenever you change a tenant.

### Setup A: Docker Compose

```bash
# DB_DRIVER=postgres in .env
docker compose --profile postgres up --build
# DB_DRIVER=mongodb in .env
docker compose --profile mongodb up --build
```

The service restarts until you import the tenants. From another terminal, in Bash:
```bash
docker compose --profile postgres run --rm -T auth-service node dist/cli/import-tenants.js - < tenants.json
```
In PowerShell (use `--profile mongodb` with MongoDB):
```powershell
Get-Content tenants.json -Raw | docker compose --profile postgres run --rm -T auth-service node dist/cli/import-tenants.js -
```

- First build takes a few minutes. Add `-d` to run in the background, and use `docker compose logs -f auth-service` for logs.
- PostgreSQL data lives in the `pg-data` volume and MongoDB data in `mongo-data`. `docker compose down -v` deletes them.
- Change the local Postgres password with `POSTGRES_PASSWORD=...` in `.env` (used by both containers).

### Setup B: Node + PGlite (no database install)

Terminal 1, a real PostgreSQL 17 engine running inside Node (data kept in `./.pgdata`):
```bash
npx pglite-server --db=./.pgdata --port=5432 --max-connections=10
```

Terminal 2, import the tenants, then start the service with auto-reload:
```bash
npm run tenant:import -- tenants.json
npm run dev
```

> PGlite is for development only. Use a real PostgreSQL or MongoDB anywhere else.
> If you omit `--db`, data is in memory and lost on restart.

### Setup C: Node + your own database

1. Start MongoDB (`mongod`) or PostgreSQL. For PostgreSQL, create a database and user:
   ```sql
   CREATE ROLE auth_service LOGIN PASSWORD 'change-me';
   CREATE DATABASE auth_service OWNER auth_service;
   ```
2. Point `.env` at it (`DB_DRIVER` plus `MONGODB_URI` or `DATABASE_URL`).
3. `npm run tenant:import -- tenants.json`
4. `npm run dev`

Tables, collections and indexes are created automatically on start-up.

### Expected start-up log

```
INFO: PostgreSQL connected            (or: MongoDB connected)
INFO: tenants ready  tenants: ["callblocker_android"]  driver: "postgres"  isolation: "collection"
INFO: mail transport ready  transport: "console"
INFO: auth-service listening  port: 4000
```

If it stops with `Invalid environment configuration`, the message lists each missing or invalid variable.

---

## 7. Verify the service

### PowerShell

```powershell
$base = "http://localhost:4000"
$h    = @{ "X-API-Key" = "tk_callblocker_android_XXXXXXXX" }   # your tenant API key

# Health
Invoke-RestMethod "$base/health/ready"

# Register
$body = @{ fullName="Jane Doe"; email="jane@example.com"; country="US"; phone="4155550123";
           password="correct horse"; confirmPassword="correct horse" } | ConvertTo-Json
$reg = Invoke-RestMethod -Method Post "$base/api/v1/auth/register" -Headers $h -ContentType "application/json" -Body $body
$reg.user
$auth = @{ "X-API-Key" = $h["X-API-Key"]; Authorization = "Bearer $($reg.tokens.accessToken)" }

# Login with phone
Invoke-RestMethod -Method Post "$base/api/v1/auth/login" -Headers $h -ContentType "application/json" `
  -Body (@{ phone="+14155550123"; password="correct horse" } | ConvertTo-Json)

# Plans + subscription status (includes the sync interval)
Invoke-RestMethod "$base/api/v1/subscriptions/plans" -Headers $h
Invoke-RestMethod "$base/api/v1/subscriptions/me" -Headers $auth

# Sandbox purchase (PAYMENTS_SANDBOX_ENABLED=true)
Invoke-RestMethod -Method Post "$base/api/v1/subscriptions/purchase" -Headers $auth -ContentType "application/json" `
  -Body (@{ planId="one_year"; provider="sandbox"; purchaseToken="sandbox_local_test_000000001" } | ConvertTo-Json)

# Forgot password → the 6-digit code appears in the service log ("[dev mail]")
Invoke-RestMethod -Method Post "$base/api/v1/auth/forgot-password" -Headers $h -ContentType "application/json" `
  -Body (@{ email="jane@example.com" } | ConvertTo-Json)
```

### bash

```bash
BASE=http://localhost:4000
KEY=tk_callblocker_android_XXXXXXXX
J='Content-Type: application/json'

curl -s $BASE/health/ready
TOKEN=$(curl -s -X POST $BASE/api/v1/auth/register -H "X-API-Key: $KEY" -H "$J" \
  -d '{"fullName":"Jane Doe","email":"jane@example.com","country":"US","phone":"4155550123","password":"correct horse","confirmPassword":"correct horse"}' \
  | node -pe "JSON.parse(require('fs').readFileSync(0)).tokens.accessToken")
curl -s -X POST $BASE/api/v1/auth/login -H "X-API-Key: $KEY" -H "$J" -d '{"phone":"+14155550123","password":"correct horse"}'
curl -s $BASE/api/v1/subscriptions/me -H "X-API-Key: $KEY" -H "Authorization: Bearer $TOKEN"
curl -s -X POST $BASE/api/v1/subscriptions/purchase -H "X-API-Key: $KEY" -H "Authorization: Bearer $TOKEN" -H "$J" \
  -d '{"planId":"one_year","provider":"sandbox","purchaseToken":"sandbox_local_test_000000001"}'
curl -s -X POST $BASE/api/v1/auth/forgot-password -H "X-API-Key: $KEY" -H "$J" -d '{"email":"jane@example.com"}'
```

Then reset the password with the code from the log:
```bash
curl -s -X POST $BASE/api/v1/auth/reset-password -H "X-API-Key: $KEY" -H "$J" \
  -d '{"email":"jane@example.com","code":"123456","newPassword":"brand new pass","confirmPassword":"brand new pass"}'
```

### Set the subscription sync interval (admin key from step 5)

```bash
curl -s -X PUT $BASE/api/v1/admin/subscription-sync-interval \
  -H "X-API-Key: $KEY" -H "X-Admin-Key: adm_XXXX" -H "$J" -d '{"value":15,"unit":"minute"}'
```
`GET /api/v1/subscriptions/me` now returns `"intervalSeconds": 900`.

---

## 8. Connect the Android app

In `call-blocker/.env`:
```env
EXPO_PUBLIC_AUTH_API_KEY=tk_callblocker_android_XXXXXXXX
EXPO_PUBLIC_BILLING_MODE=sandbox
EXPO_PUBLIC_AUTH_API_URL=http://10.0.2.2:4000        # Android emulator → your PC
```

| Device | `EXPO_PUBLIC_AUTH_API_URL` |
|--------|----------------------------|
| Android emulator | `http://10.0.2.2:4000` |
| Physical phone over USB | `http://localhost:4000` after running `adb reverse tcp:4000 tcp:4000` |
| Physical phone on Wi-Fi | `http://<your PC's LAN IP>:4000` (allow port 4000 in the Windows firewall) |

Rebuild or restart the dev client after changing `.env` (`EXPO_PUBLIC_*` values are inlined at build time).
Plain `http://` works in debug builds only; release builds need HTTPS (see the AWS/GCP guides).

---

## 9. Real emails locally (optional)

Follow "Gmail sending with Google Cloud OAuth2" in the [README](../../README.md), then in `.env`:
```env
MAIL_TRANSPORT=gmail
GMAIL_USER=you@gmail.com
GOOGLE_CLIENT_ID=...apps.googleusercontent.com
GOOGLE_CLIENT_SECRET=...
GOOGLE_REFRESH_TOKEN=...
```
On start-up the log shows `mail transport ready` or the Gmail error.

---

## 10. Tests

```bash
npm run typecheck
npm test      # starts its own MongoDB + PostgreSQL; does not use your .env or database
```

---

## 11. Troubleshooting

| Symptom | Cause / fix |
|---------|-------------|
| `Invalid environment configuration: - JWT_ACCESS_SECRET …` | Secret missing or shorter than 32 characters (step 3) |
| `No tenants in the database` | Run `npm run tenant:import -- tenants.json` (step 6) |
| `apiKeyHashes entries must be SHA-256 hex digests` | Paste the **hash**, not the key, and replace the example placeholders |
| `401 Invalid or missing API key` | Send the **key** in `X-API-Key`; its hash must be in the database: re-run `npm run tenant:import`, then restart |
| `403 Origin is not allowed` | Browser request: add the origin to the tenant's `allowedOrigins` |
| `ECONNREFUSED 127.0.0.1:5432` / `:27017` | Database not running, or wrong port in `DATABASE_URL` / `MONGODB_URI` |
| `password authentication failed` (Compose) | `POSTGRES_PASSWORD` changed after the volume was created: `docker compose down -v` |
| `429 Too many requests` while testing | `RATE_LIMIT_ENABLED=false` in `.env` (development only) |
| `400 Payment provider not available` | `PAYMENTS_SANDBOX_ENABLED=true` for sandbox purchases |
| App can't reach the API from the emulator | Use `10.0.2.2`, not `localhost`; check the PC firewall |
| `EADDRINUSE :4000` | Another process uses the port: change `PORT` or stop it |

## 12. Clean up

```bash
docker compose --profile postgres --profile mongodb down -v    # setup A (deletes data)
# setup B: stop pglite-server and delete the .pgdata folder
```
