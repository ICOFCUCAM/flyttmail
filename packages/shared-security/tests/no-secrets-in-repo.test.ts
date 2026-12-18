// WP 0.4: "no secrets in repo or register". Scans every file git tracks for material that looks like a real secret.
//
// Examples in documentation must be visibly fake: the scan ignores lines marked EXAMPLEONLY, NotAReal, or
// placeholders such as `<…>`, and the known test fixtures listed below.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('../../..', import.meta.url));

const PATTERNS: [string, RegExp][] = [
  ['private key block', /-----BEGIN (RSA |EC |OPENSSH |DSA |ENCRYPTED )?PRIVATE KEY-----\s*\n\s*[A-Za-z0-9+/]{40,}/],
  ['AWS access key id', /\b(AKIA|ASIA)[0-9A-Z]{16}\b/],
  ['GitHub token', /\bgh[pousr]_[A-Za-z0-9]{36,}\b/],
  ['Slack token', /\bxox[abprs]-[A-Za-z0-9-]{10,}\b/],
  ['Stripe live key', /\b(sk|rk)_live_[A-Za-z0-9]{20,}\b/],
  ['OpenBao/Vault token', /\b(hvs|hvb|s)\.[A-Za-z0-9]{24,}\b/],
  ['FlyttMail live API key', /\bfm_live_[A-Za-z0-9]{4}_[A-Za-z0-9]{20,}\b/],
  ['webhook signing secret', /\bwhsec_[A-Za-z0-9+/]{32,}={0,2}/],
  ['password assignment', /\b(password|passwd|secret_id|api_key)\s*[:=]\s*['"][^'"\s<>{}$]{12,}['"]/i],
];

const ALLOW_LINE = /EXAMPLEONLY|NotAReal|RXhhbXBsZU9ubHlOb3RBUmVhbFNlY3JldDAw|TmV3RXhhbXBsZU9ubHlOb3RBUmVhbFNlY3I|<[^>]+>|\$\{/;
const SKIP_FILE = /(^|\/)(package-lock\.json|.*\.(png|jpg|jpeg|gif|ico|woff2?|pdf))$/;

test('no tracked file contains a real-looking secret', () => {
  const files = execFileSync('git', ['ls-files', '-z'], { cwd: root, encoding: 'utf8' }).split('\0').filter(Boolean);
  assert.ok(files.length > 50, 'git ls-files returned too few files');
  const findings: string[] = [];
  for (const file of files) {
    if (SKIP_FILE.test(file)) continue;
    let text: string;
    try {
      text = readFileSync(join(root, file), 'utf8');
    } catch {
      continue;
    }
    for (const [name, re] of PATTERNS) {
      const m = re.exec(text);
      if (!m) continue;
      const line = text.slice(text.lastIndexOf('\n', m.index) + 1, text.indexOf('\n', m.index + m[0].length) >>> 0);
      if (ALLOW_LINE.test(line)) continue;
      const lineNo = text.slice(0, m.index).split('\n').length;
      findings.push(`${file}:${lineNo} ${name}`); // never print the match itself
    }
  }
  assert.deepEqual(findings, []);
});

test('the scan detects each pattern (self-check)', () => {
  const samples = [
    '-----BEGIN PRIVATE KEY-----\nMIIEvQIBADANBgkqhkiG9w0BAQEFAASCBKcwggSjAgEAAoIBAQC7',
    'AKIA' + 'ABCDEFGHIJKLMNOP',
    'ghp_' + 'a'.repeat(36),
    'sk_live_' + 'a'.repeat(24),
    'hvs.' + 'a'.repeat(30),
    'fm_live_ab12_' + 'x'.repeat(24),
    'whsec_' + 'A'.repeat(40),
    'password: "' + 'correct-horse-battery' + '"',
  ];
  for (const s of samples) assert.ok(PATTERNS.some(([, re]) => re.test(s)), s.slice(0, 12));
});
