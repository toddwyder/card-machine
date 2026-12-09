// The server Doctor: what the box itself has to get right before the machine can run a card.
// These are not checkout checks — they read homes and skill folders on this machine — so they
// run here, on the box, rather than in CI.
//
// Run on the box as root: sudo pnpm run server:doctor
//
// It has to be root: it reads every home, including `/root` and the homes other users own. Run as a
// person it would check only what that person can open and call the box clean. This box has no
// password to `sudo` with, so that root is the provider console, not a login.
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { checkHostSkills } from '../../checks/host-skills.ts';
import { readLeftovers } from '../../checks/leftovers.ts';
import { readServiceHealth } from '../../checks/service-health.ts';

const LOGIN_CHECK = fileURLToPath(new URL('../../checks/no-human-login.ts', import.meta.url));
const KEY_CHECK = fileURLToPath(new URL('../../checks/no-live-keys.ts', import.meta.url));

const skillFindings = checkHostSkills();
for (const finding of skillFindings) console.error(`${finding.path}: ${finding.message}`);

const health = readServiceHealth();
for (const finding of health.findings) console.error(`${finding.path}: ${finding.message}`);

// A hand-run unit or an empty slice is an experiment someone forgot. It is not a checkout problem,
// so it is read here, and it is the one finding a merge left behind for two hours on 6 Dec.
const leftovers = readLeftovers();
for (const finding of leftovers.findings) console.error(`${finding.path}: ${finding.message}`);

const login = spawnSync(process.execPath, [LOGIN_CHECK], { stdio: 'inherit' });

// Every key the machine uses lives in 1Password. A key on disk, in an image, in git history or in
// a stored transcript is a copy nobody rotates, and it is the one thing a rebuild cannot remove
// after the fact (JUL-314). It reads whole homes and every image on the daemon, so it is slow on
// purpose and runs here rather than on every push.
const keys = spawnSync(process.execPath, [KEY_CHECK], { stdio: 'inherit' });

// 0 is clean and 1 is findings; anything else means the check itself did not run, which is not a
// clean box either.
const loginPassed = login.status === 0;
if (login.status !== 0 && login.status !== 1) {
  console.error(`Server Doctor: the login check did not finish (status ${String(login.status)}).`);
}

const keysPassed = keys.status === 0;
if (keys.status !== 0 && keys.status !== 1) {
  console.error(`Server Doctor: the key check did not finish (status ${String(keys.status)}).`);
}

const clean =
  skillFindings.length === 0 &&
  health.findings.length === 0 &&
  leftovers.findings.length === 0 &&
  loginPassed &&
  login.status === 0 &&
  keysPassed;
if (clean) {
  console.log('Server Doctor: no duplicate skills, every long-lived service is up and carries a start limit that stops a crash loop, neither systemd manager holds a hand-run unit or an empty slice, no server user holds a GitHub login, and no live key sits outside 1Password.');
} else {
  console.error(
    `Server Doctor: ${String(skillFindings.length)} skill findings, ${String(health.findings.length)} service findings, ${String(leftovers.findings.length)} leftover findings, the login check ${loginPassed ? 'passed' : 'found a login'}, and the key check ${keysPassed ? 'passed' : 'found a live key'}.`,
  );
  process.exitCode = 1;
}
