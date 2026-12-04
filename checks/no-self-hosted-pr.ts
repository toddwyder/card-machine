#!/usr/bin/env node
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const WORKFLOWS = join('.github', 'workflows');

type Finding = { file: string; line: number; message: string };

function workflowFiles(root: string): string[] {
  const directory = join(root, WORKFLOWS);
  if (!existsSync(directory)) return [];
  return readdirSync(directory, { withFileTypes: true })
    .filter(entry => entry.isFile() && /\.ya?ml$/.test(entry.name))
    .map(entry => join(WORKFLOWS, entry.name))
    .sort();
}

function withoutComment(line: string): string {
  return line.replace(/\s+#.*$/, '');
}

function triggerText(source: string): string {
  const lines = source.split(/\r?\n/);
  const start = lines.findIndex(line => /^(?:"on"|'on'|on)\s*:/.test(line));
  if (start === -1) return '';
  const first = withoutComment(lines[start]).replace(/^(?:"on"|'on'|on)\s*:/, '').trim();
  if (first) return first;
  const block: string[] = [];
  for (const line of lines.slice(start + 1)) {
    const text = withoutComment(line);
    if (!text.trim()) continue;
    if (!/^\s/.test(text)) break;
    block.push(text.trim());
  }
  return block.join('\n');
}

export function checkNoSelfHostedPr(root: string = process.cwd()): string[] {
  const findings: Finding[] = [];
  for (const file of workflowFiles(root)) {
    const source = readFileSync(join(root, file), 'utf8');
    const triggers = triggerText(source);
    if (!/\bpull_request(?:_target)?\b/.test(triggers)) continue;
    const lines = source.split(/\r?\n/);
    for (const [index, raw] of lines.entries()) {
      const line = withoutComment(raw);
      if (!line.trim() || line.trimStart().startsWith('#')) continue;
      const runner = /^(\s*)(?:"runs-on"|'runs-on'|runs-on)\s*:(.*)$/.exec(line);
      if (!runner) continue;
      const values = [runner[2]];
      for (const next of lines.slice(index + 1)) {
        const text = withoutComment(next);
        if (!text.trim() || text.trimStart().startsWith('#')) continue;
        if (text.length - text.trimStart().length <= runner[1].length) break;
        values.push(text);
      }
      const runnerText = values.join('\n');
      const matrixSelfHosted = runnerText.includes('${{') && lines.some(raw => {
        const text = withoutComment(raw);
        return /^\s*(?!name\s*:|run\s*:)[\w-]+\s*:/.test(text) && /\bself-hosted\b/.test(text);
      });
      if (!/\bself-hosted\b/.test(runnerText) && !matrixSelfHosted) continue;
      findings.push({
        file: relative(root, join(root, file)).replaceAll('\\', '/'),
        line: index + 1,
        message: 'a pull_request or pull_request_target workflow names a self-hosted runner; run untrusted pull requests on a GitHub-hosted runner',
      });
    }
  }
  return findings.map(finding => `${finding.file}:${finding.line}: ${finding.message}`);
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const failures = checkNoSelfHostedPr(resolve(process.argv[2] ?? '.'));
  if (failures.length) {
    console.error(failures.join('\n'));
    process.exitCode = 1;
  } else {
    console.log('No pull-request workflow runs on a self-hosted runner.');
  }
}
