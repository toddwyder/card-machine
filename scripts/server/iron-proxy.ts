// iron-proxy: the one place a key lives, and the one door a card container has to the outside.
//
// A card's agents run with placeholder values where a credential would be. Every request they make goes
// through this proxy, which is the only process holding the real ones: it refuses anything the allowlist
// in scripts/server/iron-proxy.yaml does not name, and for the hosts it does name it swaps the real
// secret in. A container that leaks its placeholder leaks nothing, because the placeholder is not the
// key. That is the property the card asks for — "a key cannot be extracted by any route" — and it is
// only true while this process is the only route out.
//
// Nothing here invents a secret. The 1Password service-account token this proxy reads its secrets with
// arrives through the sealed handoff in scripts/server/secret-zero.ts: root-only ciphertext under
// /etc/credstore.encrypted, decrypted by systemd into $CREDENTIALS_DIRECTORY for this unit alone. Until
// that credential exists the unit is installed and left stopped, and the deploy report says so. A deploy
// that cannot bring the proxy up is not a failed deploy: nothing serves through it yet, and taking the
// box down over a door that has not opened would be the wrong trade.
//
// The binary is pinned by version and by hash. Pinning the version alone is not enough: the tarball is
// fetched over the network during a deploy, and a replaced artifact would be root executing whatever
// arrived. The CA is made once, on the box, with a root-only key — a CA shipped in the repo would be a
// CA anybody could mint leaves with.

import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { chmodSync, chownSync, existsSync, mkdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { CREDSTORE, SLOTS, credentialPathOf } from './secret-zero.ts';
import { installUnitFromRelease } from './executors.ts';

export const SYSTEMD = '/etc/systemd/system';
export const RELEASES = '/srv/card-machine';
export const CURRENT = join(RELEASES, 'current');
export const IRON_PROXY_BINARY = '/usr/local/bin/iron-proxy';
// The release whose behavior was watched on this box on 9 Dec: default-deny refused an unlisted host
// with 403, and an allowed request arrived upstream carrying a header this proxy injected and the client
// never held. Anything else is a version nobody has watched work.
export const IRON_PROXY_VERSION = '0.62.0';
export const IRON_PROXY_SHA256 = '2832921542da357515abc98153fb45fe9edb400fa5adcb8f75a4e241ebe5d280';
export const IRON_PROXY_UNIT = 'card-machine-iron-proxy.service';
export const IRON_PROXY_USER = 'card-iron-proxy';
export const IRON_PROXY_ETC = '/etc/card-machine/iron-proxy';
export const IRON_PROXY_CONFIG = '/etc/card-machine/iron-proxy.yaml';
export const IRON_PROXY_SOURCE = 'scripts/server/iron-proxy.yaml';
export const IRON_PROXY_SLOT = 'iron-proxy/op-sa-token';

const run = (file: string, args: string[]): string => execFileSync(file, args, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });

export const userExists = (name: string): boolean => {
  try {
    run('id', ['-u', name]);
    return true;
  } catch {
    return false;
  }
};

export const createIronProxyUser = ({ user = IRON_PROXY_USER }: { user?: string } = {}): void => {
  if (userExists(user)) return;
  // No home and no shell: the account exists to own a process and nothing else, so there is nothing for a
  // reader of a leaked credential to log into.
  run('useradd', ['--no-create-home', '--shell', '/usr/sbin/nologin', user]);
};

export const installedVersion = (binary: string = IRON_PROXY_BINARY): string => {
  try {
    return run(binary, ['--version']).trim();
  } catch {
    return '';
  }
};

const sha256Of = (file: string): string => createHash('sha256').update(readFileSync(file)).digest('hex');

// The download is verified before anything is executed from it. A mismatch is not a warning: the file is
// deleted and the deploy reports the difference, because the one thing a pinned hash is for is refusing
// an artifact nobody pinned.
export const installIronProxyBinary = ({
  version = IRON_PROXY_VERSION,
  sha256 = IRON_PROXY_SHA256,
  binary = IRON_PROXY_BINARY,
}: { version?: string; sha256?: string; binary?: string } = {}): string[] => {
  if (installedVersion(binary) === version) return [];
  const lines: string[] = [];
  const directory = dirname(binary);
  const tarball = join(directory, `iron-proxy-${version}.tar.gz`);
  const url = `https://github.com/ironsh/iron-proxy/releases/download/v${version}/iron-proxy_${version}_linux_amd64.tar.gz`;
  mkdirSync(directory, { recursive: true });
  rmSync(tarball, { force: true });
  run('curl', ['-fsSL', '--max-time', '120', '-o', tarball, url]);
  const arrived = sha256Of(tarball);
  if (arrived !== sha256) {
    rmSync(tarball, { force: true });
    throw new Error(`the iron-proxy ${version} download hashes to ${arrived}, not ${sha256}; nothing was installed`);
  }
  const unpacked = join(directory, `iron-proxy-${version}.unpacked`);
  rmSync(unpacked, { recursive: true, force: true });
  mkdirSync(unpacked, { mode: 0o700 });
  run('tar', ['-xzf', tarball, '-C', unpacked, 'iron-proxy']);
  // Write beside the target and rename, so a running proxy never sees a half written binary.
  renameSync(join(unpacked, 'iron-proxy'), `${binary}.new`);
  chmodSync(`${binary}.new`, 0o755);
  renameSync(`${binary}.new`, binary);
  rmSync(unpacked, { recursive: true, force: true });
  rmSync(tarball, { force: true });
  lines.push(`iron-proxy ${version} installed at ${binary}`);
  return lines;
};

// The CA exists only on the box. Its key is 0600 root in a 0700 directory: a copy of the cert is public
// and harmless, a copy of the key would let anyone mint a leaf a container trusts. The extensions are not
// decoration — iron-proxy refuses a CA whose certificate cannot sign certificates.
export const ensureCertificateAuthority = ({ etc = IRON_PROXY_ETC }: { etc?: string } = {}): string[] => {
  const cert = join(etc, 'ca.crt');
  const key = join(etc, 'ca.key');
  if (existsSync(cert) && existsSync(key)) return [];
  mkdirSync(etc, { recursive: true, mode: 0o700 });
  chmodSync(etc, 0o700);
  run('openssl', [
    'req',
    '-x509',
    '-newkey',
    'rsa:2048',
    '-nodes',
    '-keyout',
    `${key}.new`,
    '-out',
    `${cert}.new`,
    '-days',
    '3650',
    '-subj',
    '/CN=card-machine iron-proxy CA',
    '-addext',
    'basicConstraints=critical,CA:TRUE',
    '-addext',
    'keyUsage=critical,keyCertSign,cRLSign',
  ]);
  chmodSync(`${key}.new`, 0o600);
  chmodSync(`${cert}.new`, 0o644);
  renameSync(`${key}.new`, key);
  renameSync(`${cert}.new`, cert);
  return [`made a certificate authority for the proxy under ${etc}`];
};

// The config is the release's copy, written whole: a merge would let an edit survive a deploy that does not
// contain it. 0640 root:card-iron-proxy, because the proxy reads it and nothing else needs to. `group`
// is the one seam a test needs: only root may hand a file to another group.
export const installConfig = ({
  release = CURRENT,
  config = IRON_PROXY_CONFIG,
  user = IRON_PROXY_USER,
  group,
}: { release?: string; config?: string; user?: string; group?: number | null } = {}): boolean => {
  const source = join(release, IRON_PROXY_SOURCE);
  if (!existsSync(source)) throw new Error(`the release has no ${IRON_PROXY_SOURCE}`);
  const text = readFileSync(source, 'utf8');
  const installed = existsSync(config) ? readFileSync(config, 'utf8') : '';
  if (installed === text) return false;
  mkdirSync(dirname(config), { recursive: true });
  writeFileSync(`${config}.new`, text, { mode: 0o640 });
  chmodSync(`${config}.new`, 0o640);
  const owner = group === undefined ? (userExists(user) ? Number(run('id', ['-g', user]).trim()) : null) : group;
  if (owner !== null) chownSync(`${config}.new`, 0, owner);
  renameSync(`${config}.new`, config);
  return true;
};

export const credentialFileOf = (credstore: string = CREDSTORE): string => {
  const slot = SLOTS[IRON_PROXY_SLOT];
  if (!slot) throw new Error(`${IRON_PROXY_SLOT} has no slot in scripts/server/secret-zero.ts`);
  return credentialPathOf(slot, credstore);
};

export type IronProxyReport = { ready: boolean; missing: string[] };

// Readiness is the four things systemd needs before it can start the unit at all: the pinned binary, the
// config, the unit file, and the decrypted token. A missing credential is the expected state until Todd
// seals one, so it is reported by name and the unit is left stopped.
export const readinessOf = ({
  binary = IRON_PROXY_BINARY,
  config = IRON_PROXY_CONFIG,
  unit = join(SYSTEMD, IRON_PROXY_UNIT),
  credstore = CREDSTORE,
}: { binary?: string; config?: string; unit?: string; credstore?: string } = {}): IronProxyReport => {
  const missing: string[] = [];
  const version = installedVersion(binary);
  if (version !== IRON_PROXY_VERSION) missing.push(version === '' ? 'the iron-proxy binary' : `iron-proxy ${IRON_PROXY_VERSION} (found ${version})`);
  if (!existsSync(config)) missing.push(`the config at ${config}`);
  if (!existsSync(unit)) missing.push(`the unit ${IRON_PROXY_UNIT}`);
  const credential = credentialFileOf(credstore);
  let credentialInPlace = false;
  try {
    credentialInPlace = statSync(credential).isFile() && (statSync(credential).mode & 0o077) === 0;
  } catch {
    credentialInPlace = false;
  }
  if (!credentialInPlace) missing.push(`a sealed token in ${credential}`);
  return { ready: missing.length === 0, missing };
};

export const stopAndDisable = (unit: string): void => {
  try {
    run('systemctl', ['stop', unit]);
  } catch {
    // A unit that was never started has nothing to stop.
  }
  run('systemctl', ['disable', unit]);
};

export const enableAndRestart = (unit: string): void => {
  run('systemctl', ['enable', unit]);
  run('systemctl', ['restart', unit]);
};

// Best effort on purpose, like the Executors: the report says whether the door is open, and a failure is a
// line on stderr, never a refused deploy. It writes nothing to stdout because the deploy job parses stdout
// as the report.
export const provisionIronProxy = ({
  release = CURRENT,
  credstore = CREDSTORE,
  systemd = SYSTEMD,
  binary = IRON_PROXY_BINARY,
  config = IRON_PROXY_CONFIG,
  etc = IRON_PROXY_ETC,
  installBinary = true,
}: {
  release?: string;
  credstore?: string;
  systemd?: string;
  binary?: string;
  config?: string;
  etc?: string;
  installBinary?: boolean;
} = {}): IronProxyReport => {
  const unit = join(systemd, IRON_PROXY_UNIT);
  try {
    createIronProxyUser();
  } catch (error) {
    console.error(`iron-proxy: could not create the ${IRON_PROXY_USER} account: ${(error as Error).message}`);
    return { ready: false, missing: [`the ${IRON_PROXY_USER} account`] };
  }

  if (installBinary) {
    try {
      for (const line of installIronProxyBinary({ binary })) console.error(`iron-proxy: ${line}`);
    } catch (error) {
      console.error(`iron-proxy: ${(error as Error).message}`);
    }
  }

  try {
    for (const line of ensureCertificateAuthority({ etc })) console.error(`iron-proxy: ${line}`);
  } catch (error) {
    console.error(`iron-proxy: could not make the certificate authority: ${(error as Error).message}`);
  }

  try {
    if (installConfig({ release, config })) console.error(`iron-proxy: wrote ${config}`);
  } catch (error) {
    console.error(`iron-proxy: could not write the config: ${(error as Error).message}`);
  }

  try {
    if (installUnitFromRelease(IRON_PROXY_UNIT, { release, systemd })) run('systemctl', ['daemon-reload']);
  } catch (error) {
    console.error(`iron-proxy: ${IRON_PROXY_UNIT} is not in the release: ${(error as Error).message}`);
  }

  const readiness = readinessOf({ binary, config, unit, credstore });
  if (!readiness.ready) {
    try {
      stopAndDisable(IRON_PROXY_UNIT);
    } catch (error) {
      console.error(`iron-proxy: could not leave ${IRON_PROXY_UNIT} stopped: ${(error as Error).message}`);
    }
    return readiness;
  }

  try {
    enableAndRestart(IRON_PROXY_UNIT);
    return { ready: true, missing: [] };
  } catch (error) {
    console.error(`iron-proxy: ${IRON_PROXY_UNIT} did not start: ${(error as Error).message}`);
    return { ready: false, missing: [`${IRON_PROXY_UNIT} did not start: ${(error as Error).message.split('\n')[0] ?? ''}`] };
  }
};

const main = (argv: string[]): number => {
  // --check only reads, so anyone may ask whether the door is open. Installing is not a verb: the deploy is
  // the only thing that runs it, and the deploy is already root and already gated by origin/main.
  if (argv.includes('--check')) {
    const readiness = readinessOf();
    console.log(JSON.stringify(readiness, null, 2));
    return readiness.ready ? 0 : 1;
  }
  if (process.getuid?.() !== 0) {
    console.error('iron-proxy installs a unit and a binary, which is the deploy as root; use --check to ask whether the door is open');
    return 77;
  }
  const report = provisionIronProxy();
  console.log(JSON.stringify(report, null, 2));
  return report.ready ? 0 : 1;
};

const isDirect = (): boolean => Boolean(process.argv[1]) && resolve(process.argv[1] ?? '') === fileURLToPath(import.meta.url);

if (isDirect()) process.exitCode = main(process.argv.slice(2));
