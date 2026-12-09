import { randomBytes } from 'node:crypto';
import { linkSync, openSync, closeSync, readFileSync, unlinkSync, writeSync } from 'node:fs';
import { join } from 'node:path';

export const PUBLIC_STATE_FILE = '/srv/card-machine/secret-zero-public.json';
export const DROP_DIRECTORY = '/srv/card-machine/sealed';

export interface SealPaths {
  publicFile: string;
  drop: string;
}

export const sealPaths = (): SealPaths => ({
  publicFile: process.env.SEAL_PUBLIC_FILE ?? PUBLIC_STATE_FILE,
  drop: process.env.SEAL_DROP_DIRECTORY ?? DROP_DIRECTORY,
});

/** Who the sealing page answers. Tailscale puts this header on a request it forwarded for a signed-in user. */
export const ALLOWED_LOGINS: readonly string[] = ['toddwyder@gmail.com'];
const LOGIN_HEADER = 'tailscale-user-login';

export const SEAL_HEADER = 'x-seal-request';
/** The longest secret the page seals, in UTF-8 bytes. A 1Password service-account token is about a kilobyte. */
export const MAX_SECRET_BYTES = 4096;
const TAG_BYTES = 16;
const MAX_CIPHERTEXT_BYTES = MAX_SECRET_BYTES + TAG_BYTES;
export const MAX_BODY_BYTES = 16 * 1024;

export interface Refusal {
  status: number;
  error: string;
}

const isRefusal = (value: unknown): value is Refusal => typeof value === 'object' && value !== null && 'error' in value && 'status' in value;

const HEADERS = {
  'cache-control': 'no-store, max-age=0',
  pragma: 'no-cache',
  'x-content-type-options': 'nosniff',
  'referrer-policy': 'no-referrer',
};

export const json = (body: unknown, status: number): Response => Response.json(body, { status, headers: HEADERS });
export const refuse = (refusal: Refusal): Response => json({ error: refusal.error }, refusal.status);

export const filterOwnerHeader = (request: Request): Refusal | null =>
  ALLOWED_LOGINS.includes(request.headers.get(LOGIN_HEADER) ?? '')
    ? null
    : { status: 403, error: 'this page answers the machine owner, signed in through the tailnet' };

// The request-forgery rules for a POST. A browser sets Sec-Fetch-Site itself and a page cannot change
// it, so `same-origin` means this page, not another site the person has open. The custom header and the
// JSON content type cannot be sent cross-site without a preflight, and nothing here sends the
// Access-Control headers that would let one succeed (Next answers OPTIONS itself, with none).
export const checkSameOrigin = (request: Request): Refusal | null => {
  if (request.headers.get('sec-fetch-site') !== 'same-origin' || !request.headers.get('origin')) {
    return { status: 403, error: 'this has to be sent from the sealing page itself' };
  }
  try {
    const origin = new URL(request.headers.get('origin')!);
    const host = request.headers.get('host') ?? new URL(request.url).host;
    if (!['http:', 'https:'].includes(origin.protocol) || origin.origin !== request.headers.get('origin') || origin.host !== host) {
      return { status: 403, error: 'this has to be sent from the sealing page itself' };
    }
  } catch {
    return { status: 403, error: 'this has to be sent from the sealing page itself' };
  }
  if (request.headers.get(SEAL_HEADER) !== '1') return { status: 403, error: 'this has to be sent from the sealing page itself' };
  if ((request.headers.get('content-type') ?? '').split(';')[0]?.trim().toLowerCase() !== 'application/json') return { status: 415, error: 'send JSON' };
  return null;
};

const readBody = async (request: Request): Promise<string | Refusal> => {
  const tooLarge: Refusal = { status: 413, error: 'that is larger than any sealed token' };
  const declared = Number(request.headers.get('content-length') ?? '0');
  if (declared > MAX_BODY_BYTES) return tooLarge;
  if (!request.body) return { status: 400, error: 'no body' };
  const reader = request.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > MAX_BODY_BYTES) {
      await reader.cancel();
      return tooLarge;
    }
    chunks.push(value);
  }
  return Buffer.concat(chunks).toString('utf8');
};

export interface PublicState {
  version: 1;
  publicKey: { kty: string; crv: string; x: string; y: string };
  slots: Record<string, { vault: string; why: string; status: 'filled' | 'empty' }>;
}

const isText = (value: unknown): value is string => typeof value === 'string';

export const readState = (file: string): PublicState | Refusal => {
  const unavailable: Refusal = { status: 503, error: 'the box has not published its key yet; it does that on a deploy' };
  let parsed: { version?: unknown; publicKey?: Record<string, unknown>; slots?: Record<string, { vault?: unknown; why?: unknown; status?: unknown }> };
  try {
    parsed = JSON.parse(readFileSync(file, 'utf8'));
  } catch {
    return unavailable;
  }
  if (typeof parsed !== 'object' || parsed === null) return unavailable;
  const key = parsed.publicKey;
  if (parsed.version !== 1 || !key || key.kty !== 'EC' || key.crv !== 'P-256' || !isText(key.x) || !isText(key.y) || !parsed.slots) return unavailable;
  const slots: PublicState['slots'] = {};
  for (const [name, slot] of Object.entries(parsed.slots)) {
    if (typeof slot === 'object' && slot !== null && isText(slot.vault) && isText(slot.why) && (slot.status === 'filled' || slot.status === 'empty')) slots[name] = { vault: slot.vault, why: slot.why, status: slot.status };
  }
  return { version: 1, publicKey: { kty: 'EC', crv: 'P-256', x: key.x, y: key.y }, slots };
};

const decoded = (text: unknown, encoding: 'base64' | 'base64url'): Buffer | null => {
  if (!isText(text) || text.length > MAX_CIPHERTEXT_BYTES * 2) return null;
  const bytes = Buffer.from(text, encoding);
  // A round trip is the strict check: node's decoder skips characters it does not know.
  return bytes.toString(encoding) === text ? bytes : null;
};

export interface Envelope {
  version: 1;
  slot: string;
  salt: string;
  nonce: string;
  ephemeralKey: { kty: 'EC'; crv: 'P-256'; x: string; y: string };
  ciphertext: string;
}

const NOT_AN_ENVELOPE: Refusal = { status: 400, error: 'that is not a sealed envelope for this box' };

export const parseEnvelope = (text: string, slots: PublicState['slots']): Envelope | Refusal => {
  let input: Record<string, unknown>;
  try {
    input = JSON.parse(text);
  } catch {
    return NOT_AN_ENVELOPE;
  }
  if (typeof input !== 'object' || input === null) return NOT_AN_ENVELOPE;
  const key = input.ephemeralKey as Record<string, unknown> | null;
  if (input.version !== 1 || !isText(input.slot) || !Object.prototype.hasOwnProperty.call(slots, input.slot) || typeof key !== 'object' || key === null) return NOT_AN_ENVELOPE;
  if (key.kty !== 'EC' || key.crv !== 'P-256') return NOT_AN_ENVELOPE;
  const salt = decoded(input.salt, 'base64');
  const nonce = decoded(input.nonce, 'base64');
  const x = decoded(key.x, 'base64url');
  const y = decoded(key.y, 'base64url');
  const ciphertext = decoded(input.ciphertext, 'base64');
  if (salt?.length !== 16 || nonce?.length !== 12 || x?.length !== 32 || y?.length !== 32 || !ciphertext) return NOT_AN_ENVELOPE;
  if (ciphertext.length <= TAG_BYTES || ciphertext.length > MAX_CIPHERTEXT_BYTES) return NOT_AN_ENVELOPE;
  return {
    version: 1,
    slot: input.slot,
    salt: input.salt as string,
    nonce: input.nonce as string,
    ephemeralKey: { kty: 'EC', crv: 'P-256', x: key.x as string, y: key.y as string },
    ciphertext: input.ciphertext as string,
  };
};

export const dropName = (slot: string): string => `web-${slot.replaceAll('/', '--')}.json`;

export const dropEnvelope = (directory: string, envelope: Envelope): 'queued' | 'pending' => {
  const temporary = join(directory, `.${randomBytes(8).toString('hex')}.partial`);
  const handle = openSync(temporary, 'wx', 0o600);
  try {
    try {
      writeSync(handle, JSON.stringify(envelope));
    } finally {
      closeSync(handle);
    }
    try {
      linkSync(temporary, join(directory, dropName(envelope.slot)));
      return 'queued';
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'EEXIST') return 'pending';
      throw error;
    }
  } finally {
    unlinkSync(temporary);
  }
};

export const handleKey = (request: Request, paths: SealPaths = sealPaths()): Response => {
  const login = filterOwnerHeader(request);
  if (login) return refuse(login);
  const state = readState(paths.publicFile);
  return isRefusal(state) ? refuse(state) : json(state, 200);
};

export const handleSeal = async (request: Request, paths: SealPaths = sealPaths()): Promise<Response> => {
  const refused = filterOwnerHeader(request) ?? checkSameOrigin(request);
  if (refused) return refuse(refused);
  const body = await readBody(request);
  if (isRefusal(body)) return refuse(body);
  const state = readState(paths.publicFile);
  if (isRefusal(state)) return refuse(state);
  const envelope = parseEnvelope(body, state.slots);
  if (isRefusal(envelope)) return refuse(envelope);
  if (state.slots[envelope.slot]?.status === 'filled') return json({ error: 'that slot already holds a token; replacing one is done on the box' }, 409);
  let outcome: 'queued' | 'pending';
  try {
    outcome = dropEnvelope(paths.drop, envelope);
  } catch {
    return json({ error: 'the box could not take the envelope; check the deploy' }, 503);
  }
  if (outcome === 'pending') return json({ error: 'an envelope for that slot is already waiting for the next deploy' }, 409);
  return json({ slot: envelope.slot, status: 'queued' }, 202);
};
