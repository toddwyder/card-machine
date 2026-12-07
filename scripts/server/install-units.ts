// Put the units and the releases on the box.
//
// Run as root from the provider console: `sudo pnpm run server:units`.
//
// It used to run as ubuntu with sudo, and it installed the proxy and mission control out of the
// checkout it stood in. That made the checkout a place where root could be reached: whoever could
// write `scripts/server/units/*.service` or `machine/*.ts` decided what ran as root and what the
// proxy executed. So the service units are no longer installed from a checkout at all. The one
// privileged tool does that, from a release it published from origin/main, and this script only
// asks it for a deploy.
//
// The runner is still installed here, because the runner is what runs the deploy: it cannot be
// published by the deploy.

import { spawnSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const REPOSITORY = resolve(import.meta.dirname, '..', '..');
const UNITS = join(REPOSITORY, 'scripts/server/units');
const SYSTEMD = '/etc/systemd/system';
const RUNNER_UNIT = 'actions.runner.toddwyder-card-machine.card-machine-vps.service';
const HOST_TOOL = '/usr/local/sbin/card-machine-host';
// The failure recorder this box used to carry. systemd's own start limit replaced it, so the
// installer removes it rather than leaving a root-run script nobody needs.
const SUPERSEDED_RECORDER_UNIT = 'card-service-failed@.service';
const SUPERSEDED_RECORDER_SCRIPT = '/usr/local/lib/card-service-failed.ts';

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
  run('install', ['-d', '-m', '0755', join(SYSTEMD, dropIn)]);
  run('install', ['-m', '0644', join(UNITS, dropIn, 'override.conf'), join(SYSTEMD, dropIn, 'override.conf')]);
  // The override carries the restart and user-bus settings these two older drop-ins added.
  for (const superseded of ['restart.conf', 'user-bus.conf']) {
    const path = join(SYSTEMD, dropIn, superseded);
    if (existsSync(path)) run('rm', ['-f', path]);
  }
  run('systemctl', ['daemon-reload']);
  run('systemctl', ['restart', RUNNER_UNIT]);
  say(`installed and restarted ${RUNNER_UNIT}`);
};

// systemd's own start limit replaced the failure recorder, so remove the copy an older install
// left on this box. A root-owned script left lying around is a thing that can be started again
// by accident; the units no longer name it.
const removeSupersededRecorder = (): void => {
  const unit = join(SYSTEMD, SUPERSEDED_RECORDER_UNIT);
  if (existsSync(unit)) run('rm', ['-f', unit]);
  if (existsSync(SUPERSEDED_RECORDER_SCRIPT)) run('rm', ['-f', SUPERSEDED_RECORDER_SCRIPT]);
  say('removed the superseded failure recorder, which the start limit replaced');
};

// Mission control used to live in the operator's user manager. That unit can be restarted by
// anything running as ubuntu, and this work removes that, so the stale user unit is retired by the
// one privileged tool during its deploy (it has to be, because only the deploy starts the system
// unit that takes the port). Nothing writes there again.
const main = (): void => {
  if (process.getuid?.() !== 0) {
    throw new Error('run this as root: sudo pnpm run server:units');
  }
  removeSupersededRecorder();
  installRunnerOverride();
  // The proxy and mission control are installed, enabled and restarted from origin/main by the one
  // privileged tool; there is no other path that puts a file in /etc/systemd/system. It also retires
  // the operator's old user unit, because only it can start the replacement that takes the port.
  run(HOST_TOOL, ['deploy']);
};

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) main();
