// Open/click tracking and unsubscribe links. Every link is HMAC-signed so the click endpoint
// cannot be abused as an open redirect.
import { hmac, safeEqual } from '../lib/util.ts';

export function sign(secret: string, value: string): string {
  return hmac(secret, value).slice(0, 32);
}

export function verify(secret: string, value: string, sig: string): boolean {
  return safeEqual(sign(secret, value), sig);
}

export function openPixelUrl(publicUrl: string, secret: string, emailId: string): string {
  return `${publicUrl}/t/o/${emailId}/${sign(secret, `open:${emailId}`)}.gif`;
}

export function clickUrl(publicUrl: string, secret: string, emailId: string, target: string): string {
  const sig = sign(secret, `click:${emailId}:${target}`);
  return `${publicUrl}/t/c/${emailId}/${sig}?u=${encodeURIComponent(target)}`;
}

export function unsubscribeUrl(publicUrl: string, secret: string, contactId: string): string {
  return `${publicUrl}/u/${contactId}/${sign(secret, `unsub:${contactId}`)}`;
}

/** Rewrite http(s) links to go through the click tracker and append the open pixel. */
export function instrumentHtml(html: string, opts: { publicUrl: string; secret: string; emailId: string; opens: boolean; clicks: boolean }): string {
  let out = html;
  if (opts.clicks) {
    out = out.replace(/(<a\b[^>]*?\bhref\s*=\s*)(["'])(https?:\/\/[^"']+)\2/gi, (_m, pre: string, q: string, url: string) => {
      const decoded = url.replace(/&amp;/g, '&');
      if (decoded.startsWith(opts.publicUrl)) return `${pre}${q}${url}${q}`; // leave our own links (unsubscribe) alone
      return `${pre}${q}${clickUrl(opts.publicUrl, opts.secret, opts.emailId, decoded).replace(/&/g, '&amp;')}${q}`;
    });
  }
  if (opts.opens) {
    const pixel = `<img src="${openPixelUrl(opts.publicUrl, opts.secret, opts.emailId)}" width="1" height="1" alt="" style="display:none">`;
    out = /<\/body>/i.test(out) ? out.replace(/<\/body>/i, `${pixel}</body>`) : out + pixel;
  }
  return out;
}

export const TRANSPARENT_GIF = Buffer.from('R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7', 'base64');
