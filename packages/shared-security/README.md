# packages/shared-security/

Secret management for FlyttMail (WP 0.4): one provider interface with two implementations, secret references,
envelope encryption, and a repository scan for leaked secrets. Later work packages add API-key hashing, HMAC
signing, content screening and rate limiting here (WPs 1.7, 2.12).

- **Work package:** WP 0.4 ([Implementation Register](../../docs/IMPLEMENTATION_REGISTER.md)); decisions `D-06` and
  ADR-006 ([plan §6.0.1](../../docs/EXECUTION_PLAN.md))
- **Status:** code and tests done. Production OpenBao on Hetzner waits for the Hetzner account (`A-04`).

## Design

The database never holds a secret, only a **reference** to one (architecture spec DD-08):

| Reference | Where the secret lives | Used by |
|-----------|------------------------|---------|
| `openbao:flyttmail/prod/dkim/acme.example` | OpenBao KV v2 on a FlyttMail server on Hetzner | Managed cloud, private enterprise |
| `local:dkim/acme.example` | Encrypted local file | Self-hosted installs without OpenBao |

Two capabilities, kept apart:

- **`SecretStore`** keeps whole secrets: DKIM private keys, webhook signing secrets, provider credentials.
- **`KeyEncryption`** encrypts data under a named key that never leaves the provider. It is for data that has to sit
  in the database or object storage, such as customers' own SMTP credentials (`S-08`).
  - Ciphertexts are bound to a **context**, for example `org:<id>/provider:smtp`, so one tenant's ciphertext cannot
    be decrypted as another's.
  - Keys rotate; old ciphertexts stay readable, and `rewrap` moves them to the newest version.

| | `OpenBaoProvider` | `LocalSecretStore` |
|-|-------------------|--------------------|
| Secrets | KV v2 (`secret/`) | One file, each entry AES-256-GCM, path authenticated |
| Envelope keys | Transit, `aes256-gcm96`, `derived: true` (context in the key derivation), not exportable | HKDF-derived per key version from the master key |
| Authentication | AppRole (production) or token (development); re-login before expiry and once on 403 | Master keys passed in by the installer, never stored in the file |
| Transport | https required except on loopback; private CA via `NODE_EXTRA_CA_CERTS` | Local file, mode 0600, directory 0700, atomic writes |
| Master-key change | OpenBao's own rekey/rotation | Load old and new key, `reencryptAll()`, `rewrap` data, retire the old key |

Errors are `SecretError`s with a reason (`not_found`, `forbidden`, `integrity`, `unavailable`, `invalid_reference`,
`invalid_value`) and the reference. They never contain a secret value, and OpenBao's error bodies are not passed
on.

## Mail brand (white label)

`mailBrand(prefix, feedbackSender)` and `mailBrandFromEnv(env)` (`HEADER_PREFIX`, `FEEDBACK_ID_SENDER`) name the
platform's own headers on outgoing mail: `X-<prefix>-Id`, `X-<prefix>-Pool` and the `Feedback-ID` sender.
`idHeaderNames` lists the names an email's id is read from (the configured one, then FlyttMail's); `isPlatformHeader`
says whether a customer-given header is in either reserved namespace. See the
[delivery worker](../../services/delivery-worker/README.md#white-label-self-hosted).

## Tests

```bash
npm test --workspace=packages/shared-security
```

To also run the OpenBao tests, point `BAO_BIN` at an OpenBao binary:

```bash
BAO_BIN=/path/to/bao npm test --workspace=packages/shared-security
```

| Test file | What it checks |
|-----------|----------------|
| `provider-suite.ts` | 7 behaviours each provider must show: references, overwrite/delete, no values in errors, context binding, tamper detection, rotation and rewrap, reference validation |
| `local.test.ts` | The suite, plus: no plaintext and mode 0600 on disk, a ciphertext moved to another path fails, a wrong master key fails, master-key change, concurrent writes, key-size checks |
| `openbao.test.ts` | The suite against a **real OpenBao server** (dev mode, in memory, loopback), with the app logged in through AppRole under a least-privilege policy. Plus: the policy denies other paths and keys, a revoked token is replaced by logging in again, wrong credentials are refused, an unreachable server fails within the timeout, plain http is refused off loopback |
| `no-secrets-in-repo.test.ts` | Scans every tracked file for private keys and real-looking tokens; prints file and line, never the match. Fake examples must be marked (`EXAMPLEONLY`, `NotAReal`, `<placeholder>`) |

Without `BAO_BIN`, the 10 OpenBao-server tests are **skipped and reported as NOT verified**; nothing is faked. CI
provides the binary (checksum-verified) so they always run there, and fails if any test is skipped.

**Verified on 2026-12-18:** 27/27 tests pass with OpenBao **v2.7.4**: the official `openbao_2.7.4_linux_amd64.tar.gz`,
which matched the release's `checksums.txt`. Its cosign/GPG signature was not checked.

## Production deployment on Hetzner (needs `A-04`)

Not done yet. The work, for the DEPLOYPRO manifest (`C-05`), is:

1. One OpenBao node on a small Hetzner server in the private network. Integrated (Raft) storage on an encrypted
   volume; TLS with a private CA; no public IP.
2. Initialise with Shamir key shares held by named people (the unseal method is an onboarding decision under
   `S-09`), then enable `transit` and `approle`.
3. Policies per service (API, delivery workers, webhook worker), as narrow as the test policy in
   `tests/openbao.test.ts`; AppRole secret ids delivered by DEPLOYPRO at deploy time.
4. Audit device on; encrypted snapshots of the Raft storage to a second Hetzner location (EU/EEA only, `D-05`);
   a restore drill before Stage 1 closes.
