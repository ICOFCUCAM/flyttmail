import { loadConfig } from './config.ts';
import { openDatabase } from './db.ts';
import { buildServer } from './server.ts';
import { startWorker } from './worker.ts';
import { buildProviders } from './services/providers.ts';
import { systemResolver } from './services/domains.ts';
import { createSmtpRelay, loadTls } from './smtp-relay.ts';

const config = loadConfig();
const db = openDatabase(config.databasePath);
const role = process.env.ROLE ?? 'all'; // all | api | worker

const app = role !== 'worker' ? buildServer({ db, config, logger: true }) : null;
if (app) await app.listen({ port: config.port, host: config.host });

const relay = role !== 'worker' && config.smtpRelayPort ? createSmtpRelay(db, config, loadTls()) : null;
relay?.listen(config.smtpRelayPort, config.host, () => console.log(`SMTP relay listening on ${config.smtpRelayPort}`));

const worker = role !== 'api' ? startWorker({ db, config, providers: buildProviders(config, systemResolver), resolver: systemResolver }) : null;
console.log(`Flyttmail ${role} started; delivery chain: ${config.providers.join(' → ')}`);

const shutdown = async () => {
  await app?.close();
  relay?.close();
  await worker?.stop();
  db.close();
  process.exit(0);
};
process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);
