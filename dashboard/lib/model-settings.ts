import { mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { initialChoice, picksEqual, roleModelIds, sharedModel } from './roles.js';
import ROLES from '../config/roles.json' with { type: 'json' };

type Role = { id: string; name: string; default: string | string[] };
type RoleGroup = { id: string; name: string; panel?: boolean; machine?: boolean; roles: Role[] };
type GroupChoice = { model?: string; models?: string[]; roles: Record<string, string | string[]> };
export type Choice = {
  version: number;
  card: string;
  updatedAt: string;
  effort: string;
  groups: Record<string, GroupChoice>;
  lead: string;
  shipping: string;
};
export type Model = { id: string; provider: string };
export type SettingsPaths = { pstack: string; lead: string };

export const ROLE_GROUPS: RoleGroup[] = ROLES.groups;
const EFFORT: Record<string, string> = { unlimited: 'max', large: 'xhigh', medium: 'high', small: 'medium' };

// The model a card session uses before anyone saves a pick in mission control.
export const LEAD_DEFAULT_MODEL = 'commandcode/deepseek/deepseek-v4.1-flash';

export function settingsPaths(home = homedir()): SettingsPaths {
  return {
    pstack: join(home, '.config', 'julia', 'lead-role-models.md'),
    lead: join(home, '.config', 'julia', 'lead-model'),
  };
}

function readSetting(file: string): string | null {
  try { return readFileSync(file, 'utf8'); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
    throw error;
  }
}

export function parsePstack(text = '') {
  const roles = new Map();
  for (const line of text.split('\n')) {
    const at = line.indexOf(':');
    if (at < 0 || line.startsWith('#')) continue;
    roles.set(line.slice(0, at).trim(), line.slice(at + 1).trim());
  }
  const budget = text.match(/^# budget: (unlimited|large|medium|small)\b/m)?.[1] ?? 'medium';
  return { budget, roles };
}

export function readSettings(
  { paths = settingsPaths(), modelIds = [] }: { paths?: SettingsPaths; modelIds?: string[] } = {},
): Choice {
  const parsed = parsePstack(readSetting(paths.pstack) ?? '');
  const choice = initialChoice({ groups: ROLE_GROUPS, modelIds, effort: parsed.budget }) as Choice;
  for (const group of ROLE_GROUPS) {
    const target = choice.groups[group.id];
    for (const role of group.roles) {
      const stored = parsed.roles.get(role.name);
      if (!stored) continue;
      const ids = roleModelIds(role, stored, modelIds);
      target.roles[role.id] = group.panel ? ids : ids[0];
    }
    if (group.panel) target.models = [...new Set(Object.values(target.roles).flat())];
    else target.model = sharedModel(Object.values(target.roles));
  }
  choice.lead = readSetting(paths.lead)?.trim() || LEAD_DEFAULT_MODEL;
  // The Shipping stage's pick is the same saved line the picker shows. The machine reads
  // stageModels() instead, which requires the line and never falls back to this default.
  // Shipping is a single-model role, not a panel, so the saved value is one string.
  choice.shipping = (choice.groups.machine?.roles?.shipping as string | undefined) ?? '';
  return choice;
}

const ACCOUNT_MODEL = /^[a-z][a-z0-9-]*\/[a-zA-Z0-9][a-zA-Z0-9/._:-]*$/;

// The machine's stage models come from the same saved file as the picker rows. A stage with
// no saved line stops here and names itself, so no built-in model can answer for it. A program
// passes the stage ids it runs, so a missing pick for another stage cannot stop it or be named.
export function stageModels(file = settingsPaths().pstack, only: string[] | null = null): Record<string, string> {
  let text = '';
  try { text = readFileSync(file, 'utf8'); }
  catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error; }
  const saved = parsePstack(text).roles;
  const stages = ROLE_GROUPS.filter(group => group.machine).flatMap(group => group.roles)
    .filter(role => !only || only.includes(role.id));
  return Object.fromEntries(stages.map(role => {
    const stored = saved.get(role.name);
    if (!stored) throw new Error(`Missing ${role.name} pick in ${file}.`);
    const id = stored.split(',')[0].trim();
    if (!ACCOUNT_MODEL.test(id)) throw new Error(`Invalid ${role.name} model in ${file}.`);
    return [role.id, id];
  }));
}

export function leadModels(models: Model[]): Model[] {
  return models.filter(model => ['openai', 'anthropic', 'commandcode'].includes(model.provider));
}

export function formatSettings(choice: Choice, models: Model[]): { pstack: string; lead: string } {
  const offered = new Set(models.map(model => model.id));
  const known = new Map(ROLE_GROUPS.map(group => [group.id, group]));
  const check = (id: string | string[] | undefined, role: string): string => {
    if (typeof id !== 'string' || !offered.has(id) || /[\r\n,]/.test(id)) {
      throw new Error(`Choose an available account model for ${role}.`);
    }
    return id;
  };
  // Save takes the whole screen from the browser, so a row the config does not name is refused
  // before either file is written.
  for (const [groupId, rows] of Object.entries(choice?.groups ?? {})) {
    const group = known.get(groupId);
    if (!group) throw new Error(`Unknown group ${groupId}.`);
    for (const roleId of Object.keys(rows?.roles ?? {})) {
      if (!group.roles.some(role => role.id === roleId)) throw new Error(`Unknown role ${roleId} in group ${groupId}.`);
    }
  }
  if (!Object.hasOwn(EFFORT, choice?.effort)) throw new Error('Choose a valid effort.');
  if (!leadModels(models).some(model => model.id === choice.lead)) {
    throw new Error('Choose an available account model for Lead.');
  }
  const lines = [`# budget: ${choice.effort} (${EFFORT[choice.effort]})`];
  for (const group of ROLE_GROUPS) {
    for (const role of group.roles) {
      const value = choice.groups?.[group.id]?.roles?.[role.id];
      if (group.panel) {
        if (!Array.isArray(value) || !value.length) throw new Error(`Choose at least one model for ${role.name}.`);
        lines.push(`${role.name}: ${[...new Set(value.map(id => check(id, role.name)))].join(', ')}`);
      } else lines.push(`${role.name}: ${check(value, role.name)}`);
    }
  }
  return { pstack: `${lines.join('\n')}\n`, lead: `${choice.lead}\n` };
}

export function saveSettings(
  choice: Choice,
  { models, paths = settingsPaths() }: { models: Model[]; paths?: SettingsPaths },
) {
  const contents = formatSettings(choice, models);
  const files = Object.entries(paths).map(([key, file]) => ({
    file, text: contents[key as keyof typeof contents], before: readSetting(file), temporary: `${file}.${randomUUID()}.tmp`,
  }));
  const replaced = [];
  try {
    for (const item of files) {
      mkdirSync(dirname(item.file), { recursive: true });
      writeFileSync(item.temporary, item.text, { mode: 0o600, flag: 'wx' });
    }
    for (const item of files) {
      renameSync(item.temporary, item.file);
      replaced.push(item);
    }
  } catch (error) {
    for (const item of replaced.reverse()) {
      try {
        if (item.before === null) rmSync(item.file);
        else {
          writeFileSync(item.temporary, item.before, { mode: 0o600 });
          renameSync(item.temporary, item.file);
        }
      } catch (rollback) {
        throw new AggregateError([error, rollback], 'Settings could not be saved or restored. Check both settings files before restarting mission control.');
      }
    }
    throw error;
  } finally {
    for (const item of files) rmSync(item.temporary, { force: true });
  }
  return { updatedAt: new Date().toISOString() };
}

// A Save is the whole screen every time: it writes both files, reads them back, and fails
// unless the read-back is the choice it was given. Nothing is skipped for looking unchanged,
// because a Save that writes nothing leaves the operator with no record of the press.
export function saveSettingsChoice(
  choice: Choice,
  { models, paths = settingsPaths(), read = readSettings }: { models: Model[]; paths?: SettingsPaths; read?: typeof readSettings },
) {
  const modelIds = models.map(model => model.id);
  const { updatedAt } = saveSettings(choice, { models, paths });
  const saved = read({ paths, modelIds });
  if (!picksEqual(saved, choice)) throw new Error('The models did not read back as written. Check both settings files before the next run.');
  return { choice: saved, updatedAt, wrote: true };
}
