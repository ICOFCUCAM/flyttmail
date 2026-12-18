import { loadConfig } from './config.ts';
import { createApp } from './app.ts';

const config = loadConfig();
const app = await createApp(config);
app.enableShutdownHooks();
await app.listen(config.port, config.host);
console.log(`FlyttMail API listening on ${config.host}:${config.port}`);
