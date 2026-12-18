// Ported unchanged from prototype/src/lib/mime.ts.
// Minimal, strict MIME reading for machine-generated reports (DSN, RFC 3464; ARF, RFC 5965).
// mailparser merges report parts into the text body, so the parts are found here instead.

export interface Part {
  headers: Map<string, string>;
  body: string;
}

const MAX_DEPTH = 5;

/** Split one MIME entity into its headers (lower-case names, unfolded) and its body. */
export function parseMessage(raw: string): Part {
  const idx = raw.search(/\r?\n\r?\n/);
  const head = idx === -1 ? raw : raw.slice(0, idx);
  const body = idx === -1 ? '' : raw.slice(idx).replace(/^\r?\n\r?\n/, '');
  const headers = new Map<string, string>();
  for (const line of head.replace(/\r?\n[ \t]+/g, ' ').split(/\r?\n/)) {
    const c = line.indexOf(':');
    if (c > 0) headers.set(line.slice(0, c).trim().toLowerCase(), line.slice(c + 1).trim());
  }
  return { headers, body };
}

function param(header: string, name: string): string | undefined {
  const m = header.match(new RegExp(`(?:^|;)\\s*${name}\\s*=\\s*(?:"([^"]*)"|([^;\\s]+))`, 'i'));
  return m ? (m[1] ?? m[2]) : undefined;
}

/** The body with its Content-Transfer-Encoding undone. */
export function decode(part: Part): string {
  const cte = (part.headers.get('content-transfer-encoding') ?? '').toLowerCase();
  if (cte === 'base64') return Buffer.from(part.body.replace(/\s+/g, ''), 'base64').toString('utf8');
  if (cte === 'quoted-printable') {
    return part.body.replace(/=\r?\n/g, '').replace(/=([0-9A-F]{2})/gi, (_m, h: string) => String.fromCharCode(parseInt(h, 16)));
  }
  return part.body;
}

/** The decoded body of the first part whose Content-Type matches `type`, searching nested multiparts. */
export function findPart(part: Part, type: RegExp, depth = 0): string | undefined {
  const ct = (part.headers.get('content-type') ?? 'text/plain').toLowerCase();
  if (type.test(ct)) return decode(part);
  if (!ct.startsWith('multipart/') || depth >= MAX_DEPTH) return undefined;
  const boundary = param(part.headers.get('content-type') ?? '', 'boundary');
  if (!boundary) return undefined;
  const pieces = part.body.split(`--${boundary}`);
  for (const piece of pieces.slice(1)) {
    if (piece.startsWith('--')) break;
    const found = findPart(parseMessage(piece.replace(/^\r?\n/, '')), type, depth + 1);
    if (found !== undefined) return found;
  }
  return undefined;
}

/** "Name: value" lines of a report block (unfolded, lower-case names). */
export function fields(block: string): Map<string, string> {
  const out = new Map<string, string>();
  for (const line of block.replace(/\r?\n[ \t]+/g, ' ').split(/\r?\n/)) {
    const c = line.indexOf(':');
    if (c > 0) out.set(line.slice(0, c).trim().toLowerCase(), line.slice(c + 1).trim());
  }
  return out;
}

/** "rfc822; user@example.com" → "user@example.com" */
export function address(v: string | undefined): string | undefined {
  if (!v) return undefined;
  const a = v.includes(';') ? v.slice(v.indexOf(';') + 1) : v;
  return a.trim().replace(/^<|>$/g, '').toLowerCase() || undefined;
}

