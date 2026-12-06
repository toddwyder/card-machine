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
// The failure recorder this box used to carry. systemd's own start limit replaced it, so the
// installer removes it rather than leaving a root-run script nobody needs.
const SUPERSEDED_RECORDER_UNIT = 'card-service-failed@.service';
const SUPERSEDED_RECORDER_SCRIPT = '/usr/local/lib/card-service-failed.ts';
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
  const superseded = join(USER_UNIT_DIRECTORY, SUPERSEDED_RECORDER_UNIT);
  if (existsSync(superseded)) run('rm', ['-f', superseded]);
  run('systemctl', ['--user', 'daemon-reload']);
  run('systemctl', ['--user', 'enable', RUN_VIEW_UNIT]);
  run('systemctl', ['--user', 'restart', RUN_VIEW_UNIT]);
  say(`installed and restarted ${RUN_VIEW_UNIT}`);
};

// systemd's own start limit replaced the failure recorder, so remove the copy an older install
// left on this box. A root-owned script left lying around is a thing that can be started again
// by accident; the units no longer name it.
const removeSupersededRecorder = (): void => {
  const unit = join(SYSTEMD, SUPERSEDED_RECORDER_UNIT);
  if (existsSync(unit)) run('sudo', ['rm', '-f', unit]);
  if (existsSync(SUPERSEDED_RECORDER_SCRIPT)) run('sudo', ['rm', '-f', SUPERSEDED_RECORDER_SCRIPT]);
  say('removed the superseded failure recorder, which the start limit replaced');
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
  removeSupersededRecorder();
  installRunnerOverride();
  installRunView();
  installMastra();
};

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) main();
