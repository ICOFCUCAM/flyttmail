// Starter email templates: three designs (the FlyttMail brand directions) for three common emails.
// A customer picks one in the console, changes the words and saves it as their own template.
// The HTML is built for email clients: tables, inline styles, a 600 px column, web-safe fallback fonts
// and a "bulletproof" button. Nothing in it names FlyttMail, so the mail carries the customer's brand only.
import { escapeHtml } from './templates.ts';

export type StyleId = 'fjord' | 'signal' | 'letterpress';
export type KindId = 'welcome' | 'receipt' | 'password-reset';

interface Style {
  name: string;
  description: string;
  scheme: 'light' | 'dark';
  page: string; card: string; ink: string; muted: string; line: string;
  accent: string; onAccent: string; accentText: string;
  body: string; heading: string; headingWeight: number; headingSize: number; radius: number;
}

export const STYLES: Record<StyleId, Style> = {
  fjord: {
    name: 'Fjord', description: 'Calm and precise: ink text, one pine-green button, on a cool grey page.', scheme: 'light',
    page: '#EEF2F6', card: '#FFFFFF', ink: '#0E1A2B', muted: '#4A5868', line: '#DCE3EA',
    accent: '#0F7F6C', onAccent: '#FFFFFF', accentText: '#0F7F6C',
    body: "'Inter',-apple-system,'Segoe UI',Helvetica,Arial,sans-serif", heading: "'Inter Tight','Inter',-apple-system,'Segoe UI',Helvetica,Arial,sans-serif",
    headingWeight: 600, headingSize: 28, radius: 10,
  },
  signal: {
    name: 'Signal', description: 'Dark and technical: near-black panels with one electric-lime button.', scheme: 'dark',
    page: '#08090B', card: '#111317', ink: '#F1F2F4', muted: '#A2A8B3', line: '#23262D',
    accent: '#C6F135', onAccent: '#0A0B0D', accentText: '#C6F135',
    body: "-apple-system,'Segoe UI',Helvetica,Arial,sans-serif", heading: "-apple-system,'Segoe UI',Helvetica,Arial,sans-serif",
    headingWeight: 600, headingSize: 28, radius: 8,
  },
  letterpress: {
    name: 'Letterpress', description: 'Warm and editorial: a serif headline on paper tones with one deep-red button.', scheme: 'light',
    page: '#EFE9DF', card: '#FAF7F1', ink: '#1C1A17', muted: '#5E574D', line: '#E0D7C8',
    accent: '#B93A24', onAccent: '#FFFFFF', accentText: '#A83420',
    body: "'Inter',-apple-system,'Segoe UI',Helvetica,Arial,sans-serif", heading: "'Instrument Serif',Georgia,'Times New Roman',serif",
    headingWeight: 400, headingSize: 36, radius: 4,
  },
};

interface Content {
  name: string;
  subject: string;
  preheader: string;
  heading: string;
  paragraphs: string[];          // template HTML; {{ vars }} allowed
  rows?: [string, string][];     // a summary table (label, value)
  button: { label: string; url: string };
  after: string;                 // small print under the button
  text: string;                  // the plain-text part
  variables: Record<string, string>;  // sample values for the preview
}

const COMPANY = '{{ company_name | "Your company" }}';

export const KINDS: Record<KindId, Content> = {
  welcome: {
    name: 'Welcome',
    subject: `Welcome to ${COMPANY}`,
    preheader: 'Your account is ready. Here is how to get started.',
    heading: 'Welcome, {{ first_name | "there" }}',
    paragraphs: [
      `Thanks for joining ${COMPANY}. Your account is ready to use.`,
      'Start by finishing your profile. It takes about two minutes, and you can change everything later.',
    ],
    button: { label: 'Get started', url: '{{ action_url | "https://example.com" }}' },
    after: 'If you did not create this account, you can ignore this email.',
    text: `Welcome, {{ first_name | "there" }}\n\nThanks for joining ${COMPANY}. Your account is ready to use.\n\nGet started: {{ action_url | "https://example.com" }}\n\nIf you did not create this account, you can ignore this email.\n\n${COMPANY}`,
    variables: { company_name: 'Acme', first_name: 'Ada', action_url: 'https://acme.example/start' },
  },
  receipt: {
    name: 'Receipt',
    subject: 'Your receipt for order {{ order_number }}',
    preheader: 'Thanks for your order. Your receipt is below.',
    heading: 'Thanks for your order',
    paragraphs: ['Hi {{ first_name | "there" }}, we have received your payment. Your receipt is below.'],
    rows: [['Order', '{{ order_number }}'], ['Date', '{{ order_date }}'], ['Paid with', '{{ payment_method | "Card" }}'], ['Total', '{{ order_total }}']],
    button: { label: 'View your order', url: '{{ order_url | "https://example.com" }}' },
    after: `Questions about your order? Reply to this email and ${COMPANY} will help.`,
    text: `Thanks for your order\n\nHi {{ first_name | "there" }}, we have received your payment. Your receipt is below.\n\nOrder: {{ order_number }}\nDate: {{ order_date }}\nPaid with: {{ payment_method | "Card" }}\nTotal: {{ order_total }}\n\nView your order: {{ order_url | "https://example.com" }}\n\n${COMPANY}`,
    variables: { company_name: 'Acme', first_name: 'Ada', order_number: '#10482', order_date: '29 December 2026', payment_method: 'Visa ending 4242', order_total: '€129.00', order_url: 'https://acme.example/orders/10482' },
  },
  'password-reset': {
    name: 'Password reset',
    subject: 'Reset your password',
    preheader: 'Use this link to choose a new password.',
    heading: 'Reset your password',
    paragraphs: [
      `We received a request to reset the password for your ${COMPANY} account, {{ email }}.`,
      'The link works for {{ expires_in | "60 minutes" }} and can be used once.',
    ],
    button: { label: 'Choose a new password', url: '{{ reset_url | "https://example.com" }}' },
    after: 'If you did not ask for this, ignore this email. Your password stays the same.',
    text: `Reset your password\n\nWe received a request to reset the password for your ${COMPANY} account, {{ email }}.\nThe link works for {{ expires_in | "60 minutes" }} and can be used once.\n\n{{ reset_url | "https://example.com" }}\n\nIf you did not ask for this, ignore this email. Your password stays the same.`,
    variables: { company_name: 'Acme', email: 'ada@example.org', expires_in: '60 minutes', reset_url: 'https://acme.example/reset/k3J9' },
  },
};

function html(s: Style, c: Content): string {
  const p = (t: string) => `<p style="margin:0 0 16px;font:400 16px/1.6 ${s.body};color:${s.ink}">${t}</p>`;
  const rows = c.rows
    ? `<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="margin:8px 0 24px;border-top:1px solid ${s.line}">${c.rows.map(([k, v], i) => {
      const last = i === c.rows!.length - 1;
      return `<tr><td style="padding:12px 0;border-bottom:1px solid ${s.line};font:400 15px/1.4 ${s.body};color:${s.muted}">${k}</td><td align="right" style="padding:12px 0;border-bottom:1px solid ${s.line};font:${last ? 700 : 500} 15px/1.4 ${s.body};color:${s.ink}">${v}</td></tr>`;
    }).join('')}</table>`
    : '';
  return `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<meta name="color-scheme" content="${s.scheme}">
<meta name="supported-color-schemes" content="${s.scheme}">
<title>${escapeHtml(c.name)}</title>
</head>
<body style="margin:0;padding:0;background:${s.page}">
<div style="display:none;max-height:0;overflow:hidden;opacity:0">${c.preheader}</div>
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="background:${s.page}">
<tr><td align="center" style="padding:40px 16px">
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="max-width:600px">
<tr><td style="padding:0 8px 20px;font:${s.headingWeight === 400 ? 400 : 700} ${s.headingWeight === 400 ? 24 : 18}px/1 ${s.heading};color:${s.ink}">${COMPANY}</td></tr>
<tr><td style="background:${s.card};border:1px solid ${s.line};border-radius:${s.radius + 4}px;padding:40px 40px 32px">
<h1 style="margin:0 0 20px;font:${s.headingWeight} ${s.headingSize}px/1.15 ${s.heading};letter-spacing:-0.5px;color:${s.ink}">${c.heading}</h1>
${c.paragraphs.map(p).join('\n')}
${rows}
<table role="presentation" cellpadding="0" cellspacing="0" style="margin:8px 0 28px"><tr><td style="border-radius:${s.radius}px;background:${s.accent}">
<a href="${c.button.url}" style="display:inline-block;padding:14px 24px;font:600 15px/1 ${s.body};color:${s.onAccent};text-decoration:none;border-radius:${s.radius}px">${c.button.label}</a>
</td></tr></table>
<p style="margin:0;font:400 14px/1.6 ${s.body};color:${s.muted}">${c.after}</p>
</td></tr>
<tr><td style="padding:24px 8px 0;font:400 13px/1.6 ${s.body};color:${s.muted}">${COMPANY}<br>{{ company_address | "" }}</td></tr>
</table>
</td></tr>
</table>
</body>
</html>`;
}

export interface Starter {
  id: string;
  style: StyleId;
  style_name: string;
  style_description: string;
  kind: KindId;
  name: string;
  subject: string;
  html: string;
  text: string;
  variables: Record<string, string>;
}

export const STARTERS: Starter[] = (Object.keys(STYLES) as StyleId[]).flatMap((style) =>
  (Object.keys(KINDS) as KindId[]).map((kind) => {
    const s = STYLES[style];
    const c = KINDS[kind];
    return {
      id: `${style}-${kind}`, style, style_name: s.name, style_description: s.description, kind,
      name: `${c.name} (${s.name})`, subject: c.subject, html: html(s, c), text: c.text, variables: c.variables,
    };
  }));
