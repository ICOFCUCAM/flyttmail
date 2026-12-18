# packages/content-store/

Where message bodies and attachments live: outside the database, behind the `ContentStore` interface (architecture
DD-10). The API writes; the delivery worker reads.

- **Work packages:** WPs 1.3, 1.9 ([Implementation Register](/docs/IMPLEMENTATION_REGISTER.md))

| Export | What |
|--------|------|
| `ContentStore` | `put(key, bytes)` → reference, `get(ref)` (null if gone), `delete(refs)` |
| `LocalContentStore(dir)` | Files under `dir/<org>/<message>/<part>`, mode `0600`, references `local:<org>/<message>/<part>`; empty folders are removed on delete. The self-hosted profile's store (spec §8) until object storage exists (`I-03`) |
| `contentKey(org, message, part)` | The key for a part (`content.json`, `attachment-<i>`) |

Not encrypted at rest on local disk; the object-storage store (`I-03`, AC-1.09) adds that.
