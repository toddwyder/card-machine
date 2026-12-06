// The server Doctor: what the box itself has to get right before the machine can run a card.
// These are not checkout checks — they read homes and skill folders on this machine — so they
// run here, on the box, rather than in CI.
//
// Run from a checkout as ubuntu: pnpm run server:doctor
//
// The login check runs as its own process: it re-enters itself through `sudo -n` so it can read
// every home, including `/root` and the homes other users own. Called in-process it would only see
// the homes whoever ran the Doctor can open, and say the box is clean while it is not.
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { checkHostSkills } from '../../checks/host-skills.ts';
import { readLeftovers } from '../../checks/leftovers.ts';
import { readServiceHealth } from '../../checks/service-health.ts';

const LOGIN_CHECK = fileURLToPath(new URL('../../checks/no-human-login.ts', import.meta.url));

const skillFindings = checkHostSkills();
for (const finding of skillFindings) console.error(`${finding.path}: ${finding.message}`);

const health = readServiceHealth();
for (const finding of health.findings) console.error(`${finding.path}: ${finding.message}`);

// A hand-run unit or an empty slice is an experiment someone forgot. It is not a checkout problem,
// so it is read here, and it is the one finding a merge left behind for two hours on 6 Dec.
const leftovers = readLeftovers();
for (const finding of leftovers.findings) console.error(`${finding.path}: ${finding.message}`);

const login = spawnSync(process.execPath, [LOGIN_CHECK], { stdio: 'inherit' });

// 0 is clean and 1 is findings; anything else means the check itself did not run, which is not a
// clean box either.
const loginPassed = login.status === 0;
if (login.status !== 0 && login.status !== 1) {
  console.error(`Server Doctor: the login check did not finish (status ${String(login.status)}).`);
}

const clean = skillFindings.length === 0 && health.findings.length === 0 && leftovers.findings.length === 0 && loginPassed && login.status === 0;
if (clean) {
  console.log('Server Doctor: no duplicate skills, every long-lived service is up and carries a start limit that stops a crash loop, neither systemd manager holds a hand-run unit or an empty slice, and no server user holds a GitHub login.');
} else {
  console.error(
    `Server Doctor: ${String(skillFindings.length)} skill findings, ${String(health.findings.length)} service findings, ${String(leftovers.findings.length)} leftover findings, and the login check ${loginPassed ? 'passed' : 'found a login'}.`,
  );
  process.exitCode = 1;
}
