# packages/domains/

Sending domains: the DKIM key, the DNS records a customer publishes, and the check of those records, on request (the
API's `POST /v1/domains/{id}/verify`) and on a schedule (the scheduler). Ported from the prototype's
`prototype/src/services/domains.ts`.

- **Work package:** WP 1.2 ([Implementation Register](/docs/IMPLEMENTATION_REGISTER.md))
- **Used by:** [`apps/api`](../../apps/api/README.md) (the domain operations of the contract) and
  [`services/scheduler`](../../services/scheduler/README.md) (the re-check).

## The records

The delivery worker sends with the VERP return path `bounce+<email id>@<return_path_subdomain>.<domain>` and signs
with DKIM as `<domain>`, so the records are:

| Purpose | Type | Name | Value | Required |
|---------|------|------|-------|----------|
| `dkim` | TXT | `<selector>._domainkey.<domain>` | `v=DKIM1; k=rsa; p=<2048-bit public key>` | yes |
| `spf` | TXT | `<return_path_subdomain>.<domain>` | `v=spf1 <SPF_INCLUDE> ~all` | yes |
| `return_path` | MX 10 | `<return_path_subdomain>.<domain>` | `BOUNCE_MX_HOST` (the MTA that takes bounces) | yes |
| `dmarc` | TXT | `_dmarc.<domain>` | `v=DMARC1; p=none;` (a start; the customer's own policy is fine) | no |

SPF is on the return-path subdomain, not the domain itself: that is the envelope sender receivers check, it aligns
with the From domain under DMARC's relaxed rule, and the customer's own SPF record is left alone. The return-path
subdomain is `bounces` unless chosen at creation. The selector is `fm<yyyymm><4 hex>`, new for every key.

## The check

Each record is looked up at once (the system resolver, 3 s and 2 tries per lookup):

| Record | Found when |
|--------|-----------|
| DKIM | Exactly one DKIM key at the name, RSA, with this `p=` (tag order, spacing and extra tags do not matter) |
| SPF | Exactly one SPF record at the name (two is a permanent error for receivers) containing the `include:` mechanism as a whole term |
| Return path | An MX at the name whose host is `BOUNCE_MX_HOST` (case and trailing dot ignored) |
| DMARC | Exactly one `v=DMARC1` record |

"No such name" and "no such record" mean the record is missing. A resolver that times out or fails (`ETIMEOUT`,
`ESERVFAIL`, `EREFUSED`, …) decides nothing about that record.

| Required records | Before | Result (`domain_verifications.result`) | Status after |
|------------------|--------|-----------------------------------------|--------------|
| All found | any | `verified` | `verified` (`verified_at` is when it first verified) |
| One missing | `verified` | `dns_changed`, and the security event `domain.dns_changed` (warning) | `failed`: sending stops |
| One missing | otherwise | `failed` | `failed` |
| None missing, one unanswered | `verified` | `temporary_failure` | stays `verified`: a DNS outage does not stop mail |
| None missing, one unanswered | otherwise | `temporary_failure` | `temporary_failure` |

An unanswered record keeps the status it had. Every check is kept in `domain_verifications`, with the status before;
a check that changes the domain's standing is announced to webhooks by the database (migration 0007):
`domain.verified` (from any other status), `domain.failed` (newly), `domain.dns_changed`.

DNS is asked outside any transaction; the result is then written with the domain row locked, so a request and the
scheduler checking at once record two checks but announce a change once.

## The schedule

`checkDueDomains` (run by the scheduler every minute, as `flyttmail_service`) claims domains whose `next_check_at` has
come with `FOR UPDATE SKIP LOCKED`, moving it 5 minutes ahead first (a lease), and checks them. After a check:

| Case | Next check |
|------|-----------|
| DNS did not answer | In 1 hour |
| Verified | In 24 hours |
| Not verified, added less than 72 hours ago (records being published) | In 1 hour |
| Not verified, older | In 24 hours |

A new domain is first checked 10 minutes after it is added. Deleted domains are not checked.

## Test

```bash
npm test --workspace @flyttmail/domains
```

4 tests, no database or network: domain names (normalised, IDNs to punycode, reserved and malformed names refused),
the records and the DKIM key, each check against a scripted resolver (including timeouts), and the table above. The
database part (claims, locks, webhooks, sending) is tested end to end in
[`apps/api/test/domains.test.ts`](../../apps/api/test/domains.test.ts).
