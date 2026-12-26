# API Reference

Every HTTP endpoint of auth-service: what it is for, what it accepts, what it returns, and a curl request to try it.

- [Setup for the curl examples](#setup-for-the-curl-examples)
- [Conventions](#conventions): headers, errors, rate limits
- [Typical flows](#typical-flows)

| Method | Path | Purpose | Auth |
|---|---|---|---|
| GET | [`/health/live`](#get-healthlive) | Is the process running? | none |
| GET | [`/health/ready`](#get-healthready) | Is the database reachable? | none |
| POST | [`/api/v1/auth/register`](#post-apiv1authregister) | Create an account and sign in | API key |
| POST | [`/api/v1/auth/login`](#post-apiv1authlogin) | Sign in with email or phone | API key |
| POST | [`/api/v1/auth/refresh`](#post-apiv1authrefresh) | Exchange a refresh token for new tokens | API key |
| POST | [`/api/v1/auth/logout`](#post-apiv1authlogout) | Sign out this device | API key |
| POST | [`/api/v1/auth/logout-all`](#post-apiv1authlogout-all) | Sign out every device | API key + Bearer |
| GET | [`/api/v1/auth/me`](#get-apiv1authme) | Get the signed-in user's profile | API key + Bearer |
| POST | [`/api/v1/auth/forgot-password`](#post-apiv1authforgot-password) | Email a password reset code | API key |
| POST | [`/api/v1/auth/reset-password`](#post-apiv1authreset-password) | Set a new password using the code | API key |
| POST | [`/api/v1/auth/change-password`](#post-apiv1authchange-password) | Change password while signed in | API key + Bearer |
| GET | [`/api/v1/subscriptions/plans`](#get-apiv1subscriptionsplans) | List plans and prices | API key |
| GET | [`/api/v1/subscriptions/me`](#get-apiv1subscriptionsme) | Get the user's subscription status | API key + Bearer |
| POST | [`/api/v1/subscriptions/purchase`](#post-apiv1subscriptionspurchase) | Redeem or restore a purchase | API key + Bearer |
| GET | [`/api/v1/sync/rules`](#get-apiv1syncrules) | Download the user's saved rules | API key + Bearer |
| POST | [`/api/v1/sync/rules`](#post-apiv1syncrules) | Upload rules (merge or replace) | API key + Bearer |
| GET | [`/api/v1/admin/subscription-sync-interval`](#get-apiv1adminsubscription-sync-interval) | Read the tenant's sync interval | API key + admin key |
| PUT | [`/api/v1/admin/subscription-sync-interval`](#put-apiv1adminsubscription-sync-interval) | Change the tenant's sync interval | API key + admin key |

## Setup for the curl examples

Set these once per terminal:

```bash
export BASE_URL="http://localhost:4000"
export API_KEY="<tenant key>"          # npm run tenant:key -- <tenant_id>
export ADMIN_KEY="<admin key>"         # npm run admin:key (admin endpoints only)
```

After `register` or `login`, copy the tokens from the response:

```bash
export ACCESS_TOKEN="<tokens.accessToken>"
export REFRESH_TOKEN="<tokens.refreshToken>"
```

The key commands print a key and its SHA-256 hash. The tenant hash is stored in the database
(`npm run tenant:import`) and the admin hash in `ADMIN_API_KEY_HASHES`; the key goes in the request header. See [LOCAL.md](deployment/LOCAL.md) for running the
service.

> **Windows:** run the examples in Git Bash or WSL. In Windows PowerShell, `curl` is an alias for
> `Invoke-WebRequest` and the `\` line endings and quoting do not work.

## Conventions

### Request headers

| Header | When | Notes |
|---|---|---|
| `X-API-Key` | Every `/api` call | Identifies the tenant (app or website). Accounts are separate per tenant. |
| `Content-Type: application/json` | Every request with a body | Anything else returns `415`. |
| `Authorization: Bearer <accessToken>` | Endpoints marked Bearer | The token must belong to the same tenant as the API key. |
| `X-Admin-Key` | `/api/v1/admin/*` | Sent in addition to `X-API-Key`. |
| `X-Tenant-Id` | Optional | If sent, must match the API key's tenant, otherwise `403`. |
| `X-Request-Id` | Optional | 8–64 letters, digits, `_` or `-`. Echoed in the response; generated if missing. |

Unknown body fields are rejected with `400`. Bodies are limited to 10 kB, or 512 kB for `/api/v1/sync/*`.

**Browser clients:** the page's origin must be in the tenant's `allowedOrigins`. CORS allows only `GET` and `POST`
and does not allow `X-Admin-Key`, so call the admin endpoints from a server or terminal.

### Tokens

`register`, `login`, `refresh` and `change-password` return a `tokens` object:

```json
{
  "tokenType": "Bearer",
  "accessToken": "eyJhbGciOiJIUzI1NiIs...",
  "accessTokenExpiresIn": 900,
  "refreshToken": "q3Zk0c...",
  "refreshTokenExpiresAt": "2027-01-25T10:00:00.000Z"
}
```

The access token lasts 15 minutes and the refresh token 30 days by default (`ACCESS_TOKEN_TTL_SECONDS`,
`REFRESH_TOKEN_TTL_DAYS`).

### Errors

Every error has the same shape. `details` is present only when specific fields are at fault.

```json
{
  "error": {
    "code": "VALIDATION_ERROR",
    "message": "Validation failed",
    "details": [
      { "field": "password", "message": "Password must be at least 8 characters long" }
    ],
    "requestId": "3f0c9a52-6c1e-4a58-9a53-0f1f5f1f7a11"
  }
}
```

These can come from any `/api` endpoint, so the endpoint sections list only their own errors:

| Status | Code | Meaning |
|---|---|---|
| 400 | `VALIDATION_ERROR` | A field is missing, invalid or unknown |
| 400 | `INVALID_JSON` | The body is not valid JSON |
| 401 | `UNAUTHORIZED` | API key, bearer token or admin key is missing, or the API/admin key is wrong |
| 401 | `TOKEN_EXPIRED` | Access token expired: call `refresh` and retry |
| 401 | `INVALID_TOKEN` | Token is invalid or revoked: sign in again |
| 403 | `FORBIDDEN` | Tenant mismatch, disabled tenant, or browser origin not allowed |
| 404 | `NOT_FOUND` | No such route, or the admin API is disabled |
| 413 | `PAYLOAD_TOO_LARGE` | Body exceeds the size limit |
| 415 | `UNSUPPORTED_MEDIA_TYPE` | Body is not `application/json` |
| 429 | `RATE_LIMITED` | Too many requests: wait for the `Retry-After` header (seconds) |
| 500 | `INTERNAL_ERROR` | Unexpected server error: quote the `requestId` when reporting it |

### Rate limits

| Endpoint | Limit | Counted per |
|---|---|---|
| All endpoints together, including health checks | 300 per 15 min | IP |
| `register` | 10 per hour | tenant + IP |
| `login` | 20 per 15 min | tenant + IP + email/phone |
| `refresh` | 60 per 15 min | tenant + IP |
| `forgot-password` | 5 per hour | tenant + IP + email |
| `reset-password` | 10 per 15 min | tenant + IP + email |

Set `RATE_LIMIT_ENABLED=false` to turn them off for local testing.

## Typical flows

**Sign in and stay signed in:** `register` or `login` → send the access token with each request → on
`401 TOKEN_EXPIRED`, call `refresh`, store **both** new tokens, and retry.

**Forgotten password:** `forgot-password` → the user reads the 6-digit code from the email → `reset-password` →
`login`.

**Subscribe:** `subscriptions/plans` → `subscriptions/me` to get `accountToken` → buy in Google Play, passing
`accountToken` as `obfuscatedAccountId` → `subscriptions/purchase` with the store's purchase token.

**Sync rules:** after sign-in, `POST sync/rules` with `mode: "merge"` → after each local edit, `POST sync/rules`
with `mode: "replace"`.

---

## Health

No API key needed. Intended for load balancers and container orchestrators.

### `GET /health/live`

Returns `200` while the process is running. Does not check the database.

```bash
curl "$BASE_URL/health/live"
```

**`200 OK`**

```json
{ "status": "ok" }
```

### `GET /health/ready`

Checks the database connection. Use it to decide whether to send traffic to an instance.

```bash
curl "$BASE_URL/health/ready"
```

**`200 OK`** (`driver` is `mongodb` or `postgres`)

```json
{ "status": "ok", "database": "up", "driver": "mongodb" }
```

**`503`** when the database is down: `{ "status": "unavailable", "database": "down", "driver": "mongodb" }`

---

## Authentication

### `POST /api/v1/auth/register`

Creates an account and signs the user in.

| Field | Required | Rules |
|---|---|---|
| `fullName` | yes | 2–100 characters: letters, spaces, apostrophes, dots, hyphens |
| `email` | yes | Valid email; stored in lower case |
| `country` | yes | ISO 3166-1 alpha-2 code, e.g. `US`, `IN` |
| `phone` | yes | National (`(415) 555-0123`) or international (`+14155550123`); stored as E.164 |
| `password` | yes | 8–128 characters, at least 8 when leading and trailing spaces are ignored |
| `confirmPassword` | yes | Must equal `password` |

```bash
curl -X POST "$BASE_URL/api/v1/auth/register" \
  -H "X-API-Key: $API_KEY" \
  -H "Content-Type: application/json" \
  -d '{
    "fullName": "Jane Doe",
    "email": "jane@example.com",
    "country": "US",
    "phone": "(415) 555-0123",
    "password": "correct horse",
    "confirmPassword": "correct horse"
  }'
```

**`201 Created`**

```json
{
  "user": {
    "id": "6a4f1c0e9b1d8a0012345678",
    "tenant": "callblocker_android",
    "fullName": "Jane Doe",
    "email": "jane@example.com",
    "country": "US",
    "phone": "+14155550123",
    "createdAt": "2026-12-26T10:00:00.000Z",
    "updatedAt": "2026-12-26T10:00:00.000Z"
  },
  "tokens": { "tokenType": "Bearer", "accessToken": "...", "accessTokenExpiresIn": 900, "refreshToken": "...", "refreshTokenExpiresAt": "..." }
}
```

| Error | When |
|---|---|
| `409 CONFLICT` | Email or phone already registered; `details` says which |

### `POST /api/v1/auth/login`

Signs in with **either** email or phone, plus the password.

| Field | Required | Rules |
|---|---|---|
| `email` | one of the two | Do not send together with `phone` |
| `phone` | one of the two | International format, or national format with `country` |
| `country` | only for national phone numbers | ISO code |
| `password` | yes | |

With email:

```bash
curl -X POST "$BASE_URL/api/v1/auth/login" \
  -H "X-API-Key: $API_KEY" \
  -H "Content-Type: application/json" \
  -d '{ "email": "jane@example.com", "password": "correct horse" }'
```

With phone:

```bash
curl -X POST "$BASE_URL/api/v1/auth/login" \
  -H "X-API-Key: $API_KEY" \
  -H "Content-Type: application/json" \
  -d '{ "phone": "(415) 555-0123", "country": "US", "password": "correct horse" }'
```

**`200 OK`**: same body as [`register`](#post-apiv1authregister).

| Error | When |
|---|---|
| `401 INVALID_CREDENTIALS` | Unknown account or wrong password (deliberately not distinguished) |
| `423 ACCOUNT_LOCKED` | Locked for 15 minutes after 5 wrong passwords (defaults). A password reset unlocks it. |

### `POST /api/v1/auth/refresh`

Exchanges a refresh token for a new access token and a new refresh token.

**Each refresh token works once.** Reusing an old one is treated as theft and revokes every refresh token descended
from that sign-in, so always store the new one and never run two refreshes in parallel.

| Field | Required |
|---|---|
| `refreshToken` | yes |

```bash
curl -X POST "$BASE_URL/api/v1/auth/refresh" \
  -H "X-API-Key: $API_KEY" \
  -H "Content-Type: application/json" \
  -d "{ \"refreshToken\": \"$REFRESH_TOKEN\" }"
```

**`200 OK`**: `{ "tokens": { ... } }` (see [Tokens](#tokens))

| Error | When |
|---|---|
| `401 INVALID_TOKEN` | Token is unknown, expired, revoked or already used: sign in again |

### `POST /api/v1/auth/logout`

Signs out one device by revoking its refresh token. The access token keeps working until it expires, so the client
should discard it. Needs no Bearer token.

| Field | Required |
|---|---|
| `refreshToken` | yes |

```bash
curl -X POST "$BASE_URL/api/v1/auth/logout" \
  -H "X-API-Key: $API_KEY" \
  -H "Content-Type: application/json" \
  -d "{ \"refreshToken\": \"$REFRESH_TOKEN\" }"
```

**`204 No Content`**, also when the token is unknown or already revoked.

### `POST /api/v1/auth/logout-all`

Signs the user out everywhere. All access and refresh tokens stop working immediately, including the one used for
this call. No body.

```bash
curl -X POST "$BASE_URL/api/v1/auth/logout-all" \
  -H "X-API-Key: $API_KEY" \
  -H "Authorization: Bearer $ACCESS_TOKEN"
```

**`204 No Content`**

### `GET /api/v1/auth/me`

Returns the signed-in user's profile.

```bash
curl "$BASE_URL/api/v1/auth/me" \
  -H "X-API-Key: $API_KEY" \
  -H "Authorization: Bearer $ACCESS_TOKEN"
```

**`200 OK`**: `{ "user": { ... } }`, with the same `user` fields as [`register`](#post-apiv1authregister).

### `POST /api/v1/auth/forgot-password`

Emails a 6-digit reset code. By default it is valid for 15 minutes and 5 attempts.

| Field | Required |
|---|---|
| `email` | yes |

```bash
curl -X POST "$BASE_URL/api/v1/auth/forgot-password" \
  -H "X-API-Key: $API_KEY" \
  -H "Content-Type: application/json" \
  -d '{ "email": "jane@example.com" }'
```

**`202 Accepted`**

```json
{ "message": "If an account exists for this email, a reset code has been sent. It expires in a few minutes." }
```

The response is the same whether or not the account exists. A repeat request within 60 seconds also returns `202`
but sends no new email. With `MAIL_TRANSPORT=console`, the code is printed in the service log.

### `POST /api/v1/auth/reset-password`

Sets a new password using the emailed code. Signs the user out everywhere, unlocks a locked account and sends a
confirmation email. It returns no tokens, so call `login` next.

| Field | Required | Rules |
|---|---|---|
| `email` | yes | The address the code was sent to |
| `code` | yes | 6 digits, sent as a string |
| `newPassword` | yes | Same rules as `register`; must differ from the current password |
| `confirmPassword` | yes | Must equal `newPassword` |

```bash
curl -X POST "$BASE_URL/api/v1/auth/reset-password" \
  -H "X-API-Key: $API_KEY" \
  -H "Content-Type: application/json" \
  -d '{
    "email": "jane@example.com",
    "code": "123456",
    "newPassword": "battery staple",
    "confirmPassword": "battery staple"
  }'
```

**`200 OK`**

```json
{ "message": "Password has been reset. Please sign in with your new password." }
```

| Error | When |
|---|---|
| `400 INVALID_RESET_CODE` | Code is wrong, expired, already used or out of attempts, or the email is unknown |

### `POST /api/v1/auth/change-password`

Changes the password of a signed-in user. All existing sessions are signed out, and the response contains new tokens
for this device.

| Field | Required | Rules |
|---|---|---|
| `currentPassword` | yes | |
| `newPassword` | yes | Same rules as `register`; must differ from the current password |
| `confirmPassword` | yes | Must equal `newPassword` |

```bash
curl -X POST "$BASE_URL/api/v1/auth/change-password" \
  -H "X-API-Key: $API_KEY" \
  -H "Authorization: Bearer $ACCESS_TOKEN" \
  -H "Content-Type: application/json" \
  -d '{
    "currentPassword": "battery staple",
    "newPassword": "purple monkey",
    "confirmPassword": "purple monkey"
  }'
```

**`200 OK`**

```json
{
  "message": "Password changed. Other sessions were signed out.",
  "tokens": { "tokenType": "Bearer", "accessToken": "...", "accessTokenExpiresIn": 900, "refreshToken": "...", "refreshTokenExpiresAt": "..." }
}
```

A wrong `currentPassword` returns `400 VALIDATION_ERROR` with `details` on that field.

---

## Subscriptions

Design and Google Play setup: [SUBSCRIPTIONS.md](SUBSCRIPTIONS.md).

> **Known issue (2026-12-26):** `src/container.ts` currently passes an empty provider list (`verifiers: []`) to the
> subscription service. Until that is fixed, `plans` returns `"providers": []` and every `purchase` fails with
> `400 VALIDATION_ERROR` "Payment provider not available", whatever the environment settings. The sections below
> describe the intended behaviour.

### `GET /api/v1/subscriptions/plans`

Lists the plans and the payment providers this server accepts. Needs no signed-in user.

```bash
curl "$BASE_URL/api/v1/subscriptions/plans" \
  -H "X-API-Key: $API_KEY"
```

**`200 OK`**

```json
{
  "plans": [
    { "id": "six_months", "title": "6 months", "priceUsd": 10, "durationMonths": 6, "lifetime": false, "productId": "callblocker_6_months", "storeType": "subs" },
    { "id": "one_year", "title": "1 year", "priceUsd": 15, "durationMonths": 12, "lifetime": false, "productId": "callblocker_1_year", "storeType": "subs" },
    { "id": "lifetime", "title": "Lifetime", "priceUsd": 20, "durationMonths": null, "lifetime": true, "productId": "callblocker_lifetime", "storeType": "in-app" }
  ],
  "providers": ["google_play"]
}
```

### `GET /api/v1/subscriptions/me`

Returns the user's subscription status and how often the app should ask again.

```bash
curl "$BASE_URL/api/v1/subscriptions/me" \
  -H "X-API-Key: $API_KEY" \
  -H "Authorization: Bearer $ACCESS_TOKEN"
```

**`200 OK`**

```json
{
  "subscription": {
    "status": "active",
    "planId": "one_year",
    "expiresAt": "2027-12-26T10:00:00.000Z",
    "lifetime": false,
    "autoRenewing": true,
    "provider": "google_play"
  },
  "sync": { "interval": { "value": 1, "unit": "hour" }, "intervalSeconds": 3600 },
  "accountToken": "<64 hex characters>",
  "serverTime": "2026-12-26T10:00:00.000Z"
}
```

| Field | Meaning |
|---|---|
| `subscription.status` | `active`, `expired` or `none` (never purchased) |
| `subscription.expiresAt` | `null` for lifetime, and when there is no subscription |
| `sync.intervalSeconds` | Call this endpoint again after this many seconds |
| `accountToken` | Pass to Google Play as `obfuscatedAccountId` to bind the purchase to this account |

### `POST /api/v1/subscriptions/purchase`

Verifies a store purchase and activates the plan. Sending the same token again for the same account is safe and
returns the current status, which is how "Restore purchases" works.

| Field | Required | Rules |
|---|---|---|
| `planId` | yes | `six_months`, `one_year` or `lifetime` |
| `provider` | yes | `google_play`, or `sandbox` for development |
| `purchaseToken` | yes | 10–4096 characters. Sandbox tokens are `sandbox_` plus 16–128 letters, digits, `_` or `-` |

`sandbox` charges nothing. It needs `PAYMENTS_SANDBOX_ENABLED=true`, which is refused in production.

```bash
curl -X POST "$BASE_URL/api/v1/subscriptions/purchase" \
  -H "X-API-Key: $API_KEY" \
  -H "Authorization: Bearer $ACCESS_TOKEN" \
  -H "Content-Type: application/json" \
  -d '{
    "planId": "one_year",
    "provider": "sandbox",
    "purchaseToken": "sandbox_test_purchase_0001"
  }'
```

**`200 OK`**: same body as [`GET /subscriptions/me`](#get-apiv1subscriptionsme).

| Error | When |
|---|---|
| `400 VALIDATION_ERROR` | Invalid field, or the provider is not enabled on this server |
| `400 PURCHASE_INVALID` | Token not recognised, wrong plan, cancelled, refunded or expired |
| `403 PURCHASE_INVALID` | Purchase was made for a different account |
| `409 PAYMENT_PENDING` | Payment not completed yet: retry later |
| `409 PURCHASE_ALREADY_USED` | Token already redeemed by another account |
| `503 PAYMENT_PROVIDER_UNAVAILABLE` | Google Play could not be reached: retry later |

---

## Rule sync

Backs up the user's call-blocking rules so they survive a reinstall or a new phone.

### `GET /api/v1/sync/rules`

Returns the rules saved for the account.

```bash
curl "$BASE_URL/api/v1/sync/rules" \
  -H "X-API-Key: $API_KEY" \
  -H "Authorization: Bearer $ACCESS_TOKEN"
```

**`200 OK`** (`updatedAt` is `null` if nothing was ever saved)

```json
{
  "rules": [
    { "type": "PREFIX", "countryIso": "US", "anyCountry": false, "pattern": "800", "label": "Telemarketers", "enabled": true }
  ],
  "updatedAt": "2026-12-26T10:00:00.000Z"
}
```

### `POST /api/v1/sync/rules`

Uploads the device's rules and returns the resulting list.

| `mode` | Effect | Use it |
|---|---|---|
| `merge` | Combines saved and uploaded rules; the upload wins on conflicts | After sign-up or sign-in |
| `replace` | The upload becomes the whole list, so **rules missing from it are deleted** | After an edit on the device |

`rules` is an array of at most 2,000 items:

| Field | Required | Rules |
|---|---|---|
| `type` | yes | `EXACT`, `PREFIX`, `SUFFIX` or `CONTAINS` |
| `countryIso` | yes | Two-letter code, required even when `anyCountry` is `true` |
| `anyCountry` | yes | `true` applies the rule to every country |
| `pattern` | yes | 1–30 characters: digits, spaces and `( ) + . -` |
| `label` | no | Up to 60 characters; default `null` |
| `enabled` | no | Default `true` |

Two rules are the same when type, country and digits match, so `800` and `8-0-0` are one rule.

```bash
curl -X POST "$BASE_URL/api/v1/sync/rules" \
  -H "X-API-Key: $API_KEY" \
  -H "Authorization: Bearer $ACCESS_TOKEN" \
  -H "Content-Type: application/json" \
  -d '{
    "mode": "merge",
    "rules": [
      {
        "type": "PREFIX",
        "countryIso": "US",
        "anyCountry": false,
        "pattern": "800",
        "label": "Telemarketers",
        "enabled": true
      }
    ]
  }'
```

**`200 OK`**: same body as [`GET /sync/rules`](#get-apiv1syncrules).

---

## Admin

Needs `X-Admin-Key` as well as `X-API-Key`. The API key selects which tenant is read or changed. If
`ADMIN_API_KEY_HASHES` is empty, these endpoints return `404`.

### `GET /api/v1/admin/subscription-sync-interval`

Returns how often this tenant's apps re-check their subscription status.

```bash
curl "$BASE_URL/api/v1/admin/subscription-sync-interval" \
  -H "X-API-Key: $API_KEY" \
  -H "X-Admin-Key: $ADMIN_KEY"
```

**`200 OK`**

```json
{ "interval": { "value": 1, "unit": "hour" }, "intervalSeconds": 3600 }
```

### `PUT /api/v1/admin/subscription-sync-interval`

Changes the interval. Apps pick it up the next time they call `GET /subscriptions/me`.

| Field | Required | Rules |
|---|---|---|
| `value` | yes | Whole number, 1–1000 |
| `unit` | yes | `minute`, `hour`, `day`, `month` (30 days) or `year` (365 days) |

The total must not exceed 1 year.

```bash
curl -X PUT "$BASE_URL/api/v1/admin/subscription-sync-interval" \
  -H "X-API-Key: $API_KEY" \
  -H "X-Admin-Key: $ADMIN_KEY" \
  -H "Content-Type: application/json" \
  -d '{ "value": 15, "unit": "minute" }'
```

**`200 OK`**

```json
{ "interval": { "value": 15, "unit": "minute" }, "intervalSeconds": 900 }
```
