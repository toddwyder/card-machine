import assert from 'node:assert/strict';
import test from 'node:test';
import { mkdtempSync, readFileSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ProxyTokens } from './proxy-tokens.ts';
import { generatedSettings, mintUnitToken, revokeUnitToken, settingsForUnit, unitSettingsPath } from './unit-runner.ts';

test('generated settings point the Command Code line at the proxy with a unit token', () => {
  const tokens = new ProxyTokens();
  const minted = mintUnitToken('card-run-1-owner-1', tokens);
  const settings = generatedSettings({ token: minted.token, models: ['deepseek/deepseek-v4.1-flash'] });

  assert.equal(settings.customProviders.length, 1);
  const provider = settings.customProviders[0]!;
  assert.equal(provider.name, 'CommandCode');
  assert.equal(provider.url, 'http://127.0.0.1:4477/v1');
  assert.equal(provider.apiKey, minted.token);
  assert.deepEqual(provider.models, ['deepseek/deepseek-v4.1-flash']);
  assert.equal(tokens.check(provider.apiKey)?.unit, 'card-run-1-owner-1');
});

test('the settings file sits under the run and its unit, and carries no upstream key', (t) => {
  const root = mkdtempSync(join(tmpdir(), 'card-settings-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const tokens = new ProxyTokens();

  const { path, token } = settingsForUnit(root, 'card-run-1-verifier-lane-a', [], tokens);
  assert.equal(path, unitSettingsPath(root, 'card-run-1-verifier-lane-a'));
  assert.equal(statSync(path).mode & 0o777, 0o600);

  const text = readFileSync(path, 'utf8');
  assert.ok(!text.includes('api.commandcode.ai'));
  const written = JSON.parse(text) as { customProviders: { apiKey: string; url: string }[] };
  assert.equal(written.customProviders[0]?.apiKey, token.token);
  assert.equal(written.customProviders[0]?.url, 'http://127.0.0.1:4477/v1');
});

test('revoking a unit takes its token with it', () => {
  const tokens = new ProxyTokens();
  const minted = mintUnitToken('card-run-1-janitor', tokens);
  assert.equal(tokens.check(minted.token)?.unit, 'card-run-1-janitor');
  assert.equal(revokeUnitToken('card-run-1-janitor', tokens), 1);
  assert.equal(tokens.check(minted.token), null);
});
