// The properties that make this channel safe to use are all refusals, so that is what these tests
// exercise: a round trip that works, and then every way an envelope must not be accepted.
import { strict as assert } from 'node:assert';
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, describe, it } from 'node:test';
import { createHash } from 'node:crypto';
import { SLOTS, fingerprint, hostKeys, publicState, publishableKey, seal, takeIn, unseal, writePublicState } from './secret-zero.ts';

const roots: string[] = [];
const scratch = (): string => {
  const directory = mkdtempSync(join(tmpdir(), 'secret-zero-'));
  roots.push(directory);
  return directory;
};
after(() => {
  for (const root of roots) rmSync(root, { recursive: true, force: true });
});

const SLOT = 'executor-machine/op-sa-token';
const TOKEN = 'ops_thisIsTheServiceAccountToken000000000000000000000';

// The node assertion library matches regexes, and this repository does not write them, so a refusal
// is checked by looking for the fragment of the message that says which refusal it was.
const refuses = (run: () => unknown, fragment: string): void => {
  assert.throws(run, (error: Error) => error.message.includes(fragment));
};

const testSlot = (path: string): Record<string, { path: string; why: string }> => ({ ...SLOTS, 'test/slot': { path, why: 'test' } });

describe('the sealed handoff', () => {
  it('opens what it sealed, and the envelope carries no part of the token', () => {
    const box = scratch();
    const keys = hostKeys(box);
    const envelope = seal(keys.publicKey, SLOT, TOKEN);
    const sealed = JSON.stringify(envelope);

    assert.equal(sealed.includes(TOKEN), false, 'the envelope must not carry the plaintext');
    assert.equal(sealed.includes('ops_'), false);
    assert.equal(envelope.slot, SLOT);
    assert.deepEqual(unseal(envelope, keys.privateKey), { slot: SLOT, plaintext: TOKEN });
  });

  it('publishes a public half and nothing else', () => {
    const published = JSON.parse(publishableKey(hostKeys(scratch()))) as { kty: string; crv: string; d?: string };
    assert.equal(published.kty, 'EC');
    assert.equal(published.crv, 'P-256');
    assert.equal(published.d, undefined, 'the published key must not carry the private half');
  });

  it('makes the keypair once and keeps it private', () => {
    const box = scratch();
    const first = hostKeys(box);
    assert.deepEqual(publishableKey(hostKeys(box)), publishableKey(first), 'a second call must not replace the key');
    const path = join(box, 'private-key.json');
    assert.equal(statSync(path).mode & 0o777, 0o400);
    assert.equal(readFileSync(path, 'utf8').includes('ops_'), false);
  });

  it('refuses a slot it was not told about, at both ends', () => {
    const keys = hostKeys(scratch());
    refuses(() => seal(keys.publicKey, '../etc/passwd', TOKEN), 'is not a slot this box accepts');
    refuses(() => seal(keys.publicKey, 'executor-evil/op-sa-token', TOKEN), 'is not a slot this box accepts');

    const forged = { ...seal(keys.publicKey, SLOT, TOKEN), slot: '../../root/.ssh/authorized_keys' };
    refuses(() => unseal(forged, keys.privateKey), 'is not a slot this box accepts');
  });

  it('refuses a ciphertext altered in flight', () => {
    const keys = hostKeys(scratch());
    const envelope = seal(keys.publicKey, SLOT, TOKEN);
    const raw = Buffer.from(envelope.ciphertext, 'base64');
    raw[0] = raw[0]! ^ 0xff;
    refuses(() => unseal({ ...envelope, ciphertext: raw.toString('base64') }, keys.privateKey), 'unable to authenticate');
  });

  it('refuses an envelope sealed to a different box', () => {
    const recipient = hostKeys(scratch());
    const stranger = hostKeys(scratch());
    refuses(() => unseal(seal(recipient.publicKey, SLOT, TOKEN), stranger.privateKey), 'unable to authenticate');
  });

  it('refuses an envelope moved from one slot to another', () => {
    const keys = hostKeys(scratch());
    const moved = { ...seal(keys.publicKey, SLOT, TOKEN), slot: 'executor-verifier/op-sa-token' };
    refuses(() => unseal(moved, keys.privateKey), 'unable to authenticate');
  });

  it('writes the slot root-only, consumes the envelope, and leaves no plaintext behind', () => {
    const box = scratch();
    const drop = scratch();
    const keys = hostKeys(box);
    const path = join(box, 'token');
    const slots = testSlot(path);
    writeFileSync(join(drop, 'token.json'), JSON.stringify(seal(keys.publicKey, 'test/slot', TOKEN, slots)));

    const result = takeIn({ keys, directory: drop, slots });

    assert.deepEqual(result.refused, []);
    assert.deepEqual(result.taken.map(taken => taken.slot), ['test/slot']);
    assert.equal(readFileSync(path, 'utf8'), TOKEN);
    assert.equal(statSync(path).mode & 0o777, 0o400);
    assert.equal(existsSync(join(drop, 'token.json')), false, 'the envelope is consumed');
    assert.equal(existsSync(join(box, 'token.new')), false, 'no temporary copy is left behind');
  });

  it('keeps and explains an envelope it cannot open', () => {
    const box = scratch();
    const drop = scratch();
    const stranger = hostKeys(scratch());
    const slots = testSlot(join(box, 'token'));
    writeFileSync(join(drop, 'wrong-box.json'), JSON.stringify(seal(stranger.publicKey, 'test/slot', TOKEN, slots)));
    writeFileSync(join(drop, 'not-json.json'), 'I am a token, not an envelope');

    const result = takeIn({ keys: hostKeys(box), directory: drop, slots });

    assert.equal(result.taken.length, 0);
    assert.equal(result.refused.length, 2);
    assert.equal(result.refused.some(refused => refused.reason.includes('not a sealed envelope')), true);
    assert.equal(existsSync(join(drop, 'wrong-box.json')), true, 'an unopened envelope stays for its owner to see');
    assert.equal(existsSync(join(drop, 'not-json.json')), true);
  });

  it('does not follow a link someone put in the drop directory', () => {
    const box = scratch();
    const drop = scratch();
    const slots = testSlot(join(box, 'token'));
    const elsewhere = join(box, 'elsewhere.json');
    writeFileSync(elsewhere, JSON.stringify(seal(hostKeys(box).publicKey, 'test/slot', TOKEN, slots)));
    symlinkSync(elsewhere, join(drop, 'looks-like-an-envelope.json'));

    const result = takeIn({ keys: hostKeys(box), directory: drop, slots });

    assert.deepEqual(result.taken, []);
    assert.deepEqual(result.refused, []);
    assert.equal(existsSync(join(box, 'token')), false, 'a link is skipped, not opened');
  });

  it('will not displace a token that is already there unless told to', () => {
    const box = scratch();
    const drop = scratch();
    const keys = hostKeys(box);
    const path = join(box, 'token');
    writeFileSync(path, 'the token the owner installed');

    const slots = testSlot(path);
    writeFileSync(join(drop, 'replacement.json'), JSON.stringify(seal(keys.publicKey, 'test/slot', TOKEN, slots)));
    const refused = takeIn({ keys, directory: drop, slots });
    assert.equal(refused.taken.length, 0);
    assert.equal(refused.refused[0]?.reason.includes('rotation needs --replace'), true);
    assert.equal(readFileSync(path, 'utf8'), 'the token the owner installed');

    const replaced = takeIn({ keys, directory: drop, slots, replace: true });
    assert.deepEqual(replaced.taken.map(taken => taken.slot), ['test/slot']);
    assert.equal(readFileSync(path, 'utf8'), TOKEN);
  });

  it('does nothing when there is no drop directory yet', () => {
    const box = scratch();
    assert.deepEqual(takeIn({ keys: hostKeys(box), directory: join(box, 'missing') }), { taken: [], refused: [] });
  });

  it('names every slot with an absolute root-only destination', () => {
    const paths = Object.values(SLOTS).map(slot => slot.path);
    assert.equal(paths.length, 3);
    for (const path of paths) assert.equal(path.startsWith('/etc/card-machine/executor/'), true);
    for (const slot of Object.values(SLOTS)) assert.equal(slot.why.length > 0, true);
  });
});

describe('what the sealing page reads', () => {
  it('publishes slot names and whether each is filled, never a path or a private field', () => {
    const box = scratch();
    const keys = hostKeys(box);
    const filled = join(box, 'filled');
    writeFileSync(filled, 'x');
    const state = publicState(keys, { 'a/filled': { path: filled, why: 'one' }, 'b/empty': { path: join(box, 'empty'), why: 'two' } });
    assert.deepEqual(state.slots, { 'a/filled': { why: 'one', status: 'filled' }, 'b/empty': { why: 'two', status: 'empty' } });
    const file = join(box, 'public.json');
    writePublicState(file, state);
    assert.equal(statSync(file).mode & 0o777, 0o644);
    const text = readFileSync(file, 'utf8');
    assert.equal(text.includes(box), false);
    assert.equal(text.includes('"d"'), false);
  });

  it('fingerprints the public key the way the page does: SHA-256 over curve, x and y', () => {
    const keys = hostKeys(scratch());
    const { crv, x, y } = keys.publicKey as { crv: string; x: string; y: string };
    assert.equal(fingerprint(keys.publicKey), createHash('sha256').update(`${crv}:${x}:${y}`).digest('hex'));
    assert.equal(fingerprint(keys.publicKey).length, 64);
  });
});
