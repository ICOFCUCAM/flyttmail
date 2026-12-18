import { mkdir, readFile, rm, rmdir, writeFile, rename } from 'node:fs/promises';
import { randomBytes } from 'node:crypto';
import { dirname, join, resolve, sep } from 'node:path';

/**
 * Where message bodies and attachments live: outside the database (architecture spec §4: "Body and attachments are
 * written to object storage before the transaction"). The database keeps only the reference (`messages.content_ref`,
 * `attachments.storage_ref`), so retention (WP 2.14) can purge content without touching message history.
 *
 * `LocalContentStore` is the spec's local-disk fallback (§8, self-hosted profile). An S3-compatible store implements the
 * same interface once object storage exists (`I-03`, WP 0.2).
 */
export interface ContentStore {
  put(key: string, data: Buffer): Promise<string>;
  get(ref: string): Promise<Buffer | null>;
  delete(refs: string[]): Promise<void>;
}

/** Keys are built by the API (organization/message/part), never from request text. */
const KEY = /^[0-9a-f-]{36}\/[0-9a-f-]{36}\/[a-z0-9.-]{1,64}$/;

export class LocalContentStore implements ContentStore {
  private readonly root: string;

  constructor(root: string) {
    this.root = resolve(root);
  }

  private path(key: string): string {
    if (!KEY.test(key)) throw new Error(`content key not allowed: ${key}`);
    const p = resolve(this.root, key);
    if (!p.startsWith(this.root + sep)) throw new Error('content key escapes the store');
    return p;
  }

  async put(key: string, data: Buffer): Promise<string> {
    const p = this.path(key);
    await mkdir(dirname(p), { recursive: true, mode: 0o700 });
    // Write then rename: a reader never sees half a file.
    const tmp = `${p}.${randomBytes(6).toString('hex')}.tmp`;
    await writeFile(tmp, data, { mode: 0o600 });
    await rename(tmp, p);
    return `local:${key}`;
  }

  async get(ref: string): Promise<Buffer | null> {
    if (!ref.startsWith('local:')) throw new Error(`not a local content reference: ${ref}`);
    try {
      return await readFile(this.path(ref.slice('local:'.length)));
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'ENOENT') return null;
      throw err;
    }
  }

  async delete(refs: string[]): Promise<void> {
    const paths = refs.filter((r) => r.startsWith('local:')).map((r) => this.path(r.slice('local:'.length)));
    await Promise.all(paths.map((p) => rm(p, { force: true })));
    // A message's folder goes with its last file; a folder still in use stays (ENOTEMPTY).
    for (const dir of new Set(paths.map((p) => dirname(p)))) await rmdir(dir).catch(() => {});
  }
}

export const contentKey = (organizationId: string, messageId: string, part: string) => join(organizationId, messageId, part).split(sep).join('/');
