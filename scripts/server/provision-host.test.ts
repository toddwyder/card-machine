// The wrapper is shell, and shell is where its guard can be wrong without TypeScript noticing.
//
// These tests write the shipped wrapper text to a file and run it under a real `sh`. A bracket
// expression that looks right in a template literal can still swallow every name at run time:
// `[!abc…9-*]` ends in a reversed range, which is how `list` shipped refusing every real card unit.
// Matching the text would not have caught that; running it does.
//
// Refusals are pure shell — the wrapper exits 64 before it ever reaches systemctl — so those cases
// touch nothing. The accepted `list` case runs the real `systemctl list-units`, which only reads.

import assert from 'node:assert/strict';
import test from 'node:test';
import { spawnSync } from 'node:child_process';
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  RESERVED_NAME_PREFIX,
  UNIT_CHARS,
  UNIT_FILE_DIRECTORIES,
  UNIT_NAME_CASE,
  UNIT_PATTERN_CASE,
  WRAPPER,
} from './provision-host.ts';

// Counting occurrences without a regex: the wrapper is shell and its guards are text.
const countOf = (text: string, needle: string): number => text.split(needle).length - 1;

// A printed name is `card-` and then only the characters a unit name is made of.
const isCardName = (line: string): boolean => {
  const name = line.endsWith('.service') ? line.slice(0, -'.service'.length) : line;
  if (!name.startsWith('card-') || name.length === 5) return false;
  return name.split('').every(character => UNIT_CHARS.includes(character) || character === '-');
};

const installed = (root: string) => {
  const file = join(root, 'card-machine-run');
  writeFileSync(file, WRAPPER, { mode: 0o755 });
  chmodSync(file, 0o755);
  return (args: string[]) => spawnSync('sh', [file, ...args], { encoding: 'utf8', env: process.env });
};

test('list accepts a run pattern and the names a real unit has', (t) => {
  const root = mkdtempSync(join(tmpdir(), 'card-wrapper-list-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const wrapper = installed(root);

  for (const pattern of ['card-run1-*', 'card-machine*', 'card-run1-owner-1', 'card-a*']) {
    const result = wrapper(['list', pattern]);
    assert.ok(!result.stderr.includes('not a card pattern'), `list refused ${pattern}`);
    for (const line of result.stdout.split('\n').filter(Boolean)) {
      const name = line.split(' ')[0] ?? '';
      assert.ok(isCardName(name), `list printed a name it should not: ${line}`);
    }
  }
});

test('list still refuses what is not a card pattern', (t) => {
  const root = mkdtempSync(join(tmpdir(), 'card-wrapper-list-bad-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const wrapper = installed(root);

  for (const pattern of ['machine*', 'card-X', 'card-a.b', 'card-a_b', 'card-a b', 'card-a;id', 'card-$(id)']) {
    const result = wrapper(['list', pattern]);
    assert.equal(result.status, 64, `list accepted ${pattern}`);
    assert.ok(result.stderr.includes('not a card pattern'), result.stderr);
  }

  // A bare prefix asks to list every card unit. It is a read, and it is the same set `card-*`
  // names, so it is allowed on purpose now that the dash is a literal again.
  const bare = wrapper(['list', 'card-']);
  assert.ok(!bare.stderr.includes('not a card pattern'), bare.stderr);
});

test('stop refuses a star, a second name and a name outside card-', (t) => {
  const root = mkdtempSync(join(tmpdir(), 'card-wrapper-stop-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const wrapper = installed(root);

  for (const args of [
    ['stop', 'card-run1-*'],
    ['stop', 'card-run1-owner-1', 'sshd.service'],
    ['stop', 'run1'],
    ['stop'],
  ]) {
    const result = wrapper(args);
    assert.equal(result.status, 64, `stop accepted ${args.join(' ')}`);
  }
});

// These pin the shape, so an edit that moves the dash back to the front fails here with a reason
// instead of failing on the box with "no such unit".
test('both guards keep the dash last so it stays a literal', () => {
  for (const expression of [UNIT_NAME_CASE, UNIT_PATTERN_CASE]) {
    assert.ok(expression.startsWith('*[!'), expression);
    assert.ok(expression.includes(UNIT_CHARS), expression);
    // Everything between the known characters and the closing bracket must be the dash alone.
    const tail = expression.slice(expression.indexOf('*[!') + 3).replace(UNIT_CHARS, '');
    assert.ok(tail === '-]*' || tail === '*-]*', `${expression} has something other than the dash after the characters`);
  }
});

test('the wrapper text itself carries the guards, not a stray bracket expression', () => {
  assert.ok(WRAPPER.includes(`    ${UNIT_NAME_CASE}) return 1 ;;`), 'valid_unit does not use the shared guard');
  assert.ok(WRAPPER.includes(`${UNIT_PATTERN_CASE}) refuse`), 'list does not use the shared guard');
  // A hand-edited literal next to the constants would be the one that runs. The wrapper has exactly
  // three bracket expressions: the two guards, and the digits-only check on --max-seconds.
  assert.equal(countOf(WRAPPER, '[!'), 3, 'the wrapper has a bracket expression outside the guards');
});

// The incident this guard comes from: the harness ran `stop card-machine-mastra`, the name passed the
// name check, and systemctl stopped the live proxy. Nothing about the name said "live service"; the
// unit file did. So the cases below are the two halves of that rule — a reserved name, and a name
// that resolves to an installed unit — and the case that must keep working: a transient run unit.
test('a reserved name is refused before anything is started or stopped', (t) => {
  const root = mkdtempSync(join(tmpdir(), 'card-wrapper-reserved-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const wrapper = installed(root);

  for (const args of [
    ['stop', 'card-machine-mastra'],
    ['stop', 'card-machine-mastra.service'],
    ['stop', 'card-machine-run-view'],
    ['start', 'owner', 'card-machine-mastra', '--', '/bin/true'],
    ['run', 'owner', 'card-machine-run-view', '--max-seconds', '5', '--', '/bin/true'],
  ]) {
    const result = wrapper(args);
    assert.equal(result.status, 64, `${args.join(' ')} was not refused`);
  }
  assert.ok(wrapper(['stop', `${RESERVED_NAME_PREFIX}mastra`]).stderr.includes('live service'));

  // list only reads, so the machine can still see what is running; nothing about it can stop a unit.
  const listed = wrapper(['list', 'card-machine-*']);
  assert.ok(!listed.stderr.includes('live service'), listed.stderr);
});

test('a name that resolves to an installed unit file is refused, whatever it is called', (t) => {
  const root = mkdtempSync(join(tmpdir(), 'card-wrapper-installed-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  // The directories are read from the wrapper text itself, pointed at a folder this test owns, so
  // the case exercises the lookup the wrapper really does instead of a copy of it.
  const units = join(root, 'units');
  mkdirSync(units);
  writeFileSync(join(units, 'card-run9-owner-1.service'), '[Unit]\n');
  const file = join(root, 'card-machine-run');
  writeFileSync(file, WRAPPER.replace(UNIT_FILE_DIRECTORIES.join(' '), units), { mode: 0o755 });
  chmodSync(file, 0o755);
  const wrapper = (args: string[]) => spawnSync('sh', [file, ...args], { encoding: 'utf8', env: process.env });

  const refused = wrapper(['stop', 'card-run9-owner-1']);
  assert.equal(refused.status, 64, 'an installed unit was not refused');
  assert.ok(refused.stderr.includes('live service'), refused.stderr);

  // A transient unit has no file anywhere, so it is still the wrapper's to start.
  const allowed = wrapper(['start', 'owner', 'card-run9-owner-2', '--', '/bin/true']);
  assert.ok(!allowed.stderr.includes('live service'), allowed.stderr);
});

test('the wrapper refuses a live unit even though its name is a valid card name', () => {
  assert.ok(WRAPPER.includes('live_unit() {'), 'the wrapper has no live-unit guard');
  for (const directory of UNIT_FILE_DIRECTORIES) assert.ok(WRAPPER.includes(directory), directory);
  // Every verb that names a unit has to ask the question: start and run start something as a
  // service name, stop is the one the incident used.
  assert.equal(countOf(WRAPPER, 'if live_unit "$unit"; then refuse'), 3);
});
