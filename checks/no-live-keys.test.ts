import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import {
  type ImageEntry,
  NO_LIVE_KEYS_MESSAGE,
  checkNoLiveKeys,
  describe,
  isFixturePath,
  liveFindings,
  fingerprint,
  keysInFile,
  keysInText,
  looksRandom,
  scanHistory,
  scanImageEntries,
  surfaceOf,
} from './no-live-keys.ts';

// A key body is built rather than written out, so this file never carries a string that looks
// like a live key to the check it tests. Two digits and two capitals keep it out of the
// symbol-table false positives the check filters.
const BODY = 'A1b2C3d4E5f6G7h8I9j0K1l2M3n4O5p6Q7r8S9t0U1v2W3x4';

function fixture(t: { after: (fn: () => void) => void }): string {
  const root = mkdtempSync(join(tmpdir(), 'no-live-keys-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  return root;
}

test('a random body is told apart from a symbol name', () => {
  assert.equal(looksRandom('A1b2C3d4E5f6'), true);
  assert.equal(looksRandom('data_unlock_service'), false);
  assert.equal(looksRandom('unionOne'), false);
});

test('a key in a line of prose is named by service, and the key itself is not', () => {
  const hits = keysInText(`export KEY=${'user_' + BODY}`);
  assert.equal(hits.length, 1);
  assert.equal(hits[0]?.service, 'Command Code');
  assert.equal(hits[0]?.value, `user_${BODY}`);
});

test('a prefix with no body is a sentence about keys, not a key', () => {
  assert.deepEqual(keysInText('the Command Code key starts with user_ and lives in 1Password'), []);
  assert.deepEqual(keysInText('a 1Password token looks like ops_<body>'), []);
});

test('a key in a file is found however deep the file sits, and a binary is skipped', t => {
  const root = fixture(t);
  const deep = join(root, '.codex/sessions/2026/12/rollout-01.jsonl');
  mkdirSync(join(root, '.codex/sessions/2026/12'), { recursive: true });
  writeFileSync(deep, `${'x'.repeat(2000)}\n{"key":"${'ops_' + BODY}","other":1}\n`);
  const binary = join(root, 'codex');
  writeFileSync(binary, Buffer.from(`\0${'user_' + BODY}\0`));

  const findings = checkNoLiveKeys({ roots: [root] });
  assert.equal(findings.length, 1);
  assert.equal(findings[0]?.service, '1Password');
  assert.equal(findings[0]?.path, deep);
  assert.equal(findings[0]?.surface, 'transcript');
  assert.equal(findings[0]?.fingerprint, fingerprint(`ops_${BODY}`));
});

test('a key straddling the read chunk is still one key', t => {
  const root = fixture(t);
  const path = join(root, 'big.log');
  // The prefix ends the first chunk and the body starts the next one, which is the case the
  // overlap exists for.
  const padding = 'y'.repeat(8_000_000 - 2);
  writeFileSync(path, `${padding}AIza${BODY}`);
  const hits = keysInFile(path);
  assert.equal(hits.length, 1);
  assert.equal(hits[0]?.service, 'Google');
});

test('an image is judged by its instructions, not by its bytes', () => {
  const entries: ImageEntry[] = [
    { image: 'recorder:latest', instructions: [`ENV PROBE=${'sk-ant-' + BODY}`] },
    { image: 'clean:latest', instructions: ['RUN npm test'] },
  ];
  const findings = scanImageEntries(entries);
  assert.equal(findings.length, 1);
  assert.equal(findings[0]?.surface, 'image');
  assert.equal(findings[0]?.path, 'recorder:latest');
  assert.equal(findings[0]?.service, 'Anthropic');
});

test('a key deleted from the working tree is still in history', () => {
  const findings = scanHistory(`-AXIOS_TOKEN=${'lin_api_' + BODY}\n+AXIOS_TOKEN=`); 
  assert.equal(findings.length, 1);
  assert.equal(findings[0]?.surface, 'history');
  assert.equal(findings[0]?.service, 'Linear');
});

test('the same key twice in one file is named once, and the report never prints it', t => {
  const root = fixture(t);
  writeFileSync(join(root, 'keys.json'), `{"a":"${'ghp_' + BODY}","b":"${'ghp_' + BODY}"}`);
  const findings = checkNoLiveKeys({ roots: [root] });
  assert.equal(findings.length, 1);
  const lines = describe(findings);
  assert.equal(lines.length, 1);
  assert.ok((lines[0] ?? '').includes(NO_LIVE_KEYS_MESSAGE));
  assert.ok((lines[0] ?? '').includes(fingerprint(`ghp_${BODY}`)));
  assert.equal((lines[0] ?? '').includes(BODY), false);
});

test('a stored transcript is named as one whatever directory keeps it', () => {
  assert.equal(surfaceOf('/home/ubuntu/.codex/sessions/2026/12/rollout-01.jsonl'), 'transcript');
  assert.equal(surfaceOf('/home/ubuntu/.local/share/mastracode/mastra.db'), 'transcript');
  assert.equal(surfaceOf('/home/ubuntu/.config/julia-agents/keys.json'), 'disk');
});

test('a machine with no roots and no Docker reports nothing rather than failing', () => {
  assert.deepEqual(checkNoLiveKeys({ roots: ['/nonexistent-root-for-this-test'] }), []);
});

test('a key a test invented is reported and does not fail the box', () => {
  assert.equal(isFixturePath('/repo/scripts/server/secret-zero.test.ts'), true);
  assert.equal(isFixturePath('/repo/dashboard/tests/seal.spec.ts'), true);
  assert.equal(isFixturePath('/repo/machine/fixtures/keys.json'), true);
  assert.equal(isFixturePath('/home/ubuntu/.config/julia-agents/keys.json'), false);

  const root = fixture({ after: () => {} });
  mkdirSync(join(root, 'src'));
  writeFileSync(join(root, 'src', 'thing.test.ts'), `const KEY = '${'ops_' + BODY}';\n`);

  const findings = checkNoLiveKeys({ roots: [root] });

  assert.equal(findings.length, 1);
  assert.equal(findings[0]?.fixture, true);
  assert.ok(describe(findings)[0]?.includes('a test, so probably its own made-up value'));
  assert.equal(liveFindings(findings).length, 0);
});
