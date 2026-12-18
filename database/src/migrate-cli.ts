import pg from 'pg';
import { migrate } from './migrate.ts';

// Usage: DATABASE_URL=postgres://flyttmail_owner:...@host/db npm run migrate --workspace @flyttmail/database
const url = process.env.DATABASE_URL;
if (!url) {
  console.error('DATABASE_URL is required (connect as flyttmail_owner).');
  process.exit(1);
}
const client = new pg.Client({ connectionString: url });
await client.connect();
try {
  const applied = await migrate(client);
  console.log(applied.length ? `Applied: ${applied.map((m) => m.name).join(', ')}` : 'Up to date.');
} finally {
  await client.end();
}
