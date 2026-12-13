// The last step, and the one the whole rebuild was for: ubuntu stops holding root.
//
// /etc/sudoers.d/90-cloud-init-users said `ubuntu ALL=(ALL) NOPASSWD: ALL`. Every incident of 2, 5
// and 6 Dec had the same shape because of it: a proof, a scene harness, a builder and a workflow step
// all ran as ubuntu, so all of them could stop any unit, install a unit file over a live service, or
// take a port that a stopped service had freed. The fixes upstream of this file (the wrapper that
// refuses installed units, mission control leaving the operator's user manager, services running from
// root-owned releases) narrow what can be done. This removes the power itself.
//
// It is one-way and it is deliberate: it runs only when asked, on the box, as root. What ubuntu is
// left with is one sudoers rule naming one file, /usr/local/sbin/card-machine-host, whose verbs are
// `deploy`, `verify`, `restart <a live unit>` and `status <a live unit>`.
//
// Refuses to remove anything until the deploy path has answered: a box with no blanket grant and a
// broken host tool has no way to deploy and no way to fix itself from a login.
//
//   sudo pnpm run server:lockdown --apply

import { existsSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

import { grantsOf, isBlanketGrant } from './break-glass.ts';
import { HOST_TOOL as HOST_TOOL_CONSTANT, LOCKDOWN_FILE, PROXY_UNIT, RUNUSER, VIEW_UNIT } from './host.ts';

const HOST_TOOL = HOST_TOOL_CONSTANT;

const say = (line: string): void => {
  console.log(`server-lockdown: ${line}`);
};

const refuse = (reason: string): never => {
  console.error(`server-lockdown: ${reason}`);
  process.exit(1);
};

const asRoot = (attempt: string, command: string, args: string[]): string => {
  try {
    return execFileSync(command, args, { encoding: 'utf8', timeout: 30_000 }).trim();
  } catch (error) {
    return refuse(`${attempt} failed, so the deploy path is not proven and ubuntu keeps root: ${String(error)}`);
  }
};

const ubuntuSudoList = (): string => asRoot('reading what ubuntu may run', RUNUSER, ['-u', 'ubuntu', '--', 'sudo', '-n', '-ll']);

const main = (argv: string[]): void => {
  if (process.getuid?.() !== 0) refuse('run this as root: sudo pnpm run server:lockdown --apply');
  if (!argv.includes('--apply')) refuse('this is one-way. Pass --apply when you mean it.');

  if (!existsSync(LOCKDOWN_FILE)) {
    say(`${LOCKDOWN_FILE} is already gone`);
  } else {
    // Prove the path that replaces the blanket grant before deleting it. Both services, because a
    // half-proven tool would leave one of them unreachable from a deploy for ever.
    if (!existsSync(HOST_TOOL)) refuse(`${HOST_TOOL} is not installed, so nothing can deploy once the blanket grant is gone`);
    for (const unit of [PROXY_UNIT, VIEW_UNIT]) {
      const status = asRoot(`asking ${HOST_TOOL} about ${unit}`, HOST_TOOL, ['status', unit]);
      if (status === '') refuse(`${HOST_TOOL} status ${unit} answered nothing`);
      say(`${HOST_TOOL} status ${unit}: ${status.split('\n')[0]}`);
    }

    if (!grantsOf(ubuntuSudoList()).some(isBlanketGrant)) refuse('ubuntu does not hold the blanket grant any more; nothing to remove, and this is not the box this expected');

    asRoot(`removing ${LOCKDOWN_FILE}`, 'rm', ['-f', LOCKDOWN_FILE]);
    say(`${LOCKDOWN_FILE}: removed`);

    // Only root for any command without a password is the blanket grant. Break-glass's (ALL : ALL) ALL
    // asks Todd's password every time, so it stays; scripts/server/break-glass.ts says why.
    const after = ubuntuSudoList();
    if (grantsOf(after).some(isBlanketGrant)) {
      refuse(`ubuntu still holds the blanket grant after removing ${LOCKDOWN_FILE}; stop and look at /etc/sudoers`);
    }
    say('ubuntu no longer holds root. What is left:');
    for (const line of after.split('\n')) if (line.trim() !== '') say(`  ${line.trim()}`);
  }

  say('lockdown done. A deploy still works: sudo -n card-machine-host deploy.');
};

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) main(process.argv.slice(2));
