import { existsSync, readFileSync, readdirSync } from 'node:fs';
import { dirname, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const entryPoints = ['AGENTS.md', 'CLAUDE.md', 'CODING_STANDARDS.md'];
const pathCharacters = new Set(['.', '@', '/', '-']);

interface Reference {
  destination: string;
  bases: string[];
}

interface Link {
  destination: string;
  start: number;
  end: number;
}

function isDigit(char: string): boolean {
  return char >= '0' && char <= '9';
}

function isLetter(char: string): boolean {
  return char.toLowerCase() !== char.toUpperCase();
}

function isWordChar(char: string): boolean {
  return isLetter(char) || isDigit(char) || char === '_';
}

function isPathChar(char: string): boolean {
  return isWordChar(char) || pathCharacters.has(char);
}

function agentReadFiles(root: string): string[] {
  const files = entryPoints.map(file => resolve(root, file));
  const visit = (directory: string): void => {
    if (!existsSync(directory)) return;
    for (const entry of readdirSync(directory, { withFileTypes: true })) {
      const path = resolve(directory, entry.name);
      if (entry.isDirectory()) visit(path);
      else if (entry.name === 'SKILL.md') files.push(path);
    }
  };
  visit(resolve(root, '.agents/skills'));
  visit(resolve(root, '.claude/skills'));
  return files;
}

function headingText(line: string): string | null {
  let hashes = 0;
  while (hashes < line.length && line[hashes] === '#') hashes += 1;
  if (hashes < 1 || hashes > 6) return null;
  if (line[hashes] !== ' ') return null;
  return line;
}

function slugify(line: string): string {
  let start = 0;
  while (start < line.length && line[start] === '#') start += 1;
  while (start < line.length && line[start] === ' ') start += 1;
  let end = line.length;
  while (end > start && (line[end - 1] === '#' || line[end - 1] === ' ')) end -= 1;
  let slug = '';
  for (const char of line.slice(start, end).toLowerCase()) {
    if (char === ' ') slug += '-';
    else if (isWordChar(char) || char === '-') slug += char;
  }
  return slug;
}

function headingIds(text: string): string[] {
  const counts = new Map<string, number>();
  const ids: string[] = [];
  for (const line of text.split('\n')) {
    if (headingText(line) === null) continue;
    const slug = slugify(line);
    const count = counts.get(slug) ?? 0;
    counts.set(slug, count + 1);
    ids.push(count ? `${slug}-${count}` : slug);
  }
  return ids;
}

function withoutInlineCode(line: string): string {
  let text = '';
  let inCode = false;
  for (const char of line) {
    if (char === '`') {
      inCode = !inCode;
      continue;
    }
    if (!inCode) text += char;
  }
  return text;
}

function markdownLinks(text: string): Link[] {
  const links: Link[] = [];
  let index = 0;
  while (index < text.length) {
    if (text[index] !== '[') {
      index += 1;
      continue;
    }
    const labelEnd = text.indexOf(']', index + 1);
    if (labelEnd < 0 || text[labelEnd + 1] !== '(') {
      index += 1;
      continue;
    }
    const targetEnd = text.indexOf(')', labelEnd + 2);
    if (targetEnd < 0) {
      index += 1;
      continue;
    }
    const destination = text.slice(labelEnd + 2, targetEnd);
    if (!destination.length || destination.includes(' ')) {
      index += 1;
      continue;
    }
    links.push({ destination, start: index, end: targetEnd + 1 });
    index = targetEnd + 1;
  }
  return links;
}

function withoutLinks(text: string): string {
  let result = '';
  let index = 0;
  for (const link of markdownLinks(text)) {
    result += text.slice(index, link.start);
    index = link.end;
  }
  return result + text.slice(index);
}

function withoutUrls(text: string): string {
  let result = '';
  let index = 0;
  while (index < text.length) {
    if (text[index] === ':' && text[index + 1] === '/' && text[index + 2] === '/') {
      let start = index;
      while (start > 0 && isPathChar(text[start - 1])) start -= 1;
      let end = index + 3;
      while (end < text.length && text[end] !== ' ' && text[end] !== '\t' && text[end] !== '\n') end += 1;
      result = result.slice(0, start);
      index = end;
      continue;
    }
    result += text[index];
    index += 1;
  }
  return result;
}

function prosePaths(text: string): { destination: string; index: number; end: number }[] {
  const paths: { destination: string; index: number; end: number }[] = [];
  let index = 0;
  while (index < text.length) {
    if (!isPathChar(text[index])) {
      index += 1;
      continue;
    }
    const previous = index > 0 ? text[index - 1] : '';
    if (previous && (isWordChar(previous) || previous === ':' || previous === '/' || previous === '\\')) {
      index += 1;
      continue;
    }
    let end = index;
    while (end < text.length && isPathChar(text[end])) end += 1;
    let destination = text.slice(index, end);
    if (destination.endsWith('.')) destination = destination.slice(0, -1);
    if (destination.includes('/') && !destination.startsWith('/')) paths.push({ destination, index, end });
    index = end;
  }
  return paths;
}

function isExternal(destination: string): boolean {
  const colon = destination.indexOf(':');
  if (colon <= 0) return false;
  const scheme = destination.slice(0, colon);
  if (scheme.includes('/')) return false;
  return scheme.split('').every(char => isWordChar(char) || char === '+' || char === '.' || char === '-');
}

function skillAtLineStart(line: string): string | null {
  const text = line.trim();
  if (!text.startsWith('@') || text.length === 1) return null;
  const destination = text.slice(1);
  if (destination.includes(' ')) return null;
  return destination;
}

function isRepositoryPath(destination: string): boolean {
  for (const prefix of ['.agents/skills/', '.claude/skills/']) {
    if (!destination.startsWith(prefix) || !destination.endsWith('/SKILL.md')) continue;
    const middle = destination.slice(prefix.length, destination.length - '/SKILL.md'.length);
    if (middle.length && !middle.includes('//')) return true;
  }
  return false;
}

function hasExtension(destination: string): boolean {
  const slash = destination.lastIndexOf('/');
  return destination.indexOf('.', slash + 1) >= 0;
}

function isSkillResource(destination: string): boolean {
  if (destination.startsWith('references/') || destination.startsWith('playbooks/')) return true;
  if (!destination.startsWith('scripts/')) return false;
  return hasExtension(destination);
}

export function checkAgentLinks(root: string = process.cwd()): string[] {
  const failures: string[] = [];
  for (const source of agentReadFiles(root)) {
    const file = relative(root, source).replaceAll('\\', '/');
    if (!existsSync(source)) {
      failures.push(`${file}:1: missing entry point; restore ${file}`);
      continue;
    }
    const lines = readFileSync(source, 'utf8').split('\n');
    let inFence = false;
    for (const [index, line] of lines.entries()) {
      if (line.trimStart().startsWith('```')) {
        inFence = !inFence;
        continue;
      }
      if (inFence) continue;
      const isSkill = file.endsWith('/SKILL.md');
      const references: Reference[] = markdownLinks(withoutInlineCode(line))
        .map(link => ({ destination: link.destination, bases: [dirname(source)] }));
      const atLine = skillAtLineStart(line);
      if (atLine !== null) references.push({ destination: atLine, bases: [dirname(source)] });
      const prose = withoutUrls(withoutLinks(line));
      for (const path of prosePaths(prose)) {
        const destination = path.destination;
        if (destination.startsWith('node_modules/') || line.slice(path.end).startsWith('<')) continue;
        const isEntryPoint = entryPoints.includes(file);
        const repositoryPath = isRepositoryPath(destination);
        const resource = isSkillResource(destination);
        if (!isEntryPoint && !repositoryPath && !(isSkill && resource)) continue;
        const bases = isSkill && resource ? [dirname(source), root] : [root];
        if (destination.endsWith('/') || hasExtension(destination)) references.push({ destination, bases });
      }
      for (const { destination, bases } of references) {
        if (isExternal(destination)) continue;
        const hash = destination.indexOf('#');
        const path = hash >= 0 ? destination.slice(0, hash) : destination;
        const fragment = hash >= 0 ? destination.slice(hash + 1) : '';
        const targets: string[] = path
          ? [...new Set(bases.map(base => resolve(base, decodeURIComponent(path))))]
          : [source];
        const target = targets.find(candidate => existsSync(candidate));
        const label = `${file}:${index + 1}: ${destination}`;
        if (!target) failures.push(`${label} does not exist; fix the reference or restore ${targets.map(candidate => relative(root, candidate)).join(' or ')}`);
        else if (fragment && !headingIds(readFileSync(target, 'utf8')).includes(decodeURIComponent(fragment))) {
          failures.push(`${label} has no matching heading; link to a current heading in ${relative(root, target)}`);
        }
      }
    }
  }
  return failures;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const failures = checkAgentLinks(resolve(process.argv[2] ?? '.'));
  if (failures.length) {
    console.error(failures.join('\n'));
    process.exitCode = 1;
  } else console.log('Agent-read file destinations exist and heading links resolve.');
}
