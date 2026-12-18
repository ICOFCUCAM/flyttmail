import { mkdtempSync, readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { loadConfig, type Config } from '../src/config.ts';
import { openDatabase } from '../src/db.ts';
import { buildServer } from '../src/server.ts';
import { createAccount } from '../src/auth.ts';
import { logProvider, type Provider } from '../src/services/providers.ts';
import { tick } from '../src/worker.ts';
import type { DnsResolver } from '../src/services/domains.ts';

/** In-memory DNS so domain verification can be tested without real records. */
export function fakeDns(): DnsResolver & { txt: Map<string, string[]>; mx: Map<string, string> } {
  const txt = new Map<string, string[]>();
  const mx = new Map<string, string>();
  return {
    txt,
    mx,
    async resolveTxt(name) {
      const v = txt.get(name);
      if (!v) throw Object.assign(new Error('ENODATA'), { code: 'ENODATA' });
      return v.map((s) => [s]);
    },
    async resolveMx(name) {
      const v = mx.get(name);
      if (!v) throw Object.assign(new Error('ENODATA'), { code: 'ENODATA' });
      return [{ exchange: v, priority: 10 }];
    },
  };
}

export async function setup(opts: { plan?: string; providers?: Provider[]; config?: Partial<Config> } = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'fm-test-'));
  const config = loadConfig({}, { databasePath: ':memory:', outboxDir: join(dir, 'out'), adminToken: 'admin-secret', publicUrl: 'https://fm.test', ...opts.config });
  const db = openDatabase(':memory:');
  const dns = fakeDns();
  const app = buildServer({ db, config, resolver: dns });
  const { account, api_key } = createAccount(db, 'Test AB', opts.plan ?? 'business');
  const providers = opts.providers ?? [logProvider(config.outboxDir)];
  const call = async (method: string, url: string, body?: unknown, key = api_key.token, headers: Record<string, string> = {}) => {
    const res = await app.inject({ method: method as 'GET', url, payload: body as object, headers: { authorization: `Bearer ${key}`, ...headers } });
    return { status: res.statusCode, body: res.body ? (res.headers['content-type']?.includes('json') ? res.json() : res.body) : null, headers: res.headers };
  };
  const work = async (fetchImpl?: typeof fetch) => {
    for (let i = 0; i < 5; i++) if (!(await tick({ db, config, providers, fetchImpl, resolver: dns }))) break;
  };
  const outbox = () => {
    try {
      return readdirSync(config.outboxDir).map((f) => readFileSync(join(config.outboxDir, f), 'utf8'));
    } catch {
      return [];
    }
  };
  /** Add a domain and publish its DNS records in the fake resolver, then verify it. */
  const verifiedDomain = async (name = 'acme.test') => {
    const d = (await call('POST', '/v1/domains', { name })).body;
    for (const r of d.records) {
      if (r.type === 'TXT') dns.txt.set(r.name, [...(dns.txt.get(r.name) ?? []), r.value]);
      else dns.mx.set(r.name, r.value);
    }
    return (await call('POST', `/v1/domains/${d.id}/verify`)).body;
  };
  return { app, db, config, dns, account, key: api_key.token, call, work, outbox, verifiedDomain };
}
