// The machine's single reader for pstack's models file. A role's model lives only in
// ~/.agents/pstack-models.md (or PSTACK_MODELS_FILE); nothing else in this repository names one.
//
// This file started as dashboard/lib/model-settings.ts. The old machine's four stage roles
// (build, babysit, shipping, shipping-verifier) are gone with the stage loop, so the reader now
// resolves whatever role a caller asks for instead of pinning those four.

import { existsSync, readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';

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

export function resolveRoleModel(roles: Map<string, string>, roleId: string): string | null {
  const value = roles.get(normalizeRoleKey(roleId));
  if (!value || value === 'inherit-parent' || value === 'auto') return null;
  const first = value.split(',')[0]?.trim() ?? '';
  if (!first || first === 'inherit-parent' || first === 'auto') return null;
  return first;
}

export function readRoleModel(roleId: string, file: string = pstackModelsFile()): string {
  if (!existsSync(file)) {
    throw new Error(`Missing pstack models file ${file} (needed for "${roleId}").`);
  }
  const roles = parsePstackModels(readFileSync(file, 'utf8'));
  const resolved = resolveRoleModel(roles, roleId);
  if (!resolved) {
    throw new Error(`Missing model line "${roleId}" in ${file}.`);
  }
  return resolved;
}
