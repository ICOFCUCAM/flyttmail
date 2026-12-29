# FlyttMail prototype

Proprietary email infrastructure and delivery platform: email API, SMTP relay, templates, campaigns, automation,
delivery intelligence and abuse protection, with delivery through Amazon SES, other relays or the platform's own MTA.

- **Source documents (verbatim):** [`docs/source/`](../docs/source/)
- **Plan:** [`docs/EXECUTION_PLAN.md`](../docs/EXECUTION_PLAN.md): vision, architecture, ecosystem roles, roadmap
- **Onboarding register:** [`docs/ONBOARDING_REGISTER.md`](../docs/ONBOARDING_REGISTER.md): what is needed to execute it
- **Pages:** the homepage (`public/home.html`) at `/`, the customer console (`public/index.html`) at `/console`. Both
  load only their shared brand files from `/assets/` (`brand.css`, `theme.js` and self-hosted fonts) and nothing from
  other sites (the page's content security policy allows only itself).
- **Brand:** the light theme is direction A, Fjord (ink `#0E1A2B`, pine `#0F7F6C`, glacier `#EEF2F6`); the dark theme
  is direction B, Signal (carbon `#08090B`, graphite `#111317`, lime `#C6F135`). Both pages follow the system setting
  and have a switch that remembers the choice. Type: Inter Tight (headings), Inter (text), JetBrains Mono (code),
  self-hosted under the SIL Open Font License (`public/assets/fonts/LICENSE-*.txt`).
- **Template starters:** `GET /v1/template-starters` returns nine ready-made emails, three designs (Fjord, Signal,
  Letterpress) for a welcome, a receipt and a password reset (`src/services/starters.ts`). They are table-based HTML
  with inline styles and a plain-text part, and name only the customer's company, never FlyttMail. The console's
  Templates page offers them under "Start from a design"; a starter becomes the customer's own template when saved.
  The homepage's prices are the proposed ones of plan §9.1 and are marked so; accounts are still created by an
  operator (early access), so its calls to action lead to the console's sign-in.

## Prototype quick start

Requires Node.js 22.18 or later (TypeScript runs directly; no build step). Install from the repository root (npm
workspaces), then run the commands below from `prototype/`.

```bash
npm install
```

```bash
cd prototype
```

```bash
npm run create-account -- "Acme AB" developer
```

```bash
ALLOW_UNVERIFIED_DOMAINS=true npm start
```

Open http://localhost:3000 and sign in with the printed API key. With the default `log` provider, sent mail is
written as `.eml` files to `data/outbox/`.

```bash
curl -X POST http://localhost:3000/v1/emails \
  -H "Authorization: Bearer $FLYTTMAIL_API_KEY" -H "Content-Type: application/json" \
  -d '{"from":"Acme <hello@acme.example>","to":"ada@example.org","subject":"Hi","html":"<p>Hi</p>"}'
```

```bash
npm test
```

## Configuration

| Variable | Default | Purpose |
|----------|---------|---------|
| `DELIVERY_PROVIDERS` | `log` | Failover chain, for example `ses,smtp,mx` |
| `SES_REGION`, `SES_SMTP_USER`, `SES_SMTP_PASS` | — | Amazon SES (SMTP interface) |
| `SMTP_HOST`, `SMTP_PORT`, `SMTP_USER`, `SMTP_PASS` | `localhost:1025` | Generic relay provider |
| `SMTP_REQUIRE_TLS`, `SMTP_CA_FILE`, `SMTP_DSN` | `false`, —, `false` | For FlyttMail's own MTA ([`infrastructure/mta`](../infrastructure/mta/README.md)): refuse plain-text submission, trust a private CA, and ask for DSNs, which come back through `POST /feedback/mta/:token` |
| `WARMUP_PROVIDERS`, `WARMUP_GROUPS`, `WARMUP_GROUP_SHARE`, `WARMUP_IP_POOLS`, `WARMUP_SCHEDULE`, `WARMUP_GROWTH`, `WARMUP_TARGET_DAILY`, `WARMUP_BROADCAST_SHARE`, `WARMUP_MAX_BOUNCE_RATE`, `WARMUP_MAX_COMPLAINT_RATE` | off, `gmail,microsoft,yahoo`, `0.5`, unset (one IP), `200,200,500,500,1000,1000,1000`, `1.5`, `50000`, `0.5`, `0.02`, `0.001` | IP warm-up: a daily limit for providers that send from FlyttMail's own IPs ([MTA README](../infrastructure/mta/README.md#ip-warm-up)); `GET /admin/warmup` shows it |
| `PLATFORM_DKIM_DOMAIN`, `PLATFORM_DKIM_SELECTOR`, `PLATFORM_DKIM_PRIVATE_KEY_FILE` (or `PLATFORM_DKIM_PRIVATE_KEY`) | off | FlyttMail's own DKIM signature on every message, after the customer's (RSA ≥ 2048). Generate it with `npm run dkim-keygen -- <domain> <selector> <file>`; `GET /admin/platform-dkim` shows its DNS record |
| `SMTP_RELAY_PORT`, `SMTP_TLS_KEY`, `SMTP_TLS_CERT` | `0` (off) | Customer-facing SMTP relay |
| `PUBLIC_URL` | `http://localhost:3000` | Base for tracking and unsubscribe links |
| `HELO_HOSTNAME`, `SPF_INCLUDE`, `BOUNCE_MX_HOST` | `*.flyttmail.local` | Platform DNS identity |
| `SIGNING_SECRET` | dev value | Signs links; required in production |
| `ADMIN_TOKEN` | — | Enables `/admin/*` (including `/admin/ip-pools` for dedicated IPs: [MTA README](../infrastructure/mta/README.md#dedicated-ips)) |
| `OPALAVA_WEBHOOK_URL`, `OPALAVA_SECRET` | — | Security event forwarding |
| `BLOCKED_LINK_DOMAINS` | — | Comma-separated link blocklist |
| `ROLE` | `all` | `api`, `worker` or `all` |
| `DATABASE_PATH` | `data/flyttmail.db` | SQLite file (prototype) |
