import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

const workflow = readFileSync(new URL('../.github/workflows/deploy-mission-control.yml', import.meta.url), 'utf8');

// The deploy step's report check: the workflow reads what the privileged tool wrote and refuses a
// report that is missing a field or that names a different commit than the proxy answers as. The
// tool itself is what fetches, builds, locks the tree to root and verifies the units; that half
// cannot run here because it restarts live services.
const runReport = (result: Record<string, unknown>, t: { after: (fn: () => void) => void }) => {
  const root = mkdtempSync(join(tmpdir(), 'deploy-report-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  writeFileSync(join(root, 'result.json'), JSON.stringify(result));
  return spawnSync(process.execPath, ['--input-type=module'], {
    cwd: root,
    encoding: 'utf8',
    input: workflowReportBlock(),
    env: { ...process.env, DEPLOY_RESULT: join(root, 'result.json') },
  });
};

const workflowReportBlock = (): string => {
  const opening = "node --input-type=module <<'NODE' >> \"$GITHUB_OUTPUT\"\n";
  const openingAt = workflow.indexOf(opening);
  assert.ok(openingAt >= 0, 'the deploy step must check the report it was handed');
  const closingAt = workflow.indexOf('\n          NODE', openingAt + opening.length);
  assert.ok(closingAt >= 0, 'the report check must end');
  return workflow
    .slice(openingAt + opening.length, closingAt)
    .split('\n')
    .map(line => (line.startsWith('          ') ? line.slice(10) : line))
    .join('\n');
};

const REPORT = {
  sha: 'b'.repeat(40),
  release: `/srv/card-machine/releases/${'b'.repeat(40)}`,
  buildId: 'new-build',
  proxyMainPid: 123,
  viewMainPid: 456,
  proxyRevision: 'b'.repeat(40),
  servedBuildId: 'new-build',
};

test('a deploy report becomes the job outputs the rest of the workflow reads', t => {
  const result = runReport(REPORT, t);
  assert.equal(result.status, 0, result.stderr);
  assert.ok(result.stdout.includes(`sha=${'b'.repeat(40)}`), result.stdout);
  assert.ok(result.stdout.includes('buildId=new-build'), result.stdout);
  assert.ok(result.stdout.includes('proxyMainPid=123'), result.stdout);
  assert.ok(result.stdout.includes('viewMainPid=456'), result.stdout);
});

test('a report that names another commit than the proxy answers as is refused', t => {
  const result = runReport({ ...REPORT, proxyRevision: 'a'.repeat(40) }, t);
  assert.notEqual(result.status, 0);
  assert.ok(result.stderr.includes('the proxy answers as'), result.stderr);
  assert.equal(result.stdout.includes('sha='), false, 'nothing is published for a refused deploy');
});

test('a report with no main process is not a deployment', t => {
  const result = runReport({ ...REPORT, viewMainPid: 0 }, t);
  assert.notEqual(result.status, 0);
  assert.ok(result.stderr.includes('no viewMainPid'), result.stderr);
});

test('a report with no build id is not a deployment', t => {
  const result = runReport({ ...REPORT, buildId: '' }, t);
  assert.notEqual(result.status, 0);
  assert.ok(result.stderr.includes('no buildId'), result.stderr);
});

test('the self-hosted deploy runs only on main, through the one privileged tool', () => {
  assert.ok(workflow.includes("if: github.ref == 'refs/heads/main'"), 'the deploy runs on main');
  assert.ok(workflow.includes('sudo -n /usr/local/sbin/card-machine-host deploy'), 'the deploy asks the host tool');
  assert.ok(!workflow.includes('pnpm'), 'the job builds nothing itself');
  assert.ok(!workflow.includes('install -m'), 'the job installs no unit files');
  assert.ok(!workflow.includes('systemctl restart'), 'the job restarts nothing itself');
  assert.ok(!workflow.includes('pull_request'), 'the deploy never runs for a pull request');
  // The move is a tested module rather than two lines of shell: it has to save a dirty checkout's
  // work instead of failing, and `scripts/server/deploy-checkout.test.ts` proves that on a fixture.
  // The module is read out of the commit being deployed, never run from the working tree: the step
  // that moves the checkout cannot live in the tree it is moving. Running it from the tree failed
  // the deploy of the very commit that introduced it (run 47614043455, "Cannot find module
  // /home/ubuntu/card-machine/scripts/server/deploy-checkout.ts").
  assert.ok(workflow.includes('git show "$DEPLOYED_SHA:scripts/server/deploy-checkout.ts" > "$mover"'), 'the deploy reads the mover from the deployed commit');
  assert.ok(workflow.includes('node "$mover" --sha "$DEPLOYED_SHA"'), 'the deploy moves the checkout to the deployed commit');
  // The mover is TypeScript, and node decides whether to strip types by the file's extension. A
  // `mktemp` name has none, so the step died with ERR_UNKNOWN_FILE_EXTENSION after a deploy that had
  // already published and restarted both services.
  assert.ok(workflow.includes('mover="$directory/deploy-checkout.ts"'), `the mover is extracted with a .ts name: ${workflow.includes('mover=$(mktemp)')}`);
  assert.ok(!workflow.includes('node scripts/server/deploy-checkout.ts'), 'the deploy never runs the mover out of the tree it is about to move');
  assert.ok(workflow.includes('git -c credential.helper= -c http.extraHeader= fetch'), 'the deploy fetches without credentials');
});
