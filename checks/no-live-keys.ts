// Every key this machine uses must live in 1Password. A key on disk, in an image, in git history
// or in a stored transcript is a copy nobody rotates: it survives the rebuild, it rides along in
// every backup, and any agent that can read one file has it (JUL-314). This check names every key
// it finds by shape, file and fingerprint, and never prints the key itself.
//
// The four surfaces are the ones a card can reach under a different name than "the disk": a key
// baked into an image, a key in a commit nobody looks at, a key in a chat transcript the agent
// store keeps. A key in 1Password is not read here: this check answers "where else is it".
//
// It runs in the server Doctor rather than CI: the surfaces belong to a box (a home, a Docker
// daemon, a run directory), and a CI runner has none of them.
import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { closeSync, existsSync, openSync, readdirSync, readSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { hostHomes } from './no-human-login.ts';

export const NO_LIVE_KEYS_MESSAGE =
  'a live key outside 1Password is a copy nobody rotates: it lives in 1Password, or it does not exist';

// What a key looks like: the prefix a service hands out, and how many characters follow it.
// A line that only names the prefix, or writes `sk-ant-…`, is prose about keys, not a key.
export interface KeyShape {
  service: string;
  prefix: string;
  minimum: number;
}

export const KEY_SHAPES: KeyShape[] = [
  { service: 'Command Code', prefix: 'user_', minimum: 40 },
  { service: '1Password', prefix: 'ops_', minimum: 40 },
  { service: 'Anthropic', prefix: 'sk-ant-', minimum: 30 },
  { service: 'OpenAI', prefix: 'sk-proj-', minimum: 40 },
  { service: 'GitHub', prefix: 'github_pat_', minimum: 30 },
  { service: 'GitHub', prefix: 'ghp_', minimum: 20 },
  { service: 'GitHub', prefix: 'gho_', minimum: 20 },
  { service: 'GitHub', prefix: 'ghu_', minimum: 20 },
  { service: 'GitHub', prefix: 'ghs_', minimum: 20 },
  { service: 'GitHub', prefix: 'ghr_', minimum: 20 },
  { service: 'Linear', prefix: 'lin_api_', minimum: 20 },
  { service: 'Google', prefix: 'AIza', minimum: 30 },
  { service: 'Slack', prefix: 'xoxb-', minimum: 20 },
];

const KEY_BODY_CHARACTERS = 'abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789_-';
const KEY_BODY_DIGITS = '0123456789';
const KEY_BODY_CAPITALS = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ';

// Installed code and caches: their documentation and fixtures spell out example keys, which are
// not keys. Same list as the login check, plus the trees that hold whole runtimes.
export const SKIPPED_PATHS = [
  'node_modules',
  '.git',
  '.next',
  '.cache',
  '.bun',
  '.npm',
  '.turbo',
  '.venv',
  'venv',
  'site-packages',
  '.cargo',
  '.rustup',
  '.local/share/pnpm',
  '.local/state/pnpm',
  '.claude/plugins',
  '.vscode-server/extensions',
];

// Binary files whose text is still worth reading: the agent stores and session logs keep JSON
// inside SQLite pages and JSONL lines. Everything else that starts with a NUL is skipped, because
// a compiled program's symbol table is full of strings that look like key bodies.
export const KEPT_BINARY_SUFFIXES = ['.sqlite', '.db', '.jsonl', '.log', '.json', '.jsonl.gz'];

export type Surface = 'disk' | 'image' | 'history' | 'transcript';

export interface KeyFinding {
  surface: Surface;
  service: string;
  path: string;
  fingerprint: string;
  // A test or a fixture names a key it invented, which is how those files work. It is still
  // reported, because a real key pasted into a test is the case this check exists for, and the
  // report says which it is so a person can tell the two apart.
  fixture: boolean;
}

// Files whose whole purpose is to hold a made-up value.
export const FIXTURE_MARKERS = ['.test.ts', '.test.tsx', '.spec.ts', '.spec.tsx', '.e2e.ts'];

export function isFixturePath(path: string): boolean {
  if (FIXTURE_MARKERS.some(marker => path.endsWith(marker))) return true;
  return path.split('/').includes('fixtures');
}

export function bodyLength(text: string, from: number): number {
  let length = 0;
  while (from + length < text.length && KEY_BODY_CHARACTERS.includes(text[from + length]!)) length += 1;
  return length;
}

// A key's body is random: it has digits and capitals in it. `user_data_unlock_service` and
// `ops_unionOne` are symbol names, not keys, and this is what tells them apart.
export function looksRandom(body: string): boolean {
  let digits = 0;
  let capitals = 0;
  for (const character of body) {
    if (KEY_BODY_DIGITS.includes(character)) digits += 1;
    else if (KEY_BODY_CAPITALS.includes(character)) capitals += 1;
  }
  return digits >= 2 && capitals >= 2;
}

export function fingerprint(value: string): string {
  return createHash('sha256').update(value).digest('hex').slice(0, 12);
}

// Every key in a piece of text. Read by looking for each known prefix rather than by matching a
// pattern, so a shape that is not on the list cannot be reported by accident.
export function keysInText(text: string): Array<{ service: string; value: string }> {
  const found: Array<{ service: string; value: string }> = [];
  const seen = new Set<string>();
  for (const shape of KEY_SHAPES) {
    let from = 0;
    for (;;) {
      const at = text.indexOf(shape.prefix, from);
      if (at === -1) break;
      from = at + shape.prefix.length;
      const body = bodyLength(text, at + shape.prefix.length);
      if (body < shape.minimum) continue;
      const value = text.slice(at, at + shape.prefix.length + body);
      if (seen.has(value)) continue;
      if (!looksRandom(value.slice(shape.prefix.length))) continue;
      seen.add(value);
      found.push({ service: shape.service, value });
    }
  }
  return found;
}

function isDirectory(path: string): boolean {
  try {
    return statSync(path).isDirectory();
  } catch {
    return false;
  }
}

function skipped(relative: string): boolean {
  for (const skip of SKIPPED_PATHS) {
    if (relative === skip || relative.startsWith(`${skip}/`)) return true;
    if (!skip.includes('/') && relative.split('/').includes(skip)) return true;
  }
  return false;
}

// How much of a file is read at a time. A transcript can be hundreds of megabytes and a key on
// its last line is as much in reach as one on its first, so files are read to the end; the
// overlap carries a key that straddles two chunks.
const CHUNK_BYTES = 8_000_000;
const OVERLAP_BYTES = 512;

function readsText(path: string): boolean {
  if (KEPT_BINARY_SUFFIXES.some(suffix => path.endsWith(suffix))) return true;
  let descriptor: number;
  try {
    descriptor = openSync(path, 'r');
  } catch {
    return false;
  }
  try {
    const head = Buffer.alloc(4096);
    const bytes = readSync(descriptor, head, 0, head.length, 0);
    return !head.subarray(0, bytes).includes(0);
  } finally {
    closeSync(descriptor);
  }
}

// Every key in one file, in order, with the file named. A file that cannot be read is skipped:
// a permissions problem on somebody else's home is the login check's business, not this one's.
export function keysInFile(path: string): Array<{ service: string; value: string }> {
  if (!readsText(path)) return [];
  let descriptor: number;
  try {
    descriptor = openSync(path, 'r');
  } catch {
    return [];
  }
  const found: Array<{ service: string; value: string }> = [];
  const seen = new Set<string>();
  try {
    const chunk = Buffer.alloc(CHUNK_BYTES);
    let carried = '';
    for (;;) {
      const bytes = readSync(descriptor, chunk, 0, chunk.length, null);
      const text = carried + chunk.subarray(0, bytes).toString('latin1');
      for (const hit of keysInText(text)) {
        if (seen.has(hit.value)) continue;
        seen.add(hit.value);
        found.push(hit);
      }
      if (bytes === 0) break;
      carried = text.slice(-OVERLAP_BYTES);
    }
  } catch {
    return found;
  } finally {
    closeSync(descriptor);
  }
  return found;
}

// Which of the four surfaces a path belongs to. A stored transcript is on the disk too, so it is
// named by what keeps it: the agent stores and the run logs.
export const TRANSCRIPT_MARKERS = [
  '.codex/sessions',
  '.codex/thread_history',
  'mastracode',
  'mastra',
  'card-runs/logs',
  '.claude/projects',
];

export function surfaceOf(path: string): Surface {
  for (const marker of TRANSCRIPT_MARKERS) {
    if (path.includes(marker)) return 'transcript';
  }
  return 'disk';
}

function walk(root: string, relative = ''): string[] {
  const directory = relative ? join(root, relative) : root;
  const found: string[] = [];
  let entries;
  try {
    entries = readdirSync(directory, { withFileTypes: true });
  } catch {
    return found;
  }
  for (const entry of entries) {
    const path = relative ? `${relative}/${entry.name}` : entry.name;
    if (skipped(path)) continue;
    if (entry.isDirectory()) found.push(...walk(root, path));
    else if (entry.isFile()) found.push(join(root, path));
  }
  return found;
}

// Every key under one root. Directories that do not exist are skipped, so the caller can hand it
// the box's whole list and a laptop gets what it has.
export function scanDisk(roots: string[]): KeyFinding[] {
  const findings: KeyFinding[] = [];
  for (const root of roots) {
    if (!isDirectory(root)) continue;
    for (const path of walk(root)) {
      for (const hit of keysInFile(path)) {
        findings.push({
          surface: surfaceOf(path),
          service: hit.service,
          path,
          fingerprint: fingerprint(hit.value),
          fixture: isFixturePath(path),
        });
      }
    }
  }
  return findings;
}

// What a build puts in an image, it puts there through an instruction or the final environment,
// so those two are what is read rather than the image's bytes: a layer tar is the size of the
// image and its strings are the same ones the instruction line already names.
export interface ImageEntry {
  image: string;
  instructions: string[];
}

export function scanImageEntries(entries: ImageEntry[]): KeyFinding[] {
  const findings: KeyFinding[] = [];
  for (const entry of entries) {
    for (const instruction of entry.instructions) {
      for (const hit of keysInText(instruction)) {
        findings.push({
          surface: 'image',
          service: hit.service,
          path: entry.image,
          fingerprint: fingerprint(hit.value),
          fixture: false,
        });
      }
    }
  }
  return findings;
}

// Reads every image on this daemon. Injected so a test can hand it a fixture, and so a machine
// without Docker gets an empty list instead of a failure.
export function readImageEntries(list: () => string[]): ImageEntry[] {
  const entries: ImageEntry[] = [];
  for (const image of list()) {
    const instructions: string[] = [];
    for (const args of [
      ['inspect', '--format', '{{json .Config.Env}} {{json .Config.Labels}}', image],
      ['history', '--no-trunc', '--format', '{{.CreatedBy}}', image],
    ]) {
      try {
        instructions.push(execFileSync('docker', args, { encoding: 'utf8' }));
      } catch {
        continue;
      }
    }
    entries.push({ image, instructions });
  }
  return entries;
}

// Git history is the surface a key survives longest on: the file is deleted, the commit is not.
export function scanHistory(patch: string, label = 'git history'): KeyFinding[] {
  const findings: KeyFinding[] = [];
  const seen = new Set<string>();
  for (const hit of keysInText(patch)) {
    if (seen.has(hit.value)) continue;
    seen.add(hit.value);
    findings.push({
      surface: 'history',
      service: hit.service,
      path: label,
      fingerprint: fingerprint(hit.value),
      fixture: false,
    });
  }
  return findings;
}

export interface ScanOptions {
  roots: string[];
  images?: ImageEntry[];
  history?: string;
}

// One report over every surface. Sorted by surface then service so two runs are comparable, and
// de-duplicated on fingerprint and path so a key that appears twice in a file is named once.
export function checkNoLiveKeys(options: ScanOptions): KeyFinding[] {
  const findings = [...scanDisk(options.roots)];
  if (options.images) findings.push(...scanImageEntries(options.images));
  if (options.history) findings.push(...scanHistory(options.history));
  const seen = new Set<string>();
  const unique: KeyFinding[] = [];
  for (const finding of findings) {
    const key = `${finding.surface}|${finding.path}|${finding.fingerprint}`;
    if (seen.has(key)) continue;
    seen.add(key);
    unique.push(finding);
  }
  return unique.sort((left, right) =>
    `${left.surface}${left.service}${left.path}`.localeCompare(`${right.surface}${right.service}${right.path}`),
  );
}

// What the Doctor prints. One line per finding, with the key named by fingerprint: the report has
// to be safe to paste into a card, and a fingerprint is enough to tell two keys apart.
export function describe(findings: KeyFinding[]): string[] {
  return findings.map(
    finding =>
      `${NO_LIVE_KEYS_MESSAGE}: ${finding.surface} holds a ${finding.service} key (${finding.fingerprint}) at ${finding.path}${finding.fixture ? ' (a test, so probably its own made-up value)' : ''}`,
  );
}

// What the Doctor counts. A test's made-up value is not a key the machine uses, so it does not fail
// the box; it is still printed, because the one case that matters is a real key pasted into a test.
export function liveFindings(findings: KeyFinding[]): KeyFinding[] {
  return findings.filter(finding => !finding.fixture);
}

// The surfaces the box has, in the order they are read: the homes it keeps, the machine's own
// config, then the two a person cannot see by looking at a directory.
export const HOST_ROOTS = ['/etc/card-machine'];

if (process.argv[1] && process.argv[1].endsWith('no-live-keys.ts')) {
  const given = process.argv.slice(2);
  const roots = given.length > 0 ? given : [...hostHomes(), ...HOST_ROOTS];
  const images = readImageEntries(() => {
    try {
      return execFileSync('docker', ['images', '--format', '{{.Repository}}:{{.Tag}}'], { encoding: 'utf8' })
        .split('\n')
        .filter(Boolean);
    } catch {
      return [];
    }
  });
  let history = '';
  try {
    history = execFileSync('git', ['log', '--all', '-p', '--unified=0'], { encoding: 'utf8', maxBuffer: 1 << 30 });
  } catch {
    history = '';
  }
  const findings = checkNoLiveKeys({ roots, images, history });
  for (const line of describe(findings)) console.log(line);
  if (liveFindings(findings).length > 0) process.exitCode = 1;
  else if (existsSync(roots[0] ?? '/')) console.log('no live key outside 1Password on any surface read');
}
