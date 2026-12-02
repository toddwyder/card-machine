import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { extname, join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import ts from 'typescript';

const MODEL_SETTINGS_FILE = 'dashboard/lib/model-settings.ts';
const RETIRED_CONFIGS = ['dashboard/config/roles.json', 'dashboard/config/defaults.json'];

const SKIP_DIRS = new Set([
  '.git',
  'node_modules',
  '.next',
  '.artifacts',
  '.e2e',
  '.agents',
  'graphify-out',
  'docs',
  'fixtures',
]);

const SKIP_FILES = new Set([
  'package.json',
  'package-lock.json',
  'tsconfig.json',
  'dashboard/package.json',
  'dashboard/package-lock.json',
  'dashboard/tsconfig.json',
  'dashboard/config/price-corrections.json',
  'scripts/check-role-models.ts',
  'scripts/check-doc-models.mjs',
  'scripts/check-agent-brief.ts',
]);

const CODE_EXTENSIONS = new Set(['.ts', '.tsx', '.mts', '.cts', '.js', '.jsx', '.mjs', '.cjs']);

const MODEL_PICK_MARKERS = [
  'openai/gpt-',
  'anthropic/claude-',
  'google/gemini-',
  'deepseek/deepseek-',
  'gpt-5',
  'gpt-6',
  'claude-opus',
  'claude-sonnet',
  'gemini-2',
  'gemini-3',
  'gemini-4',
];

const RETIRED_MODEL_REFS = ['roles.json', 'defaults.json', 'lead-model', 'lead-role-models'];

function isTestPath(relPath: string): boolean {
  return (
    relPath.includes('.test.') ||
    relPath.includes('.spec.') ||
    relPath.includes('.e2e.') ||
    relPath.includes('/fixtures/') ||
    relPath.startsWith('tests/') ||
    relPath.startsWith('dashboard/tests/')
  );
}

function collectFiles(root: string, dir: string, out: string[]): void {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (entry.isDirectory()) {
      if (SKIP_DIRS.has(entry.name)) continue;
      collectFiles(root, join(dir, entry.name), out);
      continue;
    }
    if (!entry.isFile()) continue;
    const full = join(dir, entry.name);
    const rel = relative(root, full).replaceAll('\\', '/');
    if (SKIP_FILES.has(rel) || isTestPath(rel)) continue;
    const ext = extname(entry.name);
    if (CODE_EXTENSIONS.has(ext) || ext === '.json') {
      out.push(rel);
    }
  }
}

function findModelPickMarker(text: string): string | null {
  const lower = text.toLowerCase();
  for (const marker of MODEL_PICK_MARKERS) {
    if (lower.includes(marker)) return marker;
  }
  return null;
}

function checkCodeFile(relPath: string, sourceText: string, failures: string[]): void {
  const sourceFile = ts.createSourceFile(relPath, sourceText, ts.ScriptTarget.Latest, true);
  const isSingleReader = relPath === MODEL_SETTINGS_FILE;
  const reported = new Set<string>();

  const report = (node: ts.Node, message: string) => {
    const { line } = sourceFile.getLineAndCharacterOfPosition(node.getStart(sourceFile));
    const entry = `${relPath}:${line + 1}: ${message}`;
    if (!reported.has(entry)) {
      reported.add(entry);
      failures.push(entry);
    }
  };

  const inspectString = (node: ts.Node, value: string) => {
    const marker = findModelPickMarker(value);
    if (marker) {
      report(node, `hardcoded model pick ("${marker}") is forbidden; models live only in pstack's models file.`);
    }
    if (!isSingleReader) {
      if (value === 'PSTACK_MODELS_FILE' || value === 'pstack-models.md' || value.endsWith('/pstack-models.md')) {
        report(node, `only ${MODEL_SETTINGS_FILE} may read pstack-models.md.`);
      }
    }
    for (const retired of RETIRED_MODEL_REFS) {
      if (value === retired || value.endsWith(`/${retired}`)) {
        report(node, `retired model config "${retired}" must not be read; use ${MODEL_SETTINGS_FILE}.`);
      }
    }
  };

  const visit = (node: ts.Node) => {
    if (!isSingleReader && ts.isIdentifier(node) && node.text === 'PSTACK_MODELS_FILE') {
      report(node, `only ${MODEL_SETTINGS_FILE} may read PSTACK_MODELS_FILE.`);
    } else if (ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node)) {
      inspectString(node, node.text);
    } else if (ts.isTemplateHead(node) || ts.isTemplateMiddle(node) || ts.isTemplateTail(node)) {
      inspectString(node, node.text);
    }
    ts.forEachChild(node, visit);
  };

  visit(sourceFile);
}

function checkJsonValue(relPath: string, value: unknown, failures: string[]): void {
  if (typeof value === 'string') {
    const marker = findModelPickMarker(value);
    if (marker) {
      failures.push(`${relPath}: hardcoded model pick ("${marker}") is forbidden; models live only in pstack's models file.`);
    }
    return;
  }
  if (Array.isArray(value)) {
    for (const item of value) checkJsonValue(relPath, item, failures);
    return;
  }
  if (value && typeof value === 'object') {
    for (const entry of Object.values(value)) checkJsonValue(relPath, entry, failures);
  }
}

/**
 * Fails when retired model config files exist, when any non-test file other than
 * dashboard/lib/model-settings.ts reads pstack-models.md, or when any non-test
 * code or config file hardcodes a model pick.
 */
export function checkRoleModels(root = process.cwd()): string[] {
  const failures: string[] = [];

  for (const retired of RETIRED_CONFIGS) {
    if (existsSync(join(root, retired))) {
      failures.push(`${retired}: retired model config must be removed; pstack's models file is the single source.`);
    }
  }

  const files: string[] = [];
  collectFiles(root, root, files);
  files.sort();

  for (const rel of files) {
    const full = join(root, rel);
    const content = readFileSync(full, 'utf8');
    if (extname(rel) === '.json') {
      try {
        checkJsonValue(rel, JSON.parse(content), failures);
      } catch {}
    } else {
      checkCodeFile(rel, content, failures);
    }
  }

  return failures;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const failures = checkRoleModels(resolve(process.argv[2] ?? '.'));
  if (failures.length) {
    console.error(failures.join('\n'));
    process.exitCode = 1;
  } else {
    console.log(`Single model source verified (${MODEL_SETTINGS_FILE} only, no hardcoded model picks).`);
  }
}
