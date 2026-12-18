# packages/warmup/

Warm-up limits for FlyttMail's own sending IPs, shared by the delivery worker (which reserves room before it sends)
and the API (which shows the limits and assigns dedicated IP pools). It ports the rules of the prototype's
`prototype/src/services/warmup.ts` and `mailbox-providers.ts` to PostgreSQL, unchanged.

- **Work packages:** WP 1.5 (warm-up, per-provider limits, per-IP pools), WP 5.4 part (dedicated IPs)
  ([Implementation Register](/docs/IMPLEMENTATION_REGISTER.md))

## Rules

| Rule | Detail |
|------|--------|
| Daily limit | Per IP pool, per UTC day. Day 1 is the first step of `WARMUP_SCHEDULE`; after the schedule ends the limit grows by `WARMUP_GROWTH` up to `WARMUP_TARGET_DAILY` |
| Grows only on good days | A day with at least `minSample` (50) sends is judged: bounce rate over `WARMUP_MAX_BOUNCE_RATE` or complaint rate over `WARMUP_MAX_COMPLAINT_RATE` holds the limit; over either times 2.5 halves it. A day that used less than half its limit holds it. Soft bounces do not count; hard and unclassified ones do |
| Per mailbox provider | With `WARMUP_GROUPS=gmail,microsoft,yahoo` each group has its own limit (`WARMUP_GROUP_SHARE` of the schedule, default 0.5) and its own health, besides the pool's total. Google Workspace and Microsoft 365 domains are found by MX and cached in `mailbox_providers` for 7 days; a failed lookup is not cached |
| Broadcasts | Marketing (the `marketing` stream or a campaign) may use at most `WARMUP_BROADCAST_SHARE` (0.5) of a day's limit, so transactional mail always has room |
| IP pools | With `WARMUP_IP_POOLS=a,b,…` each pool is warmed up on its own; an email goes to the pool with the most room left (least used share, ties in the listed order). An email is never split between pools |
| Dedicated pools | A pool assigned to an organization (`dedicated_ip_pools`, operator only, plan feature `dedicated_ip`) carries only that organization's mail, and that organization sends only from its own pools: no spill-over to shared pools when they are full. A dedicated pool missing from `WARMUP_IP_POOLS` holds the organization's mail |
| Reservation | `reserve` takes room in one transaction with the day rows locked in the order (pool, mailbox_group); `settle`, in the transaction that records the attempt, gives back what was not accepted by the own MTA (an uncertain delivery keeps it all) |

## Exports

| Export | What |
|--------|------|
| `loadWarmupSettings(env, knownTransports?)`, `validateWarmup`, `groupSettings` | Settings from `WARMUP_*`; invalid settings throw with the prototype's messages |
| `nextLimit`, `utcDay`, `nextDay`, `nextDayStart` | The rules above, pure |
| `classifyDomains`, `cachedGroups`, `groupByName`, `groupByMx`, `systemResolver` | Mailbox provider of each recipient domain |
| `reserve`, `settle`, `countByGroup`, `poolsFor`, `dedicatedPools`, `ipPools`, `dayHealth`, `ensureDay` | Room on the day rows (`warmup_days`, migration 0005) |
| `warmupStatus` | What `GET /admin/warmup` shows: today, per group, per pool, history and dedicated pools missing from the settings |

## Test

```bash
npm test --workspace @flyttmail/warmup
```

7 tests of the pure rules (schedule, growth, holding, halving, group shares, settings validation). The database rules
are tested end to end in [`apps/api/test/warmup.test.ts`](../../apps/api/test/warmup.test.ts).
