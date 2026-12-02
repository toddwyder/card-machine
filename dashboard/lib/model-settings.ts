import { existsSync, readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';

export const REQUIRED_CARD_STAGES = ['build', 'babysit', 'shipping', 'shipping-verifier'] as const;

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

function resolveRoleValue(roles: Map<string, string>, roleId: string): string | null {
  const value = roles.get(normalizeRoleKey(roleId));
  if (!value || value === 'inherit-parent' || value === 'auto') return null;
  const first = value.split(',')[0]?.trim() ?? '';
  if (!first || first === 'inherit-parent' || first === 'auto') return null;
  return first;
}

export function readStageModel(roleId: string, file: string = pstackModelsFile()): string {
  if (!existsSync(file)) {
    throw new Error(`Missing pstack models file ${file} (needed for "${roleId}").`);
  }
  const roles = parsePstackModels(readFileSync(file, 'utf8'));
  const resolved = resolveRoleValue(roles, roleId);
  if (!resolved) {
    throw new Error(`Missing model line "${roleId}" in ${file}.`);
  }
  return resolved;
}

export function readCardStageModels(file: string = pstackModelsFile()): CardStageModels {
  if (!existsSync(file)) {
    throw new Error(`Missing pstack models file ${file} (needed for ${REQUIRED_CARD_STAGES.join(', ')}).`);
  }
  const roles = parsePstackModels(readFileSync(file, 'utf8'));
  const missing: string[] = [];
  const resolved = new Map<string, string>();
  for (const stage of REQUIRED_CARD_STAGES) {
    const value = resolveRoleValue(roles, stage);
    if (!value) missing.push(stage);
    else resolved.set(stage, value);
  }
  if (missing.length > 0) {
    const label = missing.length === 1 ? 'line' : 'lines';
    throw new Error(`Missing model ${label} ${missing.map(name => `"${name}"`).join(', ')} in ${file}.`);
  }
  return {
    build: resolved.get('build')!,
    babysit: resolved.get('babysit')!,
    shipping: resolved.get('shipping')!,
    verifier: resolved.get('shipping-verifier')!,
  };
}

export function readStartModel(file: string = pstackModelsFile()): string {
  return readStageModel('build', file);
}
