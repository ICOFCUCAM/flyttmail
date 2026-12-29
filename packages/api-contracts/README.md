# packages/api-contracts/

The API contracts of FlyttMail, and the contract tests generated from them.

- **Work package:** WP 0.9 ([Implementation Register](../../docs/IMPLEMENTATION_REGISTER.md))
- **Acceptance criteria:** AC-2.16 (contract tests for `/v1` and `/api/resend/v1`); prepares AC-2.04 (the official
  Resend Node.js SDK works unchanged)
- **Status:** contract v1.2.1, **approved** by the product owner (v1.0, v1.1 and v1.2 on 2026-12-18: v1.1 adds
  `replayWebhookDelivery`, WP 2.3; v1.2 adds the message log, WP 1.8; v1.2.1 on 2026-12-29 rewords the id header
  for white label). Nothing serves these APIs yet. WP 2.1 builds the native API against
  `flyttmail-v1.yaml`, and WP 2.7 builds the Resend-compatible namespace against `resend-v1.yaml`.

| File | What it is |
|------|------------|
| [`openapi/flyttmail-v1.yaml`](openapi/flyttmail-v1.yaml) | Native API, `/v1`. OpenAPI 3.1: 24 paths, 37 operations, webhook payload, error shape |
| [`openapi/resend-v1.yaml`](openapi/resend-v1.yaml) | Resend-compatible namespace, `/api/resend/v1` (plan §3.6, Layer A). OpenAPI 3.1: 16 paths, 29 operations, 2 webhook payloads, Resend's error shape |
| [`src/contract.ts`](src/contract.ts) | Loads a contract and builds validators, the example list and a mock server from it |
| [`tests/spec.test.ts`](tests/spec.test.ts) | Document checks: validity, completeness, examples against schemas, consistency with the database |
| [`tests/resend-sdk.test.ts`](tests/resend-sdk.test.ts) | The official Resend SDK (`resend@6.48.0`) run unchanged against the `resend-v1` contract |
| [`tests/native.test.ts`](tests/native.test.ts) | One generated round trip per native operation, plus native webhook signatures |

## Run

```bash
npm test --workspace=packages/api-contracts
```

```bash
npm run typecheck --workspace=packages/api-contracts
```

No database, network or credentials are needed.

## What the tests prove, and what they do not

They prove:

1. Both documents are valid OpenAPI 3.1, and every `$ref` resolves.
2. Every operation has a unique `operationId`, a JSON success example, and documented `401` and `403` responses.
   Every error response uses the document's single `Error` schema.
3. Every example (request, response and webhook payload) validates against its own schema.
4. The native state values equal the database `CHECK` constraints in `database/migrations/0001_initial_schema.sql`.
   This covers message, recipient, DNS-record, domain, webhook-delivery and stream states. If the schema and the
   contract drift apart, a test fails.
5. **The Resend SDK runs against the contract.** For each of the 29 operations, the SDK makes exactly one request.
   The mock server finds no contract violation in it (path, method, auth header, parameters, body schema with
   `additionalProperties: false`). The SDK returns the documented example as `data`, with `error: null`.
6. For every documented error status (97 cases), the SDK returns the error body unchanged as `error`.
7. `Idempotency-Key` and `x-batch-validation` reach the server, and attachments arrive base64-encoded.
8. Webhooks signed by the documented scheme pass the SDK's own `webhooks.verify()` and the `standardwebhooks`
   reference library. A changed body, a wrong secret or a stale timestamp is rejected. The two-signature header
   used during secret rotation is accepted with either secret.
9. A self-check shows that the mock server rejects 8 kinds of non-conforming request. A green run is therefore
   not a mock that accepts everything.

They do **not** prove:

- **That Resend itself behaves as `resend-v1.yaml` says.** The shapes come from the SDK's type definitions and
  code, not from recorded Resend traffic. The reference run against Resend is part of WP 2.7 and needs onboarding
  item `A-09`. Until it passes, no "drop-in compatible" claim may be made (plan §3.6).
- That any server implements these contracts. When WP 2.1 and WP 2.7 exist, the same generated requests run
  against the real API instead of the mock.

## Contract decisions

Approved by the product owner on 2026-12-18 with contract v1.0. Changing one needs a new contract version and PO approval.

| ID | Decision | Reason |
|----|----------|--------|
| CD-01 | The native send returns `202` with `status: accepted`, only after the commit. An idempotent replay returns `200` with `Idempotency-Replayed: true` | Plan §3.4: states never claim more than the evidence shows; persist before acknowledging |
| CD-02 | The Resend namespace returns the codes Resend returns (`200` for a send) | Applications and SDK users see the same behaviour as on Resend |
| CD-03 | Native error body `{ error: { code, message, request_id, details? } }`, with a closed list of stable codes. The Resend namespace uses Resend's `{ statusCode, name, message }` | The SDK surfaces the Resend body unchanged, so it must match exactly |
| CD-04 | **Both surfaces sign webhooks with Standard Webhooks** (`webhook-id`, `webhook-timestamp`, `webhook-signature: v1,<base64>`) | The Resend SDK verifies this scheme, so one signer serves both surfaces |
| CD-05 | `webhook-id` is the event id and stays the same on every retry | Receivers de-duplicate at-least-once delivery |
| CD-06 | Ids are UUIDs. Lists page with `limit` plus `after`/`before` and return `{ object: "list", data, has_more }` | Matches the database (uuid keys) and Resend's list shape |
| CD-07 | Native timestamps are ISO 8601 UTC. The Resend namespace keeps Resend's format | Compatibility only where it is needed |
| CD-08 | Within `/v1`, changes are additive only; clients ignore unknown fields | Lets the SDKs of WP 2.9 stay compatible across releases |

**Proposed values to confirm in WP 2.4:** the webhook secret-rotation overlap (24 h) and the receiver timestamp
tolerance (5 min). These are marked **proposed** in the documents.

**v1.1 (approved by the product owner on 2026-12-18):** `replayWebhookDelivery`,
`POST /v1/webhooks/{id}/deliveries/{delivery_id}/replay`. It queues a `succeeded` or `failed` delivery again with the
body and `webhook-id` of its first attempt (CD-05), signed afresh; a delivery still `pending` or `retrying` is `409
invalid_state`. A new operation, so additive (CD-08). The operator routes of WP 2.3 (`/admin/webhook-deliveries/{id}/replay`,
`/admin/webhooks/{id}/replay-failed`) remain for support.

**v1.2 (approved by the product owner on 2026-12-18):** the message log (WP 1.8). `listEmails` gains the filters
`recipient`, `from`, `tag` (`name:value`), `subject` (contains) and `accepted_after`/`accepted_before`; `getEmail`
gains `attempts` (each delivery attempt per provider: outcome, SMTP stage, reply, and each recipient's answer); and
`listActivity` (`GET /v1/activity`, as the prototype's; `/v1/events` is product-event ingestion) is the organization's
email event feed, newest first, by `type`, `email_id` or `recipient`.
Additive (CD-08): new optional parameters, a new field, a new operation.

**v1.2.1 (approved by the product owner on 2026-12-29):** wording only. The conventions say every email carries
its id in `X-Flyttmail-Id`, or in `X-<prefix>-Id` on an installation with its own `HEADER_PREFIX` (white label), and
that headers in either namespace cannot be given in a send. No operation, parameter or schema changes.

## Mapping notes (Resend namespace → FlyttMail model)

- `last_event` folds FlyttMail's 13 message states into Resend's 12 values. `accepted`, `queued` and `sending`
  become `queued`; `deferred` becomes `delivery_delayed`. `delivery_uncertain` becomes `sent`, because the provider
  may have accepted the message (plan §3.7).
- API keys use a platform-native equivalent. `full_access` maps to scope `full_access`, `sending_access` to
  `emails:send`, and `domain_id` gives a domain-scoped key. Tokens start `fm_`.
- DNS records are returned in Resend's shape. `dkim` becomes `DKIM`; `spf` and `return_path` become `SPF`;
  `mx_inbound` becomes `Receiving`; `tracking` becomes `Tracking`. The recommended DMARC record appears only in the
  native API.
- `region` is accepted and echoed back; FlyttMail maps it to its own data residency (`D-05`).
- Resend resources outside Layer A are listed in `x-flyttmail-out-of-scope` at the top of `resend-v1.yaml`, with
  the work package that would add each one.

## Differences between the prototype's `/v1` and this contract

Found **by reading** `prototype/src/routes/*.ts` and `prototype/src/worker.ts`; no test was run against the
prototype. WP 2.1 ports the code to the contract, not the other way round.

| Area | Prototype | Contract |
|------|-----------|----------|
| Send response | `202 { id, status: "queued" \| "scheduled" }`; replay `200 { …, idempotent_replay: true }` | `202 { object, id, status: "accepted", scheduled_at }`; replay `200` + `Idempotency-Replayed` header (CD-01) |
| Same idempotency key, different body | Returns the first email (body not compared) | `409 idempotency_conflict` |
| Batch response | `{ data: [{ id, status }] }` | `{ object: "list", data: [EmailAccepted] }` |
| Error body | `{ error: { code, message } }` with free-form codes (`not_scheduled`, `not_cancelable`, `conflict`, `bad_request`, `internal_error`) | Adds `request_id` and `details`; closed code list (`invalid_state` replaces `not_scheduled`, `not_cancelable` and `conflict`) |
| Email fields | `status`, `attempts`, `last_error`, `provider`, `created_at`, embedded `events` | `status` from the 13 plan states, `stream`, `accepted_at`, `recipients[]`; events via `GET /emails/{id}/events`; provider details are internal |
| Lists | `{ data, has_more, next_before }` (timestamp cursor); some lists unpaged | `{ object: "list", data, has_more }` with id cursors on every list |
| Domain records | `{ purpose, type, name, value, priority?, required, status }` | Same shape; DNS `purpose` values from the database |
| API key permissions | `full` / `sending` | Same values, plus `expires_at` and `status` |
| Webhook create | `{ url, events }` → `201 { id, url, events, secret }`; `events` defaults to `["*"]` | `{ url, events }` (required) → `201` with `signing_secret` |
| Webhook signature | `flyttmail-signature: t=<ts>,v1=<hex HMAC of "ts.body">` plus `flyttmail-event` and `flyttmail-delivery` | Standard Webhooks (CD-04) |
| Webhook secret storage | Plain text in the database | Secret store; reference only (`S-09`) |
| Revoke API key | `{ id, revoked: true }` | `{ object, id, deleted: true }` |
| Not in the contract yet | `/v1/audiences…`, `/v1/broadcasts…`, `/v1/automations…`, `/v1/analytics`, `/v1/activity` | Contract v1.1 (see `x-flyttmail-out-of-scope`) |
