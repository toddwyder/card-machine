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

// Admission. Todd's rule (4 Dec): every role line names a model on one of his four
// providers, and the root and verifier lines differ from both builder lines. One more
// refusal is forced by where Gemini runs and is declared as debt in DESIGN.md: a Gemini
// line is accepted only on a text-only seat, because Gemini is Antigravity on the laptop,
// outside Mastra, with every tool denied. Nothing here names a model.

export interface Provider {
  readonly id: string;
  // The runtime provider names Mastra records on a span for this provider, measured on
  // this box (prototype.md for ChatGPT, a first run of each for the others).
  readonly runtimeNames: readonly string[];
  readonly gemini?: true;
}

// Measured on this box: ChatGPT records `openai.responses` (prototype.md also saw plain
// `openai`), Claude `anthropic.messages`, Command Code `commandcode.chat`, each on its
// agent_run, model_generation, model_step and model_inference spans.
export const RUNTIME_NAMES: Record<string, readonly string[]> = {
  openai: ['openai.responses', 'openai'],
  anthropic: ['anthropic.messages'],
  commandcode: ['commandcode.chat'],
  // Gemini never runs inside Mastra, so it records no span and no runtime name: it can
  // hold a text-only seat and a verdict never reads its line.
  google: [],
  gemini: [],
};

export const PROVIDERS: readonly Provider[] = Object.entries(RUNTIME_NAMES).map(([id, runtimeNames]) => {
  const gemini = !runtimeNames.length;
  return gemini ? { id, runtimeNames, gemini: true } : { id, runtimeNames };
});

// A line names its provider before the first slash. Gemini is the exception: Antigravity's
// own model ids (`gemini-4-neon-xhigh` and its siblings) carry no provider, and the seat is
// handed to `agy` as written, so a bare line beginning `gemini-` is a Gemini line.
export function providerOf(modelLine: string): Provider | null {
  const split = modelLine.indexOf('/');
  if (split <= 0) {
    if (modelLine.split('-')[0]?.trim().toLowerCase() !== 'gemini') return null;
    return PROVIDERS.find((provider) => provider.gemini) ?? null;
  }
  const id = modelLine.slice(0, split).trim().toLowerCase();
  return PROVIDERS.find((provider) => provider.id === id) ?? null;
}

export function modelIdOf(modelLine: string): string {
  const split = modelLine.indexOf('/');
  return split <= 0 ? modelLine.trim() : modelLine.slice(split + 1).trim();
}

// The verdict's closed map: a span's provider has to be one of these names for the line
// the settings handed that unit, and the model id has to match the line exactly.
export function runtimeNamesFor(modelLine: string): readonly string[] {
  return providerOf(modelLine)?.runtimeNames ?? [];
}

export function spanMatchesLine(span: { provider?: string | null; model?: string | null }, modelLine: string): boolean {
  if (!span.provider || !span.model) return false;
  if (!runtimeNamesFor(modelLine).includes(span.provider)) return false;
  return span.model === modelIdOf(modelLine);
}

export const ROOT_ROLES = ['judgment and prose', 'root'] as const;
// The file splits roles on commas, so each half of the `feature, refactoring` line is
// its own key; both halves are builder seats.
export const BUILDER_ROLES = ['feature', 'refactoring', 'bug-fix'] as const;
export const VERIFIER_ROLES = ['swarm workers', 'shipping-verifier'] as const;
// Seats that receive text and return text. Gemini may hold these and no others.
export const TEXT_ONLY_ROLES = ['arena cross-judge pool', 'review panels', 'trail review'] as const;

// Keys from parsePstackModels are normalized, so compare against normalized names.
const GEMINI_REFUSED_ROLES = [
  ...ROOT_ROLES,
  ...BUILDER_ROLES,
  ...VERIFIER_ROLES,
  'arena runners',
  'interrogate reviewers',
].map(normalizeRoleKey);

export interface Admission {
  accepted: boolean;
  refusals: string[];
  notes: string[];
  roles: Map<string, string>;
}

const DEFAULTS_MARKER = '# defaults:';

export function admitModelsText(text = ''): Admission {
  const roles = parsePstackModels(text);
  const refusals: string[] = [];
  const notes: string[] = [];

  for (const role of roles.keys()) {
    const model = resolveRoleModel(roles, role);
    if (!model) {
      notes.push(`"${role}" inherits the chat model it is started from, so the file records no provider for it.`);
      continue;
    }
    const provider = providerOf(model);
    if (!provider) {
      refusals.push(`"${role}: ${model}" does not name one of the four providers the machine may use.`);
      continue;
    }
    if (!modelIdOf(model)) {
      refusals.push(`"${role}: ${model}" names a provider and no model.`);
      continue;
    }
    if (provider.gemini && GEMINI_REFUSED_ROLES.includes(role)) {
      refusals.push(
        `"${role}: ${model}" puts Gemini on a seat that runs inside Mastra; Gemini runs as Antigravity on the laptop and may hold only a text-only seat.`,
      );
    }
  }

  for (const root of ROOT_ROLES) {
    const rootModel = resolveRoleModel(roles, root);
    if (!rootModel) continue;
    for (const builder of BUILDER_ROLES) {
      const builderModel = resolveRoleModel(roles, builder);
      if (!builderModel) continue;
      if (rootModel === builderModel) {
        refusals.push(`"${root}" and "${builder}" name the same model; the root and a builder have to differ.`);
      }
    }
  }

  for (const verifier of VERIFIER_ROLES) {
    const verifierModel = resolveRoleModel(roles, verifier);
    if (!verifierModel) continue;
    for (const builder of BUILDER_ROLES) {
      const builderModel = resolveRoleModel(roles, builder);
      if (!builderModel) continue;
      if (verifierModel === builderModel) {
        refusals.push(`"${verifier}" and "${builder}" name the same model; the verifier and a builder have to differ.`);
      }
    }
  }

  if (!text.includes(DEFAULTS_MARKER)) {
    notes.push(`The file has no "${DEFAULTS_MARKER} 3" line, so it may be older than the roles this machine reads.`);
  }

  return { accepted: refusals.length === 0, refusals, notes, roles };
}

export function admitModelsFile(file: string = pstackModelsFile()): Admission {
  if (!existsSync(file)) {
    return {
      accepted: false,
      refusals: [`Missing pstack models file ${file}.`],
      notes: [],
      roles: new Map(),
    };
  }
  return admitModelsText(readFileSync(file, 'utf8'));
}
