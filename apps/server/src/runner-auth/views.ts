/**
 * The few pages of attaching a runner, server-rendered: no script, no third-party resource, nothing a page can be
 * tricked into running. People see the short version; administrators open "Details" for the rest.
 */

import { uploadNotice, type UploadNoticeItem } from '@kramahq/runner-protocol';

/** Escapes text for an HTML body or a double-quoted attribute. */
export const esc = (s: unknown): string =>
  String(s ?? '').replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);

/**
 * A machine name or another value that came from a request nobody signed: control characters and bidirectional
 * overrides removed, at most 64 characters. Always shown escaped, and always labelled as what the machine called itself.
 */
export function cleanLabel(raw: unknown, max = 64): string {
  const s = typeof raw === 'string' ? raw : '';
  return (
    s
      // eslint-disable-next-line no-control-regex
      .replace(/[\u0000-\u001f\u007f-\u009f\u200b-\u200f\u202a-\u202e\u2066-\u2069]/g, '')
      .trim()
      .slice(0, max)
  );
}

/** The headers every one of these pages is served with. No `form-action`: a form here ends in a redirect to the loopback address. */
export const PAGE_HEADERS = {
  'content-type': 'text/html; charset=utf-8',
  'cache-control': 'no-store',
  pragma: 'no-cache',
  'content-security-policy':
    "default-src 'none'; style-src 'unsafe-inline'; img-src data:; base-uri 'none'; frame-ancestors 'none'",
  'x-content-type-options': 'nosniff',
  'referrer-policy': 'no-referrer',
} as const;

const STYLE = `
  :root { color-scheme: light dark; --fg:#1b1f24; --muted:#59636e; --bg:#fff; --card:#f6f8fa; --line:#d0d7de; --accent:#0b57d0; --danger:#b3261e; }
  @media (prefers-color-scheme: dark) { :root { --fg:#e6edf3; --muted:#9198a1; --bg:#0d1117; --card:#161b22; --line:#30363d; --accent:#6ea8fe; --danger:#f2867f; } }
  body { margin:0; font:16px/1.5 system-ui,-apple-system,"Segoe UI",sans-serif; color:var(--fg); background:var(--bg); }
  main { max-width:34rem; margin:8vh auto; padding:0 1.25rem; }
  h1 { font-size:1.5rem; line-height:1.25; margin:0 0 .75rem; }
  p { margin:.5rem 0; }
  .muted { color:var(--muted); font-size:.9rem; }
  .card { background:var(--card); border:1px solid var(--line); border-radius:.75rem; padding:1rem 1.25rem; margin:1rem 0; }
  .card h2 { font-size:.8rem; text-transform:uppercase; letter-spacing:.05em; color:var(--muted); margin:0 0 .35rem; }
  ul { margin:.25rem 0; padding-left:1.25rem; }
  .row { display:flex; gap:.75rem; flex-wrap:wrap; margin-top:1.25rem; }
  button, .button { font:inherit; padding:.6rem 1.25rem; border-radius:.5rem; border:1px solid var(--line); background:var(--card); color:var(--fg); cursor:pointer; text-decoration:none; }
  button.primary { background:var(--accent); border-color:var(--accent); color:#fff; }
  input[type=text], input[type=email] { font:inherit; padding:.55rem .7rem; border-radius:.5rem; border:1px solid var(--line); background:var(--bg); color:var(--fg); width:100%; box-sizing:border-box; }
  .code { font:600 1.4rem/1.2 ui-monospace,monospace; letter-spacing:.15em; }
  .error { color:var(--danger); }
  details { margin-top:1rem; } summary { cursor:pointer; color:var(--muted); }
  dl { display:grid; grid-template-columns:max-content 1fr; gap:.25rem 1rem; font-size:.9rem; }
  dt { color:var(--muted); } dd { margin:0; overflow-wrap:anywhere; font-family:ui-monospace,monospace; }
`;

/** A whole page. `body` is trusted HTML the caller built with `esc`. */
export const page = (title: string, body: string): string =>
  `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta name="robots" content="noindex"><title>${esc(title)}</title><style>${STYLE}</style></head><body><main>${body}</main></body></html>`;

export interface ApprovalView {
  machineName: string;
  orgName: string;
  orgId: string;
  person: string;
  email?: string | undefined;
  role: string;
  via: 'browser' | 'device';
  os?: string | undefined;
  keyThumbprint?: string | undefined;
  scopes: string;
  clientId: string;
  csrf: string;
  action: string;
  validMinutes: number;
}

/**
 * "Attach <machine> to <org>?": what the runner will do and upload, and what stays on the machine, in plain words; an
 * administrator opens the details for the rest.
 */
export function approvalPage(v: ApprovalView): string {
  const machine = esc(v.machineName || 'this computer');
  // One text for this page and the runner's own connect command: it is written in the protocol package.
  const notice = uploadNotice();
  const item = (i: UploadNoticeItem) =>
    `<li><strong>${esc(i.title)}.</strong> ${esc(i.detail)}</li>`;
  return page(
    `Attach ${v.machineName || 'a computer'} to ${v.orgName}`,
    `<h1>Attach <strong>${machine}</strong> to <strong>${esc(v.orgName)}</strong>?</h1>
<p>You are signed in as <strong>${esc(v.person)}</strong>. Approve only if you started this on your own computer just now.</p>
<div class="card"><h2>What Krama will do</h2>
<ul><li>Run agents on that computer when you or your team send work to it.</li>
<li>${esc(notice.summary)}</li></ul></div>
<div class="card"><h2>What Krama receives</h2>
<ul>${notice.uploaded.map(item).join('')}</ul></div>
<div class="card"><h2>What stays on the computer</h2>
<ul><li>Its private key, which never leaves it.</li>
${notice.neverUploaded.map(item).join('')}</ul></div>
<form method="post" action="${esc(v.action)}">
<input type="hidden" name="csrf" value="${esc(v.csrf)}">
<div class="row"><button class="primary" type="submit" name="decision" value="approve">Attach this computer</button>
<button type="submit" name="decision" value="deny">Cancel</button></div>
</form>
<p class="muted">You can remove it at any time under Runners in Krama.</p>
<details><summary>Details</summary>
<dl>
<dt>Organisation</dt><dd>${esc(v.orgName)} (${esc(v.orgId)})</dd>
<dt>Signed in as</dt><dd>${esc(v.person)}${v.email ? ` &lt;${esc(v.email)}&gt;` : ''}</dd>
<dt>Your role there</dt><dd>${esc(v.role)}</dd>
<dt>Name the machine gave itself</dt><dd>${esc(v.machineName)} (not verified)</dd>
<dt>Operating system it reported</dt><dd>${esc(v.os ?? 'not reported')}</dd>
<dt>Key thumbprint</dt><dd>${esc(v.keyThumbprint ?? 'given when the runner registers')}</dd>
<dt>Requested access</dt><dd>${esc(v.scopes)}</dd>
<dt>Client</dt><dd>${esc(v.clientId)}</dd>
<dt>Started through</dt><dd>${v.via === 'device' ? 'a device code (no browser on the computer)' : 'the browser on the computer (loopback redirect)'}</dd>
<dt>Valid for</dt><dd>${esc(v.validMinutes)} minutes after you approve</dd>
</dl></details>`,
  );
}

/** Shown to someone whose role does not allow attaching a machine. */
export function refusedPage(v: {
  orgName: string;
  machineName: string;
  required: string;
  held?: string | undefined;
  action: string;
  csrf: string;
}): string {
  return page(
    'You cannot attach this computer',
    `<h1>You cannot attach <strong>${esc(v.machineName || 'this computer')}</strong> to <strong>${esc(v.orgName)}</strong></h1>
<p>Attaching a computer needs the <strong>${esc(v.required)}</strong> role or higher in ${esc(v.orgName)}${v.held ? `, and yours is <strong>${esc(v.held)}</strong>` : ''}. Ask an administrator of ${esc(v.orgName)} to attach it, or to change your role.</p>
<form method="post" action="${esc(v.action)}"><input type="hidden" name="csrf" value="${esc(v.csrf)}">
<div class="row"><button type="submit" name="decision" value="deny">Close</button></div></form>`,
  );
}

/** Asks who is signing in, when the request did not say which organisation. */
export function signInPage(v: {
  action: string;
  machineName: string;
  message?: string | undefined;
  returnTo: string;
}): string {
  return page(
    'Sign in to attach a computer',
    `<h1>Sign in to Krama</h1>
<p>${v.machineName ? `<strong>${esc(v.machineName)}</strong> wants to be attached to your Krama organisation.` : 'A computer wants to be attached to your Krama organisation.'} Sign in with your work account to continue.</p>
${v.message ? `<p class="error">${esc(v.message)}</p>` : ''}
<form method="get" action="${esc(v.action)}">
<input type="hidden" name="returnTo" value="${esc(v.returnTo)}">
<p><label>Work email<br><input type="email" name="email" autocomplete="email" required autofocus></label></p>
<div class="row"><button class="primary" type="submit">Continue</button></div></form>`,
  );
}

export function messagePage(title: string, message: string, extra = ''): string {
  return page(title, `<h1>${esc(title)}</h1><p>${esc(message)}</p>${extra}`);
}

/** RFC 8628, section 3.3: where the person types the code their computer showed. `form` is the library's, with its own token. */
export function deviceCodePage(form: string, error?: string): string {
  return page(
    'Attach a computer',
    `<h1>Attach a computer</h1><p>Type the code your computer is showing.</p>${error ? `<p class="error">${esc(error)}</p>` : ''}${form}<div class="row"><button class="primary" type="submit" form="op.deviceInputForm">Continue</button></div>`,
  );
}

export function deviceConfirmPage(form: string, clientName: string, userCode: string): string {
  return page(
    'Is this the code on your computer?',
    `<h1>Is this the code on your computer?</h1><p class="code">${esc(userCode)}</p>
<p>Only continue if you started this yourself, on a computer you control, and its screen shows exactly this code. <strong>${esc(clientName)}</strong> will be able to run agents for your organisation.</p>${form}<div class="row"><button class="primary" type="submit" form="op.deviceConfirmForm">Yes, this is my computer</button><button type="submit" form="op.deviceConfirmForm" name="abort" value="yes">Cancel</button></div>`,
  );
}

export const deviceDonePage = (): string =>
  page('Done', '<h1>Done</h1><p>You can close this window and go back to your computer.</p>');
