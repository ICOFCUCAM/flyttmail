# FlyttMail

Proprietary email infrastructure platform: email API, SMTP relay, templates, campaigns, automation, delivery
intelligence and abuse protection. Sold as managed cloud, self-hosted (through DEPLOYPRO) and private enterprise
editions. *FlyttMail* is the chosen brand, pending trademark and domain checks (`L-06`, `B-07`).

> **Proprietary and confidential.** This repository is closed-source (ADR-005). It must be private (`A-10`).

## Where things are

| Path | What it is |
|------|------------|
| [`docs/EXECUTION_PLAN.md`](docs/EXECUTION_PLAN.md) | The execution plan: vision, architecture, security, stack, roadmap by stage, release gates |
| [`docs/IMPLEMENTATION_REGISTER.md`](docs/IMPLEMENTATION_REGISTER.md) | Status board: every work package, its dependencies and evidence |
| [`docs/ONBOARDING_REGISTER.md`](docs/ONBOARDING_REGISTER.md) | Decisions, accounts, credentials and infrastructure the work depends on |
| [`docs/source/`](docs/source/) | The product owner's source documents, verbatim |
| [`prototype/`](prototype/) | The working prototype (Fastify, SQLite); ported into the layout below stage by stage |
| `apps/`, `packages/`, `services/`, `infrastructure/`, `integrations/`, `tests/`, `database/` | Production monorepo layout (plan §3.9); each folder's README names its work package |
| [`docker-compose.yml`](docker-compose.yml) | Local development dependencies: Postgres, Redis, S3-compatible storage, a mail catcher |

## Working in the repository

Requires Node.js 22.18 or later (see `.nvmrc`). npm workspaces with Turborepo:

```bash
npm install
```

```bash
npm test
```

```bash
npm run typecheck
```

Without `DATABASE_ADMIN_URL` (a local PostgreSQL superuser URL) and `BAO_BIN` (an OpenBao binary) the tenant-isolation and OpenBao tests are skipped and say so.

**CI** ([`.github/workflows/ci.yml`](.github/workflows/ci.yml)) runs on every push and pull request:
- **`checks`:** every test and type check, against PostgreSQL 16 and OpenBao. The run fails if any test is skipped.
- **`mta-e2e`:** the mail-server end-to-end test.
- **`image`:** builds the staging image and checks that the app answers in it.

Local dependencies for the production stack (Docker required):

```bash
docker compose up -d
```

Turborepo's anonymous telemetry can be turned off on each machine:

```bash
npx turbo telemetry disable
```

## Engineering policy (Blueprint B §15)

No feature is declared complete based on code volume, generated files or successful compilation alone. Each
capability needs tests, evidence and its release gates (plan §8.8). A work package is marked **Done** in the
Implementation Register only with a link to that evidence.
