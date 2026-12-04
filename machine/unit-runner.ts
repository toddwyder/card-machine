// What a run unit needs to reach a model, and nothing more.
//
// PR 6 turns this into the code that starts a unit under its own Unix user with `bwrap`; PR 5a
// settles the part that decides what the unit's settings contain: a Command Code provider entry
// pointed at the loopback proxy and keyed with a token minted for that unit. The Command Code key
// itself never enters a settings file, an environment variable, or an agent's reach.

import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { proxyTokens, type ProxyTokens, type UnitToken } from './proxy-tokens.ts';

export const PROXY_PROVIDER_NAME = 'CommandCode';
export const DEFAULT_PROXY_URL = 'http://127.0.0.1:4477/v1';

export interface ProviderEntry {
  name: string;
  url: string;
  apiKey: string;
  models: string[];
}

export interface GeneratedSettings {
  customProviders: ProviderEntry[];
}

export interface SettingsInput {
  token: string;
  proxyUrl?: string;
  models?: string[];
}

/** The settings a unit reads: one provider, the proxy, the unit's own token. */
export function generatedSettings(input: SettingsInput): GeneratedSettings {
  return {
    customProviders: [
      {
        name: PROXY_PROVIDER_NAME,
        url: input.proxyUrl ?? DEFAULT_PROXY_URL,
        apiKey: input.token,
        models: input.models ?? [],
      },
    ],
  };
}

/** Writes the settings read-only-ish (`0600`) at `path`, creating its directory. */
export function writeGeneratedSettings(path: string, settings: GeneratedSettings): string {
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  writeFileSync(path, `${JSON.stringify(settings, null, 2)}\n`, { mode: 0o600 });
  return path;
}

export function mintUnitToken(unit: string, tokens: ProxyTokens = proxyTokens, ttlMs?: number): UnitToken {
  return tokens.mint(unit, ttlMs);
}

export function revokeUnitToken(unit: string, tokens: ProxyTokens = proxyTokens): number {
  return tokens.revokeUnit(unit);
}

/** The settings path a unit's agent reads, under the run's own directory. */
export function unitSettingsPath(runDirectory: string, unit: string): string {
  return join(runDirectory, 'agents', unit, 'settings.json');
}

/** Mint a token for `unit`, write its settings, and hand back the path and the token. */
export function settingsForUnit(
  runDirectory: string,
  unit: string,
  models: string[] = [],
  tokens: ProxyTokens = proxyTokens,
): { path: string; token: UnitToken } {
  const token = mintUnitToken(unit, tokens);
  const path = writeGeneratedSettings(unitSettingsPath(runDirectory, unit), generatedSettings({ token: token.token, models }));
  return { path, token };
}
