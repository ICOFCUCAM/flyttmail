// The worker process refuses unsafe configuration at start-up, before it connects to anything.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const main = fileURLToPath(new URL('../src/main.ts', import.meta.url));
const start = (env: Record<string, string>) =>
  spawnSync(process.execPath, ['--disable-warning=ExperimentalWarning', main], {
    // Nothing listens on these: a process that got past the checks would fail to connect, not hang.
    env: { PATH: process.env.PATH ?? '', DATABASE_URL: 'postgres://u@127.0.0.1:1/x', REDIS_URL: 'redis://127.0.0.1:1', HELO_HOSTNAME: 'worker.test', SMTP_HOST: '127.0.0.1', ...env },
    encoding: 'utf8',
    timeout: 20_000,
  });

test('production: sending from the own MTA without WARMUP_TRANSPORTS is refused', () => {
  const r = start({ NODE_ENV: 'production', TRANSPORTS: 'smtp', SMTP_DSN: 'true' });
  assert.notEqual(r.status, 0);
  assert.match(r.stderr, /Set WARMUP_TRANSPORTS/);
});

test('warm-up settings are checked: a transport name that is not configured, a bad schedule', () => {
  assert.match(start({ TRANSPORTS: 'smtp', WARMUP_TRANSPORTS: 'relay' }).stderr, /WARMUP_TRANSPORTS: "relay" is not one of TRANSPORTS/);
  assert.match(start({ TRANSPORTS: 'smtp', WARMUP_TRANSPORTS: 'smtp', WARMUP_SCHEDULE: '300,200' }).stderr, /must not decrease/);
  assert.match(start({ TRANSPORTS: 'smtp,smtp' }).stderr, /named twice/);
});
