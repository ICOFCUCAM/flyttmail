import { createHash } from 'node:crypto';
import { readdir, readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import type pg from 'pg';

export const MIGRATIONS_DIR = fileURLToPath(new URL('../migrations/', import.meta.url));

export interface AppliedMigration {
  name: string;
  checksum: string;
}

/**
 * Applies every pending migration in name order, each in its own transaction together with its bookkeeping row.
 * Refuses to run if an already-applied migration file has changed (checksum mismatch): migrations are immutable
 * once applied; fix forward with a new file.
 * Must run as flyttmail_owner (or another role that owns the schema), after database/bootstrap/roles.sql.
 */
export async function migrate(client: pg.Client | pg.PoolClient, dir = MIGRATIONS_DIR): Promise<AppliedMigration[]> {
  await client.query('CREATE SCHEMA IF NOT EXISTS flyttmail_meta');
  await client.query(`CREATE TABLE IF NOT EXISTS flyttmail_meta.schema_migrations (
    name text PRIMARY KEY, checksum text NOT NULL, applied_at timestamptz NOT NULL DEFAULT now())`);

  const files = (await readdir(dir)).filter((f) => /^\d{4}_.+\.sql$/.test(f)).sort();
  const { rows } = await client.query<{ name: string; checksum: string }>(
    'SELECT name, checksum FROM flyttmail_meta.schema_migrations',
  );
  const applied = new Map(rows.map((r) => [r.name, r.checksum]));
  const done: AppliedMigration[] = [];

  for (const name of files) {
    const sql = await readFile(dir + name, 'utf8');
    const checksum = createHash('sha256').update(sql).digest('hex');
    const previous = applied.get(name);
    if (previous !== undefined) {
      if (previous !== checksum) {
        throw new Error(`Migration ${name} was changed after it was applied (checksum mismatch). Add a new migration instead.`);
      }
      continue;
    }
    await client.query('BEGIN');
    try {
      await client.query(sql);
      await client.query('INSERT INTO flyttmail_meta.schema_migrations (name, checksum) VALUES ($1, $2)', [name, checksum]);
      await client.query('COMMIT');
    } catch (err) {
      await client.query('ROLLBACK');
      throw new Error(`Migration ${name} failed: ${(err as Error).message}`, { cause: err });
    }
    done.push({ name, checksum });
  }
  return done;
}
