// Getting the first secret onto this box without a person at a console and without an agent in
// the path.
//
// Every later key is easy: it lives in 1Password, and the Executor account that needs it reads it
// through a token that is itself root-only. The 1Password service-account token is different. It is
// the thing that reads 1Password, so it cannot live in 1Password, and it cannot be typed into a
// terminal because the person typing is on the far side of an SSH session that an agent can watch.
// This file is the one channel that has neither property, and it rests on one fact: a public key can
// be published in the clear, so ciphertext sealed to it is safe in a public place.
//
// The shape, and why each part is where it is:
//
//   * Root makes a P-256 keypair on the box, once. The private half is 0400 root under
//     /etc/card-machine/secret-zero and never leaves; the public half is printed in the deploy log,
//     which is a place anyone can read and nobody needs to.
//   * A person seals the token on their own machine with this same file (`--seal`), to that public
//     key, and drops the envelope into /srv/card-machine/sealed. The directory is 0733 with the
//     sticky bit: anyone may create a file there, nobody may list or overwrite another's, and the
//     content is ciphertext anyway, so writing it there is not a disclosure.
//   * The next `card-machine-host deploy` — already the one sanctioned way to be root — takes the
//     envelopes in, encrypts each one to the host key as a systemd credential named by an allowlisted
//     slot, and deletes the envelope. Nobody has to run a privileged command, and no new verb reaches
//     sudoers.
//
// The token does not become a file. A root-only file would be the token sitting on disk in plaintext,
// one bad `chmod`, one backup, one `grep /` away from being read; a systemd credential is ciphertext
// under /etc/credstore.encrypted that only root holds the key to and only the naming unit can decrypt,
// so a copy of the file is not a copy of the token. systemd hands the plaintext to that one process in
// /run/credentials and nowhere else.
//
// What this deliberately does not do: hold the plaintext anywhere but in memory, print any part of
// it, or accept a slot it was not told about. A slot is an exact key in SLOTS; there is no path
// built from input, so an envelope cannot aim the write.
//
// P-256 rather than X25519, which node also has, for one reason: the person sealing may be in a
// browser, and WebCrypto implements P-256 ECDH and not X25519. One envelope format that both ends
// can write is worth the larger key.

import { execFileSync } from 'node:child_process';
import { createCipheriv, createDecipheriv, createHash, createPrivateKey, createPublicKey, diffieHellman, generateKeyPairSync, hkdfSync, randomBytes } from 'node:crypto';
import { chmodSync, existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

export const SECRET_ZERO_DIRECTORY = '/etc/card-machine/secret-zero';
export const SEALED_DIRECTORY = '/srv/card-machine/sealed';
export const PUBLIC_STATE_FILE = '/srv/card-machine/secret-zero-public.json';
// Root's key, the same one the deploy already encrypts the mastra credentials with: /etc/credstore.encrypted
// is where systemd looks for `LoadCredentialEncrypted=`, and a file there decrypts only as root.
export const CREDSTORE = '/etc/credstore.encrypted';

const PRIVATE_KEY_FILE = 'private-key.json';
const ENVELOPE_VERSION = 1;
const KEY_BYTES = 32;
const NONCE_BYTES = 12;
const SALT_BYTES = 16;

export const SECRET_ZERO_MESSAGE =
  'a sealed envelope has to name a slot this file knows, and only the host private key can open it';

export interface Slot {
  /** The credential ID: what the unit's `LoadCredentialEncrypted=` names, and what systemd embeds in the file. */
  name: string;
  /** The encrypted file under CREDSTORE. Per instance, because three units expose the same ID. */
  file: string;
  /**
   * The one vault this token reads. A service account is scoped to a vault, so the vault is the
   * identity: two slots naming the same vault hold the same token, and a token sealed for one vault
   * must not reach a slot that names another.
   */
  vault: string;
  /** What reads it, for the log line. */
  why: string;
}

// The complete set of destinations an envelope may name. Adding one is a diff in a
// code-owner-gated file, which is the point: a sealed drop cannot write anywhere else.
//
// Two slots name one vault. The machine Executor and the proxy both read "Julia Agents", and a
// service account is one token for one vault, so that is one token in two places and one paste:
// https://linear.app/julia-next/issue/JUL-314. The identity rule below holds them to it.
export const SLOTS: Slots = {
  'executor-machine/op-sa-token': {
    name: 'op-sa-token',
    file: 'card-machine.executor-machine.op-sa-token.cred',
    vault: 'Julia Agents',
    why: 'the machine Executor the agents reach the card machine through, and the minter',
  },
  'executor-verifier/op-sa-token': {
    name: 'op-sa-token',
    file: 'card-machine.executor-verifier.op-sa-token.cred',
    vault: 'Julia Verifier',
    why: 'the checker, which is the only account holding the tool that posts a verdict',
  },
  'executor-build/op-sa-token': {
    name: 'op-sa-token',
    file: 'card-machine.executor-build.op-sa-token.cred',
    vault: 'Julia Build',
    why: 'the builder, which gets Command Code, Sentry, Axiom and Linear and nothing else',
  },
  'iron-proxy/op-sa-token': {
    name: 'op-sa-token',
    file: 'card-machine.iron-proxy.op-sa-token.cred',
    vault: 'Julia Agents',
    why: 'the proxy, which puts a key on an approved request and on nothing else',
  },
};

export type Slots = Record<string, Slot>;

/** Where a slot's ciphertext lives. Named after the slot, so the mapping is one lookup and no string work. */
export const credentialPathOf = (slot: Slot, credstore: string = CREDSTORE): string => join(credstore, slot.file);

// systemd encrypts to a key only root can read, and the ciphertext is useless without it, so a copy of
// this file is not a copy of the token. The plaintext goes in on stdin: `systemd-creds encrypt` reads
// `-`, and an argument would put the token in the process list for the length of the call.
export const saveCredential = (slot: Slot, plaintext: string, credstore: string = CREDSTORE): void => {
  if (!existsSync(credstore)) mkdirSync(credstore, { recursive: true, mode: 0o700 });
  const destination = credentialPathOf(slot, credstore);
  // Written through a temporary name so a reader never sees a half-written credential, and encrypted
  // before it takes a name that a unit could be started against.
  const temporary = `${destination}.new`;
  rmSync(temporary, { force: true });
  execFileSync('systemd-creds', ['encrypt', `--name=${slot.name}`, '--with-key=host', '-', temporary], {
    input: plaintext,
    stdio: ['pipe', 'ignore', 'pipe'],
  });
  chmodSync(temporary, 0o600);
  renameSync(temporary, destination);
};

const slotOrRefuse = (slot: string, slots: Slots = SLOTS): Slot => {
  const found = Object.prototype.hasOwnProperty.call(slots, slot) ? slots[slot] : undefined;
  if (!found) throw new Error(`"${slot}" is not a slot this box accepts; ${SECRET_ZERO_MESSAGE}`);
  return found;
};

export interface Envelope {
  version: number;
  slot: string;
  salt: string;
  nonce: string;
  ephemeralKey: unknown;
  ciphertext: string;
}

// The one derivation both ends do: P-256 ECDH with a fresh ephemeral key, then HKDF so the shared
// point is never used as a key directly, bound to the slot so one envelope cannot be replayed into
// another. A browser does the same three steps with WebCrypto: deriveBits on the same curve, HKDF with
// the same info string, AES-GCM with the slot as additional data.
const CURVE = 'prime256v1';
// 32 bytes of HKDF output is the AES-256 key. P-256's shared secret is 32 bytes too, but its high bits
// are not uniform, which is why it goes through HKDF rather than straight into the cipher.
const deriveKey = (shared: Buffer, salt: Buffer, slot: string): Buffer =>
  Buffer.from(hkdfSync('sha256', shared, salt, `card-machine-secret-zero:${slot}`, KEY_BYTES));

// A slot is authenticated, not just mixed into the key derivation: changing the slot in the envelope
// changes the AAD and the tag stops matching, so an envelope cannot be aimed at another destination
// even by someone who can rewrite the file.
const additionalData = (slot: string): Buffer => Buffer.from(`card-machine-secret-zero:${slot}`, 'utf8');

export const seal = (recipientPublicKey: unknown, slot: string, plaintext: string, slots: Slots = SLOTS): Envelope => {
  slotOrRefuse(slot, slots);
  const recipient = createPublicKey({ key: recipientPublicKey as never, format: 'jwk' });
  const ephemeral = generateKeyPairSync('ec', { namedCurve: CURVE });
  const shared = diffieHellman({ privateKey: ephemeral.privateKey, publicKey: recipient });
  const salt = randomBytes(SALT_BYTES);
  const nonce = randomBytes(NONCE_BYTES);
  const cipher = createCipheriv('aes-256-gcm', deriveKey(shared, salt, slot), nonce);
  cipher.setAAD(additionalData(slot));
  const ciphertext = Buffer.concat([cipher.update(plaintext, 'utf8'), cipher.final()]);
  return {
    version: ENVELOPE_VERSION,
    slot,
    salt: salt.toString('base64'),
    nonce: nonce.toString('base64'),
    ephemeralKey: ephemeral.publicKey.export({ format: 'jwk' }),
    // The GCM tag is what makes a wrong key a refusal rather than a wrong answer.
    ciphertext: Buffer.concat([ciphertext, cipher.getAuthTag()]).toString('base64'),
  };
};

export const unseal = (envelope: Envelope, hostPrivateKey: unknown, slots: Slots = SLOTS): { slot: string; plaintext: string } => {
  if (envelope.version !== ENVELOPE_VERSION) throw new Error(`envelope version ${String(envelope.version)} is not ${String(ENVELOPE_VERSION)}`);
  // Refusing an unknown slot before decrypting keeps a bad envelope from costing work, and keeps the
  // set of writable paths entirely out of the input's hands.
  slotOrRefuse(envelope.slot, slots);
  const ephemeral = createPublicKey({ key: envelope.ephemeralKey as never, format: 'jwk' });
  const shared = diffieHellman({ privateKey: createPrivateKey({ key: hostPrivateKey as never, format: 'jwk' }), publicKey: ephemeral });
  const key = deriveKey(shared, Buffer.from(envelope.salt, 'base64'), envelope.slot);
  const raw = Buffer.from(envelope.ciphertext, 'base64');
  if (raw.length <= 16) throw new Error('envelope carries no ciphertext');
  const decipher = createDecipheriv('aes-256-gcm', key, Buffer.from(envelope.nonce, 'base64'));
  decipher.setAAD(additionalData(envelope.slot));
  decipher.setAuthTag(raw.subarray(raw.length - 16));
  const plaintext = Buffer.concat([decipher.update(raw.subarray(0, raw.length - 16)), decipher.final()]).toString('utf8');
  return { slot: envelope.slot, plaintext };
};

export interface HostKeys {
  privateKey: unknown;
  publicKey: unknown;
}

/** Root's keypair, made on first use. A missing one is a new box, not an error. */
export const hostKeys = (directory: string = SECRET_ZERO_DIRECTORY): HostKeys => {
  mkdirSync(directory, { recursive: true, mode: 0o700 });
  const file = join(directory, PRIVATE_KEY_FILE);
  if (!existsSync(file)) {
    const pair = generateKeyPairSync('ec', { namedCurve: CURVE });
    const record = { privateKey: pair.privateKey.export({ format: 'jwk' }), publicKey: pair.publicKey.export({ format: 'jwk' }) };
    const temporary = `${file}.new`;
    writeFileSync(temporary, JSON.stringify(record), { mode: 0o400 });
    chmodSync(temporary, 0o400);
    renameSync(temporary, file);
  }
  const record = JSON.parse(readFileSync(file, 'utf8')) as { privateKey: unknown; publicKey: unknown };
  return { privateKey: record.privateKey, publicKey: record.publicKey };
};

export interface Taken {
  slot: string;
  path: string;
  envelope: string;
}

export interface Refused {
  envelope: string;
  reason: string;
}

/** Reading a credential back needs root: systemd decrypts it with the machine's host key. */
export const readCredential = (slot: Slot, credstore: string = CREDSTORE): string | null => {
  const path = credentialPathOf(slot, credstore);
  if (!existsSync(path)) return null;
  try {
    return execFileSync('systemd-creds', ['decrypt', `--name=${slot.name}`, path, '-'], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] });
  } catch {
    return null;
  }
};

// A 1Password service-account token reads one vault. The machine Executor and the proxy read the same
// vault, so they are the same token in two places, and one paste can fill both. That only works if the
// two slots agree, and if no other vault's slot gets handed a token that reads a vault it does not name.
// Both directions are checked, because each of them is the same leak: a token in a slot that cannot use
// it is a token loose in an account it was not made for.
export const tokenIdentityProblem = (
  candidate: { slot: string; vault: string; plaintext: string },
  others: { slot: string; vault: string; plaintext: string | null }[],
): string | null => {
  for (const other of others) {
    if (other.plaintext === null) continue;
    if (other.vault === candidate.vault) {
      if (other.plaintext !== candidate.plaintext) {
        return `it shares the vault "${candidate.vault}" with ${other.slot}, which holds a different token, so one of the two reads another account`;
      }
    } else if (other.plaintext === candidate.plaintext) {
      return `it is the token ${other.slot} already holds, and that slot names the vault "${other.vault}"`;
    }
  }
  return null;
};

// Root's side. Every envelope is either encrypted into its slot and removed, or left in place with a
// reason: an envelope that could not be opened is not deleted, because the person who sealed it needs
// to see it was not taken, and the content is ciphertext either way.
//
// A slot that already holds a credential is refused unless `replace` is set. That is the rotation gate,
// and it is also what makes the first drop the one that counts: sealing needs only the public key, so
// anyone on this box could drop an envelope, and without this a later envelope could quietly displace
// a credential the owner installed. Every take and every refusal is reported in the deploy log.
export const takeIn = (options: {
  keys: HostKeys;
  directory?: string;
  slots?: Slots;
  replace?: boolean;
  credstore?: string;
  save?: (slot: Slot, plaintext: string) => void;
  read?: (slot: Slot) => string | null;
}): { taken: Taken[]; refused: Refused[] } => {
  const directory = options.directory ?? SEALED_DIRECTORY;
  const slots = options.slots ?? SLOTS;
  const credstore = options.credstore ?? CREDSTORE;
  const save = options.save ?? ((slot: Slot, plaintext: string): void => saveCredential(slot, plaintext, credstore));
  const read = options.read ?? ((slot: Slot): string | null => readCredential(slot, credstore));
  if (!existsSync(directory)) return { taken: [], refused: [] };
  const taken: Taken[] = [];
  const refused: Refused[] = [];
  // Tokens this deploy has already written, so two envelopes arriving together are held to the same rule.
  const written: { slot: string; vault: string; plaintext: string }[] = [];
  for (const entry of readdirSync(directory).sort()) {
    const envelope = join(directory, entry);
    // `lstat`, not `stat`: the drop directory is one anyone may write to, so an entry may be a symlink
    // to somewhere else, and following it would let its author choose the file this reads.
    let stat: ReturnType<typeof lstatSync>;
    try {
      stat = lstatSync(envelope);
    } catch {
      continue;
    }
    if (!stat.isFile()) continue;
    let parsed: Envelope;
    try {
      parsed = JSON.parse(readFileSync(envelope, 'utf8')) as Envelope;
    } catch (error) {
      refused.push({ envelope: entry, reason: `not a sealed envelope: ${(error as Error).message}` });
      continue;
    }
    let opened: { slot: string; plaintext: string };
    try {
      opened = unseal(parsed, options.keys.privateKey, slots);
    } catch (error) {
      refused.push({ envelope: entry, reason: (error as Error).message });
      continue;
    }
    const slot = slotOrRefuse(opened.slot, slots);
    const path = credentialPathOf(slot, credstore);
    if (existsSync(path) && options.replace !== true) {
      refused.push({ envelope: entry, reason: `${path} already holds a credential; rotation needs --replace` });
      continue;
    }
    const problem = tokenIdentityProblem(
      { slot: opened.slot, vault: slot.vault, plaintext: opened.plaintext },
      [
        ...written,
        ...Object.entries(slots)
          .filter(([name]) => name !== opened.slot)
          .map(([name, other]) => ({ slot: name, vault: other.vault, plaintext: read(other) })),
      ],
    );
    if (problem !== null) {
      refused.push({ envelope: entry, reason: `refused the token for ${opened.slot}: ${problem}` });
      continue;
    }
    try {
      save(slot, opened.plaintext);
    } catch (error) {
      // The envelope stays, so the person who sealed it can see it was not taken. systemd's own words
      // are the useful part, and they never contain the plaintext it was given on stdin.
      refused.push({ envelope: entry, reason: `${path} was not written: ${(error as Error).message.split('\n')[0]}` });
      continue;
    }
    written.push({ slot: opened.slot, vault: slot.vault, plaintext: opened.plaintext });
    rmSync(envelope, { force: true });
    taken.push({ slot: opened.slot, path, envelope: entry });
  }
  return { taken, refused };
};

/** What the deploy log prints: the public half, in a form a person can hand to `--seal`. */
export const publishableKey = (keys: HostKeys): string => JSON.stringify(keys.publicKey);

export const fingerprint = (publicKey: unknown): string => {
  const { crv, x, y } = publicKey as { crv: string; x: string; y: string };
  return createHash('sha256').update(`${crv}:${x}:${y}`, 'utf8').digest('hex');
};

export interface PublicState {
  version: 1;
  publicKey: unknown;
  slots: Record<string, { vault: string; why: string; status: 'filled' | 'empty' }>;
}

export const publicState = (keys: HostKeys, slots: Slots = SLOTS, credstore: string = CREDSTORE): PublicState => ({
  version: 1,
  publicKey: keys.publicKey,
  slots: Object.fromEntries(
    Object.entries(slots).map(([name, slot]) => [
      name,
      { vault: slot.vault, why: slot.why, status: existsSync(credentialPathOf(slot, credstore)) ? ('filled' as const) : ('empty' as const) },
    ]),
  ),
});

export const writePublicState = (file: string, state: PublicState): void => {
  const temporary = `${file}.new`;
  writeFileSync(temporary, JSON.stringify(state), { mode: 0o644 });
  chmodSync(temporary, 0o644);
  renameSync(temporary, file);
};

// Three verbs, one for each end of the channel:
//
//   --public-key            root, on the box: make the keypair if it is missing, print the public half
//   --seal <slot> --to <key> anybody, anywhere: read the token from stdin, print the envelope
//   --take [--replace]      root, on the box: open the drop directory into the encrypted credentials
//
// The token arrives on stdin and never as an argument, so it is not in the process list, and nothing
// here prints a plaintext.
const argumentValue = (argv: string[], name: string): string | undefined => {
  const index = argv.indexOf(name);
  return index === -1 ? undefined : argv[index + 1];
};

const isDirect = (): boolean => resolve(process.argv[1] ?? '') === fileURLToPath(import.meta.url);

const readStdin = (): string => readFileSync(0, 'utf8');

// A pasted token arrives with the newline the terminal added; the token itself has none.
const withoutTrailingNewline = (text: string): string => (text.endsWith('\n') ? text.slice(0, -1) : text);

const main = (argv: string[]): number => {
  const directory = argumentValue(argv, '--directory') ?? SECRET_ZERO_DIRECTORY;
  const sealed = argumentValue(argv, '--sealed') ?? SEALED_DIRECTORY;

  if (argv.includes('--public-key')) {
    const keys = hostKeys(directory);
    console.log(publishableKey(keys));
    return 0;
  }

  if (argv.includes('--seal')) {
    const slot = argumentValue(argv, '--seal');
    const recipient = argumentValue(argv, '--to');
    if (!slot || !recipient) {
      console.error('--seal needs a slot and --to <public key JSON or file>');
      return 2;
    }
    const source = existsSync(recipient) ? readFileSync(recipient, 'utf8') : recipient;
    console.log(JSON.stringify(seal(JSON.parse(source) as never, slot, withoutTrailingNewline(readStdin())), null, 2));
    return 0;
  }

  if (argv.includes('--take')) {
    if (process.getuid?.() !== 0) {
      console.error('--take encrypts credentials into the root-only credstore and runs as root, from the deploy');
      return 77;
    }
    const result = takeIn({
      keys: hostKeys(directory),
      directory: sealed,
      credstore: argumentValue(argv, '--credstore') ?? CREDSTORE,
      replace: argv.includes('--replace'),
    });
    console.log(JSON.stringify(result, null, 2));
    return result.refused.length > 0 ? 1 : 0;
  }

  console.error('one of --public-key, --seal <slot> --to <key>, or --take [--replace]');
  return 2;
};

if (isDirect()) process.exitCode = main(process.argv.slice(2));
