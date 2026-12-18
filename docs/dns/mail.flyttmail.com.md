# DNS plan: `mail.flyttmail.com` (FlyttMail sending domain)

Decided 2026-12-18 by the product owner: FlyttMail sends from and signs with **`mail.flyttmail.com`**. See [ONBOARDING_REGISTER.md](../ONBOARDING_REGISTER.md) `N-01`–`N-03`, `S-10`.

**Before anything here works:**
- `flyttmail.com` must be registered to the business (`B-07`) and clear the trademark check (`L-06`).
- You need access to edit its DNS (`N-01`).

Nothing below is published yet.

## Names

| Name | Purpose |
|------|---------|
| `mail.flyttmail.com` | FlyttMail's own DKIM domain (`PLATFORM_DKIM_DOMAIN`): the second signature on every message. This is the domain registered with Yahoo's Complaint Feedback Loop and Gmail Postmaster Tools. |
| `mta1.mail.flyttmail.com` | First MTA host: `MTA_HOSTNAME`, its HELO name, PTR and TLS certificate, and `BOUNCE_MX_HOST`. The feedback-loop address is `fbl@mta1.mail.flyttmail.com`. |
| `_spf.mail.flyttmail.com` | SPF include for customer domains (`SPF_INCLUDE=include:_spf.mail.flyttmail.com`) |

## Records

| Name | Type | Value | Status |
|------|------|-------|--------|
| `mta1.mail.flyttmail.com` | A | the MTA's IPv4 | Waits for the server (`A-04`, `A-08`, `I-04`) |
| PTR of that IPv4 (Hetzner Robot → IPs → rDNS) | PTR | `mta1.mail.flyttmail.com` | Waits for the server |
| `mta1.mail.flyttmail.com` | TXT | `v=spf1 a -all` | With the A record. SPF for the HELO name, which receivers check for bounces, whose sender is empty. |
| `_spf.mail.flyttmail.com` | TXT | `v=spf1 ip4:<MTA IPv4> -all`. Add `include:amazonses.com` before `-all` if `D-23` keeps SES as the fallback relay. | Waits for the server |
| `fm1._domainkey.mail.flyttmail.com` | TXT | Production key: printed by `npm run dkim-keygen -- mail.flyttmail.com fm1 <file>` when it is generated for OpenBao | Waits for production OpenBao (WP 0.4) |
| `stg1._domainkey.mail.flyttmail.com` | TXT | `v=DKIM1; k=rsa; p=MIIBIjANBgkqhkiG9w0BAQEFAAOCAQ8AMIIBCgKCAQEAlDqp2SteZvsfdw5Vbgn6j7S7XPl/CptX7YuZPJbcFGooCAAGK+WRYtS1T968II9Hfh6qLXbZYKJJI4/M51DsnmzvwwoiM+6WztqEib1511gdya1iULD4fwm+MJMC0hhC+VIlIatD+O/QNzsPGxoklQ1venWs8jdO/zt6Aw58flnBz84AACQwTERjC4UB6xqwX/gWrkwUWfW6eBbKbY6me73c0thMvslk034y+z6Mr41b/GCusEtzSVQmWKNlMf9+3ISmgO82H1NqrO/t4EdNyvRxOOtt8eprE0BLt/yiFoZQu/PRBpyHQJt4tkXrLuA0FR16nPyEUjU99KLY+R1lDQIDAQAB` | Staging key, live in DEPLOYPRO `flyttmail-staging` since 2026-12-18. Publish whenever DNS is available. |
| Each extra sending IP (`IP_POOLS`): `mta2.mail.flyttmail.com`, `mta3…` | A, PTR, TXT | As for `mta1`: the A record, the PTR back to the name, and `v=spf1 a -all`. Also add `ip4:<that IPv4>` to `_spf.mail.flyttmail.com`. | Only when a second IP is added (Stage 5). Publish before the IP sends. |
| `_dmarc.mail.flyttmail.com` | TXT | `v=DMARC1; p=none; rua=mailto:<reports address>` | Reports address: `N-04`. Tighten to `p=reject` once nothing unexpected sends as this domain. |

- **Long TXT values.** The DKIM values are longer than 255 characters. Most DNS providers split them into several strings automatically; if yours does not, split the value into quoted strings of at most 255 characters each.
- **Private key.** Only the public key is in this file. The staging private key exists only in DEPLOYPRO's encrypted, write-only settings; the local copy used to set it was deleted. To replace it, generate a new key under a new selector (for example `stg2`), publish that record, then switch `PLATFORM_DKIM_SELECTOR`.

## What customers publish

The API lists these for each customer domain (`POST /v1/domains`) from the settings above:
- DKIM: `<selector>._domainkey.<their domain>`, with their own key;
- SPF: `include:_spf.mail.flyttmail.com`;
- bounces: `bounces.<their domain>` MX 10 `mta1.mail.flyttmail.com`.

## Settings that use these names

| Where | Setting | Value |
|-------|---------|-------|
| MTA host `/etc/flyttmail/mta.env` | `MTA_HOSTNAME` | `mta1.mail.flyttmail.com` |
| App (DEPLOYPRO env) | `PLATFORM_DKIM_DOMAIN` / `PLATFORM_DKIM_SELECTOR` | `mail.flyttmail.com` / `stg1` (staging), `fm1` (production) |
| App | `SPF_INCLUDE` | `include:_spf.mail.flyttmail.com` (set on staging) |
| App | `BOUNCE_MX_HOST` | `mta1.mail.flyttmail.com` (set on staging) |
| App | `SMTP_HOST` / `SMTP_USER` | `mta1.mail.flyttmail.com` / `flyttmail@mta1.mail.flyttmail.com` (when the MTA exists) |

## Registrations once mail flows

| Where | What to register |
|-------|------------------|
| Google Postmaster Tools | `mail.flyttmail.com` (Google gives a TXT record to verify it) |
| Yahoo Complaint Feedback Loop | DKIM domain `mail.flyttmail.com`; report address `fbl@mta1.mail.flyttmail.com` |
| Microsoft SNDS and JMRP | The MTA IPv4; report address `fbl@mta1.mail.flyttmail.com` |
