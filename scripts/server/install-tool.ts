// Root's repair step: make sure the installed deploy tool is the loader this release contains.
//
// It runs as root before the proxy starts, from `ExecStartPre=+` in the proxy's unit. systemd's `+`
// means "run this one line as root" even though the service itself runs as card-machine, so this is
// a root write that happens without a person, on a start nobody has to arrange: a deploy restarts
// the unit, a reboot starts it, and a crash restart starts it again.
//
// It is the answer to the one failure the deploy cannot repair by merging. If the installed file is
// missing, half written, or from a release the box no longer has, no deploy can run, so no merge can
// fix it. This step puts the loader from the serving release back, and the next deploy runs.
//
// Three rules, because this runs on every start of the proxy:
//   - it never fails the unit. A repair that cannot be made must not become an outage, so every
//     failure is printed and swallowed.
//   - it writes beside the file and renames, so a reader never sees a half written tool.
//   - it asks the new file to answer its handshake before the rename. A loader that cannot find a
//     payload is not an improvement on the one already in place.
//
// What it will not do: it does not write anything but this one path, from this one source inside the
// release. The source is the release's own `scripts/server/loader.ts`, which came from origin/main.

import { spawnSync } from 'node:child_process';
import { readFileSync, realpathSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

export const CURRENT = '/srv/card-machine/current';
export const LOADER = join(CURRENT, 'scripts', 'server', 'loader.ts');
export const TOOL = '/usr/local/lib/card-machine/host.ts';
export const HANDSHAKE = '--handshake';
export const HANDSHAKE_ANSWER = 'ok';

export type InstallResult = { changed: boolean; why?: string };

// Kept as a value so a test can answer for a tool path it is allowed to write. The default is the
// only one that runs on the box: node, the new copy, the handshake.
type Execute = (command: string, args: string[]) => { status: number | null; stdout?: string | null };

const runSync = (command: string, args: string[]): { status: number | null; stdout: string } =>
  spawnSync(command, args, { encoding: 'utf8', timeout: 20_000 });

const readOrEmpty = (path: string): string => {
  try {
    return readFileSync(path, 'utf8');
  } catch {
    return '';
  }
};

/**
 * Put `loader` at `tool` when they differ, and only after the new copy answers.
 *
 * The temporary file is named with a `.ts` ending: node decides whether to strip types by the file's
 * extension, and a name without one is a file node refuses to read at all.
 */
export const installTool = (
  loader: string = LOADER,
  tool: string = TOOL,
  node: string = process.execPath,
  execute: Execute = runSync,
): InstallResult => {
  const source = readFileSync(loader, 'utf8');
  if (readOrEmpty(tool) === source) return { changed: false };
  const beside = `${tool}.next.ts`;
  rmSync(beside, { force: true });
  writeFileSync(beside, source, { mode: 0o644 });
  const answer = execute(node, [beside, HANDSHAKE]);
  const said = (answer.stdout ?? '').trim();
  if (answer.status !== 0 || said !== HANDSHAKE_ANSWER) {
    rmSync(beside, { force: true });
    throw new Error(`the loader in ${loader} answered "${said}" with status ${String(answer.status)}`);
  }
  renameSync(beside, tool);
  return { changed: true, why: loader };
};

const main = (): number => {
  try {
    const result = installTool();
    if (result.changed) console.error(`card-machine-host: installed the deploy tool from ${result.why ?? LOADER}`);
  } catch (error) {
    // Loud, and never fatal: the proxy is what the operator's own session runs through, and a box
    // that cannot repair its tool is still a box that serves.
    console.error(`card-machine-host: kept the installed deploy tool: ${(error as Error).message}`);
  }
  return 0;
};

// How the repair line invokes this file is the reason for the realpath here: the unit names
// /srv/card-machine/current/scripts/server/install-tool.ts, and `current` is a symlink, so comparing
// the argument to import.meta.filename (which node reports with symlinks resolved) was false. The
// script then did nothing at all and exited 0, which reads exactly like a repair that had nothing to
// do. It is also the shape of failure this whole change exists to remove: a silent no-op that looks
// like success.
export const invokedAs = (argv: string[] = process.argv): string => {
  const entry = argv[1];
  if (entry === undefined) return '';
  try {
    return realpathSync(entry);
  } catch {
    return entry;
  }
};

if (invokedAs() === import.meta.filename) {
  process.exitCode = main();
}
