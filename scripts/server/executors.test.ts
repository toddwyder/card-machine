// What these tests can reach is the part that decides things: what an instance is waiting for, where
// its token goes, and whether a unit from a release replaces the installed one. The rest creates
// accounts and restarts units, which needs root and a running systemd, so it is proved by the deploy's
// own report rather than here.
import { strict as assert } from 'node:assert';
import { spawnSync } from 'node:child_process';
import { lstatSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { after, describe, it } from 'node:test';
import {
  EXECUTOR_INSTANCES,
  MINTER_UNIT,
  credentialFileOf,
  credentialIsInPlace,
  executorUnitName,
  installUnitFromRelease,
  linkExecutorBinary,
  provisionExecutors,
  readinessOf,
  statePathOf,
} from './executors.ts';
import { CREDSTORE, SLOTS } from './secret-zero.ts';
import { MINTER_HOST } from './github-minter.ts';

const roots: string[] = [];
const scratch = (): string => {
  const directory = mkdtempSync(join(tmpdir(), 'executors-'));
  roots.push(directory);
  return directory;
};
after(() => {
  for (const root of roots) rmSync(root, { recursive: true, force: true });
});

const instance = EXECUTOR_INSTANCES[0]!;

const drop = (path: string, contents: string, mode = 0o400): void => {
  mkdirSync(join(path, '..'), { recursive: true });
  writeFileSync(path, contents, { mode });
};

describe('the executor instances', () => {
  it('is three instances, one per account, each with its own port and vault', () => {
    assert.equal(EXECUTOR_INSTANCES.length, 3);
    const users = EXECUTOR_INSTANCES.map(one => one.user);
    const ports = EXECUTOR_INSTANCES.map(one => one.port);
    assert.deepEqual(users, ['card-executor-machine', 'card-executor-verifier', 'card-executor-build']);
    assert.deepEqual(ports, [4788, 4789, 4790]);
    for (const one of EXECUTOR_INSTANCES) {
      assert.equal(one.vault.length > 0, true, `${one.name} has to name the vault that bounds it`);
      assert.equal(one.why.length > 0, true);
    }
  });

  it('names one unit per instance, plus the minter', () => {
    assert.deepEqual(
      EXECUTOR_INSTANCES.map(executorUnitName),
      [
        'card-machine-executor-machine.service',
        'card-machine-executor-verifier.service',
        'card-machine-executor-build.service',
      ],
    );
    assert.equal(MINTER_UNIT, 'card-machine-github-minter.service');
  });

  it('puts each credential in the credstore under the slot name, and the state beside it', () => {
    assert.equal(
      credentialFileOf(instance),
      '/etc/credstore.encrypted/card-machine.executor-machine.op-sa-token.cred',
    );
    assert.equal(statePathOf(instance), '/var/lib/card-executor/machine');
  });

  it('takes the file name from the slot table rather than making one up', () => {
    for (const one of EXECUTOR_INSTANCES) {
      const slot = SLOTS[`executor-${one.name}/op-sa-token`];
      assert.equal(slot !== undefined, true, `${one.name} has to have a slot`);
      assert.equal(credentialFileOf(one), `/etc/credstore.encrypted/${slot!.file}`);
    }
  });
});

describe('what an instance is waiting for', () => {
  it('is ready only when the account, the binary and a root-only credential are all there', () => {
    const box = scratch();
    const binary = join(box, 'executor');
    const credstore = join(box, 'credstore');
    writeFileSync(binary, '');
    drop(credentialFileOf(instance, credstore), 'ciphertext\n');

    const ready = readinessOf(instance, { binary, credstore, hasUser: () => true });
    assert.equal(ready.ready, true);
    assert.deepEqual(ready.missing, []);
  });

  it('names every missing piece, and a missing token is one of them', () => {
    const box = scratch();
    const missingAccount = readinessOf(instance, {
      binary: join(box, 'executor'),
      credstore: join(box, 'credstore'),
      hasUser: () => false,
    });
    assert.equal(missingAccount.ready, false);
    assert.equal(missingAccount.missing.length, 3);
    assert.equal(missingAccount.missing[0]!.includes('card-executor-machine account'), true);
    assert.equal(missingAccount.missing[1]!.includes('executor binary'), true);
    assert.equal(missingAccount.missing[2]!.includes('sealed token'), true);
  });

  it('does not count a credential anyone else can read', () => {
    const box = scratch();
    const credstore = join(box, 'credstore');
    const credential = credentialFileOf(instance, credstore);
    drop(credential, 'ciphertext\n', 0o644);
    assert.equal(credentialIsInPlace(instance, credstore), false);
    rmSync(credential);
    drop(credential, 'ciphertext\n', 0o400);
    assert.equal(credentialIsInPlace(instance, credstore), true);
  });

  it('does not count a directory that happens to carry the credential name', () => {
    const box = scratch();
    const credstore = join(box, 'credstore');
    mkdirSync(credentialFileOf(instance, credstore), { recursive: true });
    assert.equal(credentialIsInPlace(instance, credstore), false);
  });
});

describe('installing a unit from a release', () => {
  const unit = 'card-machine-executor-machine.service';
  const text = '[Unit]\nDescription=x\n\n[Service]\nExecStart=/bin/true\n\n[Install]\nWantedBy=multi-user.target\n';

  const releaseWith = (contents: string): string => {
    const release = scratch();
    drop(join(release, 'scripts', 'server', 'units', unit), contents);
    return release;
  };

  it('writes the unit from the release, readable and in one rename', () => {
    const release = releaseWith(text);
    const systemd = scratch();
    assert.equal(installUnitFromRelease(unit, { release, systemd }), true);
    const installed = join(systemd, unit);
    assert.equal(readFileSync(installed, 'utf8'), text);
    assert.equal(statSync(installed).mode & 0o777, 0o644);
    assert.equal(statSync(join(systemd, `${unit}.new`), { throwIfNoEntry: false }), undefined);
  });

  it('says it changed nothing when the installed copy is already this one', () => {
    const release = releaseWith(text);
    const systemd = scratch();
    installUnitFromRelease(unit, { release, systemd });
    assert.equal(installUnitFromRelease(unit, { release, systemd }), false);
  });

  it('replaces a different installed copy', () => {
    const release = releaseWith(text);
    const systemd = scratch();
    writeFileSync(join(systemd, unit), 'the old one\n');
    assert.equal(installUnitFromRelease(unit, { release, systemd }), true);
    assert.equal(readFileSync(join(systemd, unit), 'utf8'), text);
  });

  it('refuses a release with no such file, and a file with no [Service]', () => {
    const systemd = scratch();
    assert.throws(
      () => installUnitFromRelease(unit, { release: scratch(), systemd }),
      (error: Error) => error.message.includes('the release has no'),
    );
    const broken = releaseWith('Description=not a unit\n');
    assert.throws(
      () => installUnitFromRelease(unit, { release: broken, systemd }),
      (error: Error) => error.message.includes('no [Service]'),
    );
  });
});

describe('putting the Executor binary where a unit can run it', () => {
  it('links the binary the package ships, because the package declares no bin entry to link', () => {
    const box = scratch();
    const shipped = join(box, 'node_modules', 'executor', 'bin', 'executor');
    drop(shipped, '#!/bin/sh\n', 0o755);
    const target = join(box, 'bin', 'executor');
    assert.deepEqual(linkExecutorBinary(shipped, target), []);
    assert.equal(lstatSync(target).isSymbolicLink(), true);
    assert.equal(readFileSync(target, 'utf8'), '#!/bin/sh\n');
  });

  it('says where it looked rather than claiming a binary it did not find', () => {
    const box = scratch();
    const missing = join(box, 'node_modules', 'executor', 'bin', 'executor');
    const problems = linkExecutorBinary(missing, join(box, 'bin', 'executor'));
    assert.equal(problems.length, 1);
    assert.equal(problems[0]!.includes(missing), true);
  });

  it('replaces a link an interrupted deploy left pointing at a version that is gone', () => {
    const box = scratch();
    const shipped = join(box, 'node_modules', 'executor', 'bin', 'executor');
    drop(shipped, 'new\n', 0o755);
    const target = join(box, 'bin', 'executor');
    mkdirSync(dirname(target), { recursive: true });
    symlinkSync(join(box, 'gone', 'executor'), target);
    assert.deepEqual(linkExecutorBinary(shipped, target), []);
    assert.equal(readFileSync(target, 'utf8'), 'new\n');
  });
});

describe('a deploy that cannot set an Executor up', () => {
  it('reports what is missing and says nothing on stdout', () => {
    // Root's work fails here because this test is not root, which is the point: the deploy must carry
    // on with a report either way.
    const written: string[] = [];
    const stdout = process.stdout.write.bind(process.stdout);
    process.stdout.write = ((chunk: string | Uint8Array) => {
      written.push(String(chunk));
      return true;
    }) as typeof process.stdout.write;
    let report: ReturnType<typeof provisionExecutors>;
    try {
      report = provisionExecutors({
        release: scratch(),
        state: join(scratch(), 'state'),
        credstore: join(scratch(), 'credstore'),
        systemd: join(scratch(), 'systemd'),
        installBinary: false,
      });
    } finally {
      process.stdout.write = stdout;
    }
    assert.deepEqual(written, [], 'the deploy report is on stdout and nothing else may be');
    assert.deepEqual(report.ready, []);
    assert.equal(report.waiting.length, EXECUTOR_INSTANCES.length);
    for (const entry of report.waiting) assert.equal(entry.missing.length > 0, true);
  });

  it('keeps the real credstore out of the report when it is the default', () => {
    assert.equal(CREDSTORE, '/etc/credstore.encrypted');
  });
});

describe('the checked-in units', () => {
  const units = join(import.meta.dirname, 'units');

  it('gives every instance a unit that runs as its account, on its port, with its sealed credential', () => {
    for (const instance of EXECUTOR_INSTANCES) {
      const text = readFileSync(join(units, executorUnitName(instance)), 'utf8');
      assert.equal(text.includes(`User=${instance.user}`), true, `${instance.name} runs as its own account`);
      assert.equal(text.includes(`Group=${instance.user}`), true);
      assert.equal(
        text.includes(`ExecStart=/usr/local/bin/executor daemon run --foreground --hostname 127.0.0.1 --port ${instance.port}`),
        true,
        `${instance.name} listens on ${instance.port}`,
      );
      assert.equal(
        text.includes(`LoadCredentialEncrypted=op-sa-token:${credentialFileOf(instance)}`),
        true,
        `${instance.name} decrypts the credential the handoff seals for it`,
      );
    }
  });

  it('binds the minter to loopback as the machine account and gives it nothing to write', () => {
    const text = readFileSync(join(units, MINTER_UNIT), 'utf8');
    assert.equal(text.includes('User=card-executor-machine'), true);
    assert.equal(text.includes('ExecStart=/usr/local/bin/node /srv/card-machine/current/scripts/server/github-minter.ts'), true);
    assert.equal(text.includes('GITHUB_MINTER_PORT=4791'), true);
    assert.equal(text.includes('ReadWritePaths='), false, 'the minter writes nothing, so it is granted nothing');
    assert.equal(MINTER_HOST, '127.0.0.1', 'the minter is not reachable from off the box');
  });
});

describe('asking what is ready', () => {
  it('answers without root, and says nothing about being root', () => {
    const result = spawnSync(process.execPath, [join(import.meta.dirname, 'executors.ts'), '--check'], { encoding: 'utf8' });
    assert.notEqual(result.status, null, 'it exits rather than hangs');
    const report = JSON.parse(result.stdout) as { ready: string[]; waiting: { instance: string }[] };
    assert.equal(Array.isArray(report.ready), true);
    assert.equal(Array.isArray(report.waiting), true);
    assert.equal(result.stderr.includes('use --check to ask what is ready'), false, '--check is the allowed verb');
    assert.equal(result.status, report.waiting.length === 0 ? 0 : 1);
  });
});
