import assert from 'node:assert/strict';
import test from 'node:test';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ensureServerRoom, ignoreCardsFrom, runDailyResourceCheck } from './disk-check.ts';
import { collectSnapshot } from './check-server-in-use.ts';
import { evaluateServerState } from './server-in-use.ts';
const CARD = 'JUL-999';

function plantSession(dir: string, { ended = false } = {}) {
  writeFileSync(join(dir, 'run.json'), JSON.stringify({
    card: CARD,
    title: 'planted card',
    startedAt: Date.now() - 60_000,
    endedAt: ended ? Date.now() : null,
    heartbeatAt: Date.now(),
    status: ended ? 'done' : 'running',
    tasks: [],
    tokens: 0,
  }));
}

function cleanSnapshot(overrides = {}) {
  return {
    sessionKnown: true,
    activeCards: [],
    userUnits: [],
    systemUnits: [],
    processes: [],
    checkouts: [],
    worktrees: [],
    scratchEntries: [],
    scratchCards: [],
    builderArtifacts: [],
    oldRunEntries: [],
    mastracodeEntries: [],
    homeExtras: [],
    ...overrides,
  };
}

test('does not alert when cleanup recovers leftovers and disk and memory are healthy', async () => {
  let step = 0;
  let cleaned = false;
  let alerted = false;
  const result = await runDailyResourceCheck({
    env: {},
    collect: () => {
      step += 1;
      if (step === 1) {
        return cleanSnapshot({
          processes: [{ pid: 999, rssKb: 4000000, cmd: 'orphan-proc', serviceUnit: 'card-run-jul-999-1.service' }],
        });
      }
      return cleanSnapshot();
    },
    sweepWorktrees: () => ({ removed: [], failed: [] }),
    reclaim: () => ({ freeBeforeBytes: 0, freeAfterBytes: 0, steps: [] }),
    clean: () => {
      cleaned = true;
    },
    statfs: () => ({ bavail: 20_000_000, bfree: 20_000_000, blocks: 40_000_000, bsize: 1000 }),
    readMemoryMb: () => (cleaned ? 4096 : 512),
    sendAlert: async () => {
      alerted = true;
      return { comment: 'https://linear.app/julia-next/issue/JUL-276#c1' };
    },
  });

  assert.equal(cleaned, true);
  assert.equal(alerted, false);
  assert.equal(result.alert, false);
});

test('alerts on JUL-276 when disk or memory stays short after cleanup', async () => {
  let sentBody = '';
  const result = await runDailyResourceCheck({
    env: {},
    collect: () => cleanSnapshot(),
    sweepWorktrees: () => ({ removed: [], failed: [] }),
    reclaim: () => ({ freeBeforeBytes: 0, freeAfterBytes: 0, steps: [] }),
    clean: () => {},
    statfs: () => ({ bavail: 2_000_000, bfree: 2_000_000, blocks: 40_000_000, bsize: 1000 }),
    readMemoryMb: () => 400,
    readLargestFolders: () => [{ path: '/var/log', bytes: 5_000_000_000 }],
    sendAlert: async body => {
      sentBody = body;
      return { comment: 'https://linear.app/julia-next/issue/JUL-276#c2' };
    },
  });

  assert.equal(result.alert, true);
  assert.equal(result.comment, 'https://linear.app/julia-next/issue/JUL-276#c2');
  assert.match(sentBody, /Disk:.*2\.0 GB available/);
  assert.match(sentBody, /Memory: 400 MB available/);
  assert.match(sentBody, /\/var\/log: 5\.0 GB/);
});

test('an unreadable session record removes nothing and reports it', async () => {
  let step = 0;
  let cleaned = false;
  let alerted = '';
  const result = await runDailyResourceCheck({
    env: {},
    collect: () => {
      step += 1;
      return cleanSnapshot({
        sessionKnown: false,
        sessionError: 'the record names no card',
        processes: [{ pid: 999, rssKb: 4000000, cmd: 'orphan-proc', serviceUnit: null }],
      });
    },
    sweepWorktrees: () => ({ removed: [], failed: [] }),
    reclaim: () => ({ freeBeforeBytes: 0, freeAfterBytes: 0, steps: [] }),
    clean: () => {
      cleaned = true;
    },
    statfs: () => ({ bavail: 20_000_000, bfree: 20_000_000, blocks: 40_000_000, bsize: 1000 }),
    readMemoryMb: () => 4096,
    readLargestFolders: () => [],
    sendAlert: async body => {
      alerted = body;
      return { comment: 'unused' };
    },
  });

  assert.equal(cleaned, false, 'a record that cannot be read is not a licence to delete');
  assert.equal(step, 1, 'nothing is re-read to excuse a cleanup');
  assert.equal(result.alert, true);
  assert.match(alerted, /Session record unreadable/);
});

test('a card that starts between the cleanup and the reclaim keeps the caches', async () => {
  let step = 0;
  let reclaimed = false;
  let cleaned = false;
  await runDailyResourceCheck({
    env: {},
    collect: () => {
      step += 1;
      if (step === 1) {
        return cleanSnapshot({
          processes: [{ pid: 999, rssKb: 4000000, cmd: 'orphan-proc', serviceUnit: 'card-run-jul-999-1.service' }],
        });
      }
      return cleanSnapshot({ activeCards: ['JUL-417'] });
    },
    sweepWorktrees: () => ({ removed: [], failed: [] }),
    reclaim: () => {
      reclaimed = true;
      return { freeBeforeBytes: 0, freeAfterBytes: 0, steps: [] };
    },
    clean: () => {
      cleaned = true;
    },
    statfs: () => ({ bavail: 2_000_000, bfree: 2_000_000, blocks: 40_000_000, bsize: 1000 }),
    readMemoryMb: () => 4096,
    readLargestFolders: () => [],
    sendAlert: async () => ({ comment: 'unused' }),
  });

  assert.equal(reclaimed, false, 'the answer taken just before reclaim is the one that counts');
  assert.equal(cleaned, false, 'the second look at the session record stops the cleanup as well');
});

test('waits for a quiet server before reclaiming while a card runs', async () => {
  let reclaimed = false;
  const result = await runDailyResourceCheck({
    env: {},
    collect: () => cleanSnapshot({ activeCards: ['JUL-417'] }),
    sweepWorktrees: () => ({ removed: [], failed: [] }),
    reclaim: () => {
      reclaimed = true;
      return { freeBeforeBytes: 0, freeAfterBytes: 0, steps: [] };
    },
    clean: () => {},
    statfs: () => ({ bavail: 2_000_000, bfree: 2_000_000, blocks: 40_000_000, bsize: 1000 }),
    readMemoryMb: () => 4096,
    readLargestFolders: () => [],
    sendAlert: async () => ({ comment: 'unused' }),
  });

  assert.equal(reclaimed, false, 'a running card keeps its build caches and images');
  assert.match(result.problems?.join('\n') ?? '', /Disk reclaim waited: a card is running/);
});

test('stops reclaiming when the second look cannot read the session record', async () => {
  let step = 0;
  let reclaimed = false;
  let cleaned = false;
  await runDailyResourceCheck({
    env: {},
    collect: () => {
      step += 1;
      if (step === 1) {
        return cleanSnapshot({
          processes: [{ pid: 999, rssKb: 4000000, cmd: 'orphan-proc', serviceUnit: 'card-run-jul-999-1.service' }],
        });
      }
      return cleanSnapshot({ sessionKnown: false, sessionError: 'the record names no card' });
    },
    sweepWorktrees: () => ({ removed: [], failed: [] }),
    reclaim: () => {
      reclaimed = true;
      return { freeBeforeBytes: 0, freeAfterBytes: 0, steps: [] };
    },
    clean: () => {
      cleaned = true;
    },
    statfs: () => ({ bavail: 2_000_000, bfree: 2_000_000, blocks: 40_000_000, bsize: 1000 }),
    readMemoryMb: () => 4096,
    readLargestFolders: () => [],
    sendAlert: async () => ({ comment: 'unused' }),
  });

  assert.equal(reclaimed, false, 'an unreadable record means no reclaim at all');
  assert.equal(cleaned, false, 'a record that stops being readable says nothing is safe to delete');
});

test('a card that starts while the cleanup runs keeps the caches even when nothing needed cleaning', async () => {
  let step = 0;
  let reclaimed = false;
  const result = await runDailyResourceCheck({
    env: {},
    collect: () => {
      step += 1;
      return step === 1 ? cleanSnapshot() : cleanSnapshot({ activeCards: ['JUL-417'] });
    },
    sweepWorktrees: () => ({ removed: [], failed: [] }),
    reclaim: () => {
      reclaimed = true;
      return { freeBeforeBytes: 0, freeAfterBytes: 0, steps: [] };
    },
    clean: () => {},
    statfs: () => ({ bavail: 2_000_000, bfree: 2_000_000, blocks: 40_000_000, bsize: 1000 }),
    readMemoryMb: () => 4096,
    readLargestFolders: () => [],
    sendAlert: async () => ({ comment: 'unused' }),
  });

  assert.equal(reclaimed, false, 'reclaim reads a snapshot taken after the cleanup, not before it');
  assert.match(result.problems?.join('\n') ?? '', /Disk reclaim waited: a card is running/);
});

test('a machine the check cannot read is reported instead of ending the run without an alert', async () => {
  let alerted = '';
  let cleaned = false;
  const result = await runDailyResourceCheck({
    env: {},
    collect: () => {
      throw new Error('ssh: connect to host ovh port 22: Connection timed out');
    },
    sweepWorktrees: () => ({ removed: [], failed: [] }),
    reclaim: () => {
      throw new Error('reclaim must not run without a reading');
    },
    clean: () => {
      cleaned = true;
    },
    statfs: () => ({ bavail: 2_000_000, bfree: 2_000_000, blocks: 40_000_000, bsize: 1000 }),
    readMemoryMb: () => 4096,
    readLargestFolders: () => [],
    sendAlert: async body => {
      alerted = body;
      return { comment: 'unused' };
    },
  });

  assert.equal(cleaned, false);
  assert.equal(result.alert, true);
  assert.match(alerted, /could not read the machine/);
  assert.match(alerted, /Session record unreadable/);
});

test('a running Start card keeps its folders, and the card ending clears them', () => {
  const root = mkdtempSync(join(tmpdir(), 'card-plant-'));
  const sessionDir = join(root, CARD);
  const folder = { name: 'build', path: join(root, 'build'), diskMb: 12 };
  mkdirSync(join(sessionDir, '..'), { recursive: true });
  mkdirSync(sessionDir, { recursive: true });
  try {
    plantSession(sessionDir);
    const running = collectSnapshot({ local: true, sessionDir });
    assert.equal(running.sessionKnown, true);
    assert.deepEqual(running.activeCards, [CARD], 'the beating record names the card that is running');

    const kept = evaluateServerState({ ...running, scratchEntries: [folder] });
    assert.equal(kept.leftovers.some(item => item.name === folder.path), false, 'nothing is a leftover under a running card');
    assert.match(String(kept.kept.find(item => item.name === folder.path)?.usedBy), /A card is running \(JUL-999\)/);

    plantSession(sessionDir, { ended: true });
    const ended = collectSnapshot({ local: true, sessionDir });
    assert.deepEqual(ended.activeCards, [], 'a record with an end time names no running card');

    const cleared = evaluateServerState({ ...ended, scratchEntries: [{ ...folder, lastChangedMs: 0, processUses: false }] });
    assert.equal(cleared.leftovers.find(item => item.name === folder.path)?.kind, 'scratch', 'the same folder is a leftover once the card has ended');
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('the run making room for itself is left out of the cards the check sees', async () => {
  let reclaimed = false;
  const collects: number[] = [];
  const result = await runDailyResourceCheck({
    env: {},
    ignoreCards: ['JUL-440'],
    collect: () => {
      collects.push(1);
      return cleanSnapshot({ activeCards: ['JUL-440'] });
    },
    sweepWorktrees: () => ({ removed: [], failed: [] }),
    reclaim: () => {
      reclaimed = true;
      return { freeBeforeBytes: 0, freeAfterBytes: 2_000_000_000, steps: [] };
    },
    clean: () => {},
    statfs: () => ({ bavail: 2_000_000, bfree: 2_000_000, blocks: 40_000_000, bsize: 1000 }),
    readMemoryMb: () => 4096,
    readLargestFolders: () => [],
    sendAlert: async () => ({ comment: 'unused' }),
  });

  assert.equal(reclaimed, true, 'a card that is making room for itself does not hold the reclaim it needs');
  assert.equal(collects.length, 2, 'the check read the server the same way both times');
  const problems = result.problems ?? [];
  assert.equal(problems.some(problem => problem.includes('Disk reclaim waited')), false, problems.join('\n'));
});

test('reclaim still waits for a card that is not the one making room', async () => {
  let reclaimed = false;
  const result = await ensureServerRoom({
    env: {},
    ignoreCards: ['JUL-440'],
    collect: () => cleanSnapshot({ activeCards: ['JUL-440', 'JUL-417'] }),
    sweepWorktrees: () => ({ removed: [], failed: [] }),
    reclaim: () => {
      reclaimed = true;
      return { freeBeforeBytes: 0, freeAfterBytes: 0, steps: [] };
    },
    clean: () => {},
    statfs: () => ({ bavail: 2_000_000, bfree: 2_000_000, blocks: 40_000_000, bsize: 1000 }),
    readMemoryMb: () => 4096,
    readLargestFolders: () => [],
  });

  assert.equal(reclaimed, false, 'another card is still using its build caches and images');
  assert.ok(result.problems.some(problem => problem.includes('a card is running (JUL-417)')), result.problems.join('\n'));
});

test('a caller that passes --ignore-card gets that card left out of the sweep', async () => {
  const argv = ['--room', '--ignore-card', 'JUL-440', '--ignore-card', 'JUL-417'];
  assert.deepEqual(ignoreCardsFrom(argv), ['JUL-440', 'JUL-417'], 'each --ignore-card names one card to leave out');
  assert.deepEqual(ignoreCardsFrom(['--room']), [], 'a caller that passes none gets the whole server');

  let reclaimed = false;
  const result = await ensureServerRoom({
    env: {},
    ignoreCards: ignoreCardsFrom(argv),
    collect: () => cleanSnapshot({ activeCards: ['JUL-440', 'JUL-417'] }),
    sweepWorktrees: () => ({ removed: [], failed: [] }),
    reclaim: () => {
      reclaimed = true;
      return { freeBeforeBytes: 0, freeAfterBytes: 2_000_000_000, steps: [] };
    },
    clean: () => {},
    statfs: () => ({ bavail: 20_000_000, bfree: 20_000_000, blocks: 40_000_000, bsize: 1000 }),
    readMemoryMb: () => 4096,
  });

  assert.equal(reclaimed, true, 'the cards the caller named do not hold the reclaim it asked for');
  assert.equal(result.ok, true);
  assert.equal(result.problems.some(problem => problem.includes('a card is running')), false, result.problems.join('\n'));
});
