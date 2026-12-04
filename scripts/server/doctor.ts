// The server Doctor: what the box itself has to get right before the machine can run a card.
// These are not checkout checks — they read homes and skill folders on this machine — so they
// run here, on the box, rather than in CI.
//
// Run from a checkout as ubuntu: pnpm run server:doctor
import { checkHostSkills } from '../../checks/host-skills.ts';
import { checkNoHumanLogin } from '../../checks/no-human-login.ts';

const findings = [...checkHostSkills(), ...checkNoHumanLogin()];

if (findings.length === 0) {
  console.log('Server Doctor: no duplicate skills, and no server user holds a GitHub login.');
} else {
  for (const finding of findings) console.error(`${finding.path}: ${finding.message}`);
  console.error(`Server Doctor: ${String(findings.length)} findings.`);
  process.exitCode = 1;
}
