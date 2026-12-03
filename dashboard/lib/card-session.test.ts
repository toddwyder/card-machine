import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import { buildLibSQLStore } from '@mastra/code-sdk/utils/storage-factory';

import { confirmLaunched, detachedCommand, launcherEnv, readCardSession, startCard, unitIsActive, writeRecord } from './card-session.ts';
import { cardSubagents, sessionConfig, sessionSettings } from '../../machine/card-run.ts';

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..');
const HOME = mkdtempSync(join(tmpdir(), 'card-home-'));
const SKILL = '# poteto-mode\n\nFollow the playbooks.\n';
mkdirSync(join(HOME, '.agents', 'skills', 'poteto-mode'), { recursive: true });
writeFileSync(join(HOME, '.agents', 'skills', 'poteto-mode', 'SKILL.md'), SKILL);
mkdirSync(join(HOME, '.agents', 'agents'), { recursive: true });
writeFileSync(join(HOME, '.agents', 'agents', 'poteto-agent.md'), '---\nname: poteto-agent\ndescription: Poteto delegate\n---\nFollow poteto-mode.\n');
test.after(() => rmSync(HOME, { recursive: true, force: true }));

test('the session carries pstack as standing instructions', () => {
  const config = sessionConfig({ settingsPath: '/tmp/settings.json', dir: '/tmp', subagents: [], homeRoot: HOME });
  assert.equal(
    config.hostInstructions,
    SKILL,
    'the session boot has to carry the whole poteto-mode skill, or a card session follows nothing after its first compaction',
  );
});

test('the session cannot ask a question or wait on an approval', () => {
  const config = sessionConfig({ settingsPath: '/tmp/settings.json', dir: '/tmp', subagents: [], homeRoot: HOME });
  assert.deepEqual(config.disableBuiltinTools, ['ask_user', 'submit_plan']);
  assert.equal(config.planApprovalStartsGoal, false);
});

test('every helper call runs on the model the run itself runs on', () => {
  const model = 'commandcode/deepseek/deepseek-v4.1-flash';
  const config = sessionConfig({
    settingsPath: '/tmp/settings.json',
    dir: '/tmp',
    subagents: cardSubagents(HOME, { helperModel: model }),
    homeRoot: HOME,
  });
  const helper = (config.subagents ?? []).find(agent => agent.id === 'poteto-agent');
  assert.ok(helper, 'the session boots the poteto-agent definition its helpers run as');
  assert.equal(
    helper?.defaultModelId,
    model,
    'without this the built-in helpers fall back to the build mode default, which is another account and another bill',
  );
  assert.equal(
    config.initialState,
    undefined,
    'a session-wide subagentModelId outranks every definition, so Shipping\'s verifier would run on the builder model',
  );
});

test('the session settings say nothing about which model to use', () => {
  assert.equal(
    sessionSettings().models,
    undefined,
    'the model belongs on the session, one value in one place, not in a settings file next to it',
  );
});

test('a card runs outside the service that started it', () => {
  const { command, args } = detachedCommand({ unit: 'card-run-jul-419-1', payload: '/tmp/payload.json' });
  assert.equal(command, 'systemd-run');
  // A transient unit of its own, or a restart of mission control kills the card with it.
  assert.ok(args.includes('--user'));
  assert.ok(args.includes('--unit=card-run-jul-419-1'));
  assert.ok(args.includes('--collect'));
  assert.ok(args.includes('--slice=card.slice'));
  // The keys the session needs, because `systemd-run --user` passes none of the caller's on.
  assert.ok(args.includes(join(REPO_ROOT, 'scripts', 'julia-agents.ts')));
  assert.ok(args.includes(join(REPO_ROOT, 'machine', 'card-run.ts')));
  assert.deepEqual(args.slice(-2), ['--payload', '/tmp/payload.json']);
});

test('the launcher finds the user manager from the service it runs in', () => {
  const env = launcherEnv({ HOME: '/home/ubuntu', PATH: '/usr/bin', NODE_ENV: 'test' });
  assert.equal(
    env.XDG_RUNTIME_DIR,
    `/run/user/${process.getuid!()}`,
    'the mission control service is started with no runtime directory, and systemd-run cannot reach the user manager without one',
  );
});

test('a launched session outlives the process that launched it', () => {
  const dir = mkdtempSync(join(tmpdir(), 'card-launch-'));
  const pidFile = join(dir, 'child.pid');
  const parent = join(dir, 'parent.mjs');
  writeFileSync(parent, `
    import { existsSync } from 'node:fs';
    import { launchDetached } from ${JSON.stringify(join(REPO_ROOT, 'dashboard', 'lib', 'card-session.ts'))};
    const pidFile = ${JSON.stringify(pidFile)};
    launchDetached({
      command: process.execPath,
      args: ['-e', 'require("node:fs").writeFileSync(' + JSON.stringify(pidFile) + ', String(process.pid)); setTimeout(() => {}, 20000)'],
      cwd: process.cwd(),
    }).catch(() => {});
    const until = Date.now() + 10000;
    const tick = () => {
      if (existsSync(pidFile)) return process.exit(0);
      if (Date.now() > until) return process.exit(2);
      setTimeout(tick, 25);
    };
    tick();
  `);
  execFileSync(process.execPath, [parent], { cwd: dir, stdio: 'ignore', timeout: 20_000 });

  const pid = Number(readFileSync(pidFile, 'utf8'));
  assert.ok(pid > 0);
  let alive = true;
  try { process.kill(pid, 0); } catch { alive = false; }
  try { process.kill(pid, 'SIGKILL'); } catch {}
  assert.ok(alive, 'the session has to survive the process that started it, which is how mission control can restart');
});

test('Start launches the session for the card it was given, and refuses a second press', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'start-card-'));
  const card = { identifier: 'JUL-419', title: 'A card', description: 'What the card asks for.', url: 'https://linear.test/JUL-419', repo: 'card-machine', project: 'machine-setup' };
  const launches: { command: string; args: string[] }[] = [];
  await startCard(card, {
    model: 'commandcode/deepseek/deepseek-v4.1-flash',
    now: Date.now(),
    dir,
    launch: async ({ command, args }: { command: string; args: string[] }) => { launches.push({ command, args }); },
    confirm: async () => {},
  });

  assert.equal(launches.length, 1, 'Start has to launch the session that runs the card');
  assert.equal(launches[0].command, 'systemd-run');
  const payload = JSON.parse(readFileSync(launches[0].args[launches[0].args.indexOf('--payload') + 1], 'utf8'));
  assert.equal(payload.card.identifier, 'JUL-419');
  assert.equal(payload.model, 'commandcode/deepseek/deepseek-v4.1-flash');
  assert.equal(payload.sessionDir, dir);

  const record = (await readCardSession({ dir }))!;
  assert.equal(record.card, 'JUL-419');
  assert.equal(record.status, 'running');
  assert.equal(record.endedAt, null);

  await assert.rejects(
    () => startCard(card, { model: 'm', dir, launch: async () => {}, confirm: async () => {} }),
    (error: unknown) => (error as { status?: number }).status === 409,
    'a second press while a card is running has to be refused, or two sessions run one card',
  );
});

test('Start runs a card in the repo its project names, and pairs it with the machine\'s own commit', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'start-repo-'));
  const reposRoot = mkdtempSync(join(tmpdir(), 'repos-'));
  const launches: { command: string; args: string[]; cwd: string }[] = [];
  try {
    await startCard(
      { identifier: 'JUL-341', title: 'A recipes card', repo: 'julia-next', project: 'recipes' },
      {
        model: 'm', dir, now: 1000, reposRoot,
        launch: async launch => { launches.push(launch); },
        confirm: async () => {},
      },
    );

    const payload = JSON.parse(readFileSync(join(dir, 'run-payload.json'), 'utf8'));
    assert.equal(payload.repo, join(reposRoot, 'julia-next'), 'the card edits the repo its project names, not this machine\'s own checkout');
    assert.equal(
      payload.runnerCommit,
      execFileSync('git', ['-C', REPO_ROOT, 'rev-parse', 'HEAD'], { encoding: 'utf8' }).trim(),
      'the record pairs the card\'s repo with the commit of the checkout that ran it, never with a commit read from the card\'s repo',
    );
    assert.equal(launches[0].cwd, REPO_ROOT, 'the machine still launches card-machine\'s own code');
    const record = JSON.parse(readFileSync(join(dir, 'run.json'), 'utf8'));
    assert.equal(record.repo, join(reposRoot, 'julia-next'), 'the run record carries the repo every stage and the merge work from');
  } finally {
    rmSync(dir, { recursive: true, force: true });
    rmSync(reposRoot, { recursive: true, force: true });
  }
});

test('Start refuses a card nothing routes to a repo, before it launches anything', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'start-unrouted-'));
  let launched = false;
  const options = {
    model: 'm', dir,
    launch: async () => { launched = true; },
    confirm: async () => {},
  };
  const refusal = (said: string) => (error: unknown) => {
    const { status, message } = error as Error & { status?: number };
    return status === 422 && message.includes(said);
  };
  try {
    await assert.rejects(
      () => startCard({ identifier: 'JUL-341', title: 'A card' }, options),
      refusal('Card JUL-341 cannot run: it has no project'),
    );
    await assert.rejects(
      () => startCard({ identifier: 'JUL-341', title: 'A card', project: 'dashboard' }, options),
      refusal('its project dashboard carries no Repo label'),
    );
    await assert.rejects(
      () => startCard({ identifier: 'JUL-341', title: 'A card', repo: '../recipes', project: 'recipes' }, options),
      refusal('is not the name of a checkout folder'),
    );
    assert.equal(launched, false, 'a card with nowhere to run is never launched');
    assert.equal(existsSync(join(dir, 'run.json')), false, 'a refusal leaves the last run on the Run view rather than recording a run that never began');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('the Run view reads the to-do list through Mastra\'s thread-state store', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'run-view-tasks-'));
  const storage = buildLibSQLStore({ id: 'run-view-tasks-test', url: `file:${join(dir, 'state.db')}` });
  const tasks = [
    { id: 'bug-fix-1', content: 'Reproduce the bug', status: 'completed' },
    { id: 'bug-fix-2', content: 'Fix the cause', status: 'in_progress' },
  ];
  try {
    await storage.init();
    const store = (await storage.getStore('threadState'))!;
    await store.setState({ threadId: 'thread-1', type: 'task', value: tasks });
  } finally {
    await storage.close();
  }
  await writeRecord(dir, { card: 'JUL-419', title: 'A card', startedAt: Date.now(), endedAt: null, status: 'running', threadId: 'thread-1', heartbeatAt: Date.now() });

  const record = (await readCardSession({ dir }))!;

  assert.deepEqual(record.tasks, tasks, 'the list has to come back through the store the session writes it with, not a copy of its table');
});

test('Start refuses a launch target that is not there, and records why', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'start-missing-'));
  const emptyRepo = mkdtempSync(join(tmpdir(), 'empty-repo-'));
  const card = { identifier: 'JUL-426', title: 'A card', repo: 'card-machine', project: 'machine-setup' };
  let launched = false;
  await assert.rejects(
    () => startCard(card, {
      model: 'm', dir, machineRepo: emptyRepo, now: 1795979709665,
      launch: async () => { launched = true; },
      confirm: async () => {},
    }),
    (error: unknown) => (error as { status?: number }).status === 500,
    'Start has to refuse a command whose program is missing, rather than promise a run systemd will kill',
  );
  assert.equal(launched, false, 'a launch that cannot work is never queued');
  const record = (await readCardSession({ dir }))!;
  assert.equal(record.status, 'stopped');
  assert.equal(record.failure!.check, 'Start the card session');
  assert.ok(record.failure!.detail!.includes('julia-agents.ts'));
  assert.match(record.failure!.detail!, /card-run\.ts/);
});

test('Start records why a session died as it came up', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'start-died-'));
  const card = { identifier: 'JUL-426', title: 'A card', repo: 'card-machine', project: 'machine-setup' };
  await assert.rejects(
    () => startCard(card, {
      model: 'm', dir,
      launch: async () => {},
      confirm: async () => { throw new Error('The card session did not stay up. Error: Cannot find module'); },
    }),
    /Cannot find module/,
  );
  const record = (await readCardSession({ dir }))!;
  assert.equal(record.status, 'stopped');
  assert.equal(record.endedAt !== null, true, 'a launch that died has an end, not a frozen heartbeat');
  assert.equal(record.failure!.check, 'Start the card session');
  assert.match(record.failure!.detail!, /Cannot find module/);
});

test('a launch is confirmed only while its unit stays up', async () => {
  await assert.rejects(
    () => confirmLaunched('card-run-jul-426-1', {
      settleMs: 50, pollMs: 10,
      active: async () => false,
      cause: async () => 'Error: Cannot find module',
    }),
    /Cannot find module/,
  );
  await confirmLaunched('card-run-jul-426-1', {
    settleMs: 50, pollMs: 10,
    active: async () => true,
    cause: async () => null,
  });
});

test('a systemd that cannot answer does not fail a healthy Start', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'fake-systemctl-'));
  const fake = join(dir, 'systemctl');
  const saved = process.env.PATH;
  try {
    writeFileSync(fake, '#!/bin/sh\nexit 1\n', { mode: 0o755 });
    process.env.PATH = dir;
    assert.equal(await unitIsActive('card-run-jul-426-1'), true, 'an empty answer is not a dead session');

    writeFileSync(fake, '#!/bin/sh\necho inactive\nexit 3\n', { mode: 0o755 });
    assert.equal(await unitIsActive('card-run-jul-426-1'), false, 'systemd saying inactive is an answer');
  } finally {
    process.env.PATH = saved;
  }
});

test('a record its process left behind says why it died, read from its unit', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'stale-record-'));
  const startedAt = 1795979709665;
  await writeRecord(dir, {
    card: 'JUL-426', title: 'A card', startedAt, endedAt: null, status: 'running',
    playbook: 'autopilot-full', heartbeatAt: startedAt, lastActivityAt: startedAt,
  });
  let asked = '';
  const record = (await readCardSession({
    dir,
    cause: async unit => { asked = unit; return "Error: Cannot find module '/home/ubuntu/card-machine/machine/card-run.mjs'"; },
  }))!;

  assert.equal(asked, `card-run-jul-426-${startedAt}`, 'the unit is derived from the record, so a dead run can still be traced');
  assert.equal(record.status, 'unknown');
  assert.equal(record.failure!.check, 'Start the card session');
  assert.match(record.failure!.detail!, /Cannot find module/);
});

test('Start keeps the reason a card process wrote for itself', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'card-wrote-'));
  const startedAt = 1795979709665;
  await assert.rejects(
    () => startCard({ identifier: 'JUL-426', title: 'A card', repo: 'card-machine', project: 'machine-setup' }, {
      model: 'm', dir, now: startedAt,
      launch: async () => {
        await writeRecord(dir, {
          card: 'JUL-426', title: 'A card', startedAt, endedAt: startedAt + 1_500, status: 'stopped',
          failure: { check: 'Open a checkout of its own off main' },
        });
      },
      confirm: async () => { throw new Error('The card session did not stay up.'); },
    }),
    /did not stay up/,
  );
  const record = (await readCardSession({ dir }))!;
  assert.equal(record.failure!.check, 'Open a checkout of its own off main', 'the card process knows more than Start does, so its end stands');
});


test('Start launches a card with nothing but the launch stubbed, and leaves the event loop free while it does', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'start-room-free-'));
  const card = { identifier: 'JUL-440', title: 'A card', repo: 'card-machine', project: 'machine-setup' };
  const launches: string[] = [];
  let ticks = 0;
  let worstGap = 0;
  let last = Date.now();
  // Mission control is one Next.js process: anything Start awaits on the request path stops every
  // other request with it. A check on the event loop, scheduled before Start, has to keep running
  // while Start runs. `setImmediate` reaches the loop as often as the loop is free, and schedules
  // nothing of its own, so this observes the loop without adding a timer to the codebase.
  const toLoop = () => new Promise(done => setImmediate(done));
  let probing = true;
  const probe = (async () => {
    while (probing) {
      await toLoop();
      const now = Date.now();
      worstGap = Math.max(worstGap, now - last);
      last = now;
      ticks += 1;
    }
  })();
  try {
    await startCard(card, {
      model: 'm',
      dir,
      // The launch is the only thing Start waits on, and a real one takes a while to come up.
      launch: async ({ command }) => {
        launches.push(command);
        for (let i = 0; i < 40; i += 1) await toLoop();
      },
      confirm: async () => {},
    });
    probing = false;
    await probe;
    assert.equal(launches.length, 1, 'Start reaches the launch with nothing but the launch stubbed, so it waits on no server check');
    assert.ok(ticks >= 15, `the loop answered its check ${ticks} times while Start ran, so mission control answered other requests too`);
    assert.ok(worstGap < 1_000, `Start held the event loop for ${worstGap} ms, which is a request mission control could not answer`);
  } finally {
    probing = false;
    await probe;
    rmSync(dir, { recursive: true, force: true });
  }
});

test('Start refuses a card when shipping-verifier line is missing from models file, writes stopped record with no worktree, and launches no unit', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'start-missing-verifier-'));
  const modelsFile = join(dir, 'pstack-models.md');
  writeFileSync(modelsFile, ['build: prov/b', 'babysit: prov/bab', 'shipping: prov/s'].join('\n') + '\n');
  let launched = false;
  try {
    await assert.rejects(
      () => startCard(
        { identifier: 'JUL-434', title: 'Missing verifier line', repo: 'card-machine', project: 'machine-setup' },
        {
          dir,
          modelsFile,
          now: 1796166459999,
          launch: async () => { launched = true; },
          confirm: async () => {},
        },
      ),
      (error: unknown) => {
        const message = String((error as Error)?.message ?? error);
        return (error as { status?: number }).status === 400
          && message.includes('shipping-verifier')
          && message.includes(modelsFile);
      },
    );
    assert.equal(launched, false);
    const record = JSON.parse(readFileSync(join(dir, 'run.json'), 'utf8'));
    assert.equal(record.status, 'stopped');
    assert.equal(record.worktree, null);
    assert.equal(String(record.failure?.detail ?? '').includes('shipping-verifier'), true);
    assert.equal(String(record.failure?.detail ?? '').includes(modelsFile), true);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('two starts keep both run records under runs/<runId>.json with runnerCommit', async () => {
  const { listRunRecords, runRecordPath, writeRecord } = await import('./card-session.ts');
  const dir = mkdtempSync(join(tmpdir(), 'card-session-kept-runs-'));
  try {
    const first = await startCard(
      { identifier: 'JUL-101', title: 'First card', repo: 'card-machine', project: 'machine-setup' },
      {
        dir,
        model: 'prov/build',
        now: 1000,
        launch: async () => {},
        confirm: async () => {},
      },
    );
    await writeRecord(dir, {
      runId: first.runId,
      runnerCommit: first.runnerCommit,
      prUrl: 'https://github.com/toddwyder/card-machine/pull/101',
      testedHead: 'a'.repeat(40),
      card: 'JUL-101',
      title: 'First card',
      startedAt: 1000,
      endedAt: 1500,
      status: 'finished',
      playbook: '',
      go: null,
      worktree: null,
      failure: null,
      threadId: null,
      tokens: 0,
      lastActivityAt: 1500,
      heartbeatAt: 1500,
    });

    const second = await startCard(
      { identifier: 'JUL-102', title: 'Second card', repo: 'card-machine', project: 'machine-setup' },
      {
        dir,
        model: 'prov/build',
        now: 2000,
        launch: async () => {},
        confirm: async () => {},
      },
    );

    const firstSaved = JSON.parse(readFileSync(runRecordPath(dir, first.runId), 'utf8'));
    const secondSaved = JSON.parse(readFileSync(runRecordPath(dir, second.runId), 'utf8'));
    assert.equal(firstSaved.card, 'JUL-101');
    assert.equal(firstSaved.status, 'finished');
    assert.equal(firstSaved.prUrl, 'https://github.com/toddwyder/card-machine/pull/101');
    assert.equal(firstSaved.testedHead, 'a'.repeat(40));
    assert.equal(typeof firstSaved.runnerCommit, 'string');
    assert.equal(secondSaved.card, 'JUL-102');
    assert.equal(secondSaved.status, 'running');
    assert.equal(typeof secondSaved.runnerCommit, 'string');

    const all = await listRunRecords(dir);
    assert.deepEqual(all.map(r => r.card), ['JUL-101', 'JUL-102']);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
