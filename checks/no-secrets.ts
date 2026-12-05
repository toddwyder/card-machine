// The Command Code key belongs in one place: the machine's systemd credential. This check fails a
// pull request that checks the key in, in any file, and it fails a generated settings file that
// carries something that looks like the key instead of a unit token.
//
// The pattern is checked without a regular expression, the way the rest of this repository reads
// structure: a Command Code key is `user_` followed by a long run of URL-safe characters.

import { readdirSync, readFileSync, statSync } from 'node:fs';
import { resolve, join } from 'node:path';
import { fileURLToPath } from 'node:url';

export const NO_COMMAND_CODE_KEY_MESSAGE =
  'the Command Code key cannot be checked in: agents reach models through the loopback proxy, which reads the key from the service credential';

export const SCANNED_EXTENSIONS = ['.ts', '.tsx', '.mts', '.cts', '.js', '.jsx', '.mjs', '.cjs', '.json', '.md', '.yml', '.yaml', '.sh', '.conf'];
export const SKIPPED_DIRECTORIES = ['node_modules', '.git', '.next', '.artifacts', 'coverage', '.turbo', 'graphify-out'];
const KEY_PREFIX = 'user_';
const KEY_MINIMUM_LENGTH = 40;

export interface Finding {
  path: string;
  message: string;
}

function isUrlSafe(character: string): boolean {
  return (
    (character >= 'a' && character <= 'z') ||
    (character >= 'A' && character <= 'Z') ||
    (character >= '0' && character <= '9') ||
    character === '_' ||
    character === '-'
  );
}

/** True when `value` could be a Command Code key: `user_` and a long URL-safe run. */
export function looksLikeCommandCodeKey(value: string): boolean {
  let index = 0;
  while (index < value.length) {
    const start = value.indexOf(KEY_PREFIX, index);
    if (start < 0) return false;
    let end = start + KEY_PREFIX.length;
    while (end < value.length && isUrlSafe(value[end]!)) end += 1;
    if (end - start >= KEY_MINIMUM_LENGTH) return true;
    index = start + KEY_PREFIX.length;
  }
  return false;
}

function filesUnder(root: string, directory = ''): string[] {
  const found: string[] = [];
  const path = directory ? join(root, directory) : root;
  for (const entry of readdirSync(path, { withFileTypes: true })) {
    if (entry.isDirectory()) {
      if (SKIPPED_DIRECTORIES.includes(entry.name)) continue;
      found.push(...filesUnder(root, directory ? join(directory, entry.name) : entry.name));
      continue;
    }
    if (!entry.isFile()) continue;
    const name = entry.name;
    if (!SCANNED_EXTENSIONS.some((extension) => name.endsWith(extension))) continue;
    found.push(directory ? join(directory, name) : name);
  }
  return found;
}

export function checkNoSecrets(root = process.cwd()): Finding[] {
  const findings: Finding[] = [];
  for (const file of filesUnder(root)) {
    const absolute = resolve(root, file);
    if (!statSync(absolute).isFile()) continue;
    let text = '';
    try {
      text = readFileSync(absolute, 'utf8');
    } catch {
      continue;
    }
    for (const line of text.split('\n')) {
      if (!looksLikeCommandCodeKey(line)) continue;
      findings.push({ path: file, message: NO_COMMAND_CODE_KEY_MESSAGE });
      break;
    }
  }
  return findings;
}

function main() {
  const findings = checkNoSecrets();
  if (findings.length) {
    for (const finding of findings) console.error(`${finding.path}: ${finding.message}`);
    process.exitCode = 1;
    return;
  }
  console.log('No Command Code key is checked in; agents reach models through the proxy.');
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) main();
