#!/usr/bin/env node
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { extname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import ts from 'typescript';

const CODE_EXTENSIONS = new Set(['.ts', '.tsx', '.mts', '.cts', '.js', '.jsx', '.mjs', '.cjs']);
const WORKFLOWS = join('.github', 'workflows');

const DELETION_NAMES = new Set(['rmSync', 'rmdirSync', 'unlinkSync', 'rimraf', 'rm', 'rmdir', 'unlink']);
const EXEC_NAMES = new Set(['execFileSync', 'execFile', 'execSync', 'exec', 'spawnSync', 'spawn']);
const KILL_NAMES = new Set(['kill', 'pkill', 'killall']);

const KILL_MESSAGE = 'code kills a process; the cleanup session owns every signal';
const DELETE_MESSAGE = "code deletes outside this run's own directory; deleting belongs to the cleanup session";
const UNIT_MESSAGE = 'code stops a unit outside this run\'s card-<run-id>-* units';

const OWN_DIRECTORY_HEAD = '/home/ubuntu/.local/state/julia-scratch/card-${runId}';
const OWN_UNIT_HEAD = 'card-${runId}-';

function isCodeExtension(path: string): boolean {
  return CODE_EXTENSIONS.has(extname(path));
}

function isWorkflowFile(name: string): boolean {
  return name.endsWith('.yml') || name.endsWith('.yaml');
}

function isTestFile(name: string): boolean {
  return name.includes('.test.') || name.includes('.spec.');
}

function allowedOwnPathChar(char: string): boolean {
  return (char >= 'a' && char <= 'z')
    || (char >= 'A' && char <= 'Z')
    || (char >= '0' && char <= '9')
    || char === '_' || char === '-' || char === '.' || char === '/';
}

function ownDirectory(argument: string): boolean {
  if (!argument.startsWith(OWN_DIRECTORY_HEAD)) return false;
  const rest = argument.slice(OWN_DIRECTORY_HEAD.length);
  if (!rest.split('').every(allowedOwnPathChar)) return false;
  return !argument.split('/').includes('..');
}

function ownUnit(unit: string): boolean {
  if (!unit.startsWith(OWN_UNIT_HEAD) || unit.length === OWN_UNIT_HEAD.length) return false;
  const rest = unit.slice(OWN_UNIT_HEAD.length);
  return rest.split('').every(char => allowedOwnPathChar(char) && char !== '/');
}

function withoutComment(line: string): string {
  let quote = '';
  for (let index = 0; index < line.length; index += 1) {
    const char = line[index];
    if (quote) {
      if (char === '\\') index += 1;
      else if (char === quote) quote = '';
      continue;
    }
    if (char === '"' || char === "'" || char === '`') {
      quote = char;
      continue;
    }
    if (char === '#' || (char === '/' && line[index + 1] === '/')) {
      const before = line[index - 1];
      if (index === 0 || (before !== undefined && (before === ' ' || before === '\t'))) {
        return line.slice(0, index);
      }
    }
  }
  return line;
}

function isCommentLine(raw: string): boolean {
  const text = raw.trimStart();
  return text.startsWith('//') || text.startsWith('#') || text.startsWith('*') || text.startsWith('/*');
}

function walk(root: string, directory: string, out: string[]): void {
  const full = join(root, directory);
  if (!existsSync(full)) return;
  for (const entry of readdirSync(full, { withFileTypes: true })) {
    if (entry.name === 'fixtures' || entry.name === 'guards') continue;
    const path = join(directory, entry.name);
    if (entry.isDirectory()) {
      walk(root, path, out);
      continue;
    }
    if (!entry.isFile()) continue;
    if (isTestFile(entry.name)) continue;
    out.push(path.replaceAll('\\', '/'));
  }
}

function machineFiles(root: string): string[] {
  const files: string[] = [];
  walk(root, 'machine', files);
  return files.filter(isCodeExtension).sort();
}

function workflowFiles(root: string): string[] {
  const directory = join(root, WORKFLOWS);
  if (!existsSync(directory)) return [];
  return readdirSync(directory, { withFileTypes: true })
    .filter(entry => entry.isFile() && isWorkflowFile(entry.name))
    .map(entry => join(WORKFLOWS, entry.name).replaceAll('\\', '/'))
    .sort();
}

function isDigits(text: string): boolean {
  if (!text.length) return false;
  return text.split('').every(char => char >= '0' && char <= '9');
}

function shellTokens(command: string): string[] {
  const tokens: string[] = [];
  let token = '';
  let quote = '';
  const flush = () => {
    if (token) tokens.push(token);
    token = '';
  };
  for (const char of command) {
    if (quote) {
      if (char === quote) quote = '';
      else token += char;
      continue;
    }
    if (char === '"' || char === "'") {
      quote = char;
      continue;
    }
    if (char === ' ' || char === '\t' || char === '\n' || char === ';' || char === '&' || char === '|') {
      flush();
      continue;
    }
    token += char;
  }
  flush();
  return tokens;
}

function systemctlStopsUnit(tokens: string[], allowOwn: boolean): boolean {
  const command = tokens.findIndex(token => token === 'systemctl');
  if (command < 0) return false;
  const operation = tokens.findIndex((token, index) => index > command && (token === 'stop' || token === 'kill'));
  if (operation < 0) return false;
  const units = tokens.slice(operation + 1).filter(token => !token.startsWith('-'));
  if (!allowOwn) return true;
  return !(units.length > 0 && units.every(ownUnit));
}

function killsProcess(tokens: string[]): boolean {
  if (tokens.length && KILL_NAMES.has(tokens[0])) return true;
  return tokens.some((token, index) => {
    if (token === 'pkill' || token === 'killall') return true;
    if (token !== 'kill') return false;
    const next = tokens[index + 1];
    if (next === undefined) return false;
    return next.startsWith('-') || next.startsWith('$') || next.startsWith('"')
      || next.startsWith("'") || isDigits(next);
  });
}

function deletesFiles(tokens: string[]): boolean {
  const first = tokens[0];
  if (first !== undefined && DELETION_NAMES.has(first)) {
    const targets = tokens.slice(1).filter(token => !token.startsWith('-'));
    if (targets.length > 0 && targets.every(ownDirectory)) return false;
    return true;
  }
  const rm = tokens.findIndex(token => DELETION_NAMES.has(token));
  if (rm > 0) return true;
  const git = tokens.indexOf('git');
  if (git >= 0 && tokens.indexOf('clean') > git) return true;
  if (tokens.includes('find') && tokens.includes('-delete')) return true;
  return tokens.includes('truncate') && tokens.includes('-s') && tokens.includes('0');
}

function tokensViolations(tokens: string[], allowOwn: boolean): string[] {
  const messages: string[] = [];
  if (systemctlStopsUnit(tokens, allowOwn)) messages.push(UNIT_MESSAGE);
  if (killsProcess(tokens)) messages.push(KILL_MESSAGE);
  if (deletesFiles(tokens)) messages.push(DELETE_MESSAGE);
  return messages;
}

function literalText(node: ts.Expression): string | null {
  if (ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node)) return node.text;
  if (ts.isTemplateExpression(node)) {
    let text = node.head.text;
    for (const span of node.templateSpans) {
      text += '${' + span.expression.getText() + '}' + span.literal.text;
    }
    return text;
  }
  return null;
}

function textOf(node: ts.Expression): string {
  return literalText(node) ?? node.getText();
}

function scriptKindFor(file: string): ts.ScriptKind {
  if (file.endsWith('.tsx')) return ts.ScriptKind.TSX;
  if (file.endsWith('.jsx')) return ts.ScriptKind.JSX;
  if (file.endsWith('.ts') || file.endsWith('.mts') || file.endsWith('.cts')) return ts.ScriptKind.TS;
  return ts.ScriptKind.JS;
}

function calleeName(expression: ts.Expression): string | null {
  if (ts.isIdentifier(expression)) return expression.text;
  if (ts.isPropertyAccessExpression(expression)) {
    const left = expression.expression;
    const right = expression.name.text;
    if (ts.isIdentifier(left)) return `${left.text}.${right}`;
    return `.${right}`;
  }
  return null;
}

function importAliases(sourceFile: ts.SourceFile): Set<string> {
  const aliases = new Set<string>();
  for (const statement of sourceFile.statements) {
    if (!ts.isImportDeclaration(statement)) continue;
    const bindings = statement.importClause?.namedBindings;
    if (!bindings || !ts.isNamedImports(bindings)) continue;
    for (const element of bindings.elements) {
      const imported = (element.propertyName ?? element.name).text;
      if (DELETION_NAMES.has(imported)) aliases.add(element.name.text);
    }
  }
  return aliases;
}

function execTokens(call: ts.CallExpression, name: string): string[] {
  const [command, argument] = call.arguments;
  if (!command) return [];
  if (name === 'execSync' || name === 'exec') {
    const text = literalText(command);
    return text === null ? [] : shellTokens(text);
  }
  const tokens = [textOf(command)];
  if (!argument) return tokens;
  if (ts.isArrayLiteralExpression(argument)) {
    for (const element of argument.elements) tokens.push(textOf(element));
  } else if (ts.isStringLiteral(argument) || ts.isTemplateExpression(argument) || ts.isNoSubstitutionTemplateLiteral(argument)) {
    tokens.push(...shellTokens(textOf(argument)));
  }
  return tokens;
}

function callMessages(call: ts.CallExpression, aliases: Set<string>): string[] {
  const name = calleeName(call.expression);
  if (name === null) return [];
  const messages: string[] = [];
  if (name === 'process.kill') {
    const second = call.arguments[1];
    if (!second || !ts.isNumericLiteral(second) || second.text !== '0') messages.push(KILL_MESSAGE);
    return messages;
  }
  if (name.endsWith('.kill')) return [KILL_MESSAGE];
  if (DELETION_NAMES.has(name) || aliases.has(name)) {
    const target = call.arguments[0];
    if (!target || !ownDirectory(textOf(target))) messages.push(DELETE_MESSAGE);
    return messages;
  }
  if (EXEC_NAMES.has(name)) return tokensViolations(execTokens(call, name), true);
  return messages;
}

function scanCode(root: string, file: string, findings: string[]): void {
  const source = readFileSync(join(root, file), 'utf8');
  const sourceFile = ts.createSourceFile(file, source, ts.ScriptTarget.ESNext, true, scriptKindFor(file));
  const aliases = importAliases(sourceFile);
  const visit = (node: ts.Node): void => {
    if (ts.isCallExpression(node)) {
      const line = sourceFile.getLineAndCharacterOfPosition(node.getStart(sourceFile)).line + 1;
      for (const message of callMessages(node, aliases)) findings.push(`${file}:${line}: ${message}`);
    }
    ts.forEachChild(node, visit);
  };
  visit(sourceFile);
}

function scanWorkflow(root: string, file: string, findings: string[]): void {
  const lines = readFileSync(join(root, file), 'utf8').replaceAll('\r', '').split('\n');
  for (const [index, raw] of lines.entries()) {
    if (isCommentLine(raw)) continue;
    const tokens = shellTokens(withoutComment(raw));
    for (const message of tokensViolations(tokens, false)) findings.push(`${file}:${index + 1}: ${message}`);
  }
}

function scan(root: string, file: string, findings: string[]): void {
  if (isWorkflowFile(file)) scanWorkflow(root, file, findings);
  else scanCode(root, file, findings);
}

export function checkNoSweeps(root: string = process.cwd()): string[] {
  const findings: string[] = [];
  for (const file of [...machineFiles(root), ...workflowFiles(root)]) scan(root, file, findings);
  return findings;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const failures = checkNoSweeps(resolve(process.argv[2] ?? '.'));
  if (failures.length) {
    console.error(failures.join('\n'));
    process.exitCode = 1;
  } else {
    console.log('Machine code and workflows kill, stop and delete nothing outside a run of their own.');
  }
}
