// Install the units this machine runs, from the repository, so a kill comes back by itself.
//
// Run as ubuntu from a checkout: node scripts/server/install-units.ts (or pnpm run server:units)
// The GitHub runner is a system unit and needs sudo; mission control is ubuntu's user unit.

import { spawnSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const REPOSITORY = resolve(import.meta.dirname, '..', '..');
const UNITS = join(REPOSITORY, 'scripts/server/units');
const SYSTEMD = '/etc/systemd/system';
const RUNNER_UNIT = 'actions.runner.toddwyder-card-machine.card-machine-vps.service';
const MASTRA_UNIT = 'card-machine-mastra.service';
const RUN_VIEW_UNIT = 'card-machine-run-view.service';
const RECORDER_UNIT = 'card-service-failed@.service';
const RECORDER_SCRIPT = 'card-service-failed.ts';
const RECORDER_SCRIPT_PATH = '/usr/local/lib/card-service-failed.ts';
const USER_UNIT_DIRECTORY = join(process.env.XDG_CONFIG_HOME ?? join(homedir(), '.config'), 'systemd/user');

const say = (line: string): void => {
  console.log(line);
};

const run = (command: string, args: string[]): void => {
  const result = spawnSync(command, args, { stdio: 'inherit' });
  if (result.status !== 0) {
    throw new Error(`${command} ${args.join(' ')} exited ${String(result.status)}`);
  }
};

const installRunnerOverride = (): void => {
  const dropIn = `${RUNNER_UNIT}.d`;
  run('sudo', ['install', '-d', '-m', '0755', join(SYSTEMD, dropIn)]);
  run('sudo', ['install', '-m', '0644', join(UNITS, dropIn, 'override.conf'), join(SYSTEMD, dropIn, 'override.conf')]);
  // The override carries the restart and user-bus settings these two older drop-ins added.
  for (const superseded of ['restart.conf', 'user-bus.conf']) {
    const path = join(SYSTEMD, dropIn, superseded);
    if (existsSync(path)) run('sudo', ['rm', '-f', path]);
  }
  run('sudo', ['systemctl', 'daemon-reload']);
  run('sudo', ['systemctl', 'restart', RUNNER_UNIT]);
  say(`installed and restarted ${RUNNER_UNIT}`);
};

const installRunView = (): void => {
  run('install', ['-D', '-m', '0644', join(UNITS, RUN_VIEW_UNIT), join(USER_UNIT_DIRECTORY, RUN_VIEW_UNIT)]);
  // OnFailure= only starts a unit in the unit's own manager, so the user manager needs the
  // recorder template too; the script it runs is the root-owned copy, which ubuntu can execute
  // and cannot write.
  run('install', ['-D', '-m', '0644', join(UNITS, RECORDER_UNIT), join(USER_UNIT_DIRECTORY, RECORDER_UNIT)]);
  run('systemctl', ['--user', 'daemon-reload']);
  run('systemctl', ['--user', 'enable', RUN_VIEW_UNIT]);
  run('systemctl', ['--user', 'restart', RUN_VIEW_UNIT]);
  say(`installed and restarted ${RUN_VIEW_UNIT}`);
};

// The recorder a crashed unit's OnFailure= names. systemd silently does nothing when that unit is
// missing, and the recorder runs as root, so it is installed root-owned outside the checkout rather
// than executed from a tree ubuntu can write. Node runs the TypeScript file directly, the same way
// card-machine-mastra.service starts machine/mastra-server.ts.
const installRecorder = (): void => {
  run('sudo', ['install', '-m', '0755', join(UNITS, RECORDER_SCRIPT), RECORDER_SCRIPT_PATH]);
  run('sudo', ['install', '-m', '0644', join(UNITS, RECORDER_UNIT), join(SYSTEMD, RECORDER_UNIT)]);
  say(`installed ${RECORDER_UNIT} and ${RECORDER_SCRIPT_PATH}`);
};

// The unit starts from the installed checkout, so the file it names is looked for there: this
// script may be run from a worktree that has a file the installed checkout does not have yet.
const INSTALLED_CHECKOUT = '/home/ubuntu/card-machine';

// The unit names machine/mastra-server.ts as its ExecStart, so it is installed now and enabled only
// once the file it starts is in the checkout the unit runs from.
const installMastra = (): void => {
  run('sudo', ['install', '-m', '0644', join(UNITS, MASTRA_UNIT), join(SYSTEMD, MASTRA_UNIT)]);
  run('sudo', ['systemctl', 'daemon-reload']);
  if (existsSync(join(INSTALLED_CHECKOUT, 'machine/mastra-server.ts'))) {
    run('sudo', ['systemctl', 'enable', MASTRA_UNIT]);
    run('sudo', ['systemctl', 'restart', MASTRA_UNIT]);
    say(`installed and restarted ${MASTRA_UNIT}`);
    return;
  }
  say(`installed ${MASTRA_UNIT} but did not enable it: machine/mastra-server.ts is not in this checkout yet`);
};

const main = (): void => {
  installRecorder();
  installRunnerOverride();
  installRunView();
  installMastra();
};

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) main();
