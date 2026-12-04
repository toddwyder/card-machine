// The box loads skills from several folders. Two folders holding the same skill name drift
// apart, and the machine reads whichever it finds first, so the brief a card follows depends
// on folder order (Todd's decision, 4 Dec: remove the duplicate and keep it gone). This
// check reads the frontmatter name of every skill folder on the box and names a name that
// appears twice.
//
// It runs in the server Doctor rather than CI: the boxes' skill folders live outside the
// checkout, and CI must not depend on what an operator installed.
import { existsSync, readFileSync, readdirSync, statSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

export const DUPLICATE_SKILL_MESSAGE =
  'one skill name may appear once on this box: two copies drift apart, and the machine reads whichever it finds first';

// Every folder this box has loaded skills from. A folder that does not exist is skipped.
export const SKILL_ROOTS = [
  '/home/ubuntu/home/.agents/skills',
  '/home/ubuntu/.agents/skills',
  '/home/ubuntu/.claude/skills',
  '/home/ubuntu/.mastracode/skills',
  '/home/ubuntu/.local/share/mastracode/skills',
];

export interface Finding {
  path: string;
  message: string;
}

export interface SkillName {
  name: string;
  path: string;
}

// The `name:` line of a skill's frontmatter, read line by line. Anything it cannot read as
// frontmatter is not a skill and is left out rather than guessed at.
export function skillName(text: string): string | null {
  const lines = text.split('\n');
  let index = 0;
  while (index < lines.length && lines[index]!.trim() === '') index += 1;
  if (lines[index]?.trim() !== '---') return null;
  index += 1;
  while (index < lines.length && lines[index]!.trim() !== '---') {
    const line = lines[index]!;
    if (line.startsWith('name:')) {
      const value = line.slice('name:'.length).trim();
      if (!value || value.startsWith('>') || value.startsWith('|')) return null;
      return value.replaceAll('"', '').replaceAll("'", '');
    }
    index += 1;
  }
  return null;
}

function isDirectory(path: string): boolean {
  try {
    return statSync(path).isDirectory();
  } catch {
    return false;
  }
}

// Every skill folder under every root, in root order.
export function skillsIn(roots: string[] = SKILL_ROOTS): SkillName[] {
  const skills: SkillName[] = [];
  for (const root of roots) {
    if (!isDirectory(root)) continue;
    for (const entry of readdirSync(root).sort()) {
      const directory = join(root, entry);
      if (!isDirectory(directory)) continue;
      const skill = join(directory, 'SKILL.md');
      if (!existsSync(skill)) continue;
      let name: string | null = null;
      try {
        name = skillName(readFileSync(skill, 'utf8'));
      } catch {
        name = null;
      }
      skills.push({ name: name ?? entry, path: directory });
    }
  }
  return skills;
}

export function checkHostSkills(roots: string[] = SKILL_ROOTS): Finding[] {
  const seen = new Map<string, string[]>();
  for (const skill of skillsIn(roots)) {
    const paths = seen.get(skill.name) ?? [];
    paths.push(skill.path);
    seen.set(skill.name, paths);
  }
  const findings: Finding[] = [];
  for (const [name, paths] of seen) {
    if (paths.length < 2) continue;
    findings.push({
      path: resolve(paths[1]!),
      message: `${DUPLICATE_SKILL_MESSAGE}: ${name} also lives in ${paths[0]}`,
    });
  }
  return findings;
}

function main(): void {
  const findings = checkHostSkills();
  const count = skillsIn().length;
  if (findings.length === 0) {
    console.log(`Every one of the ${String(count)} skills on this box has its own name.`);
    return;
  }
  for (const finding of findings) console.error(`${finding.path}: ${finding.message}`);
  process.exitCode = 1;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) main();
