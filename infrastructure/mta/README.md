# FlyttMail MTA (own sending, ADR-006)

The FlyttMail API hands every message to its **own Postfix hosts** on Hetzner dedicated servers.
Those hosts deliver it directly to each recipient's mail server, and they send every delivery
result back to the API. This directory provisions one such host. WP 1.5 in the
[execution plan](../../docs/EXECUTION_PLAN.md).

```
FlyttMail API / workers (DEPLOYPRO)                     Hetzner dedicated server (this directory)
  DKIM-signs, sets Return-Path            port 587       Postfix
  bounce+<email id>@bounces.<domain>  ─── TLS + SASL ──▶   queue, retries (3 days), direct to MX ──▶ recipient MX
  asks for DSN (SUCCESS,FAILURE,DELAY)     source-IP list                                    │
                                                                                             │ async bounce
  POST /feedback/mta/<token>  ◀── dsn-forward (pipe) ◀──  DSNs from Postfix, port 25 ◀────────┘ (MX of bounces.<domain>)
  → email.delivered / delivery_delayed / bounced, suppression on 5.x.x
```

## What the host accepts

| Port | From | Accepts | Everything else |
|------|------|---------|-----------------|
| 587 | Only `APP_SOURCE_IPS` (firewall **and** Postfix) | After STARTTLS and SASL login, with the envelope sender `bounce+em_…@bounces.…` | Refused: no TLS (530), wrong password (535), any other sender, any other client IP |
| 25 | Internet | `bounce+em_…@bounces.<domain>` (piped to the API), plus `postmaster@` and `abuse@<MTA_HOSTNAME>` (sent to `MTA_OPS_EMAIL`) | Refused: it is not a relay, and not a mailbox |
| 22 | `ADMIN_SSH_CIDRS` (or anyone, if that is empty) | SSH (keys only) | — |
| 80 | Internet | ACME HTTP-01 challenges for the TLS certificate | — |

Other protections:
- The `Received:` header that would name the API server's address is removed on submission.
  That header is not part of the DKIM signature, which the end-to-end test checks.
- fail2ban (sshd, postfix-sasl) and unattended security upgrades are switched on.
- The API ignores a report (DSN) unless every one of these matches:
  - the email it names, found from the VERP address;
  - that email's sending domain;
  - its envelope id;
  - recipients the email was actually sent to.

  So a forged report cannot suppress anyone. Repeated reports are counted once.

## Before you start (onboarding register)

| Item | What | Why |
|------|------|-----|
| `A-04` | Hetzner account | The server |
| `A-08` | A **dedicated** server (Robot), not a cloud server | Hetzner Cloud blocks outgoing port 25/465. Check with `nc -vz gmail-smtp-in.l.google.com 25` from the server before going further. |
| `I-04` | Its static IPv4 address, plus the right to set reverse DNS on it (Robot → IPs → rDNS) | Receivers check that the PTR, the HELO name and the A record all agree |
| `N-01` | A domain for the host name, e.g. `mta1.<flyttmail sending domain>` | `MTA_HOSTNAME` |
| `D-23` | Keep a fallback relay during IP warm-up? | Decides `DELIVERY_PROVIDERS` in step 6 |

## Steps

1. **Install** Ubuntu 24.04 with `installimage` (Robot rescue system). Log in with SSH keys only, then `apt-get update && apt-get -y upgrade`.
2. **DNS** (at the DNS provider and in Robot):
   - `A` `mta1.<domain>` → the server's IPv4.
   - **PTR** (reverse DNS) of that IPv4 → `mta1.<domain>`. It must match exactly.
   - `TXT` `_spf.<domain>` → `v=spf1 ip4:<IPv4> -all`. Customer domains include it through `SPF_INCLUDE=include:_spf.<domain>`. Add one `ip4:` per MTA host.
   - DMARC for FlyttMail's own domain: `_dmarc.<domain>` → `v=DMARC1; p=none; rua=mailto:<reports address>`. Tighten it after warm-up.
3. **Provision**: copy this directory to the host, then:
   ```bash
   sudo install -d -m 0755 /etc/flyttmail
   sudo cp mta.env.example /etc/flyttmail/mta.env    # then edit it: no secrets in it
   sudo ./provision.sh /etc/flyttmail/mta.env
   ```
   - It installs Postfix, Cyrus SASL, nftables, certbot, fail2ban and unattended-upgrades.
   - It gets a Let's Encrypt certificate for `MTA_HOSTNAME`, through port 80.
   - It writes the Postfix configuration from `files/` and creates the submission login.
   - The password is created on the host and written to `/etc/flyttmail/submission-password` (root only, never printed).
   - Run it again after any change; it is idempotent.
4. **Check the host**:
   - `postconf -n` shows the rendered configuration, and `postfix check` is silent.
   - `nft list ruleset` shows the firewall.
   - From an address outside `APP_SOURCE_IPS`, port 587 must not answer.
5. **Feedback URL** (a secret: it contains the token). On a FlyttMail server, `GET {PUBLIC_URL}/admin/feedback-url` with the admin token returns `mta_feedback_url`. On the MTA host:
   ```bash
   sudo sh -c 'umask 027; cat > /etc/flyttmail/feedback-url' && sudo chown root:fmdsn /etc/flyttmail/feedback-url
   ```
   Paste the URL, then press Ctrl-D. Until this file exists, bounces wait in the Postfix queue (exit 75); none are lost.
6. **FlyttMail settings**. In DEPLOYPRO env for the API and the workers, keep the password in OpenBao (`openbao:flyttmail/<env>/mta/submission`) and in DEPLOYPRO's encrypted env, never in the repository:

   | Variable | Value |
   |----------|-------|
   | `DELIVERY_PROVIDERS` | `smtp`. Use `smtp,ses` if `D-23` keeps SES as the fallback relay. |
   | `SMTP_HOST` / `SMTP_PORT` | `mta1.<domain>` / `587` |
   | `SMTP_USER` | `flyttmail@mta1.<domain>` (`SUBMISSION_USER@MTA_HOSTNAME`) |
   | `SMTP_PASS` | Contents of `/etc/flyttmail/submission-password` |
   | `SMTP_REQUIRE_TLS` | `true` |
   | `SMTP_DSN` | `true`: delivered, delayed and bounced come back through step 5 |
   | `SPF_INCLUDE` | `include:_spf.<domain>` |
   | `BOUNCE_MX_HOST` | `mta1.<domain>`. Customer `bounces.<their domain>` MX records point here; the API already lists this record for each domain. |

   Add the API servers' outgoing IPv4 to `APP_SOURCE_IPS` and run `provision.sh` again.
7. **First mail**: send to a test mailbox at Gmail, Outlook and Yahoo, then check:
   - SPF, DKIM and DMARC all pass ("Show original" in Gmail);
   - the TLS line in the headers;
   - the email reaches `delivered` in FlyttMail.
8. **Register with the mailbox providers' sender tools**:
   - Google Postmaster Tools (domain);
   - Microsoft SNDS and JMRP (IP);
   - Yahoo Complaint Feedback Loop;
   - a blocklist monitor for the IP.

## IP warm-up

A new IP has no reputation. Start small and grow only while the numbers stay clean:
- bounce rate under 2 %;
- complaints under 0.1 %;
- no new blocklist entries.

| Days | Total per day (all providers) |
|------|-------------------------------|
| 1–2 | 200 |
| 3–4 | 500 |
| 5–7 | 1 000 |
| 8–14 | ×1.5 every day while the numbers are clean |
| 15+ | target volume |

Postfix already limits each receiving domain to 5 parallel connections (`main.cf.in`).
The daily caps above are not enforced yet: they need a per-IP, per-day sending limit in the workers, which is a later work package. Until that exists, keep FlyttMail's own and the ecosystem's traffic within them. With `D-23`, `smtp,ses` sends the overflow through SES.

## Operations

| Task | Command |
|------|---------|
| Queue | `postqueue -p`. `postqueue -f` retries now. `postsuper -d <id>` deletes one message. |
| Logs | `journalctl -u postfix@- -f`. Pipe problems are logged with tag `flyttmail-dsn`. |
| Rotate the submission password | `sudo rm /etc/flyttmail/submission-password && sudo ./provision.sh /etc/flyttmail/mta.env`, then update OpenBao and DEPLOYPRO `SMTP_PASS` |
| Rotate the feedback token | Change `SIGNING_SECRET` in FlyttMail (this also changes every other signed URL), then repeat step 5 |
| Add an API server | Add its IPv4 to `APP_SOURCE_IPS`, then run `provision.sh` again |
| Certificate | certbot renews it on its own timer; a deploy hook reloads Postfix |

## Test

`test/e2e.sh` runs the whole path on one machine, as root, in a **throw-away** container or VM; it changes the machine's Postfix. It uses:
- Postfix provisioned with `MTA_TEST_MODE=1` (self-signed certificate; no firewall, fail2ban or systemd);
- the FlyttMail prototype submitting through port 587;
- `test/sink.ts` standing in for the recipient's mail server.

Set `MAILAUTH_PATH` to a `node_modules/mailauth` directory to verify DKIM as well.

Result on Ubuntu 24.04 with Postfix 3.8.6 (2026-12-18): **20/20**. That covers:
- delivered and bounced both reach the API through the pipe, and the bounced address is suppressed;
- the envelope sender is the VERP return path;
- STARTTLS to the recipient server;
- the `Received:` header is removed;
- **DKIM passes** after Postfix;
- every refusal in the table above, including a client outside `APP_SOURCE_IPS`;
- the queue is empty afterwards.

The prototype's unit tests cover the DSN parser and the feedback endpoint: `prototype/test/mta-feedback.test.ts`.

**Not verified by that test.** These need the real server and are steps 4 and 7 above:
- the parts that need systemd: nftables, fail2ban, certbot renewal, unattended-upgrades;
- delivery to real mailbox providers;
- reverse DNS.

## Not built yet

- **TLS to receivers is opportunistic.** Postfix encrypts whenever the receiver offers it, but MTA-STS and DANE are not yet enforced.
- **Complaint reports are not read.** Feedback-loop (ARF) reports go to `abuse@` and the ops mailbox; they don't yet become `email.complained` events.
- **One host.** A second host in another Hetzner location, and the API spreading mail across hosts, come with Stage 5 dedicated IPs.
- **IPv4 only.** IPv6 stays off until the IPv6 address has reverse DNS too.
