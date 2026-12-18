// Tenant isolation suite (WP 0.10; release gate "Tenant isolation", plan §8.8).
// Proves the plan §3.8.2 requirements against a real PostgreSQL: RLS alongside application authorization, tested
// against pooled connections and privileged service roles, with no trust in client-supplied organization IDs.

import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { cp, mkdtemp, appendFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, describe, test } from 'node:test';
import pg from 'pg';
import { migrate, MIGRATIONS_DIR, withTenant } from '@flyttmail/database';
import { adminUrl, createHarness, type Harness } from './harness.ts';

const sha = (s: string) => createHash('sha256').update(s).digest('hex');

const skip = !adminUrl && 'DATABASE_ADMIN_URL not set: tenant isolation NOT verified (this run is not release-gate evidence)';

describe('tenant isolation (PostgreSQL RLS)', { skip }, () => {
  let h: Harness;
  const A = { org: '', domain: '', user: '', key: '' };
  const B = { org: '', domain: '', user: '', key: '' };

  before(async () => {
    h = await createHarness();
    // Seed two tenants through the service role (BYPASSRLS), the way the tenant-service provisions them.
    const s = h.service;
    for (const [t, name] of [[A, 'Tenant A'], [B, 'Tenant B']] as const) {
      t.org = (await s.query("INSERT INTO flyttmail.organizations (name, plan_id) VALUES ($1, 'free') RETURNING id", [name])).rows[0].id;
      t.domain = (
        await s.query(
          `INSERT INTO flyttmail.domains (organization_id, domain_name, dkim_selector, dkim_public_key, dkim_private_key_ref)
           VALUES ($1, $2, 'fm1', 'pk', 'vault:test') RETURNING id`,
          [t.org, `${name.slice(-1).toLowerCase()}.example`],
        )
      ).rows[0].id;
      t.user = (await s.query('INSERT INTO flyttmail.users (email) VALUES ($1) RETURNING id', [`owner@${name.slice(-1)}.example`])).rows[0].id;
      await s.query("INSERT INTO flyttmail.memberships (organization_id, user_id, role_key) VALUES ($1, $2, 'owner')", [t.org, t.user]);
      t.key = (
        await s.query("INSERT INTO flyttmail.api_keys (organization_id, name, prefix, key_hash) VALUES ($1, 'k', 'fm_', $2) RETURNING id", [
          t.org,
          sha(`key-${name}`),
        ])
      ).rows[0].id;
      await s.query("INSERT INTO flyttmail.api_scopes (organization_id, api_key_id, scope) VALUES ($1, $2, 'emails:send')", [t.org, t.key]);
      await s.query(
        `INSERT INTO flyttmail.messages (organization_id, domain_id, from_address, subject) VALUES ($1, $2, 'a@x', 'hello')`,
        [t.org, t.domain],
      );
    }
  });

  after(async () => {
    await h?.close();
  });

  test('every table with organization_id has RLS enabled, forced, and a policy', async () => {
    const { rows } = await h.owner.query(`
      SELECT c.relname, c.relrowsecurity, c.relforcerowsecurity,
             (SELECT count(*) FROM pg_policy p WHERE p.polrelid = c.oid) AS policies
      FROM pg_class c
      WHERE c.relnamespace = 'flyttmail'::regnamespace AND c.relkind IN ('r', 'p')
        AND EXISTS (SELECT 1 FROM pg_attribute a WHERE a.attrelid = c.oid AND a.attname = 'organization_id' AND NOT a.attisdropped)`);
    assert.ok(rows.length >= 40, `expected the full schema, found ${rows.length} tenant tables`);
    const bad = rows.filter((r) => !r.relrowsecurity || !r.relforcerowsecurity || Number(r.policies) < 1).map((r) => r.relname);
    assert.deepEqual(bad, [], `tables without forced RLS: ${bad.join(', ')}`);
  });

  test('a tenant sees only its own rows', async () => {
    for (const [me, other] of [[A, B], [B, A]]) {
      await withTenant(h.app, me.org, async (c) => {
        const orgs = await c.query('SELECT id FROM flyttmail.organizations');
        assert.deepEqual(orgs.rows.map((r) => r.id), [me.org]);
        const domains = await c.query('SELECT id FROM flyttmail.domains');
        assert.deepEqual(domains.rows.map((r) => r.id), [me.domain]);
        const msgs = await c.query('SELECT organization_id FROM flyttmail.messages');
        assert.ok(msgs.rows.length === 1 && msgs.rows[0].organization_id === me.org);
        const byId = await c.query('SELECT 1 FROM flyttmail.domains WHERE id = $1', [other.domain]);
        assert.equal(byId.rowCount, 0, "looking up the other tenant's row by id finds nothing");
      });
    }
  });

  test('with no tenant set, nothing is visible and nothing can be written (fails closed)', async () => {
    for (const table of ['organizations', 'domains', 'messages', 'api_keys', 'users', 'memberships']) {
      const r = await h.app.query(`SELECT count(*)::int AS n FROM flyttmail.${table}`);
      assert.equal(r.rows[0].n, 0, `${table} visible without a tenant`);
    }
    await assert.rejects(
      h.app.query(
        `INSERT INTO flyttmail.domains (organization_id, domain_name, dkim_selector, dkim_public_key, dkim_private_key_ref)
         VALUES ($1, 'nope.example', 's', 'p', 'r')`,
        [A.org],
      ),
      /row-level security/,
    );
  });

  test("a tenant cannot write rows for another tenant (client-supplied organization_id is not trusted)", async () => {
    await withTenant(h.app, A.org, async (c) => {
      await assert.rejects(
        c.query(
          `INSERT INTO flyttmail.domains (organization_id, domain_name, dkim_selector, dkim_public_key, dkim_private_key_ref)
           VALUES ($1, 'evil.example', 's', 'p', 'r')`,
          [B.org],
        ),
        /row-level security/,
      );
    });
    await withTenant(h.app, A.org, async (c) => {
      const upd = await c.query("UPDATE flyttmail.domains SET domain_name = 'taken.example' WHERE id = $1", [B.domain]);
      assert.equal(upd.rowCount, 0, "updating the other tenant's row affects nothing");
      const del = await c.query('DELETE FROM flyttmail.messages WHERE organization_id = $1', [B.org]);
      assert.equal(del.rowCount, 0);
    });
    await withTenant(h.app, A.org, async (c) => {
      await assert.rejects(
        c.query('UPDATE flyttmail.domains SET organization_id = $1 WHERE id = $2', [B.org, A.domain]),
        /row-level security/,
        'moving a row to another tenant is rejected',
      );
    });
  });

  test('pooled connections: the tenant set with SET LOCAL never leaks to the next checkout', async () => {
    // h.app has max 1 connection, so every checkout below reuses the same server session.
    const pid1 = (await h.app.query('SELECT pg_backend_pid() AS p')).rows[0].p;
    const seen = await withTenant(h.app, A.org, async (c) => (await c.query('SELECT count(*)::int AS n FROM flyttmail.domains')).rows[0].n);
    assert.equal(seen, 1);
    const after1 = await h.app.query('SELECT pg_backend_pid() AS p, count(*)::int AS n FROM flyttmail.domains');
    assert.equal(after1.rows[0].p, pid1, 'same pooled session');
    assert.equal(after1.rows[0].n, 0, 'tenant context did not survive the transaction');

    await assert.rejects(
      withTenant(h.app, A.org, async (c) => {
        await c.query('SELECT 1/0');
      }),
    );
    const after2 = await h.app.query('SELECT count(*)::int AS n FROM flyttmail.domains');
    assert.equal(after2.rows[0].n, 0, 'tenant context did not survive a rolled-back transaction');
  });

  test('control: a session-level setting WOULD leak across checkouts, which is why only SET LOCAL is used', async () => {
    const c = await h.app.connect();
    await c.query("SELECT set_config('flyttmail.organization_id', $1, false)", [A.org]);
    c.release();
    const leaked = await h.app.query('SELECT count(*)::int AS n FROM flyttmail.domains');
    assert.equal(leaked.rows[0].n, 1, 'the reused session still carries tenant A');
    await h.app.query('RESET flyttmail.organization_id');
    const clean = await h.app.query('SELECT count(*)::int AS n FROM flyttmail.domains');
    assert.equal(clean.rows[0].n, 0);
  });

  test('the application role cannot switch to the privileged service role', async () => {
    const c = await h.app.connect();
    try {
      assert.equal((await c.query('SELECT current_user AS u')).rows[0].u, 'flyttmail_app');
      await assert.rejects(c.query('SET ROLE flyttmail_service'), /permission denied/);
    } finally {
      c.release();
    }
  });

  test('service role sees every tenant, but composite foreign keys still block cross-tenant references', async () => {
    const all = await h.service.query('SELECT count(*)::int AS n FROM flyttmail.domains');
    assert.equal(all.rows[0].n, 2);
    await assert.rejects(
      h.service.query(`INSERT INTO flyttmail.messages (organization_id, domain_id, from_address, subject) VALUES ($1, $2, 'a@x', 's')`, [
        A.org,
        B.domain,
      ]),
      (err: { code?: string }) => err.code === '23503',
      "a message of tenant A cannot use tenant B's domain",
    );
  });

  test('API-key lookup works before a tenant is known and honours revocation, expiry and suspension', async () => {
    const lookup = async (hash: string) => (await h.app.query('SELECT * FROM flyttmail.authenticate_api_key($1)', [hash])).rows;
    const [row] = await lookup(sha('key-Tenant A'));
    assert.equal(row.organization_id, A.org);
    assert.deepEqual(row.scopes, ['emails:send']);
    assert.deepEqual(await lookup(sha('unknown')), []);

    await h.service.query("UPDATE flyttmail.api_keys SET status = 'suspended', suspended_until = now() + interval '1 hour' WHERE id = $1", [A.key]);
    assert.deepEqual(await lookup(sha('key-Tenant A')), [], 'suspended key rejected');
    await h.service.query("UPDATE flyttmail.api_keys SET suspended_until = now() - interval '1 second' WHERE id = $1", [A.key]);
    assert.equal((await lookup(sha('key-Tenant A'))).length, 1, 'suspension expired');
    await h.service.query("UPDATE flyttmail.api_keys SET status = 'revoked', revoked_at = now() WHERE id = $1", [B.key]);
    assert.deepEqual(await lookup(sha('key-Tenant B')), [], 'revoked key rejected');
  });

  test('users are visible only through a membership in the current tenant', async () => {
    await withTenant(h.app, A.org, async (c) => {
      const u = await c.query('SELECT id FROM flyttmail.users');
      assert.deepEqual(u.rows.map((r) => r.id), [A.user]);
    });
    const login = await h.app.query('SELECT * FROM flyttmail.find_user_for_login($1)', ['OWNER@B.example']);
    assert.equal(login.rows[0].user_id, B.user);
    assert.deepEqual(login.rows[0].organization_ids, [B.org]);
    await assert.rejects(withTenant(h.app, A.org, (c) => c.query("UPDATE flyttmail.users SET name = 'x'")), /permission denied/);
  });

  test('security events are append-only, even for the service role', async () => {
    const id = (
      await withTenant(h.app, A.org, (c) =>
        c.query("INSERT INTO flyttmail.security_events (organization_id, type, severity) VALUES ($1, 'test', 'info') RETURNING id", [A.org]),
      )
    ).rows[0].id;
    await assert.rejects(withTenant(h.app, A.org, (c) => c.query("UPDATE flyttmail.security_events SET severity = 'critical'")), /permission denied/);
    await assert.rejects(h.service.query("UPDATE flyttmail.security_events SET severity = 'critical' WHERE id = $1", [id]), /permission denied|append-only/);
    // Inside the tenant, so RLS lets the owner reach the row and the trigger has to stop it.
    await assert.rejects(withTenant(h.owner, A.org, (c) => c.query('DELETE FROM flyttmail.security_events WHERE id = $1', [id])), /append-only/);
    await assert.rejects(withTenant(h.owner, A.org, (c) => c.query("UPDATE flyttmail.security_events SET type = 'x' WHERE id = $1", [id])), /append-only/);
  });

  test('idempotency: concurrent submissions with the same key create exactly one message', async () => {
    // Each submission runs on its own connection, as concurrent API requests would.
    const pool = () => new pg.Pool({ connectionString: h.appConnectionString, max: 1, options: '-c role=flyttmail_app' });
    const pools = [pool(), pool()];
    try {
      const submit = (p: pg.Pool) =>
        withTenant(p, A.org, async (c) => {
          const ins = await c.query(
            `INSERT INTO flyttmail.messages (organization_id, domain_id, from_address, subject, idempotency_key, request_hash)
             VALUES ($1, $2, 'a@x', 'once', 'idem-1', 'h1')
             ON CONFLICT (organization_id, idempotency_key) WHERE idempotency_key IS NOT NULL DO NOTHING RETURNING id`,
            [A.org, A.domain],
          );
          if (ins.rows[0]) return ins.rows[0].id as string;
          return (await c.query("SELECT id FROM flyttmail.messages WHERE idempotency_key = 'idem-1'")).rows[0].id as string;
        });
      const [x, y] = await Promise.all(pools.map(submit));
      assert.equal(x, y, 'both requests return the same message');
      const n = await withTenant(h.app, A.org, (c) => c.query("SELECT count(*)::int AS n FROM flyttmail.messages WHERE idempotency_key = 'idem-1'"));
      assert.equal(n.rows[0].n, 1);
    } finally {
      await Promise.all(pools.map((p) => p.end()));
    }
  });

  test('migrations are idempotent and refuse an edited, already-applied file', async () => {
    const c = await h.owner.connect();
    try {
      assert.deepEqual(await migrate(c), [], 'nothing pending on a second run');
      const dir = await mkdtemp(join(tmpdir(), 'fm-migrations-'));
      try {
        await cp(MIGRATIONS_DIR, dir, { recursive: true });
        await appendFile(join(dir, '0001_initial_schema.sql'), '\n-- edited\n');
        await assert.rejects(migrate(c, dir + '/'), /checksum mismatch/);
      } finally {
        await rm(dir, { recursive: true, force: true });
      }
    } finally {
      c.release();
    }
  });
});
