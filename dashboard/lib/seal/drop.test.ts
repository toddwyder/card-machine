import { strict as assert } from 'node:assert';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, describe, it } from 'node:test';
import { SEALED_DIRECTORY as ROOT_DROP, PUBLIC_STATE_FILE as ROOT_PUBLIC, credentialPathOf, hostKeys, publicState, seal, takeIn, writePublicState } from '../../../scripts/server/secret-zero.ts';
import type { Slot } from '../../../scripts/server/secret-zero.ts';
import { ALLOWED_LOGINS, DROP_DIRECTORY, MAX_BODY_BYTES, PUBLIC_STATE_FILE, SEAL_HEADER, dropName, handleKey, handleSeal } from './drop.ts';
import { handlePage } from './page.ts';

const roots: string[] = [];
after(() => {
  for (const root of roots) rmSync(root, { recursive: true, force: true });
});

const SLOT = 'test/first';
const OTHER = 'test/second';
const TOKEN = 'ops_DUMMY-not-a-real-token-0000000000000000';

const box = (filled: string[] = []) => {
  const root = mkdtempSync(join(tmpdir(), 'seal-route-'));
  roots.push(root);
  const slots: Record<string, Slot> = {
    [SLOT]: { name: 'test-first', file: 'test.first.cred', vault: 'Test Vault', why: 'a test reader' },
    [OTHER]: { name: 'test-second', file: 'test.second.cred', vault: 'Other Vault', why: 'another test reader' },
  };
  const keys = hostKeys(join(root, 'keys'));
  const credstore = join(root, 'credstore');
  mkdirSync(credstore, { recursive: true });
  const save = (slot: Slot, plaintext: string): void => {
    writeFileSync(credentialPathOf(slot, credstore), plaintext, { mode: 0o400 });
  };
  const credential = (name: string): string => credentialPathOf(slots[name]!, credstore);
  for (const name of filled) save(slots[name]!, 'already here');
  const paths = { publicFile: join(root, 'public.json'), drop: join(root, 'sealed') };
  writePublicState(paths.publicFile, publicState(keys, slots, credstore));
  return { root, slots, keys, paths, credstore, save, credential };
};

const SIGNED_IN = { 'tailscale-user-login': ALLOWED_LOGINS[0]! };
const FROM_PAGE = { ...SIGNED_IN, 'sec-fetch-site': 'same-origin', origin: 'https://box.example', 'content-type': 'application/json', [SEAL_HEADER]: '1' };

const post = (body: BodyInit | null, headers: Record<string, string> = FROM_PAGE, extra: RequestInit = {}): Request =>
  new Request('https://box.example/control/api/seal', { method: 'POST', headers, body, ...extra });

const prepared = (filled: string[] = []) => {
  const b = box(filled);
  mkdirSync(b.paths.drop);
  return b;
};

describe('the sealing route', () => {
  it('takes an envelope sealed to the published key, and root opens it', async () => {
    const { slots, keys, paths, credstore, save, credential } = prepared();
    const envelope = seal(keys.publicKey, SLOT, TOKEN, slots);
    const response = await handleSeal(post(JSON.stringify(envelope)), paths);

    assert.equal(response.status, 202);
    const answer = await response.text();
    assert.deepEqual(JSON.parse(answer), { slot: SLOT, status: 'queued' });
    assert.equal(answer.includes(TOKEN), false);
    assert.equal(response.headers.get('cache-control'), 'no-store, max-age=0');

    const waiting = readdirSync(paths.drop);
    assert.deepEqual(waiting, [dropName(SLOT)], 'one named file, and no temporary one left behind');
    assert.equal(readFileSync(join(paths.drop, waiting[0]!), 'utf8').includes(TOKEN), false, 'the drop directory holds ciphertext');

    const taken = takeIn({ keys, directory: paths.drop, slots, credstore, save });
    assert.deepEqual(taken.refused, []);
    assert.equal(taken.taken[0]?.slot, SLOT);
    assert.equal(readFileSync(credential(SLOT), 'utf8'), TOKEN);
  });

  it('writes only the checked fields of an envelope', async () => {
    const { slots, keys, paths } = prepared();
    const envelope = { ...seal(keys.publicKey, SLOT, TOKEN, slots), smuggled: 'x'.repeat(100) };
    assert.equal((await handleSeal(post(JSON.stringify(envelope)), paths)).status, 202);
    const written = JSON.parse(readFileSync(join(paths.drop, dropName(SLOT)), 'utf8')) as Record<string, unknown>;
    assert.deepEqual(Object.keys(written).sort(), ['ciphertext', 'ephemeralKey', 'nonce', 'salt', 'slot', 'version']);
  });

  it('refuses a second envelope for a slot that is already waiting', async () => {
    const { slots, keys, paths, credstore, save, credential } = prepared();
    const first = JSON.stringify(seal(keys.publicKey, SLOT, TOKEN, slots));
    assert.equal((await handleSeal(post(first), paths)).status, 202);
    const second = await handleSeal(post(JSON.stringify(seal(keys.publicKey, SLOT, `${TOKEN}-2`, slots))), paths);
    assert.equal(second.status, 409);
    const waiting = readFileSync(join(paths.drop, dropName(SLOT)), 'utf8');
    assert.equal(JSON.parse(waiting).ciphertext, (JSON.parse(first) as { ciphertext: string }).ciphertext, 'the waiting file is still the first');
    assert.equal(takeIn({ keys, directory: paths.drop, slots, credstore, save }).taken.length, 1);
    assert.equal(readFileSync(credential(SLOT), 'utf8'), TOKEN, 'the first envelope is the one that counts');
  });

  it('refuses a slot that already holds a token without writing anything', async () => {
    const { slots, keys, paths } = prepared([SLOT]);
    const response = await handleSeal(post(JSON.stringify(seal(keys.publicKey, SLOT, TOKEN, slots))), paths);
    assert.equal(response.status, 409);
    assert.deepEqual(readdirSync(paths.drop), []);
  });

  it('leaves it to root to refuse an envelope moved to another slot', async () => {
    const { slots, keys, paths, credstore, save, credential } = prepared();
    const moved = { ...seal(keys.publicKey, SLOT, TOKEN, slots), slot: OTHER };
    assert.equal((await handleSeal(post(JSON.stringify(moved)), paths)).status, 202);
    const taken = takeIn({ keys, directory: paths.drop, slots, credstore, save });
    assert.equal(taken.taken.length, 0);
    assert.equal(taken.refused.length, 1);
    assert.equal(existsSync(credential(OTHER)), false);
    assert.equal(existsSync(credential(SLOT)), false);
  });

  it('refuses every request that did not come from the page, signed in', async () => {
    const { slots, keys, paths } = prepared();
    const body = JSON.stringify(seal(keys.publicKey, SLOT, TOKEN, slots));
    const without = (name: string): Record<string, string> => Object.fromEntries(Object.entries(FROM_PAGE).filter(([key]) => key !== name));
    const cases: [string, Record<string, string>, number][] = [
      ['no tailnet login', without('tailscale-user-login'), 403],
      ['another login', { ...FROM_PAGE, 'tailscale-user-login': 'someone@example.com' }, 403],
      ['no fetch metadata (not a browser page)', without('sec-fetch-site'), 403],
      ['a cross-site page', { ...FROM_PAGE, 'sec-fetch-site': 'cross-site' }, 403],
      ['a same-site sibling', { ...FROM_PAGE, 'sec-fetch-site': 'same-site' }, 403],
      ['a typed-in address', { ...FROM_PAGE, 'sec-fetch-site': 'none' }, 403],
      ['no origin', without('origin'), 403],
      ['another origin', { ...FROM_PAGE, origin: 'https://evil.example' }, 403],
      ['opaque origin', { ...FROM_PAGE, origin: 'null' }, 403],
      ['not a JSON media type', { ...FROM_PAGE, 'content-type': 'application/jsonp' }, 415],
      ['no seal header', without(SEAL_HEADER), 403],
      ['a form post', { ...FROM_PAGE, 'content-type': 'application/x-www-form-urlencoded' }, 415],
      ['plain text', { ...FROM_PAGE, 'content-type': 'text/plain' }, 415],
    ];
    for (const [name, headers, status] of cases) {
      const response = await handleSeal(post(body, headers), paths);
      assert.equal(response.status, status, name);
    }
    assert.deepEqual(readdirSync(paths.drop), [], 'nothing was written by any refused request');
  });

  it('refuses bodies that are too large, declared or streamed', async () => {
    const { paths } = prepared();
    const big = 'a'.repeat(MAX_BODY_BYTES + 1);
    assert.equal((await handleSeal(post(big, { ...FROM_PAGE, 'content-length': String(big.length) }), paths)).status, 413);
    const streamed = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(new TextEncoder().encode(big));
        controller.close();
      },
    });
    assert.equal((await handleSeal(post(streamed, FROM_PAGE, { duplex: 'half' } as RequestInit), paths)).status, 413);
    assert.deepEqual(readdirSync(paths.drop), []);
  });

  it('refuses what is not an envelope, and never repeats the body back', async () => {
    const { slots, keys, paths } = prepared();
    const good = seal(keys.publicKey, SLOT, TOKEN, slots);
    const marker = 'MARKER-ops_DUMMY-should-not-be-echoed';
    const bad: unknown[] = [
      marker,
      `{"slot": "${marker}"`,
      { ...good, slot: marker },
      { ...good, version: 2 },
      { ...good, salt: 'AAAA' },
      { ...good, nonce: marker },
      { ...good, ciphertext: marker },
      { ...good, ciphertext: '' },
      { ...good, ephemeralKey: { ...(good.ephemeralKey as object), crv: 'P-384' } },
      { ...good, ephemeralKey: null },
      { ...good, slot: '__proto__' },
      [],
      null,
    ];
    for (const sample of bad) {
      const response = await handleSeal(post(typeof sample === 'string' ? sample : JSON.stringify(sample)), paths);
      assert.equal(response.status, 400, JSON.stringify(sample).slice(0, 60));
      assert.equal((await response.text()).includes(marker), false);
    }
    assert.deepEqual(readdirSync(paths.drop), []);
  });

  it('says the box has not published a key when the file is missing, and refuses a damaged one', async () => {
    const { slots, keys, paths } = prepared();
    const body = JSON.stringify(seal(keys.publicKey, SLOT, TOKEN, slots));
    rmSync(paths.publicFile);
    assert.equal((await handleSeal(post(body), paths)).status, 503);
    assert.equal(handleKey(new Request('https://box.example/', { headers: SIGNED_IN }), paths).status, 503);
    writeFileSync(paths.publicFile, 'null');
    assert.equal((await handleSeal(post(body), paths)).status, 503);
    writeFileSync(paths.publicFile, '{"version":1,"publicKey":{"kty":"RSA"},"slots":{}}');
    assert.equal((await handleSeal(post(body), paths)).status, 503);
  });

  it('does not take an envelope when the drop directory cannot be written, and does not say why', async () => {
    const { slots, keys, paths } = box();
    const response = await handleSeal(post(JSON.stringify(seal(keys.publicKey, SLOT, TOKEN, slots))), paths);
    assert.equal(response.status, 503);
    assert.equal((await response.text()).includes(paths.drop), false);
  });
});

describe('the key route', () => {
  it('serves the public half and slot status, never a private field or a path', async () => {
    const { paths, credential } = prepared();
    const response = handleKey(new Request('https://box.example/', { headers: SIGNED_IN }), paths);
    assert.equal(response.status, 200);
    assert.equal(response.headers.get('cache-control'), 'no-store, max-age=0');
    const text = await response.text();
    const body = JSON.parse(text) as { publicKey: Record<string, string>; slots: Record<string, { status: string }> };
    assert.deepEqual(Object.keys(body.publicKey).sort(), ['crv', 'kty', 'x', 'y']);
    assert.equal(body.slots[SLOT]?.status, 'empty');
    assert.equal(text.includes(credential(SLOT)), false, 'a slot name and its status, never a path');
  });

  it('answers only a signed-in request', () => {
    const { paths } = prepared();
    assert.equal(handleKey(new Request('https://box.example/'), paths).status, 403);
  });
});

describe('the page', () => {
  const page = async () => handlePage(new Request('https://box.example/control/seal', { headers: SIGNED_IN }));

  it('pins its one inline script by hash, loads nothing else, and is never cached', async () => {
    const response = await page();
    assert.equal(response.status, 200);
    const html = await response.text();
    const script = html.slice(html.indexOf('<script>') + '<script>'.length, html.indexOf('</script>'));
    const hash = `'sha256-${createHash('sha256').update(script, 'utf8').digest('base64')}'`;
    const policy = response.headers.get('content-security-policy') ?? '';
    assert.ok(policy.includes(`script-src ${hash}`), policy);
    assert.ok(policy.includes("default-src 'none'") && policy.includes("connect-src 'self'") && policy.includes("form-action 'none'") && policy.includes("frame-ancestors 'none'"), policy);
    assert.equal(html.split('<script').length, 2, 'exactly one script element');
    assert.equal(html.includes('src='), false, 'no external resource');
    assert.equal(html.includes('http://') || html.includes('https://'), false);
    assert.equal(response.headers.get('cache-control'), 'no-store, max-age=0');
    assert.equal(response.headers.get('referrer-policy'), 'no-referrer');
  });

  it('answers only a signed-in request', async () => {
    assert.equal(handlePage(new Request('https://box.example/control/seal')).status, 403);
  });
});

describe('the two paths this side names', () => {
  it('are the ones root writes and empties', () => {
    assert.equal(PUBLIC_STATE_FILE, ROOT_PUBLIC);
    assert.equal(DROP_DIRECTORY, ROOT_DROP);
  });
});
