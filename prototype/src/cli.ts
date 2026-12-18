// Operator CLI. Usage: npm run create-account -- "Acme AB" [plan]
import { loadConfig } from './config.ts';
import { openDatabase } from './db.ts';
import { createAccount } from './auth.ts';

const [command, name, plan] = process.argv.slice(2);
const config = loadConfig();
const db = openDatabase(config.databasePath);

if (command === 'create-account' && name) {
  const res = createAccount(db, name, plan);
  console.log(`Account ${res.account.id} (${res.account.plan}) created.`);
  console.log(`API key (shown once): ${res.api_key.token}`);
} else {
  console.error('Usage: npm run create-account -- "<name>" [starter|developer|business|enterprise]');
  process.exit(1);
}
