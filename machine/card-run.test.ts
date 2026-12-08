import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { after, describe, it } from 'node:test';
import { LibSQLStore } from '@mastra/libsql';
import { Mastra } from '@mastra/core/mastra';

import {
  admissionRefusal,
  cardRunWorkflows,
  deployConfirmed,
  isCardId,
  isEvidenceFile,
  listFiles,
  manifestDifferences,
  mergeShaFrom,
  runIdFor,
  type CardOnRun,
  type CardRunDeps,
} from './card-run.ts';
import { admitModelsText } from './models.ts';
import { makeDirectory } from './run-access.ts';

const temporary: string[] = [];
function scratch(): string {
  const path = mkdtempSync(join(tmpdir(), 'card-run-'));
  temporary.push(path);
  return path;
}
after(() => {
  for (const path of temporary) rmSync(path, { recursive: true, force: true });
});

const MODELS = [
  '# defaults: 3',
  'judgment and prose: commandcode/deepseek/deepseek-v4.1-flash',
  'feature, refactoring: commandcode/deepseek/deepseek-v4.1-flash',
  'bug-fix: commandcode/deepseek/deepseek-v4.1-flash',
  'swarm workers: anthropic/claude-sonnet-5-5',
  'shipping-verifier: anthropic/claude-sonnet-5-5',
  '',
].join('\n');

const MERGE = 'a'.repeat(40);

function accept(text = MODELS) {
  return admitModelsText(text);
}

describe('card identifiers', () => {
  it('accepts JUL-number and nothing else', () => {
    assert.equal(isCardId('JUL-438'), true);
    assert.equal(isCardId('JUL-1'), true);
    assert.equal(isCardId('JUL-123456'), true);
    assert.equal(isCardId('JUL-'), false);
    assert.equal(isCardId('JUL-1234567'), false);
    assert.equal(isCardId('jul-438'), false);
    assert.equal(isCardId('JUL-43a'), false);
    assert.equal(isCardId('JUL-438x'), false);
    assert.equal(isCardId(' ENG-12'), false);
  });

  it('derives a run id that is legal inside a systemd unit name', () => {
    const runId = runIdFor(['JUL-438'], new Date('2026-12-07T20:51:09Z'));
    assert.equal(runId, '20261207-2051-jul-438');
    assert.ok(runId.length >= 5 && `card-${runId}-root`.length <= 60);
  });

  it('suffixes a queue so two cards do not collide', () => {
    assert.equal(runIdFor(['JUL-438', 'JUL-439'], new Date('2026-12-07T20:51:00Z')), '20261207-2051-jul-438-queue2');
  });

  it('refuses a run id for something that is not a card', () => {
    assert.throws(
      () => runIdFor(['JUL'], new Date()),
      (error: Error) => error.message.includes('not a card identifier'),
    );
  });
});

describe('admission', () => {
  const card = (pullRequests: string[]): CardOnRun => ({ identifier: 'JUL-438', repo: 'card-machine', pullRequests });

  it('takes a card with no open pull request', () => {
    assert.equal(admissionRefusal([card([])], accept()), null);
  });

  it('refuses a card with two open pull requests', () => {
    const refusal = String(
      admissionRefusal(
        [card(['https://github.com/toddwyder/card-machine/pull/1', 'https://github.com/toddwyder/card-machine/pull/2'])],
        accept(),
      ),
    );
    assert.ok(refusal.includes('2 open pull requests'), refusal);
  });

  it('refuses when the models file is refused', () => {
    const refused = accept('judgment and prose: nobody/nothing\nfeature: commandcode/deepseek/deepseek-v4.1-flash\n');
    assert.equal(refused.accepted, false);
    assert.ok(String(admissionRefusal([card([])], refused)).includes('models file is refused'));
  });

  it('refuses an empty run and a card with no repository', () => {
    assert.ok(String(admissionRefusal([], accept())).includes('at least one card'));
    const orphan = String(admissionRefusal([{ identifier: 'JUL-438', repo: '', pullRequests: [] }], accept()));
    assert.ok(orphan.includes('maps to no repository'), orphan);
  });
});

describe('deploy confirmation', () => {
  it('passes only when the live revision is the merge commit', () => {
    assert.equal(deployConfirmed(MERGE, MERGE), true);
    assert.equal(deployConfirmed(MERGE, 'b'.repeat(40)), false);
    assert.equal(deployConfirmed('', ''), false);
  });
});

describe('merge commit reading', () => {
  it('takes the newest line carrying a commit', () => {
    const decisions = ['card\tpr\tstate', `JUL-438\t#140\tmerged\t${MERGE}`, 'JUL-439\t#141\topen'].join('\n');
    assert.equal(mergeShaFrom(decisions), MERGE);
  });

  it('ignores a field that is not a full hexadecimal commit', () => {
    assert.equal(mergeShaFrom('JUL-438\tnot-a-sha\n'), null);
    assert.equal(mergeShaFrom('JUL-438\t' + 'z'.repeat(40)), null);
    assert.equal(mergeShaFrom(''), null);
  });
});

describe('evidence', () => {
  it('keeps proofs and refuses live database state', () => {
    assert.equal(isEvidenceFile('trail.jsonl'), true);
    assert.equal(isEvidenceFile('state.db'), false);
    assert.equal(isEvidenceFile('state.db-wal'), false);
    assert.equal(isEvidenceFile('state.duckdb'), false);
  });

  it('lists files relative to the root, sorted', () => {
    const root = scratch();
    mkdirSync(join(root, 'agents', 'one'), { recursive: true });
    writeFileSync(join(root, 'b.txt'), 'b');
    writeFileSync(join(root, 'agents', 'one', 'a.txt'), 'a');
    const files = listFiles(root, { readdir: readdirSync, statFile: statSync });
    assert.deepEqual(files, [join('agents', 'one', 'a.txt'), 'b.txt']);
  });

  it('names every file that did not come back the same', () => {
    const differences = manifestDifferences(
      [
        { path: 'a.txt', sha256: 'one' },
        { path: 'b.txt', sha256: 'two' },
      ],
      [
        { path: 'a.txt', sha256: 'one' },
        { path: 'b.txt', sha256: 'three' },
      ],
    );
    assert.deepEqual(differences, ['b.txt: changed']);
    assert.deepEqual(manifestDifferences([{ path: 'a.txt', sha256: 'one' }], []), ['a.txt: missing']);
  });
});

// ---------------------------------------------------------------------------------------------
// The workflow, over a real directory and injected everything else.

interface Harness {
  root: string;
  modelsFile: string;
  deps: Partial<CardRunDeps>;
  stopped: string[];
  started: string[];
  grantedDirectories: { directory: string; roles: string[] }[];
  grantedFiles: { path: string; role: string }[];
}

function harness(options: { pullRequests?: string[]; settleRoot?: boolean; breakCopy?: boolean } = {}): Harness {
  const root = scratch();
  const stopped: string[] = [];
  const started: string[] = [];
  const grantedDirectories: { directory: string; roles: string[] }[] = [];
  const grantedFiles: { path: string; role: string }[] = [];
  const started_ = options.settleRoot ?? true;
  // The models file is its own fixture: the workflow reads it for the admission digest, so a test
  // that trusted the host's own file would pass here and fail on a runner.
  const modelsFile = join(root, 'pstack-models.md');
  writeFileSync(modelsFile, MODELS);
  return {
    root,
    modelsFile,
    stopped,
    started,
    grantedDirectories,
    grantedFiles,
    deps: {
      now: () => new Date('2026-12-07T20:51:09Z'),
      readModels: () => accept(),
      readFile: path => readFileSync(path, 'utf8'),
      writeFile: (path, contents) => writeFileSync(path, contents, 'utf8'),
      exists: path => existsSync(path),
      readdir: path => readdirSync(path),
      statFile: path => statSync(path),
      mkdirp: (path, mode) => (mode === undefined ? mkdirSync(path, { recursive: true }) : makeDirectory(path, mode)),
      hashFile: path => createHash('sha256').update(readFileSync(path)).digest('hex'),
      copyFile: (from, to) => {
        if (options.breakCopy) {
          writeFileSync(to, 'truncated');
          return;
        }
        copyFileSync(from, to);
      },
      repoFor: () => 'card-machine',
      findPullRequests: async () => options.pullRequests ?? [],
      settings: (runDirectory, unit) => {
        const path = join(runDirectory, 'agents', unit, 'settings.json');
        mkdirSync(dirname(path), { recursive: true, mode: 0o750 });
        writeFileSync(path, '{"generated":true}\n');
        return { path, hash: 'settings-hash' };
      },
      grantDirectory: (directory, roles) => grantedDirectories.push({ directory, roles: [...roles] }),
      grantFile: (path, role) => grantedFiles.push({ path, role }),
      startUnit: input => started.push(input.unit),
      stopUnit: unit => stopped.push(unit),
      listUnits: runId => (started.some(unit => unit === `card-${runId}-root`) ? [`card-${runId}-root`] : []),
      probeUnit: ({ runDirectory }) => {
        const store = join(runDirectory, 'store');
        mkdirSync(store, { recursive: true, mode: 0o750 });
        writeFileSync(join(store, 'trail.jsonl'), `${JSON.stringify({ at: '2026-12-07T21:00:00Z', actor: 'root' })}\n`);
        writeFileSync(join(store, 'decisions.tsv'), `JUL-438\t#140\tmerged\t${MERGE}\n`);
        writeFileSync(join(store, 'state.db'), 'not evidence');
        return { unit: 'root', active: !started_, stateDbMtimeMs: null, decisionsMtimeMs: null, headSha: null };
      },
      fetchRevision: async () => MERGE,
      rootCommand: () => ['node', 'machine/root-host.ts'],
    },
  };
}

function message(result: { status: string; error?: Error }): string {
  return result.status === 'failed' ? String(result.error?.message ?? '') : '';
}

async function runOnce(h: Harness, cards = ['JUL-438']) {
  const workflows = cardRunWorkflows(
    { runsRoot: join(h.root, 'runs'), evidenceRoot: join(h.root, 'evidence'), pstackFile: h.modelsFile, rootPollMs: 1, deployPollMs: 1 },
    h.deps,
  );
  const mastra = new Mastra({
    workflows: { cardRun: workflows.cardRun, rootLoop: workflows.rootLoop, deployLoop: workflows.deployLoop },
    storage: new LibSQLStore({ id: 'card-run-test', url: ':memory:' }),
    logger: false,
  });
  const run = await mastra.getWorkflow('cardRun').createRun({ runId: `test-${Math.random().toString(36).slice(2, 10)}` });
  const result = await run.start({ inputData: { cards } });
  await mastra.shutdown();
  return result;
}

describe('the card run', () => {
  it('takes a card from admission to a checked evidence copy, then stops its own units', async () => {
    const h = harness();
    const result = await runOnce(h);
    assert.equal(result.status, 'success', JSON.stringify(result).slice(0, 600));

    const runDirectory = join(h.root, 'runs', '20261207-2051-jul-438');
    const evidence = join(h.root, 'evidence', '20261207-2051-jul-438');

    // The takeover is recorded before anything is started.
    const admission = JSON.parse(readFileSync(join(runDirectory, 'admission.json'), 'utf8'));
    assert.equal(admission.runId, '20261207-2051-jul-438');
    assert.equal(admission.cards[0].identifier, 'JUL-438');
    assert.equal(admission.rootModel, 'commandcode/deepseek/deepseek-v4.1-flash');
    assert.ok(existsSync(join(runDirectory, 'MADE-BY-MACHINE.json')));
    assert.deepEqual(h.started, ['card-20261207-2051-jul-438-root']);

    // Evidence carries the trail, leaves the live database behind, and reads back.
    assert.ok(existsSync(join(evidence, 'store', 'trail.jsonl')));
    assert.equal(existsSync(join(evidence, 'store', 'state.db')), false);
    const manifest = JSON.parse(readFileSync(join(evidence, 'manifest.json'), 'utf8')) as { path: string }[];
    assert.ok(manifest.some(entry => entry.path === join('store', 'trail.jsonl')));
    assert.ok(!manifest.some(entry => entry.path === join('store', 'state.db')));

    // Units are stopped by the run's own name, and the run directory stays.
    assert.deepEqual(h.stopped, ['card-20261207-2051-jul-438-root']);
    assert.ok(existsSync(runDirectory));
  });

  it('writes every run with a mode its inherited grants survive', async () => {
    const h = harness();
    const result = await runOnce(h);
    assert.equal(result.status, 'success', JSON.stringify(result).slice(0, 600));

    // Root works in this tree as card-root, so the run directory has to carry a grant for every role,
    // and it has to be made `0770`: an inherited entry is clamped by the creation mode, so a `0750`
    // directory would hand the roles `r-x` and Root could not write its own store.
    const runDirectory = join(h.root, 'runs', '20261207-2051-jul-438');
    assert.deepEqual(h.grantedDirectories[0], {
      directory: runDirectory,
      roles: ['root', 'owner', 'verifier', 'janitor', 'seat'],
    });
    for (const name of ['', 'store', 'verdicts', 'agents']) {
      assert.equal(statSync(join(runDirectory, name)).mode & 0o777, 0o770, name || 'run directory');
    }

    // Root's own directory is granted before its settings are written, so the writer finds a
    // directory that already carries the grant instead of making a `0700` one Root cannot enter.
    const agentDirectory = join(runDirectory, 'agents', 'card-20261207-2051-jul-438-root');
    assert.deepEqual(h.grantedDirectories[1], { directory: agentDirectory, roles: ['root'] });
    assert.equal(statSync(agentDirectory).mode & 0o777, 0o770);

    // The settings file and the host config name Root's proxy token and its socket, so each is
    // granted to Root alone rather than to everyone in the run.
    assert.deepEqual(h.grantedFiles, [
      { path: join(agentDirectory, 'settings.json'), role: 'root' },
      { path: join(agentDirectory, 'root-host-config.json'), role: 'root' },
    ]);
  });

  it('refuses a card with two open pull requests before writing anything', async () => {
    const h = harness({
      pullRequests: ['https://github.com/toddwyder/card-machine/pull/1', 'https://github.com/toddwyder/card-machine/pull/2'],
    });
    const result = await runOnce(h);
    assert.equal(result.status, 'failed');
    assert.ok(message(result).includes('2 open pull requests'), message(result));
    assert.equal(existsSync(join(h.root, 'runs', '20261207-2051-jul-438', 'admission.json')), false);
    assert.deepEqual(h.started, []);
  });

  it('refuses when the models file is refused', async () => {
    const h = harness();
    h.deps.readModels = () => accept('judgment and prose: nobody/nothing\n');
    const result = await runOnce(h);
    assert.equal(result.status, 'failed');
    assert.ok(message(result).includes('models file is refused'), message(result));
    assert.deepEqual(h.started, []);
  });

  it('refuses a second Start for a run that already holds an admission', async () => {
    const h = harness();
    const runDirectory = join(h.root, 'runs', '20261207-2051-jul-438');
    mkdirSync(runDirectory, { recursive: true, mode: 0o750 });
    writeFileSync(join(runDirectory, 'admission.json'), '{}\n');
    const result = await runOnce(h);
    assert.equal(result.status, 'failed');
    assert.ok(message(result).includes('already holds an admission'), message(result));
    assert.deepEqual(h.started, []);
  });

  it('leaves the run in place and stops nothing when the evidence copy does not read back', async () => {
    const h = harness({ breakCopy: true });
    const result = await runOnce(h);
    assert.equal(result.status, 'failed');
    assert.ok(message(result).includes('did not read back'), message(result));

    const runDirectory = join(h.root, 'runs', '20261207-2051-jul-438');
    assert.ok(existsSync(join(runDirectory, 'admission.json')));
    assert.ok(existsSync(join(runDirectory, 'store', 'trail.jsonl')));
    assert.deepEqual(h.stopped, []);
  });

  it('fails the run when the deploy never serves the merge commit', async () => {
    const h = harness();
    h.deps.fetchRevision = async () => 'b'.repeat(40);
    const workflows = cardRunWorkflows(
      {
        runsRoot: join(h.root, 'runs'),
        evidenceRoot: join(h.root, 'evidence'),
        pstackFile: h.modelsFile,
        rootPollMs: 1,
        deployPollMs: 1,
        deployPolls: 3,
      },
      h.deps,
    );
    const mastra = new Mastra({
      workflows: { cardRun: workflows.cardRun, rootLoop: workflows.rootLoop, deployLoop: workflows.deployLoop },
      storage: new LibSQLStore({ id: 'card-run-deploy', url: ':memory:' }),
      logger: false,
    });
    const run = await mastra.getWorkflow('cardRun').createRun({ runId: 'test-deploy-cap' });
    const result = await run.start({ inputData: { cards: ['JUL-438'] } });
    await mastra.shutdown();

    assert.equal(result.status, 'failed');
    assert.ok(message(result).includes('never served'), message(result));
    assert.deepEqual(h.stopped, []);
  });
});
