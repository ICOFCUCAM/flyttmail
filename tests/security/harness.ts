import { randomBytes } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import pg from 'pg';
import { migrate } from '@flyttmail/database';

/**
 * Disposable database for the security suite.
 *
 * Needs DATABASE_ADMIN_URL: a role that can CREATE DATABASE and CREATE ROLE (a superuser on a local or CI cluster).
 * The harness never changes the real flyttmail_* roles' passwords: it creates throwaway login roles that are members
 * of them and switch with SET ROLE on every new connection, and drops everything afterwards.
 */
export interface Harness {
  dbName: string;
  owner: pg.Pool;
  app: pg.Pool; // flyttmail_app, max 1 connection: every checkout reuses the same session
  service: pg.Pool; // flyttmail_service (BYPASSRLS)
  appConnectionString: string;
  close(): Promise<void>;
}

const ROLES_SQL = fileURLToPath(new URL('../../database/bootstrap/roles.sql', import.meta.url));

export const adminUrl = process.env.DATABASE_ADMIN_URL;

export async function createHarness(): Promise<Harness> {
  if (!adminUrl) throw new Error('DATABASE_ADMIN_URL is not set');
  const suffix = randomBytes(4).toString('hex');
  const dbName = `flyttmail_test_${suffix}`;
  const password = randomBytes(18).toString('base64url');
  const login = { owner: `t_${suffix}_owner`, app: `t_${suffix}_app`, service: `t_${suffix}_service` };

  const admin = new pg.Client({ connectionString: adminUrl });
  await admin.connect();
  await admin.query(await readFile(ROLES_SQL, 'utf8'));
  for (const [kind, name] of Object.entries(login)) {
    await admin.query(`CREATE ROLE ${name} LOGIN PASSWORD '${password}' NOINHERIT`);
    await admin.query(`GRANT flyttmail_${kind} TO ${name}`);
  }
  await admin.query(`CREATE DATABASE ${dbName} OWNER flyttmail_owner`);
  await admin.end();

  const url = (user: string) => {
    const u = new URL(adminUrl);
    u.username = user;
    u.password = password;
    u.pathname = `/${dbName}`;
    return u.toString();
  };
  const pool = (kind: keyof typeof login, max: number) => {
    // The role is switched in the connection start-up parameters, so it is in place before any query runs.
    return new pg.Pool({ connectionString: url(login[kind]), max, options: `-c role=flyttmail_${kind}` });
  };

  const owner = pool('owner', 1);
  const ownerClient = await owner.connect();
  await migrate(ownerClient);
  ownerClient.release();

  const app = pool('app', 1);
  const service = pool('service', 2);

  return {
    dbName,
    owner,
    app,
    service,
    appConnectionString: url(login.app),
    async close() {
      await Promise.all([owner.end(), app.end(), service.end()]);
      const a = new pg.Client({ connectionString: adminUrl });
      await a.connect();
      await a.query(`DROP DATABASE IF EXISTS ${dbName} WITH (FORCE)`);
      for (const name of Object.values(login)) await a.query(`DROP ROLE IF EXISTS ${name}`);
      await a.end();
    },
  };
}
