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
  → email.complained, suppression                         ◀──  complaint reports (ARF) to fbl@<MTA host>, port 25 ◀── Yahoo, Microsoft, …
  → email.delivered / delivery_delayed / bounced, suppression on 5.x.x
```

## What the host accepts

| Port | From | Accepts | Everything else |
|------|------|---------|-----------------|
| 587 | Only `APP_SOURCE_IPS` (firewall **and** Postfix) | After STARTTLS and SASL login, with the envelope sender `bounce+<id>@bounces.…` (`em_…` from the prototype, a UUID from the new stack) | Refused: no TLS (530), wrong password (535), any other sender, any other client IP |
| 25 | Internet | `bounce+<id>@bounces.<domain>` and `fbl@<MTA_HOSTNAME>` (both piped to the API; anything to `fbl@` that is not a complaint report, such as a provider's sign-up confirmation, is forwarded to `MTA_OPS_EMAIL`), plus `postmaster@` and `abuse@<MTA_HOSTNAME>` (sent to `MTA_OPS_EMAIL`) | Refused: it is not a relay, and not a mailbox |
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
   - `TXT` `<selector>._domainkey.<domain>` for FlyttMail's own DKIM key (second signature on every message). Create the key on a trusted machine with `npm run dkim-keygen -- <domain> fm1 platform-dkim.pem`. It writes the private key to that file (mode 0600) and prints only this record. Store the key in OpenBao (`openbao:flyttmail/<env>/dkim/platform`), then delete the file. `GET /admin/platform-dkim` shows the record the running app expects.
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
5. **Feedback URL** (a secret: it contains the token). For the prototype, `GET {PUBLIC_URL}/admin/feedback-url` with the admin token returns `mta_feedback_url`. For the new stack it is the inbound worker's `https://<inbound worker host>/feedback/mta/<MTA_FEEDBACK_TOKEN>` ([`services/inbound-worker`](../../services/inbound-worker/README.md)); generate the token once (`openssl rand -base64 36 | tr '/+' '_-' | tr -d '=\n'`) and keep it in OpenBao and the worker's encrypted env. One MTA reports to one system: point it at the one that sends through it. On the MTA host:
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
   | `PLATFORM_DKIM_DOMAIN` / `PLATFORM_DKIM_SELECTOR` | `<domain>` / `fm1`: FlyttMail's own DKIM signature, added after the customer's |
   | `PLATFORM_DKIM_PRIVATE_KEY_FILE` | Path to the key from OpenBao. `PLATFORM_DKIM_PRIVATE_KEY` (the PEM text) works too. |
   | `WARMUP_PROVIDERS` | `smtp`: the IP warm-up limit (next section). Production refuses to start without it. |
   | `SPF_INCLUDE` | `include:_spf.<domain>` |
   | `BOUNCE_MX_HOST` | `mta1.<domain>`. Customer `bounces.<their domain>` MX records point here; the API already lists this record for each domain. |

   Add the API servers' outgoing IPv4 to `APP_SOURCE_IPS` and run `provision.sh` again.
7. **First mail**: send to a test mailbox at Gmail, Outlook and Yahoo, then check:
   - SPF, DKIM and DMARC all pass ("Show original" in Gmail);
   - the TLS line in the headers;
   - the email reaches `delivered` in FlyttMail.
8. **Register with the mailbox providers' sender tools.** Use `fbl@<MTA_HOSTNAME>` wherever a feedback-loop address is asked for. Their confirmation mails reach `MTA_OPS_EMAIL`.
   - **Google Postmaster Tools** (domain). Gmail sends no per-message reports. It shows complaint rates per `Feedback-ID`, which every message carries, DKIM-signed:
     - `tx:<account id>:flyttmail` for transactional mail;
     - `<broadcast id>:<account id>:flyttmail` for broadcasts.
   - **Microsoft SNDS and JMRP** (by IP). JMRP reports are redacted. Complaints are still attributed when the email had one recipient. With several recipients, they count toward the account's complaint rate, but nobody is suppressed.
   - **Yahoo Complaint Feedback Loop** (by DKIM domain). Register FlyttMail's own `PLATFORM_DKIM_DOMAIN`. Every message carries that second signature, so one registration covers all customers.
   - Google Postmaster Tools: also verify `PLATFORM_DKIM_DOMAIN`. Its `Feedback-ID` view then covers all customers' mail.
   - **A blocklist monitor** for the IP.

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

The workers enforce this (`prototype/src/services/warmup.ts`, settings below):

- **One daily limit per sending IP, counted in recipients.** It covers every provider listed in `WARMUP_PROVIDERS`, the ones sending from FlyttMail's own IPs. Days run on UTC. With one IP there is one limit; with several, see [Several sending IPs](#several-sending-ips-ip-pools).
- **How a day's limit is set.** It is fixed when the day's first email needs it, from the day before:
  - **grows** to the next step, then ×1.5 per day, up to `WARMUP_TARGET_DAILY`, but only if the day before used at least half its limit and had clean numbers;
  - **holds** if hard bounces were over 2 % or complaints over 0.1 %;
  - **halves** if either rate was 2.5× that.

  Rates are only judged once at least 50 recipients were sent that day.
- **Gmail, Microsoft and Yahoo each have their own limit** besides the total. Each provider rates a new IP separately, so one busy day shouldn't send most of the volume to one of them.
  - Each group follows the same rules on half the schedule (`WARMUP_GROUP_SHARE`): 100 each on day 1, out of 200 in total.
  - Each grows, holds or halves on its own bounce and complaint numbers, so trouble at Microsoft doesn't slow Gmail.
  - An email must fit the total and every group it has recipients in.
- **How recipients are grouped.** Consumer domains are known by name: gmail.com, outlook.com/hotmail.*/live.*, yahoo.*/aol.com. Business domains on Google Workspace or Microsoft 365 are recognised from their MX records, looked up once and cached for 7 days. Everything else is "other", which only the total limits.
- **Broadcasts** may use at most half of a day's limit, in the total and in each group, so password resets and other transactional mail always get through.
- **Mail that doesn't fit** goes to the next provider in `DELIVERY_PROVIDERS`: a relay, if `D-23` keeps one. With no such provider, it waits until the next UTC day.
  - This is not a delivery attempt.
  - The customer sees `email.delivery_delayed` with `reason: warmup_daily_limit`.
- **Only accepted recipients count.** Recipients the MTA refused don't use up the limit.
- **`GET /admin/warmup`** shows today's limit and use, and the last 30 days with the reason each limit was set and that day's bounce and complaint rates. With several IPs it shows each under `ip_pools`, and `today` is the sum.
- **The production guard.** In production, the app refuses to start when it sends from its own IPs (`mx`, or `smtp` with `SMTP_DSN=true`) and `WARMUP_PROVIDERS` is not set. Once the IPs are warm, set `WARMUP_PROVIDERS=none`, or simply keep `WARMUP_TARGET_DAILY` as a volume ceiling.

| Variable | Default | Meaning |
|----------|---------|---------|
| `WARMUP_PROVIDERS` | unset (off) | `smtp`, for the own MTA |
| `WARMUP_SCHEDULE` | `200,200,500,500,1000,1000,1000` | Limits for the first growth steps (the table above). The first step is at least 50, the most recipients one email can have. |
| `WARMUP_GROWTH` | `1.5` | Growth per clean day after the schedule |
| `WARMUP_TARGET_DAILY` | `50000` | Highest daily limit |
| `WARMUP_BROADCAST_SHARE` | `0.5` | Share of the limit that broadcasts may use |
| `WARMUP_MAX_BOUNCE_RATE` / `WARMUP_MAX_COMPLAINT_RATE` | `0.02` / `0.001` | Above these, hold; 2.5× these, halve |
| `WARMUP_GROUPS` | `gmail,microsoft,yahoo` | Mailbox providers with their own limit (`none` turns this off) |
| `WARMUP_GROUP_SHARE` | `0.5` | Each group's schedule and target as a share of the total's. Times the first step, this must be at least 50. |
| `WARMUP_IP_POOLS` | unset (one IP) | Names of the sending IPs, e.g. `ip1,ip2`: the same names as `IP_POOLS` on the MTA. Needs `WARMUP_PROVIDERS=smtp`. |

Postfix also limits each receiving domain to 5 parallel connections (`main.cf.in`).

Not covered yet:
- **Redacted complaints.** A complaint whose recipient Microsoft redacted counts toward the total's health but not Microsoft's, since the recipient is unknown.

### Several sending IPs (IP pools)

Each extra IP starts with no reputation, so each is warmed up on its own. The app and the MTA share a list of pool names, one per IP.

- **On the MTA**, `IP_POOLS` in `mta.env` lists each IP as `name,IPv4,HELO name[,IPv6]`, separated by spaces:
  ```
  IP_POOLS="ip1,198.51.100.10,mta1.mail.flyttmail.com ip2,198.51.100.11,mta2.mail.flyttmail.com"
  ```
  - `provision.sh` creates one Postfix transport per pool (`fm-pool-<name>`), which sends from that IP with that HELO name.
  - It refuses an IP that isn't on the host.
  - A pool without an IPv6 address sends over IPv4 only, never from the host's default IPv6 address.
- **In the app**, `WARMUP_IP_POOLS=ip1,ip2` (same names) with `WARMUP_PROVIDERS=smtp`.
- **How an email gets its IP.**
  - The worker puts it in the pool with the most room left (least share of today's limit used; ties go to the first in the list), so every IP gets the volume it needs to grow.
  - One email is never split across IPs.
  - The relay adds an `X-Flyttmail-Pool: <name>` header. The MTA's submission cleanup routes on it, and removes it before delivery. It isn't part of either DKIM signature.
  - White label: with `HEADER_PREFIX` set (the same as the app's), the header is `X-<prefix>-Pool`. The MTA routes on and removes both that and `X-Flyttmail-Pool`, so an app not yet renamed (or the prototype) keeps working.
  - Customers can't set this header (the API refuses it).
- **Each IP has all the limits above to itself:** its own schedule, its own Gmail/Microsoft/Yahoo limits, and its own health.
  - The email remembers the pool it went out on, so a later bounce or complaint counts against that IP only.
  - Mail sent before pools were set up counts as pool `own`, the single-IP pool. To keep the first IP's warm-up progress, name its pool `own`.
- **A new IP joins at the first step** while the others keep their limits. Add its DNS records first (each IP needs its own A record, PTR and SPF entry: see [the DNS plan](../../docs/dns/mail.flyttmail.com.md)). Then add it to `IP_POOLS`, run `provision.sh`, and add it to `WARMUP_IP_POOLS`, in that order.
- **A pool name the MTA doesn't know** is answered with `451 4.3.0 unknown IP pool`. The app keeps the email and retries, so a settings mismatch never sends from the wrong IP.
- `WARMUP_TARGET_DAILY` is per IP: the total once warm is the number of IPs × the target.

### Dedicated IPs

An IP pool can belong to one account, on a plan with dedicated IPs (`dedicated_ip`: Enterprise). Nothing changes on the MTA: a dedicated IP is an ordinary pool in `IP_POOLS` and `WARMUP_IP_POOLS`.

- **Who sends from where.**
  - The account sends only from its own pools; with several, the least-used one first.
  - Every other account sends only from the pools no account owns.
- **A full dedicated pool doesn't spill into the shared ones.** Its mail overflows to a relay or waits for the next day, like any other mail over the limit. A dedicated sender's reputation stays its own, in both directions.
- **A dedicated IP warms up on that customer's volume.** It has its own schedule and health like every pool. A new IP for a customer starts at the first step, so plan its warm-up with them.
- **Operator API** (needs `ADMIN_TOKEN`):

  | Request | Does |
  |---------|------|
  | `GET /admin/ip-pools` | Each pool and the account it belongs to, if any |
  | `PUT /admin/ip-pools/<pool>` with `{"account_id": "acc_…"}` | Dedicates the pool to the account |
  | `DELETE /admin/ip-pools/<pool>` | Returns it to the shared pools |

- **The rules it enforces:**
  - The pool must be in `WARMUP_IP_POOLS`, and the account's plan must include dedicated IPs.
  - A pool belongs to at most one account.
  - The last shared pool can't be dedicated, or every other account would have no IP.
  - An account keeps its plan's dedicated IPs until they are released: changing it to a plan without them is refused while it has any.
  - Assigning and releasing are recorded as security events (`account.dedicated_ip_assigned` / `_released`).
- **A dedicated pool removed from `WARMUP_IP_POOLS`** (for example, the IP was returned) holds that account's mail rather than sending it from a shared IP. `GET /admin/warmup` lists it under `unconfigured_dedicated_pools`. Release it or put it back.
- `GET /admin/warmup` shows `dedicated_to` for each pool.
- Customers don't see their dedicated IPs in the API or console yet; that comes with the private-enterprise work (WP 5.4).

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

DKIM is verified with `mailauth`, a dev dependency of the prototype, so run `npm install` first.

Result on Ubuntu 24.04 with Postfix 3.8.6 (2026-12-29), with the warm-up limit and `HEADER_PREFIX=Acmemail` switched on: **36/36**. That covers:
- delivered and bounced both reach the API through the pipe, and the bounced address is suppressed;
- the envelope sender is the VERP return path;
- STARTTLS to the recipient server;
- the `Received:` header is removed;
- **both DKIM signatures pass** after Postfix (the customer's, and FlyttMail's own from a key made with `dkim-keygen`), with `Feedback-ID` among the signed headers;
- a complaint report sent to `fbl@` is suppressed for complaint and is not forwarded; a mail to `fbl@` that is not a report reaches the ops mailbox;
- every refusal in the table above, including a client outside `APP_SOURCE_IPS`;
- white label: a renamed pool header (`X-Acmemail-Pool`) routes to its pool's IP and HELO name and is removed before delivery, an unknown pool in it is deferred, and FlyttMail's own `X-Flyttmail-Pool` still works;
- the queue is empty afterwards.

The prototype's unit tests cover the DSN and complaint (ARF) parsers and the feedback endpoint: `prototype/test/mta-feedback.test.ts`.

**Not verified by that test.** These need the real server and are steps 4 and 7 above:
- the parts that need systemd: nftables, fail2ban, certbot renewal, unattended-upgrades;
- delivery to real mailbox providers;
- reverse DNS.

## Not built yet

- **TLS to receivers is opportunistic.** Postfix encrypts whenever the receiver offers it, but MTA-STS and DANE are not yet enforced.
- **Complaints don't change the email's status.** The SES path behaves the same; the `email.complained` event and the suppression are the record.
- **One host.** A second host in another Hetzner location, and the API spreading mail across hosts, come with Stage 5 dedicated IPs.
- **IPv4 only.** IPv6 stays off until the IPv6 address has reverse DNS too.
