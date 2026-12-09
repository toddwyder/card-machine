import { createServer } from 'node:http';
import type { Server } from 'node:http';
import { mkdirSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { expect, test } from '@playwright/test';
import { credentialPathOf, fingerprint, hostKeys, publicState, seal, takeIn, writePublicState } from '../../scripts/server/secret-zero.ts';
import type { Slot } from '../../scripts/server/secret-zero.ts';
import { SEAL_SPEC_ENVIRONMENT, SEAL_SPEC_ROOT } from './seal-box.ts';

const SLOT = 'executor-machine/op-sa-token';
const FILLED = 'executor-verifier/op-sa-token';
const TOKEN = 'ops_DUMMY-not-a-real-token-browser-0123456789';
const SIGNED_IN = { 'tailscale-user-login': 'toddwyder@gmail.com' };

const drop = SEAL_SPEC_ENVIRONMENT.SEAL_DROP_DIRECTORY;
const credstore = join(SEAL_SPEC_ROOT, 'credstore');
const slots: Record<string, Slot> = {
  [SLOT]: { name: 'test-machine', file: 'test.machine.cred', why: 'a test reader' },
  [FILLED]: { name: 'test-verifier', file: 'test.verifier.cred', why: 'another test reader' },
};
const credential = (name: string): string => credentialPathOf(slots[name]!, credstore);
// The real save encrypts with systemd-creds as root; here a 0400 file stands in for the ciphertext.
const save = (slot: Slot, plaintext: string): void => {
  writeFileSync(credentialPathOf(slot, credstore), plaintext, { mode: 0o400 });
};

test.beforeEach(() => {
  for (const owned of ['public.json', 'sealed', 'credstore', 'keys']) rmSync(join(SEAL_SPEC_ROOT, owned), { recursive: true, force: true });
  mkdirSync(credstore, { recursive: true });
  mkdirSync(drop, { recursive: true });
  const keys = hostKeys(join(SEAL_SPEC_ROOT, 'keys'));
  writePublicState(SEAL_SPEC_ENVIRONMENT.SEAL_PUBLIC_FILE, publicState(keys, slots, credstore));
});

const keysOf = () => hostKeys(join(SEAL_SPEC_ROOT, 'keys'));
const groups = (digest: string): string => Array.from({ length: 8 }, (_, index) => digest.slice(index * 8, index * 8 + 8)).join(' ');

test.describe('signed in through the tailnet', () => {
  test.use({ extraHTTPHeaders: SIGNED_IN });

  test('seals a token in the browser, root opens it, and the token appears nowhere else', async ({ page }) => {
    const seen: string[] = [];
    page.on('request', request => seen.push(`${request.url()} ${request.postData() ?? ''}`));
    page.on('console', message => seen.push(message.text()));
    page.on('pageerror', error => seen.push(error.message));
    const responses: Promise<string>[] = [];
    page.on('response', response => responses.push(response.text().catch(() => '')));

    await page.goto('./seal');
    await expect(page.getByRole('heading', { name: 'Seal a token to this box' })).toBeVisible();
    await expect(page.locator('#fingerprint')).toHaveText(groups(fingerprint(keysOf().publicKey)));
    await expect(page.getByRole('heading', { name: SLOT })).toBeVisible();

    const field = page.locator(`#secret-${SLOT.replaceAll('/', '-')}`);
    expect(await field.getAttribute('type')).toBe('password');
    await field.fill(TOKEN);
    await page.getByRole('button', { name: 'Seal and send' }).first().click();
    await expect(page.getByRole('status').filter({ hasText: 'Received' })).toBeVisible();
    await expect(field).toHaveValue('');

    const waiting = readdirSync(drop);
    expect(waiting).toEqual([`web-${SLOT.replaceAll('/', '--')}.json`]);
    expect(readFileSync(join(drop, waiting[0]!), 'utf8').includes(TOKEN)).toBe(false);
    expect(statSync(join(drop, waiting[0]!)).mode & 0o777).toBe(0o600);
    const taken = takeIn({ keys: keysOf(), directory: drop, slots, credstore, save });
    expect(taken.refused).toEqual([]);
    expect(taken.taken.map(entry => entry.slot)).toEqual([SLOT]);
    expect(readFileSync(credential(SLOT), 'utf8')).toBe(TOKEN);
    expect(statSync(credential(SLOT)).mode & 0o777).toBe(0o400);

    expect([...seen, ...(await Promise.all(responses)), await page.content()].some(text => text.includes(TOKEN))).toBe(false);
  });

  test('a second send is refused, and a filled slot cannot be sent to', async ({ page }) => {
    await page.goto('./seal');
    const field = page.locator(`#secret-${SLOT.replaceAll('/', '-')}`);
    const button = page.getByRole('button', { name: 'Seal and send' }).first();
    await field.fill(TOKEN);
    await button.click();
    await expect(page.getByRole('status').filter({ hasText: 'Received' })).toBeVisible();
    await field.fill(`${TOKEN}-again`);
    await button.click();
    await expect(page.getByRole('status').filter({ hasText: 'already waiting' })).toBeVisible();
    expect(readdirSync(drop)).toHaveLength(1);
  });

  test('shows a slot that already holds a token as closed', async ({ page }) => {
    writeFileSync(credential(FILLED), 'already here');
    writePublicState(SEAL_SPEC_ENVIRONMENT.SEAL_PUBLIC_FILE, publicState(keysOf(), slots, credstore));
    await page.goto('./seal');
    await expect(page.locator(`#secret-${FILLED.replaceAll('/', '-')}`)).toBeDisabled();
    await expect(page.locator(`#secret-${SLOT.replaceAll('/', '-')}`)).toBeEnabled();
  });

  test('clears an unsubmitted dummy when the page is hidden', async ({ page }) => {
    await page.goto('./seal');
    const field = page.locator(`#secret-${SLOT.replaceAll('/', '-')}`);
    await field.fill(TOKEN);
    await page.evaluate(() => window.dispatchEvent(new PageTransitionEvent('pagehide', { persisted: true })));
    await expect(field).toHaveValue('');
    expect(readdirSync(drop)).toEqual([]);
  });

  test('the page is never cached and a script it did not ship cannot run', async ({ page }) => {
    const response = await page.goto('./seal');
    expect(response?.headers()['cache-control']).toBe('no-store, max-age=0');
    expect(response?.headers()['content-security-policy']).toContain("default-src 'none'");
    await expect(page.locator('#fingerprint')).not.toHaveText('loading');
    await page.addScriptTag({ content: 'window.__injected = true;' }).catch(() => undefined);
    expect(await page.evaluate(() => (window as unknown as { __injected?: boolean }).__injected)).toBeUndefined();
  });

  test('another site cannot post to the route, with or without a preflight', async ({ page }) => {
    const sibling: Server = createServer((_request, answer) => answer.end('<!doctype html><title>another site</title>'));
    await new Promise<void>(done => sibling.listen(0, 'localhost', done));
    try {
      const port = (sibling.address() as { port: number }).port;
      const target = new URL('api/seal', `http://127.0.0.1:${process.env.PORT ?? 4315}/control/`).href;
      await page.goto(`http://localhost:${port}/`);
      const envelope = JSON.stringify(seal(keysOf().publicKey, SLOT, TOKEN, slots));
      const outcome = await page.evaluate(async ({ address, body }) => {
        const results: string[] = [];
        const attempts: RequestInit[] = [
          { mode: 'no-cors', headers: { 'content-type': 'text/plain' } },
          { mode: 'cors', headers: { 'content-type': 'application/json', 'x-seal-request': '1' } },
        ];
        for (const init of attempts) {
          try {
            await fetch(address, { method: 'POST', body, ...init });
            results.push('sent');
          } catch {
            results.push('blocked');
          }
        }
        return results;
      }, { address: target, body: envelope });
      expect(outcome[1]).toBe('blocked');
      expect(outcome[0]).toBe('sent');
      expect(readdirSync(drop)).toEqual([]);
    } finally {
      sibling.close();
    }
  });
});

test('without the tailnet login the page and the key answer 403', async ({ page, request }) => {
  const response = await page.goto('./seal');
  expect(response?.status()).toBe(403);
  expect((await request.get('./api/seal/key')).status()).toBe(403);
});
