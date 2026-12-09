// The properties that make this channel safe to use are all refusals, so that is what these tests
// exercise: a round trip that works, and then every way an envelope must not be accepted.
import { strict as assert } from 'node:assert';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, describe, it } from 'node:test';
import { createHash } from 'node:crypto';
import {
  CREDSTORE,
  SLOTS,
  credentialPathOf,
  fingerprint,
  hostKeys,
  publicState,
  publishableKey,
  saveCredential,
  seal,
  takeIn,
  unseal,
  writePublicState,
} from './secret-zero.ts';
import type { Slot } from './secret-zero.ts';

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

const TEST_SLOT = 'test/slot';
const sharedSlots = (): Record<string, Slot> => ({
  'one/op-sa-token': { name: 'op-sa-token', file: 'one.cred', vault: 'Julia Agents', why: 'the machine Executor' },
  'two/op-sa-token': { name: 'op-sa-token', file: 'two.cred', vault: 'Julia Agents', why: 'the proxy' },
});

const testSlots = (): Record<string, Slot> => ({ ...SLOTS, [TEST_SLOT]: { name: 'test-slot', file: 'test.slot.cred', vault: 'Test Vault', why: 'test' } });

// The real save shells out to `systemd-creds encrypt --with-key=host`, which is root's key and only
// exists on the box. These tests are about what takeIn decides, so the save is where the plaintext
// lands, and the file it writes stands in for the ciphertext the deploy would put there.
const saving = (credstore: string): { save: (slot: Slot, plaintext: string) => void; saved: string[] } => {
  const saved: string[] = [];
  return {
    saved,
    save: (slot, plaintext) => {
      const path = credentialPathOf(slot, credstore);
      writeFileSync(path, plaintext, { mode: 0o400 });
      saved.push(slot.name);
    },
  };
};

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

  it('hands the token to the credential save, consumes the envelope, and leaves no plaintext behind', () => {
    const box = scratch();
    const drop = scratch();
    const credstore = scratch();
    const keys = hostKeys(box);
    const slots = testSlots();
    const { save, saved } = saving(credstore);
    writeFileSync(join(drop, 'token.json'), JSON.stringify(seal(keys.publicKey, TEST_SLOT, TOKEN, slots)));

    const result = takeIn({ keys, directory: drop, slots, credstore, save });

    assert.deepEqual(result.refused, []);
    assert.deepEqual(result.taken.map(taken => taken.slot), [TEST_SLOT]);
    assert.deepEqual(saved, ['test-slot'], 'the token is encrypted as the slot the unit names');
    assert.equal(result.taken[0]?.path, join(credstore, 'test.slot.cred'));
    assert.equal(existsSync(join(drop, 'token.json')), false, 'the envelope is consumed');
    assert.equal(existsSync(join(box, 'token.new')), false, 'no temporary copy is left behind');
    assert.deepEqual(readdirSync(drop), [], 'nothing is left in the drop directory');
  });

  it('keeps the envelope and says why when the credential cannot be written', () => {
    const box = scratch();
    const drop = scratch();
    const keys = hostKeys(box);
    const slots = testSlots();
    writeFileSync(join(drop, 'token.json'), JSON.stringify(seal(keys.publicKey, TEST_SLOT, TOKEN, slots)));

    const result = takeIn({
      keys,
      directory: drop,
      slots,
      credstore: scratch(),
      save: () => {
        throw new Error('Failed to determine host key, cannot fallback to random key');
      },
    });

    assert.deepEqual(result.taken, []);
    assert.equal(result.refused[0]?.reason.includes('was not written'), true);
    assert.equal(result.refused[0]?.reason.includes('Failed to determine host key'), true);
    assert.equal(existsSync(join(drop, 'token.json')), true, 'an envelope that was not taken stays');
  });

  it('keeps and explains an envelope it cannot open', () => {
    const box = scratch();
    const drop = scratch();
    const stranger = hostKeys(scratch());
    const slots = testSlots();
    writeFileSync(join(drop, 'wrong-box.json'), JSON.stringify(seal(stranger.publicKey, TEST_SLOT, TOKEN, slots)));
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
    const slots = testSlots();
    const credstore = scratch();
    const elsewhere = join(box, 'elsewhere.json');
    writeFileSync(elsewhere, JSON.stringify(seal(hostKeys(box).publicKey, TEST_SLOT, TOKEN, slots)));
    symlinkSync(elsewhere, join(drop, 'looks-like-an-envelope.json'));

    const result = takeIn({ keys: hostKeys(box), directory: drop, slots, credstore, save: saving(credstore).save });

    assert.deepEqual(result.taken, []);
    assert.deepEqual(result.refused, []);
    assert.deepEqual(readdirSync(credstore), [], 'a link is skipped, not opened');
  });

  it('will not displace a credential that is already there unless told to', () => {
    const box = scratch();
    const drop = scratch();
    const credstore = scratch();
    const keys = hostKeys(box);
    const slots = testSlots();
    const path = join(credstore, 'test.slot.cred');
    const { save, saved } = saving(credstore);
    writeFileSync(path, 'the credential the owner installed');

    writeFileSync(join(drop, 'replacement.json'), JSON.stringify(seal(keys.publicKey, TEST_SLOT, TOKEN, slots)));
    const refused = takeIn({ keys, directory: drop, slots, credstore, save });
    assert.equal(refused.taken.length, 0);
    assert.equal(refused.refused[0]?.reason.includes('rotation needs --replace'), true);
    assert.deepEqual(saved, [], 'nothing is written over a credential that is already there');
    assert.equal(readFileSync(path, 'utf8'), 'the credential the owner installed');

    const replaced = takeIn({ keys, directory: drop, slots, credstore, save, replace: true });
    assert.deepEqual(replaced.taken.map(taken => taken.slot), [TEST_SLOT]);
    assert.equal(readFileSync(path, 'utf8'), TOKEN);
  });

  it('does nothing when there is no drop directory yet', () => {
    const box = scratch();
    assert.deepEqual(takeIn({ keys: hostKeys(box), directory: join(box, 'missing') }), { taken: [], refused: [] });
  });

  it('takes one token for two slots that name the same vault', () => {
    const box = scratch();
    const drop = scratch();
    const credstore = scratch();
    const keys = hostKeys(box);
    const slots = { ...sharedSlots() };
    const { save } = saving(credstore);
    const read = (slot: Slot): string | null => {
      const path = credentialPathOf(slot, credstore);
      return existsSync(path) ? readFileSync(path, 'utf8') : null;
    };
    writeFileSync(join(drop, 'one.json'), JSON.stringify(seal(keys.publicKey, 'one/op-sa-token', TOKEN, slots)));
    writeFileSync(join(drop, 'two.json'), JSON.stringify(seal(keys.publicKey, 'two/op-sa-token', TOKEN, slots)));

    const result = takeIn({ keys, directory: drop, slots, credstore, save, read });

    assert.deepEqual(result.refused, []);
    assert.deepEqual(result.taken.map(taken => taken.slot).sort(), ['one/op-sa-token', 'two/op-sa-token']);
    assert.equal(readFileSync(join(credstore, 'one.cred'), 'utf8'), TOKEN);
    assert.equal(readFileSync(join(credstore, 'two.cred'), 'utf8'), TOKEN);
  });

  it('refuses a second, different token for a vault that already holds one', () => {
    const box = scratch();
    const drop = scratch();
    const credstore = scratch();
    const keys = hostKeys(box);
    const slots = { ...sharedSlots() };
    const read = (slot: Slot): string | null => {
      const path = credentialPathOf(slot, credstore);
      return existsSync(path) ? readFileSync(path, 'utf8') : null;
    };
    writeFileSync(join(credstore, 'one.cred'), 'the token the two slots agree on');
    writeFileSync(join(drop, 'two.json'), JSON.stringify(seal(keys.publicKey, 'two/op-sa-token', TOKEN, slots)));

    const result = takeIn({ keys, directory: drop, slots, credstore, save: saving(credstore).save, read, replace: true });

    assert.equal(result.taken.length, 0);
    assert.equal(result.refused[0]?.reason.includes('shares the vault'), true);
    assert.equal(existsSync(join(drop, 'two.json')), true, 'an envelope it refused stays for its owner to see');
    assert.equal(existsSync(join(credstore, 'two.cred')), false, 'nothing is written for a vault the sealed token does not match');
  });

  it('refuses a token that another vault already holds, so one copied token cannot read two accounts', () => {
    const box = scratch();
    const drop = scratch();
    const credstore = scratch();
    const keys = hostKeys(box);
    const slots = { ...sharedSlots(), 'three/op-sa-token': { name: 'op-sa-token', file: 'three.cred', vault: 'Julia Verifier', why: 'another vault' } };
    const read = (slot: Slot): string | null => {
      const path = credentialPathOf(slot, credstore);
      return existsSync(path) ? readFileSync(path, 'utf8') : null;
    };
    writeFileSync(join(credstore, 'one.cred'), TOKEN);
    writeFileSync(join(drop, 'three.json'), JSON.stringify(seal(keys.publicKey, 'three/op-sa-token', TOKEN, slots)));

    const result = takeIn({ keys, directory: drop, slots, credstore, save: saving(credstore).save, read });

    assert.equal(result.taken.length, 0);
    assert.equal(result.refused[0]?.reason.includes('names the vault'), true);
    assert.equal(existsSync(join(credstore, 'three.cred')), false);
  });

  it('names every slot as a credential in the root-only credstore', () => {
    const slots = Object.values(SLOTS);
    assert.equal(slots.length, 4, 'three Executor accounts and the proxy that fronts them');
    for (const slot of slots) {
      assert.equal(slot.name, 'op-sa-token', 'the unit asks for the credential by this name');
      assert.equal(slot.file.endsWith('.cred'), true, 'systemd 255 only loads a file ending in .cred');
      assert.equal(credentialPathOf(slot), join(CREDSTORE, slot.file));
      assert.equal(credentialPathOf(slot).startsWith('/etc/credstore.encrypted/card-machine.'), true);
      assert.equal(slot.why.length > 0, true);
    }
  });
});

describe('what the sealing page reads', () => {
  it('publishes slot names and whether each is filled, never a path or a private field', () => {
    const box = scratch();
    const keys = hostKeys(box);
    const credstore = scratch();
    writeFileSync(join(credstore, 'a.filled.cred'), 'x');
    const state = publicState(
      keys,
      {
        'a/filled': { name: 'op-sa-token', file: 'a.filled.cred', vault: 'One', why: 'one' },
        'b/empty': { name: 'op-sa-token', file: 'b.empty.cred', vault: 'Two', why: 'two' },
      },
      credstore,
    );
    assert.deepEqual(state.slots, {
      'a/filled': { vault: 'One', why: 'one', status: 'filled' },
      'b/empty': { vault: 'Two', why: 'two', status: 'empty' },
    });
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

describe('the credential save', () => {
  it('asks root\'s systemd-creds to encrypt it under the slot name, and leaves a 0600 file', () => {
    const box = scratch();
    const bin = join(box, 'bin');
    mkdirSync(bin);
    // systemd-creds is root's tool and needs the host key; this stand-in answers the way it does, and
    // records what it was asked, so the test can see the command this file builds.
    const asked = join(box, 'asked.txt');
    writeFileSync(
      join(bin, 'systemd-creds'),
      `#!/bin/sh\nprintf '%s\\n' "$@" > ${asked}\nout=\nfor argument in "$@"; do out=$argument; done\ncat > "$out"\n`,
      { mode: 0o755 },
    );
    const credstore = join(box, 'credstore');
    const slot = testSlots()[TEST_SLOT]!;
    const previous = process.env.PATH;
    process.env.PATH = `${bin}:${previous}`;
    try {
      saveCredential(slot, TOKEN, credstore);
    } finally {
      process.env.PATH = previous;
    }

    const askedFor = readFileSync(asked, 'utf8').trimEnd().split('\n');
    assert.deepEqual(askedFor.slice(0, 4), ['encrypt', '--name=test-slot', '--with-key=host', '-']);
    assert.equal(askedFor[4], `${credentialPathOf(slot, credstore)}.new`, 'encrypted under a temporary name first');
    assert.equal(readFileSync(credentialPathOf(slot, credstore), 'utf8'), TOKEN);
    assert.equal(statSync(credstore).mode & 0o777, 0o700, 'the credstore belongs to root alone');
    assert.equal(statSync(credentialPathOf(slot, credstore)).mode & 0o777, 0o600);
    assert.deepEqual(readdirSync(credstore), ['test.slot.cred'], 'no temporary name is left behind');
  });
});
