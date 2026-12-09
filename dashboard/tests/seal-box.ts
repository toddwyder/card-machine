import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, join } from 'node:path';

const PREFIX = 'seal-spec-';

// Playwright loads the config in its runner and again in each worker, so the root is made once and handed
// on through the environment: the server the runner starts and the spec in the worker see the same one.
const root = process.env.SEAL_SPEC_ROOT ?? mkdtempSync(join(tmpdir(), PREFIX));
process.env.SEAL_SPEC_ROOT = root;

export const SEAL_SPEC_ROOT = root;
export const SEAL_SPEC_ENVIRONMENT = {
  SEAL_PUBLIC_FILE: join(SEAL_SPEC_ROOT, 'public.json'),
  SEAL_DROP_DIRECTORY: join(SEAL_SPEC_ROOT, 'sealed'),
};

export default function removeSealSpecRoot(): void {
  if (dirname(SEAL_SPEC_ROOT) === tmpdir() && basename(SEAL_SPEC_ROOT).startsWith(PREFIX)) {
    rmSync(SEAL_SPEC_ROOT, { recursive: true, force: true });
  }
}
