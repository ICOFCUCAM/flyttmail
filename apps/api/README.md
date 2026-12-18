# apps/api/

NestJS modular monolith: REST API `/v1`, Resend-compatible `/api/resend/v1`, SMTP ingress, admin module (plan §3.3).

- **Work package:** WPs 1.1–1.9, 2.7 ([Implementation Register](/docs/IMPLEMENTATION_REGISTER.md))
- **Prototype source to port:** `prototype/src/server.ts`, `prototype/src/routes/*`, `prototype/src/smtp-relay.ts`
- **Status:** WP 1.1 in progress. The first slice is built and tested: accounts, API keys, authentication, rate
  limits and quotas on NestJS 12 (Fastify) and PostgreSQL. It is not deployed: staging still runs the prototype.

## What is built (WP 1.1, first slice)

| Area | Behaviour | Contract |
|------|-----------|----------|
| Health | `GET /health` checks the database; `503 service_unavailable` if it cannot be reached | — |
| Request ids | Every response, errors included, carries `X-Request-Id` (`req_…`). A client-supplied id is never used | all |
| Errors | Every error has the contract shape `{ error: { code, message, request_id, details? } }`. Internal errors are logged, never echoed. Unparseable JSON is `400 bad_request`; a body over the limit (`BODY_LIMIT_BYTES`, default 40 MB for attachments) is `413 payload_too_large`; unknown routes are `404 not_found` | `Error` |
| Authentication | `Authorization: Bearer fm_live_…` or `fm_test_…`. Only the SHA-256 hash of a key is looked up, through `flyttmail.authenticate_api_key()`. Revoked, expired, suspended keys and closed organizations get `401` | all |
| Scopes | A key has `full_access` or `emails:send` (the contract's `full` and `sending`). A sending key on another route gets `403 forbidden` with `reason_code: scope_required` | `createApiKey` |
| Organization status | `suspended`: reads (`GET`, `HEAD`) still work, writes get `403` with `reason_code: organization_suspended`. `closed`: `401` | — |
| Rate limits | The plan's requests per second, per API key, as a token bucket. Over the limit: `429 rate_limited` with `Retry-After` (seconds, at least 1) | every authenticated operation |
| Quotas | `QuotaService.reserve()` takes emails from the plan's daily and monthly quotas inside the caller's transaction, under a per-organization advisory lock, so concurrent sends never exceed the quota. Over: `429 quota_exceeded` with `reason_code: daily_quota` or `monthly_quota` and `Retry-After` until the UTC day or month ends. `release()` gives emails back. The send API (WP 1.3) calls it | `sendEmail`, `sendBatch` |
| API keys | `POST /v1/api-keys` (token shown once), `GET /v1/api-keys` (newest first; `limit`, `after`, `before`), `DELETE /v1/api-keys/{id}` (a key cannot revoke itself: `409 invalid_state`). Each create and revoke writes a security event | `createApiKey`, `listApiKeys`, `revokeApiKey` |
| Account | `GET /v1/account`: plan, status, limits and usage | `getAccount` |
| Operator | `POST /admin/organizations` (creates the organization and its first full-access key), `GET /admin/organizations`, `PATCH /admin/organizations/{id}` (plan, status, reason; suspend, reinstate and close write security events). Needs `Authorization: Bearer <ADMIN_TOKEN>`, compared in constant time | not public |

Tenant isolation is the database's job: every tenant request runs in a transaction as `flyttmail_app` with
`flyttmail.organization_id` set (`withTenant`), so row-level security hides other organizations' rows. Another
organization's key is `404`, never `403`. Key lookup goes through the security-definer function `authenticate_api_key()`, which returns only the key's own organization. Only the operator routes use `flyttmail_service`, because creating an organization is something RLS cannot allow.

## Known limits of this slice

- **Rate limits are per process.** Two API replicas would each allow the full rate. They move to Redis with the
  queue core (WP 1.9, needs `I-02`).
- **Plan limits are proposed.** `database/migrations/0002_plan_limits.sql` fills in the daily limits, requests per
  second and domain counts the plans were missing. They wait on pricing (`B-01`).
- **Not deployed.** Running it on staging needs PostgreSQL hosting (`I-01`/`D-11`, WP 0.2).

## Run

```bash
npm run build --workspace @flyttmail/api
```

```bash
DATABASE_URL=postgres://flyttmail_app_login@db/flyttmail DATABASE_SERVICE_URL=postgres://flyttmail_service_login@db/flyttmail ADMIN_TOKEN=… npm start --workspace @flyttmail/api
```

| Variable | Required | Meaning |
|----------|----------|---------|
| `DATABASE_URL` | yes | Connection for tenant requests; must act as `flyttmail_app` (RLS applies) |
| `DATABASE_APP_ROLE` | no | Role to `SET ROLE` to on connect, when the login role is not `flyttmail_app` itself |
| `DATABASE_SERVICE_URL` | yes | Connection for the operator routes; acts as `flyttmail_service` |
| `DATABASE_SERVICE_ROLE` | no | As `DATABASE_APP_ROLE`, for the service connection |
| `ADMIN_TOKEN` | no | At least 32 characters. Without it the operator routes always answer `401` |
| `PORT`, `HOST` | no | Default `3000`, `0.0.0.0` |
| `BODY_LIMIT_BYTES` | no | Largest request body; default 40 MB |
| `NODE_ENV` | no | `production` issues `fm_live_` keys; anything else `fm_test_` |

Secrets come from the environment only; in production from OpenBao (WP 0.4). Never commit them.

## Test

```bash
DATABASE_ADMIN_URL=postgres://postgres:…@127.0.0.1:5432/postgres npm test --workspace @flyttmail/api
```

The tests need a PostgreSQL 16 superuser URL. Each run creates a throwaway database and roles
(`@flyttmail/database/testing`), applies all migrations, and drops them afterwards. Without `DATABASE_ADMIN_URL` the
suite is skipped and says so; CI fails any run with a skipped suite. Every response is checked against the approved
contract (`packages/api-contracts`).

12 tests: health and errors, authentication, operator provisioning, the API key lifecycle, validation, tenant
isolation, paging, account limits, rate limits, organization status, expired and suspended keys, and quotas under
130 concurrent reservations. Mutation checks: running tenant requests with the `BYPASSRLS` role, removing the quota
lock, ignoring the rate limit, and skipping the scope check each make tests fail.
