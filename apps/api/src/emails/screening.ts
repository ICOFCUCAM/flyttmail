import type { AttachmentInput } from './send-request.ts';

// Content screening on the way in (plan §5, WP 1.3), ported from prototype/src/services/security.ts screenContent.
// A block is a 422 with a reason code and a security event; a suspicious-but-allowed signal is an event only.

const DANGEROUS_EXTENSIONS = new Set([
  'exe', 'scr', 'bat', 'cmd', 'com', 'pif', 'vbs', 'vbe', 'js', 'jse', 'wsf', 'wsh', 'hta', 'msi', 'msp', 'jar', 'ps1', 'psm1', 'lnk', 'reg', 'cpl', 'dll', 'iso', 'img', 'vhd',
]);
const MACRO_EXTENSIONS = new Set(['docm', 'xlsm', 'pptm', 'dotm', 'xltm']);

export interface ScreeningResult {
  /** The first reason to refuse, if any. */
  block?: { field: string; reasonCode: 'attachment_blocked' | 'link_blocked'; message: string; details: Record<string, unknown> };
  /** Allowed, but recorded as security events. */
  signals: { type: string; details: Record<string, unknown> }[];
}

/** Windows executables start with MZ, whatever the file is called. */
const looksExecutable = (content: Buffer) => content.length >= 2 && content[0] === 0x4d && content[1] === 0x5a;

export function screenContent(
  content: { html: string | null; text: string | null; attachments: AttachmentInput[] },
  blockedLinkDomains: readonly string[],
): ScreeningResult {
  const signals: ScreeningResult['signals'] = [];
  for (const [i, a] of content.attachments.entries()) {
    const ext = a.filename.toLowerCase().split('.').pop() ?? '';
    const why = DANGEROUS_EXTENSIONS.has(ext) ? 'executable file type' : MACRO_EXTENSIONS.has(ext) ? 'macro-enabled document' : looksExecutable(a.content) ? 'executable content' : null;
    if (why) {
      return {
        block: { field: `attachments[${i}]`, reasonCode: 'attachment_blocked', message: `${a.filename} is not allowed (${why})`, details: { filename: a.filename, reason: why } },
        signals,
      };
    }
  }
  const body = `${content.html ?? ''}\n${content.text ?? ''}`;
  const seen = new Set<string>();
  for (const m of body.matchAll(/https?:\/\/([^/\s"'<>?#:]+)/gi)) {
    const host = m[1].toLowerCase().replace(/\.$/, '');
    if (seen.has(host)) continue;
    seen.add(host);
    if (blockedLinkDomains.some((d) => host === d || host.endsWith(`.${d}`))) {
      return { block: { field: 'html', reasonCode: 'link_blocked', message: `Links to ${host} are not allowed`, details: { host } }, signals };
    }
    // Bare-IP links are a classic phishing marker: allowed, but reported.
    if (/^\d{1,3}(\.\d{1,3}){3}$/.test(host)) signals.push({ type: 'content.ip_link', details: { host } });
  }
  return { signals };
}
