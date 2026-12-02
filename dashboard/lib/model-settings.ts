import { existsSync, readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';

export const LEAD_DEFAULT_MODEL = 'commandcode/deepseek/deepseek-v4.1-flash';
export const VERIFIER_DEFAULT_MODEL = 'openai/gpt-6.1-sol';

export type CardStageModels = {
  build: string;
  babysit: string;
  shipping: string;
  verifier: string;
};

export function pstackModelsFile(home = homedir()): string {
  return process.env.PSTACK_MODELS_FILE || join(home, '.agents', 'pstack-models.md');
}

function normalizeRoleKey(name: string): string {
  return name.trim().toLowerCase().replaceAll('_', '-').replaceAll(' ', '-');
}

export function parsePstackModels(text = ''): Map<string, string> {
  const roles = new Map<string, string>();
  for (const rawLine of text.replaceAll('\r', '').split('\n')) {
    const line = rawLine.trim();
    if (!line || line.startsWith('#')) continue;
    const split = line.indexOf(':');
    if (split <= 0) continue;
    const value = line.slice(split + 1).trim();
    if (!value) continue;
    for (const part of line.slice(0, split).split(',')) {
      const key = normalizeRoleKey(part);
      if (key) roles.set(key, value);
    }
  }
  return roles;
}

export function readStageModel(roleId: string, fallback: string, file: string = pstackModelsFile()): string {
  if (!existsSync(file)) return fallback;
  const roles = parsePstackModels(readFileSync(file, 'utf8'));
  const value = roles.get(normalizeRoleKey(roleId));
  if (!value || value === 'inherit-parent' || value === 'auto') return fallback;
  const first = value.split(',')[0]?.trim() ?? '';
  if (!first || first === 'inherit-parent' || first === 'auto') return fallback;
  return first;
}

export function readStartModel(file: string = pstackModelsFile()): string {
  return readStageModel('build', LEAD_DEFAULT_MODEL, file);
}

export function readCardStageModels(fallback: string = LEAD_DEFAULT_MODEL, file: string = pstackModelsFile()): CardStageModels {
  const build = readStageModel('build', fallback, file);
  return {
    build,
    babysit: readStageModel('babysit', build, file),
    shipping: readStageModel('shipping', build, file),
    verifier: readStageModel('shipping-verifier', VERIFIER_DEFAULT_MODEL, file),
  };
}
