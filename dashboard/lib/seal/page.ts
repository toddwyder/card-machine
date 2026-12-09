import { createHash } from 'node:crypto';
import { BASE_PATH } from '../base-path.mjs';
import { MAX_SECRET_BYTES, SEAL_HEADER, filterOwnerHeader, refuse } from './drop.ts';

const KEY_URL = `${BASE_PATH}/api/seal/key`;
const SEND_URL = `${BASE_PATH}/api/seal`;

const SCRIPT = `
'use strict';
const KEY_URL = ${JSON.stringify(KEY_URL)};
const SEND_URL = ${JSON.stringify(SEND_URL)};
const SEAL_HEADER = ${JSON.stringify(SEAL_HEADER)};
const MAX_SECRET_BYTES = ${String(MAX_SECRET_BYTES)};
const enc = new TextEncoder();
const text = (node, message, kind) => { node.textContent = message; node.dataset.kind = kind; };
const base64 = (bytes) => btoa(Array.from(bytes, (byte) => String.fromCharCode(byte)).join(''));
const hex = (bytes) => Array.from(bytes, (byte) => byte.toString(16).padStart(2, '0')).join('');
const make = (tag, props, ...children) => {
  const node = document.createElement(tag);
  Object.assign(node, props);
  node.append(...children);
  return node;
};

const fingerprint = async (key) => {
  const digest = new Uint8Array(await crypto.subtle.digest('SHA-256', enc.encode(key.crv + ':' + key.x + ':' + key.y)));
  const digits = hex(digest);
  return Array.from({ length: 8 }, (_, index) => digits.slice(index * 8, index * 8 + 8)).join(' ');
};

const sealTo = async (publicKey, slot, secret) => {
  const info = enc.encode('card-machine-secret-zero:' + slot);
  const recipient = await crypto.subtle.importKey('jwk', publicKey, { name: 'ECDH', namedCurve: 'P-256' }, false, []);
  const ephemeral = await crypto.subtle.generateKey({ name: 'ECDH', namedCurve: 'P-256' }, true, ['deriveBits']);
  const shared = await crypto.subtle.deriveBits({ name: 'ECDH', public: recipient }, ephemeral.privateKey, 256);
  const salt = crypto.getRandomValues(new Uint8Array(16));
  const nonce = crypto.getRandomValues(new Uint8Array(12));
  const material = await crypto.subtle.importKey('raw', shared, 'HKDF', false, ['deriveKey']);
  const aes = await crypto.subtle.deriveKey({ name: 'HKDF', hash: 'SHA-256', salt, info }, material, { name: 'AES-GCM', length: 256 }, false, ['encrypt']);
  const sealed = await crypto.subtle.encrypt({ name: 'AES-GCM', iv: nonce, additionalData: info }, aes, enc.encode(secret));
  const point = await crypto.subtle.exportKey('jwk', ephemeral.publicKey);
  return {
    version: 1,
    slot,
    salt: base64(salt),
    nonce: base64(nonce),
    ephemeralKey: { kty: point.kty, crv: point.crv, x: point.x, y: point.y },
    ciphertext: base64(new Uint8Array(sealed)),
  };
};

const row = (state, slot, info) => {
  const input = make('input', { type: 'password', id: 'secret-' + slot.replaceAll('/', '-'), autocomplete: 'off', maxLength: MAX_SECRET_BYTES, spellcheck: false, disabled: info.status === 'filled' });
  input.setAttribute('autocapitalize', 'off');
  const result = make('p', { className: 'result' });
  result.setAttribute('role', 'status');
  const button = make('button', { type: 'button', disabled: info.status === 'filled' }, 'Seal and send');
  const label = make('label', { htmlFor: input.id }, 'Token');
  button.addEventListener('click', async () => {
    let secret = input.value.trim();
    input.value = '';
    if (!secret) return text(result, 'Paste the token first.', 'error');
    if (enc.encode(secret).length > MAX_SECRET_BYTES) return text(result, 'That is longer than any token this box accepts.', 'error');
    button.disabled = true;
    input.disabled = true;
    text(result, 'Sealing in this browser.', 'working');
    try {
      const sealing = sealTo(state.publicKey, slot, secret);
      secret = '';
      const envelope = await sealing;
      const response = await fetch(SEND_URL, {
        method: 'POST',
        credentials: 'same-origin',
        cache: 'no-store',
        headers: { 'content-type': 'application/json', [SEAL_HEADER]: '1' },
        body: JSON.stringify(envelope),
      });
      const body = await response.json().catch(() => ({}));
      if (response.status === 202) text(result, 'Received. The next deploy takes it in. This does not show who sealed it.', 'ok');
      else text(result, typeof body.error === 'string' ? body.error : 'The box answered ' + String(response.status) + '.', 'error');
    } catch {
      input.value = '';
      text(result, 'Could not seal or send. The field is cleared; paste the token again.', 'error');
    } finally {
      secret = '';
      input.value = '';
      button.disabled = false;
      input.disabled = false;
    }
  });
  window.addEventListener('pagehide', () => { input.value = ''; });
  window.addEventListener('pageshow', () => { input.value = ''; });
  return make('section', { className: 'slot' },
    make('h2', {}, slot),
    make('p', {}, 'Reads ' + info.why + '.'),
    make('p', { className: 'state' }, info.status === 'filled' ? 'Already holds a token. Replacing one is done on the box.' : 'Empty.'),
    label, input, button, result);
};

const start = async () => {
  const note = document.getElementById('note');
  if (!window.isSecureContext || !crypto.subtle) return text(note, 'This browser cannot seal here. Open the page over https.', 'error');
  const response = await fetch(KEY_URL, { cache: 'no-store', credentials: 'same-origin' });
  const state = await response.json();
  if (!response.ok) return text(note, state.error || 'The box did not answer.', 'error');
  document.getElementById('fingerprint').textContent = await fingerprint(state.publicKey);
  document.getElementById('slots').replaceChildren(...Object.entries(state.slots).map(([slot, info]) => row(state, slot, info)));
  text(note, '', 'ok');
};

start().catch(() => text(document.getElementById('note'), 'Could not load the key.', 'error'));
`;

const STYLE = `
body{font:16px/1.5 system-ui,sans-serif;margin:0;background:#faf8f4;color:#1d1b17}
main{max-width:40rem;margin:0 auto;padding:2rem 1rem}
h1{font-size:1.5rem;margin:0 0 .5rem}h2{font-size:1rem;font-family:ui-monospace,monospace;margin:0}
.slot{border:1px solid #cfc8bb;border-radius:.5rem;padding:1rem;margin:1rem 0;background:#fff}
.slot p{margin:.25rem 0}label{display:block;margin-top:.75rem;font-weight:600}
input{display:block;width:100%;box-sizing:border-box;margin:.25rem 0 .75rem;padding:.5rem;font:inherit}
button{font:inherit;padding:.5rem 1rem;cursor:pointer}button:disabled{cursor:not-allowed}
code{font-family:ui-monospace,monospace;word-break:break-all}
[data-kind=error]{color:#9b1c1c}[data-kind=ok]{color:#1d5f2b}
`;

const sha256 = (source: string): string => `'sha256-${createHash('sha256').update(source, 'utf8').digest('base64')}'`;

const HTML = `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="robots" content="noindex">
<title>Seal a token · Mission control</title>
<style>${STYLE}</style>
</head>
<body>
<main>
<h1>Seal a token to this box</h1>
<p>The token is encrypted in this browser to the box's public key. The server only ever receives ciphertext, and root opens it on the next deploy.</p>
<p>Key fingerprint, to compare with the last deploy log: <code id="fingerprint">loading</code></p>
<p id="note" role="status"></p>
<div id="slots"></div>
</main>
<script>${SCRIPT}</script>
</body>
</html>
`;

const PAGE_HEADERS = {
  'content-type': 'text/html; charset=utf-8',
  'cache-control': 'no-store, max-age=0',
  pragma: 'no-cache',
  'content-security-policy': [
    "default-src 'none'",
    `script-src ${sha256(SCRIPT)}`,
    `style-src ${sha256(STYLE)}`,
    "connect-src 'self'",
    "base-uri 'none'",
    "form-action 'none'",
    "frame-ancestors 'none'",
  ].join('; '),
  'referrer-policy': 'no-referrer',
  'x-content-type-options': 'nosniff',
  'x-frame-options': 'DENY',
  'cross-origin-opener-policy': 'same-origin',
};

export const handlePage = (request: Request): Response => {
  const refused = filterOwnerHeader(request);
  if (refused) return refuse(refused);
  return new Response(HTML, { headers: PAGE_HEADERS });
};
