import { readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

export const REQUIRED_MODEL = 'commandcode/deepseek/deepseek-v4.1-flash';
export const SHIPPING_VERIFIER_MODEL = 'openai/gpt-6.1-sol';

function readExportedStringConstant(source: string, name: string): string | null {
  const prefix = `export const ${name} = `;
  for (const rawLine of source.replaceAll('\r', '').split('\n')) {
    const line = rawLine.trim();
    if (!line.startsWith(prefix)) continue;
    const rest = line.slice(prefix.length).trim();
    const quote = rest[0];
    if (quote !== "'" && quote !== '"') continue;
    const end = rest.indexOf(quote, 1);
    if (end <= 1) continue;
    return rest.slice(1, end);
  }
  return null;
}

/**
 * Fails when model-settings.ts falls back to an unexpected default model or
 * reads retired roles.json / lead-model files instead of pstack-models.md.
 */
export function checkRoleModels(root = process.cwd()): string[] {
  const failures: string[] = [];
  const modelSettingsPath = join(root, 'dashboard', 'lib', 'model-settings.ts');
  const source = readFileSync(modelSettingsPath, 'utf8');

  const lead = readExportedStringConstant(source, 'LEAD_DEFAULT_MODEL');
  if (!lead) {
    failures.push('dashboard/lib/model-settings.ts: LEAD_DEFAULT_MODEL constant not found.');
  } else if (lead !== REQUIRED_MODEL) {
    failures.push(`dashboard/lib/model-settings.ts: LEAD_DEFAULT_MODEL names "${lead}", expected "${REQUIRED_MODEL}".`);
  }

  const verifier = readExportedStringConstant(source, 'VERIFIER_DEFAULT_MODEL');
  if (!verifier) {
    failures.push('dashboard/lib/model-settings.ts: VERIFIER_DEFAULT_MODEL constant not found.');
  } else if (verifier !== SHIPPING_VERIFIER_MODEL) {
    failures.push(`dashboard/lib/model-settings.ts: VERIFIER_DEFAULT_MODEL names "${verifier}", expected "${SHIPPING_VERIFIER_MODEL}".`);
  }

  if (source.includes('roles.json')) {
    failures.push('dashboard/lib/model-settings.ts: must read pstack-models.md, not roles.json.');
  }
  if (source.includes('lead-model')) {
    failures.push('dashboard/lib/model-settings.ts: must read pstack-models.md, not lead-model.');
  }

  return failures;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const failures = checkRoleModels(resolve(process.argv[2] ?? '.'));
  if (failures.length) {
    console.error(failures.join('\n'));
    process.exitCode = 1;
  } else {
    console.log(`All default models match (${REQUIRED_MODEL}, verifier ${SHIPPING_VERIFIER_MODEL}).`);
  }
}
