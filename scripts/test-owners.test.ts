import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import test, { type TestContext } from 'node:test';

const cli = join(import.meta.dirname, 'test-owners.ts');

type Fixture = ReturnType<typeof fixture>;
function fixture(t: TestContext) {
  const root = mkdtempSync(join(tmpdir(), 'test-owners-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const env = { ...process.env }; delete env.GIT_DIR; delete env.GIT_WORK_TREE; delete env.NODE_TEST_CONTEXT;
  execFileSync('git', ['init', '-q', root], { env });
  function write(path: string, content: string) {
    mkdirSync(dirname(join(root, path)), { recursive: true });
    writeFileSync(join(root, path), content);
  }
  function owner(path: string) {
    write(`${path}/package.json`, '{"type":"module"}');
    write(`${path}/pnpm-lock.yaml`, "lockfileVersion: '9.0'\n");
  }
  owner('.');
  const run = (...args: string[]) => spawnSync(process.execPath, [cli, ...args], { cwd: root, encoding: 'utf8', env });
  return { root, write, owner, run };
}

test('new tests inherit the nearest locked dependency owner and server execution from their folder', t => {
  const f = fixture(t);
  f.owner('ops/new-owner');
  f.write('ops/new-owner/test/unlisted.test.mjs', '');
  f.write('ops/new-owner/test/server/live.test.mjs', '');
  f.write('.agents/skills/verify-card-machine/own.test.mjs', '');
  let result = f.run('--plan');
  assert.equal(result.status, 0, result.stderr);
  assert.deepEqual(JSON.parse(result.stdout).owners, [
    { directory: '.', lockfile: 'pnpm-lock.yaml', runtime: 'node', tests: { local: ['.agents/skills/verify-card-machine/own.test.mjs'], server: [], browser: [] } },
    { directory: 'ops/new-owner', lockfile: 'ops/new-owner/pnpm-lock.yaml', runtime: 'node', tests: { local: ['ops/new-owner/test/unlisted.test.mjs'], server: ['ops/new-owner/test/server/live.test.mjs'], browser: [] } },
  ]);
  rmSync(join(f.root, '.agents/skills/verify-card-machine'), { recursive: true });
  result = f.run('--plan');
  assert.equal(result.status, 0, result.stderr);
  assert.deepEqual(JSON.parse(result.stdout).owners[0].tests.local, []);
});

test('a vendored pstack skill owns neither a dependency install nor a test run', t => {
  const f = fixture(t);
  f.write('.agents/skills/statechart/scripts/package.json', '{"type":"module"}');
  f.write('.agents/skills/statechart/scripts/test/chart.test.ts', '');
  const result = f.run('--plan');
  assert.equal(result.status, 0, result.stderr);
  assert.deepEqual(JSON.parse(result.stdout).owners.map((owner: { directory: string }) => owner.directory), ['.']);
});

test('new tests execute with their owner dependencies and isolated Git process state', t => {
  const f = fixture(t);
  f.owner('ops/feature');
  f.write('ops/feature/node_modules/owner-dependency/package.json', '{"type":"module","exports":"./index.mjs"}');
  f.write('ops/feature/node_modules/owner-dependency/index.mjs', 'export default 42;');
  f.write('.gitignore', 'node_modules/\n');
  f.write('ops/feature/test/brand-new.test.mjs', `import assert from 'node:assert/strict';
import test from 'node:test';
import value from 'owner-dependency';
import { writeFileSync } from 'node:fs';
test('newly introduced test executes', () => {
  assert.equal(value, 42);
  assert.equal(process.env.GIT_DIR, undefined);
  writeFileSync('new-test-ran', '42');
});`);
  const env: NodeJS.ProcessEnv = { ...process.env, GIT_DIR: join(f.root, '.git') }; delete env.NODE_TEST_CONTEXT;
  const result = spawnSync(process.execPath, [cli, '--run', 'local'], { cwd: f.root, encoding: 'utf8', env });
  assert.equal(result.status, 0, result.stderr + result.stdout);
  assert.equal(readFileSync(join(f.root, 'new-test-ran'), 'utf8'), '42');
});

test('server tests are absent from local execution and execute on the server route', t => {
  const f = fixture(t);
  f.write('test/server/new-live.test.mjs', `import test from 'node:test';
import { writeFileSync } from 'node:fs';
test('server-only behavior', () => writeFileSync('server-test-ran', 'server'));`);
  let result = f.run('--run', 'local');
  assert.equal(result.status, 0, result.stderr);
  assert.equal(existsSync(join(f.root, 'server-test-ran')), false);
  result = f.run('--run', 'server');
  assert.equal(result.status, 0, result.stderr);
  assert.equal(readFileSync(join(f.root, 'server-test-ran'), 'utf8'), 'server');
});

test('a nested browser suite uses its owner executable, configuration, and relative test paths', t => {
  const f = fixture(t);
  f.owner('packages/browser-owner');
  f.write('.gitignore', 'node_modules/\n');
  f.write('node_modules/.bin/playwright', '#!/usr/bin/env node\nprocess.exit(73);\n');
  f.write('packages/browser-owner/node_modules/.bin/playwright', `#!/usr/bin/env node
const fs = require('node:fs');
const config = fs.readFileSync('playwright.config.marker', 'utf8');
fs.writeFileSync('browser-result.json', JSON.stringify({ config, args: process.argv.slice(2) }));
`);
  chmodSync(join(f.root, 'node_modules/.bin/playwright'), 0o755);
  chmodSync(join(f.root, 'packages/browser-owner/node_modules/.bin/playwright'), 0o755);
  f.write('packages/browser-owner/playwright.config.marker', 'nested owner configuration');
  f.write('packages/browser-owner/test/new.spec.mjs', '');
  const result = f.run('--run', 'browser');
  assert.equal(result.status, 0, result.stderr + result.stdout);
  assert.deepEqual(JSON.parse(readFileSync(join(f.root, 'packages/browser-owner/browser-result.json'), 'utf8')), {
    config: 'nested owner configuration', args: ['test', `--reporter=line,${join(import.meta.dirname, 'test-owners-playwright.ts')}`, 'test/new.spec.mjs'],
  });
  assert.equal(existsSync(join(f.root, 'browser-result.json')), false);
  const install = f.run('--install-browsers');
  assert.equal(install.status, 0, install.stderr + install.stdout);
  assert.deepEqual(JSON.parse(readFileSync(join(f.root, 'packages/browser-owner/browser-result.json'), 'utf8')), {
    config: 'nested owner configuration', args: ['install', '--with-deps', 'chromium'],
  });
});

test('browser installation installs locked browser owners and leaves other owners untouched', t => {
  const f = fixture(t);
  f.owner('packages/new-browser');
  f.write('.gitignore', 'node_modules/\n');
  f.write('node_modules/untouched.marker', 'root dependencies');
  f.write('packages/new-browser/test/new.spec.mjs', '');
  const result = f.run('--install', 'browser');
  assert.equal(result.status, 0, result.stderr + result.stdout);
  assert.equal(readFileSync(join(f.root, 'node_modules/untouched.marker'), 'utf8'), 'root dependencies');
  // pnpm installs into the owner's own node_modules and records the modules state there,
  // so the lockfile decides which package resolves; nothing is hoisted over it.
  assert.equal(existsSync(join(f.root, 'packages/new-browser/node_modules/.pnpm-workspace-state-v1.json')), true);
});

test('a Node test owner declaring Playwright gets its browser runtime without a test-name entry', t => {
  const f = fixture(t);
  f.owner('packages/node-browser');
  f.write('.gitignore', 'node_modules/\n');
  f.write('packages/node-browser/package.json', JSON.stringify({ name: 'node-browser', type: 'module', devDependencies: { playwright: '1.63.0' } }));
  f.write('packages/node-browser/test/surface.test.mjs', '');
  f.write('packages/node-browser/node_modules/.bin/playwright', `#!/usr/bin/env node
require('node:fs').writeFileSync('runtime-installed.json',JSON.stringify(process.argv.slice(2)));
`);
  chmodSync(join(f.root, 'packages/node-browser/node_modules/.bin/playwright'), 0o755);
  const result = f.run('--install-browsers', 'local');
  assert.equal(result.status, 0, result.stderr + result.stdout);
  assert.deepEqual(JSON.parse(readFileSync(join(f.root, 'packages/node-browser/runtime-installed.json'), 'utf8')), ['install', '--with-deps', 'chromium']);
});

function failingInstaller(f: Fixture, failsUntilCall: number, { depsOnly = false }: { depsOnly?: boolean } = {}) {
  f.owner('packages/node-browser');
  f.write('.gitignore', 'node_modules/\n');
  f.write('packages/node-browser/package.json', JSON.stringify({ name: 'node-browser', type: 'module', devDependencies: { playwright: '1.63.0' } }));
  f.write('packages/node-browser/test/surface.test.mjs', '');
  f.write('packages/node-browser/node_modules/.bin/playwright', `#!/usr/bin/env node
const fs = require('node:fs');
const calls = fs.existsSync('calls.json') ? JSON.parse(fs.readFileSync('calls.json', 'utf8')) : [];
calls.push(process.argv.slice(2));
fs.writeFileSync('calls.json', JSON.stringify(calls));
const withDeps = process.argv.includes('--with-deps');
if (${depsOnly} ? withDeps : calls.length < ${failsUntilCall}) { console.error("Temporary failure resolving 'azure.archive.ubuntu.com'"); process.exit(100); }
`);
  chmodSync(join(f.root, 'packages/node-browser/node_modules/.bin/playwright'), 0o755);
  return () => JSON.parse(readFileSync(join(f.root, 'packages/node-browser/calls.json'), 'utf8'));
}

test('one failed system-package install is retried and the run goes on', t => {
  const f = fixture(t);
  const calls = failingInstaller(f, 2);
  const result = f.run('--install-browsers', 'local');
  assert.equal(result.status, 0, result.stderr + result.stdout);
  assert.deepEqual(calls(), [['install', '--with-deps', 'chromium'], ['install', '--with-deps', 'chromium']]);
  assert.match(result.stderr, /try 1 of 3/);
});

test('when the system packages never install, the run fails after every try', t => {
  const f = fixture(t);
  const calls = failingInstaller(f, 0, { depsOnly: true });
  const result = f.run('--install-browsers', 'local');
  assert.notEqual(result.status, 0);
  assert.deepEqual(calls(), [
    ['install', '--with-deps', 'chromium'], ['install', '--with-deps', 'chromium'], ['install', '--with-deps', 'chromium'],
  ]);
  assert.match(result.stderr, /try 3 of 3/);
  assert.match(result.stderr, /Chromium install failed all 3 tries/);
});

test('a browser install that fails on every try fails the run without a browser test', t => {
  const f = fixture(t);
  const calls = failingInstaller(f, 99);
  const result = f.run('--install-browsers', 'local');
  assert.notEqual(result.status, 0);
  assert.equal(calls().length, 3);
  assert.doesNotMatch(result.stdout, /playwright test/);
});

test('failing Node tests emit one readable annotation each, without suite duplicates or passing tests', t => {
  const f = fixture(t);
  f.write('test/failure.test.mjs', `import { test, describe } from 'node:test';
describe('containing suite', () => {
  test('first, failing % test', () => { throw new Error('first error line\\nsecond error line'); });
  test('second failing test', () => { throw new Error('another error'); });
  test('passing test', () => {});
});`);
  const result = f.run('--run', 'local');
  assert.equal(result.status, 1);
  assert.deepEqual(result.stdout.split('\n').filter(line => line.startsWith('::error ')), [
    '::error file=test/failure.test.mjs,title=first%2C failing %25 test::first, failing %25 test: first error line',
    '::error file=test/failure.test.mjs,title=second failing test::second failing test: another error',
  ]);
});

test('failing Bun tests include names and only the first error line, without native duplicate annotations', t => {
  const f = fixture(t);
  f.write('packages/bun-owner/package.json', '{"type":"module"}');
  f.write('packages/bun-owner/bun.lock', '');
  f.write('packages/bun-owner/failure.test.ts', `import { test, describe } from 'bun:test';
describe('containing suite', () => {
  test('passing test', () => {});
  test('failed <test> & "name"', () => { throw new Error('first error line\\nsecond error line'); });
  test('second failed test', () => { throw new Error('another error'); });
});`);
  const env: NodeJS.ProcessEnv = { ...process.env, GITHUB_ACTIONS: 'true' }; delete env.GIT_DIR; delete env.GIT_WORK_TREE; delete env.NODE_TEST_CONTEXT;
  const result = spawnSync(process.execPath, [cli, '--run', 'local'], { cwd: f.root, encoding: 'utf8', env });
  assert.equal(result.status, 1);
  assert.deepEqual((result.stdout + result.stderr).split('\n').filter(line => line.startsWith('::error ')), [
    '::error file=packages/bun-owner/failure.test.ts,title=failed <test> & "name"::failed <test> & "name": first error line',
    '::error file=packages/bun-owner/failure.test.ts,title=second failed test::second failed test: another error',
  ]);
});

test('browser failures emit a repository-relative test annotation from the real owner runner', t => {
  const f = fixture(t);
  f.owner('packages/browser-owner');
  f.write('.gitignore', 'node_modules/\n');
  f.write('packages/browser-owner/node_modules/.bin/playwright', `#!/usr/bin/env node
require(${JSON.stringify(join(import.meta.dirname, '../node_modules/playwright/cli.js'))});
`);
  chmodSync(join(f.root, 'packages/browser-owner/node_modules/.bin/playwright'), 0o755);
  f.write('packages/browser-owner/playwright.config.mjs', 'export default { testDir: "./test", retries: 0 };');
  f.write('packages/browser-owner/test/failure.spec.mjs', `import { test } from ${JSON.stringify(join(import.meta.dirname, '../node_modules/@playwright/test/index.mjs'))};
test('browser runner failure', () => { throw new Error('browser first error line\\nsecond error line'); });`);
  const result = f.run('--run', 'browser');
  assert.equal(result.status, 1);
  assert.deepEqual(result.stdout.split('\n').filter(line => line.startsWith('::error ')), [
    '::error file=packages/browser-owner/test/failure.spec.mjs,title=browser runner failure::browser runner failure: Error: browser first error line',
  ]);
});

test('a passing Node test name containing an XML delimiter cannot hide a later file failure', t => {
  const f = fixture(t);
  f.write('test/01-pass.test.mjs', `import { test } from 'node:test';
test('a passing path <name> with a > delimiter', () => {});`);
  f.write('test/02-fail.test.mjs', `import { test } from 'node:test';
test('later failing file', () => { throw new Error('expected value > actual value'); });`);
  const result = f.run('--run', 'local');
  assert.equal(result.status, 1);
  assert.deepEqual(result.stdout.split('\n').filter(line => line.startsWith('::error ')), [
    '::error file=test/02-fail.test.mjs,title=later failing file::later failing file: expected value > actual value',
  ]);
  assert.doesNotMatch(result.stderr, /paths\[1\]/);
});
