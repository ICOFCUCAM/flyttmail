// Reports as the MTA pipes them, from the prototype's tests (prototype/test/mta-feedback.test.ts). Exported as
// @flyttmail/inbound-worker/testing for the end-to-end tests.

/** A DSN as Postfix writes it (multipart/report with a message/delivery-status part). */
export function dsn(o: { envid?: string; rcpt: string; action: string; status: string; diag?: string; encoding?: 'base64'; extra?: { rcpt: string; action: string; status: string }[] }): string {
  const block = (r: { rcpt: string; action: string; status: string; diag?: string }) => [
    `Final-Recipient: rfc822; ${r.rcpt}`,
    `Original-Recipient: rfc822;${r.rcpt}`,
    `Action: ${r.action}`,
    `Status: ${r.status}`,
    'Remote-MTA: dns; mx.example.org',
    ...(r.diag ? [`Diagnostic-Code: smtp; ${r.diag}`] : []),
    '',
  ];
  const status = [
    'Reporting-MTA: dns; mta1.flyttmail.test',
    ...(o.envid ? [`Original-Envelope-Id: ${o.envid}`] : []),
    'Arrival-Date: Fri, 18 Dec 2026 12:00:00 +0000 (UTC)',
    '',
    ...block(o),
    ...(o.extra ?? []).flatMap(block),
  ].join('\r\n');
  const body = o.encoding === 'base64' ? Buffer.from(status).toString('base64') : status;
  return [
    'From: MAILER-DAEMON@mta1.flyttmail.test (Mail Delivery System)',
    'Subject: Delivery Status Notification',
    'MIME-Version: 1.0',
    'Content-Type: multipart/report; report-type=delivery-status;',
    '\tboundary="ABC123.1797600000/mta1.flyttmail.test"',
    '',
    '--ABC123.1797600000/mta1.flyttmail.test',
    'Content-Type: text/plain; charset=us-ascii',
    '',
    'This is the mail system at host mta1.flyttmail.test.',
    '',
    '--ABC123.1797600000/mta1.flyttmail.test',
    'Content-Type: message/delivery-status',
    ...(o.encoding ? [`Content-Transfer-Encoding: ${o.encoding}`] : []),
    '',
    body,
    '--ABC123.1797600000/mta1.flyttmail.test',
    'Content-Type: text/rfc822-headers',
    '',
    'Subject: hi',
    '--ABC123.1797600000/mta1.flyttmail.test--',
    '',
  ].join('\r\n');
}

/** An ARF report (RFC 5965) as Yahoo or Microsoft sends it. */
export function arf(o: { type?: string; rcpt?: string; original: string; originalType?: string }): string {
  return [
    'From: feedback@arf.example.net',
    'To: fbl@mta1.flyttmail.test',
    'Subject: FW: complaint',
    'MIME-Version: 1.0',
    'Content-Type: multipart/report; report-type=feedback-report; boundary="FBL"',
    '',
    '--FBL',
    'Content-Type: text/plain',
    '',
    'This is an email abuse report.',
    '--FBL',
    'Content-Type: message/feedback-report',
    '',
    `Feedback-Type: ${o.type ?? 'abuse'}`,
    'User-Agent: ExampleFBL/1.0',
    'Version: 1',
    ...(o.rcpt ? [`Original-Rcpt-To: ${o.rcpt}`] : []),
    'Source-IP: 203.0.113.25',
    '',
    '--FBL',
    `Content-Type: ${o.originalType ?? 'message/rfc822'}`,
    '',
    o.original,
    '--FBL--',
    '',
  ].join('\r\n');
}

/** The reported message's headers (and a body). */
export const original = (h: Record<string, string>) => Object.entries(h).map(([k, v]) => `${k}: ${v}`).join('\r\n') + '\r\n\r\nbody';
