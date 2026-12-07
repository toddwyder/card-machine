// The repair step is the only root write a box can make with nobody at a console, so it is tested
// for the three ways it could hurt: writing a tool that cannot run, writing half a tool, and failing
// the unit it runs in front of.

import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

import { HANDSHAKE, HANDSHAKE_ANSWER, installTool, invokedAs } from './install-tool.ts';

const LOADER_TEXT = `export {};\nconsole.log('${HANDSHAKE_ANSWER}');\n`;

const box = (t: { after: (fn: () => void) => void }, toolText?: string) => {
  const root = mkdtempSync(join(tmpdir(), 'install-tool-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const loader = join(root, 'release', 'scripts', 'server', 'loader.ts');
  mkdirSync(join(root, 'release', 'scripts', 'server'), { recursive: true });
  writeFileSync(loader, LOADER_TEXT);
  const tool = join(root, 'tool', 'host.ts');
  mkdirSync(join(root, 'tool'), { recursive: true });
  if (toolText !== undefined) writeFileSync(tool, toolText);
  const answering = (): { status: number; stdout: string } => ({ status: 0, stdout: `${HANDSHAKE_ANSWER}\n` });
  return { root, loader, tool, answering };
};

test('a tool that is already the release loader is left alone', t => {
  const fixture = box(t, LOADER_TEXT);
  let asked = 0;
  const result = installTool(fixture.loader, fixture.tool, process.execPath, () => {
    asked += 1;
    return { status: 0, stdout: HANDSHAKE_ANSWER };
  });
  assert.deepEqual(result, { changed: false });
  assert.equal(asked, 0, 'an installed tool that matches is not even asked to start');
});

test('a missing or stale tool is replaced by the release loader', t => {
  for (const stale of [undefined, 'export {};\nconsole.log("from a release this box no longer has");\n']) {
    const fixture = box(t, stale);
    const asked: string[][] = [];
    const result = installTool(fixture.loader, fixture.tool, process.execPath, (_node, args) => {
      asked.push(args as string[]);
      return { status: 0, stdout: HANDSHAKE_ANSWER };
    });
    assert.equal(result.changed, true);
    assert.equal(readFileSync(fixture.tool, 'utf8'), LOADER_TEXT);
    assert.equal(asked.length, 1);
    assert.equal(asked[0]![1], HANDSHAKE);
    // The copy that was asked is the one that moved into place, and it is asked under a name node
    // will read: type stripping is decided by the extension.
    assert.equal(asked[0]![0]!.startsWith(`${fixture.tool}.`), true);
    assert.equal(asked[0]![0]!.endsWith('.ts'), true);
    assert.equal(existsSync(`${fixture.tool}.next.ts`), false, 'no temporary file is left behind');
  }
});

test('a loader that will not answer leaves the tool that works in place', t => {
  const working = 'export {};\nconsole.log("the tool that runs today");\n';
  const fixture = box(t, working);
  assert.throws(
    () => installTool(fixture.loader, fixture.tool, process.execPath, () => ({ status: 0, stdout: 'FragmentPath=x' })),
    (error: Error) => error.message.includes('answered'),
  );
  assert.equal(readFileSync(fixture.tool, 'utf8'), working, 'the installed tool is untouched');
  assert.equal(existsSync(`${fixture.tool}.next.ts`), false, 'the copy that failed is removed');
});

test('a release with no loader is an error the caller swallows, not a tool written', t => {
  const fixture = box(t, 'export {};\n');
  rmSync(fixture.loader);
  assert.throws(() => installTool(fixture.loader, fixture.tool, process.execPath, () => ({ status: 0, stdout: HANDSHAKE_ANSWER })));
  assert.equal(readFileSync(fixture.tool, 'utf8'), 'export {};\n');
});

// The unit names the file through /srv/card-machine/current, which is a symlink, and node reports the
// module's own path with symlinks resolved. The first version compared them directly, so on the real
// box the step did nothing and exited 0 — a repair that looks like success and repairs nothing.
test('the entry check sees through the symlink the unit names', t => {
  const root = mkdtempSync(join(tmpdir(), 'install-tool-entry-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const throughCurrent = join(root, 'install-tool.ts');
  symlinkSync(join(import.meta.dirname, 'install-tool.ts'), throughCurrent);
  assert.equal(
    invokedAs(['/usr/local/bin/node', throughCurrent]),
    realpathSync(join(import.meta.dirname, 'install-tool.ts')),
    'a path through a symlink resolves to the module node actually loaded',
  );
});
