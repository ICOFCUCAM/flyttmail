// The one HTTP request a delivery makes. Webhook URLs are the customer's, so the request must not reach anything
// inside FlyttMail's networks (server-side request forgery): the host is resolved once, every address it resolves
// to must be public, and the connection goes to that vetted address (no second lookup a rebinding DNS server could
// answer differently). HTTPS only; redirects are not followed (contract); 10 s for the whole exchange.
import { lookup } from 'node:dns/promises';
import { request } from 'node:https';
import { BlockList, isIP } from 'node:net';

// Two lists: a BlockList also checks IPv4 addresses against IPv6 rules (as IPv4-mapped), so one list holding
// ::ffff:0:0/96 would match every IPv4 address.
const PRIVATE_V4 = new BlockList();
for (const [net, bits] of [
  ['0.0.0.0', 8], ['10.0.0.0', 8], ['100.64.0.0', 10], ['127.0.0.0', 8], ['169.254.0.0', 16], ['172.16.0.0', 12],
  ['192.0.0.0', 24], ['192.0.2.0', 24], ['192.88.99.0', 24], ['192.168.0.0', 16], ['198.18.0.0', 15],
  ['198.51.100.0', 24], ['203.0.113.0', 24], ['224.0.0.0', 4], ['240.0.0.0', 4],
] as const) PRIVATE_V4.addSubnet(net, bits, 'ipv4');
const PRIVATE_V6 = new BlockList();
for (const [net, bits] of [
  ['::', 128], ['::1', 128], ['64:ff9b::', 96], ['64:ff9b:1::', 48], ['100::', 64], ['2001::', 23], ['2001:db8::', 32],
  ['2002::', 16], ['fc00::', 7], ['fe80::', 10], ['fec0::', 10], ['ff00::', 8],
] as const) PRIVATE_V6.addSubnet(net, bits, 'ipv6');

/** Loopback, private, link-local, shared, documentation, multicast, reserved, and IPv6 forms that embed IPv4. */
export function isPrivateAddress(address: string): boolean {
  const family = isIP(address);
  if (family === 0) return true;
  if (family === 4) return PRIVATE_V4.check(address, 'ipv4');
  // IPv4-mapped (::ffff:a.b.c.d, or its hex form): judged as the IPv4 address it carries.
  const mapped = address.toLowerCase().match(/^(?:0{0,4}:){0,5}:?ffff:(?:(\d+\.\d+\.\d+\.\d+)|([0-9a-f]{1,4}):([0-9a-f]{1,4}))$/);
  if (mapped) {
    const v4 = mapped[1] ?? [parseInt(mapped[2]!, 16) >> 8, parseInt(mapped[2]!, 16) & 255, parseInt(mapped[3]!, 16) >> 8, parseInt(mapped[3]!, 16) & 255].join('.');
    return PRIVATE_V4.check(v4, 'ipv4');
  }
  if (PRIVATE_V6.check(address, 'ipv6')) return true;
  return false;
}

export interface PostOptions {
  timeoutMs?: number;
  /** Development and tests only: allow private addresses (a local receiver). Never set in production. */
  allowPrivateNetworks?: boolean;
  /** Extra CA certificates to trust (tests). */
  ca?: string | Buffer;
  /** Resolves the host (tests); default the system resolver. */
  resolve?: (host: string) => Promise<{ address: string; family: number }[]>;
}

export type PostResult = { status: number } | { error: string };

export async function postJson(url: string, body: string, headers: Record<string, string>, o: PostOptions = {}): Promise<PostResult> {
  let u: URL;
  try {
    u = new URL(url);
  } catch {
    return { error: 'invalid URL' };
  }
  if (u.protocol !== 'https:') return { error: 'not an https URL' };
  if (u.username || u.password) return { error: 'credentials in the URL' };
  const host = u.hostname.replace(/^\[|\]$/g, '');
  let addresses: { address: string; family: number }[];
  try {
    addresses = isIP(host) ? [{ address: host, family: isIP(host) }] : await (o.resolve ?? ((h) => lookup(h, { all: true, verbatim: true })))(host);
  } catch (err) {
    return { error: `DNS: ${(err as NodeJS.ErrnoException).code ?? (err as Error).message}` };
  }
  if (addresses.length === 0) return { error: 'DNS: no address' };
  if (!o.allowPrivateNetworks && addresses.some((a) => isPrivateAddress(a.address))) return { error: 'refused: the host resolves to a private or reserved address' };
  const target = addresses[0]!;
  const timeoutMs = o.timeoutMs ?? 10_000;
  return new Promise<PostResult>((resolve) => {
    let settled = false;
    const done = (r: PostResult) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(r);
    };
    const req = request(
      {
        host: u.hostname,
        servername: isIP(host) ? undefined : host,
        port: u.port || 443,
        path: `${u.pathname}${u.search}`,
        method: 'POST',
        headers: { ...headers, 'content-length': String(Buffer.byteLength(body)) },
        ca: o.ca,
        agent: false,
        // The vetted address, whatever the system resolver would say now.
        lookup: (_h, opts, cb) => {
          if ((opts as { all?: boolean }).all) (cb as unknown as (e: null, a: { address: string; family: number }[]) => void)(null, [target]);
          else cb(null, target.address, target.family);
        },
      },
      (res) => {
        // Only the status matters; the body is read and dropped (a receiver cannot make the worker hold it).
        res.on('data', () => {});
        res.on('end', () => done({ status: res.statusCode ?? 0 }));
        res.on('error', () => done({ status: res.statusCode ?? 0 }));
      },
    );
    const timer = setTimeout(() => {
      req.destroy();
      done({ error: `timeout after ${timeoutMs} ms` });
    }, timeoutMs);
    req.on('error', (err) => done({ error: (err as NodeJS.ErrnoException).code ?? err.message }));
    req.end(body);
  });
}
