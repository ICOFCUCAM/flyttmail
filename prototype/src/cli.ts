// Operator CLI.
//   npm run create-account -- "Acme AB" [plan]
//   npm run dkim-keygen -- <domain> <selector> <private key file>
import { loadConfig } from './config.ts';
import { openDatabase } from './db.ts';
import { createAccount } from './auth.ts';
import { generatePlatformDkim } from './services/platform-dkim.ts';

const [command, name, plan, extra] = process.argv.slice(2);
if (command === 'dkim-keygen') {
  // FlyttMail's own DKIM key. The private key goes only to the file (0600); only the public record is printed.
  if (!name || !plan || !extra) {
    console.error('Usage: npm run dkim-keygen -- <domain> <selector> <private key file>');
    process.exit(1);
  }
  const rec = generatePlatformDkim(name.toLowerCase(), plan.toLowerCase(), extra);
  console.log(`Private key written to ${extra} (mode 0600). Store it in OpenBao, then remove the file.`);
  console.log(`Publish:  ${rec.name}  TXT  "${rec.value}"`);
  process.exit(0);
}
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
