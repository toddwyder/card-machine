// The verify map is checked where it is read: a row must name files that exist and a guide that
// exists, and a row with no source path sends a reader nowhere.
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, describe, it } from 'node:test';
import { MISSING_PROOF_MESSAGE, MISSING_SOURCE_MESSAGE, NO_SOURCE_MESSAGE, mapProblems, readMap } from './verify-map.ts';

const scratch = mkdtempSync(join(tmpdir(), 'verify-map-'));
after(() => rmSync(scratch, { recursive: true, force: true }));

const MAP = 'features/README.md';

function mapUnder(name: string, text: string): string {
  const root = join(scratch, name);
  mkdirSync(join(root, 'features'), { recursive: true });
  writeFileSync(join(root, MAP), text);
  return root;
}

const table = (row: string): string =>
  ['# Feature map', '', '| Feature | Source paths | Proof guide |', '| --- | --- | --- |', row, ''].join('\n');

describe('the verify map', () => {
  it('reads the feature, its files and its guide from a row', () => {
    const rows = readMap(table('| Start | `dashboard/app/page.tsx`, `dashboard/lib/` | [Session](session.md) |'));
    assert.deepEqual(rows, [{ feature: 'Start', sources: ['dashboard/app/page.tsx', 'dashboard/lib/'], proof: 'session.md' }]);
  });

  it('skips the heading and the column names', () => {
    assert.deepEqual(readMap(['| Feature | Source paths | Proof guide |', '| --- | --- | --- |'].join('\n')), []);
  });

  it('passes when every file and guide it names exists', () => {
    const root = mapUnder('passing', table('| Start | `dashboard/page.tsx`, `dashboard/lib` | [Session](session.md) |'));
    mkdirSync(join(root, 'dashboard/lib'), { recursive: true });
    writeFileSync(join(root, 'dashboard/page.tsx'), '');
    writeFileSync(join(root, 'features/session.md'), '');
    assert.deepEqual(mapProblems(root, MAP, table('| Start | `dashboard/page.tsx`, `dashboard/lib` | [Session](session.md) |')), []);
  });

  it('refuses a row whose source path is gone', () => {
    const root = mapUnder('gone', table('| Start | `dashboard/moved-away.ts` | [Session](session.md) |'));
    writeFileSync(join(root, 'features/session.md'), '');
    assert.deepEqual(mapProblems(root, MAP, table('| Start | `dashboard/moved-away.ts` | [Session](session.md) |')), [
      { feature: 'Start', problem: MISSING_SOURCE_MESSAGE, path: 'dashboard/moved-away.ts' },
    ]);
  });

  it('refuses a row whose proof guide is gone', () => {
    const root = mapUnder('guide-gone', table('| Start | `dashboard/page.tsx` | [Session](session.md) |'));
    mkdirSync(join(root, 'dashboard'), { recursive: true });
    writeFileSync(join(root, 'dashboard/page.tsx'), '');
    assert.deepEqual(mapProblems(root, MAP, table('| Start | `dashboard/page.tsx` | [Session](session.md) |')), [
      { feature: 'Start', problem: MISSING_PROOF_MESSAGE, path: 'session.md' },
    ]);
  });

  it('refuses a row that names no source path at all', () => {
    const root = mapUnder('no-sources', table('| Start | none yet | [Session](session.md) |'));
    writeFileSync(join(root, 'features/session.md'), '');
    assert.deepEqual(mapProblems(root, MAP, table('| Start | none yet | [Session](session.md) |')), [
      { feature: 'Start', problem: NO_SOURCE_MESSAGE, path: '' },
    ]);
  });

  it('passes on this repository as committed', () => {
    const root = join(import.meta.dirname, '..');
    const text = readFileSync(join(root, '.agents/skills/verify-card-machine/features/README.md'), 'utf8');
    assert.ok(readMap(text).length > 0, 'the map has rows');
    assert.deepEqual(mapProblems(root, '.agents/skills/verify-card-machine/features/README.md', text), []);
  });
});
