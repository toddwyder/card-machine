// What these tests reach is what decides the door: which four things the unit waits for, where the sealed
// token sits, and whether the release's config replaces the installed one. Starting the unit and fetching
// the binary need root, systemd and the network, so the deploy's own report proves those.
import { strict as assert } from 'node:assert';
import { spawnSync } from 'node:child_process';
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, describe, it } from 'node:test';
import {
  IRON_PROXY_SLOT,
  IRON_PROXY_VERSION,
  credentialFileOf,
  ensureCertificateAuthority,
  installConfig,
  installedVersion,
  readinessOf,
} from './iron-proxy.ts';
import { CREDSTORE, SLOTS } from './secret-zero.ts';

const roots: string[] = [];
const scratch = (): string => {
  const directory = mkdtempSync(join(tmpdir(), 'iron-proxy-'));
  roots.push(directory);
  return directory;
};
after(() => {
  for (const root of roots) rmSync(root, { recursive: true, force: true });
});

// A binary that answers --version, so readiness can be asked without installing 12 MB.
const fakeBinary = (directory: string, version: string | null): string => {
  const path = join(directory, 'iron-proxy');
  if (version === null) return path;
  writeFileSync(path, `#!/bin/sh\necho ${version}\n`, { mode: 0o755 });
  return path;
};

const sealCredential = (credstore: string, slotFile: string): string => {
  const path = join(credstore, slotFile);
  mkdirSync(credstore, { recursive: true, mode: 0o700 });
  writeFileSync(path, 'ciphertext', { mode: 0o600 });
  return path;
};

describe('what the proxy is waiting for', () => {
  it('names the four things systemd needs, and only the credential is expected to be missing', () => {
    const box = scratch();
    const report = readinessOf({
      binary: fakeBinary(box, IRON_PROXY_VERSION),
      config: join(box, 'iron-proxy.yaml'),
      unit: join(box, 'card-machine-iron-proxy.service'),
      credstore: join(box, 'credstore'),
    });
    assert.equal(report.ready, false);
    assert.equal(report.missing.length, 3);
    assert.ok((report.missing[0] ?? '').includes('the config at '));
    assert.ok((report.missing[1] ?? '').includes('the unit card-machine-iron-proxy.service'));
    assert.equal(report.missing[2], `a sealed token in ${join(box, 'credstore', 'card-machine.iron-proxy.op-sa-token.cred')}`);
  });

  it('is ready once the binary, the config, the unit and a root-only credential are all there', () => {
    const box = scratch();
    const credstore = join(box, 'credstore');
    const sealed = sealCredential(credstore, SLOTS[IRON_PROXY_SLOT]!.file);
    writeFileSync(join(box, 'iron-proxy.yaml'), 'proxy: {}\n');
    writeFileSync(join(box, 'card-machine-iron-proxy.service'), '[Service]\n');
    const report = readinessOf({
      binary: fakeBinary(box, IRON_PROXY_VERSION),
      config: join(box, 'iron-proxy.yaml'),
      unit: join(box, 'card-machine-iron-proxy.service'),
      credstore,
    });
    assert.deepEqual(report, { ready: true, missing: [] });
    assert.equal(statSync(sealed).mode & 0o077, 0, 'the ciphertext is root only');
  });

  it('treats another version as not installed, and says which one it found', () => {
    const box = scratch();
    const report = readinessOf({
      binary: fakeBinary(box, '0.61.0'),
      config: join(box, 'c.yaml'),
      unit: join(box, 'u.service'),
      credstore: join(box, 'credstore'),
    });
    assert.ok((report.missing[0] ?? '').includes(`iron-proxy ${IRON_PROXY_VERSION} (found 0.61.0)`));
  });

  it('treats a credential a group can read as missing', () => {
    const box = scratch();
    const credstore = join(box, 'credstore');
    const sealed = sealCredential(credstore, SLOTS[IRON_PROXY_SLOT]!.file);
    chmodSync(sealed, 0o640);
    const report = readinessOf({
      binary: fakeBinary(box, IRON_PROXY_VERSION),
      config: join(box, 'c.yaml'),
      unit: join(box, 'u.service'),
      credstore,
    });
    assert.ok((report.missing.at(-1) ?? '').includes('a sealed token in '));
  });

  it('answers nothing for a binary that is not there', () => {
    assert.equal(installedVersion(join(scratch(), 'missing')), '');
  });

  it('puts the sealed token where the unit loads it from', () => {
    assert.equal(credentialFileOf(), join(CREDSTORE, 'card-machine.iron-proxy.op-sa-token.cred'));
    assert.equal(credentialFileOf('/tmp/elsewhere'), '/tmp/elsewhere/card-machine.iron-proxy.op-sa-token.cred');
    assert.equal(SLOTS[IRON_PROXY_SLOT]?.name, 'op-sa-token', 'the unit asks for the credential by this name');
  });
});

describe('the config the box runs', () => {
  const releaseWith = (directory: string, text: string | null): string => {
    const release = join(directory, 'release');
    if (text === null) {
      mkdirSync(release, { recursive: true });
      return release;
    }
    mkdirSync(join(release, 'scripts', 'server'), { recursive: true });
    writeFileSync(join(release, 'scripts', 'server', 'iron-proxy.yaml'), text);
    return release;
  };

  it('writes the release copy whole, root readable and group readable, and nothing else', () => {
    const box = scratch();
    const config = join(box, 'etc', 'iron-proxy.yaml');
    const written = installConfig({ release: releaseWith(box, 'dns:\n  enabled: false\n'), config, group: null });
    assert.equal(written, true);
    assert.equal(readFileSync(config, 'utf8'), 'dns:\n  enabled: false\n');
    assert.equal(statSync(config).mode & 0o777, 0o640);
    assert.equal(spawnSync('test', ['-e', `${config}.new`]).status, 1, 'the temporary name is renamed away, not left behind');
  });

  it('gives the CONNECT listener the port a card is told to use, on loopback only', () => {
    // A card's https:// tool call is a CONNECT, and only the tunnel listener answers CONNECT. On the
    // plain http port the same request is refused 400 while the audit log says allow, so a config with
    // no tunnel listener is a door that reads open and carries nothing.
    const text = readFileSync(new URL('./iron-proxy.yaml', import.meta.url), 'utf8');
    const addresses = text
      .split('\n')
      .filter((line) => line.includes('_listen:'))
      .map((line) => line.split('"')[1] ?? '');
    assert.deepEqual(addresses.sort(), ['127.0.0.1:3128', '127.0.0.1:3129', '127.0.0.1:3130']);
    assert.ok(
      text.includes('tunnel_listen: "127.0.0.1:3128"'),
      'the tunnel listener must hold the port cards are told to use',
    );
  });

  it('leaves an identical file alone, so a deploy does not rewrite what it already wrote', () => {
    const box = scratch();
    const config = join(box, 'iron-proxy.yaml');
    const release = releaseWith(box, 'proxy:\n  http_listen: "127.0.0.1:3128"\n');
    assert.equal(installConfig({ release, config, group: null }), true);
    assert.equal(installConfig({ release, config, group: null }), false);
  });

  it('refuses a release that has no config rather than writing an empty one', () => {
    const box = scratch();
    assert.throws(
      () => installConfig({ release: releaseWith(box, null), config: join(box, 'iron-proxy.yaml'), group: null }),
      (error: Error) => error.message.includes('no scripts/server/iron-proxy.yaml'),
    );
  });
});

describe('the certificate authority', () => {
  it('makes one on the box, keeps the key root only, and does not replace it on the next deploy', () => {
    const box = scratch();
    const etc = join(box, 'iron-proxy');
    const first = ensureCertificateAuthority({ etc });
    assert.equal(first.length, 1);
    assert.equal(statSync(etc).mode & 0o777, 0o700);
    assert.equal(statSync(join(etc, 'ca.key')).mode & 0o777, 0o600);
    assert.equal(statSync(join(etc, 'ca.crt')).mode & 0o777, 0o644);
    const text = readFileSync(join(etc, 'ca.crt'), 'utf8');
    assert.ok(text.includes('BEGIN CERTIFICATE'));
    assert.deepEqual(ensureCertificateAuthority({ etc }), [], 'a restart must not invalidate every leaf the proxy minted');
    assert.equal(readFileSync(join(etc, 'ca.crt'), 'utf8'), text);
    assert.equal(spawnSync('test', ['-f', join(etc, 'ca.key.new')]).status, 1, 'no temporary key left beside it');
  });
});
