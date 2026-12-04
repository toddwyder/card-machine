import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import {
  DUPLICATE_SKILL_MESSAGE,
  checkHostSkills,
  skillName,
  skillsIn,
} from './host-skills.ts';

function fixture(t: { after: (fn: () => void) => void }): string {
  const root = mkdtempSync(join(tmpdir(), 'host-skills-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  return root;
}

function skill(root: string, folder: string, name: string): void {
  mkdirSync(join(root, folder), { recursive: true });
  writeFileSync(join(root, folder, 'SKILL.md'), `---\nname: ${name}\ndescription: does a thing\n---\n\n# ${name}\n`);
}

test('reads the name from the frontmatter and nothing else', () => {
  assert.equal(skillName('---\nname: poteto-mode\ndescription: x\n---\n'), 'poteto-mode');
  assert.equal(skillName("---\nname: 'quoted-name'\n---\n"), 'quoted-name');
});

test('a file with no frontmatter or no name is not a skill name', () => {
  assert.equal(skillName('# A skill without frontmatter\n'), null);
  assert.equal(skillName('---\ndescription: no name here\n---\n'), null);
});

test('one skill name in two folders is reported with both paths', t => {
  const root = fixture(t);
  skill(root, 'one/poteto-mode', 'poteto-mode');
  skill(root, 'two/poteto-mode', 'poteto-mode');
  const findings = checkHostSkills([join(root, 'one'), join(root, 'two')]);
  assert.equal(findings.length, 1);
  assert.ok(findings[0]!.message.includes(DUPLICATE_SKILL_MESSAGE));
  assert.ok(findings[0]!.message.includes(join(root, 'one/poteto-mode')));
  assert.equal(findings[0]!.path, join(root, 'two/poteto-mode'));
});

test('distinct names across folders are fine', t => {
  const root = fixture(t);
  skill(root, 'one/poteto-mode', 'poteto-mode');
  skill(root, 'two/other', 'other');
  assert.deepEqual(checkHostSkills([join(root, 'one'), join(root, 'two')]), []);
});

test('a missing skill root is skipped rather than failing', t => {
  const root = fixture(t);
  assert.deepEqual(checkHostSkills([join(root, 'nowhere')]), []);
});

test('a folder without SKILL.md is not a skill', t => {
  const root = fixture(t);
  mkdirSync(join(root, 'notes'));
  writeFileSync(join(root, 'notes', 'README.md'), 'not a skill\n');
  assert.deepEqual(skillsIn([root]), []);
});

test('the box itself has no duplicate skill names', () => {
  assert.deepEqual(checkHostSkills(), []);
});
