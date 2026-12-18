// The inbound worker refuses to start without a usable feedback token, before it listens.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const main = fileURLToPath(new URL('../src/main.ts', import.meta.url));
const start = (env: Record<string, string>) =>
  spawnSync(process.execPath, ['--disable-warning=ExperimentalWarning', main], {
    env: { PATH: process.env.PATH ?? '', DATABASE_URL: 'postgres://u@127.0.0.1:1/x', PORT: '0', ...env },
    encoding: 'utf8',
    timeout: 20_000,
  });

test('start-up: MTA_FEEDBACK_TOKEN is required and must be long enough; DATABASE_ROLE must be a plain name', () => {
  assert.match(start({}).stderr, /MTA_FEEDBACK_TOKEN is not set/);
  assert.match(start({ MTA_FEEDBACK_TOKEN: 'short' }).stderr, /at least 32 characters/);
  assert.match(start({ MTA_FEEDBACK_TOKEN: 'x'.repeat(40), DATABASE_ROLE: 'a; drop' }).stderr, /plain role name/);
});
