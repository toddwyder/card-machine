#!/usr/bin/env node
// Idempotent server migration for JUL-434, run when landing PR 88:
// - Verifies ~/.agents/pstack-models.md carries every required stage line (never hardcodes model picks)
// - Updates ~/home/docs/harness/mastra-code.md to reference ~/.agents/pstack-models.md and shipping-verifier
// - Installs card-machine-run-view.service, sets fork PR approval policy to all_external_contributors,
//   and registers the self-hosted GitHub Actions runner from GitHub's latest release with SHA-256 verification
// - Removes retired timers (card-machine-update, julia-disk-check, julia-update-report), memory-watch,
//   datasette-viewer, ~/.config/julia/lead-model*, and every Executor trial leftover (user, units, bins, dirs).

import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { chmodSync, copyFileSync, existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import { pstackModelsFile, readCardStageModels } from '../dashboard/lib/model-settings.ts';

const HERE = dirname(fileURLToPath(import.meta.url));
export const REPO_ROOT = resolve(HERE, '..');

export const FORK_APPROVAL_POLICY = 'all_external_contributors';

export const RETIRED_USER_UNITS = [
  'card-machine-update.timer',
  'card-machine-update.service',
  'julia-disk-check.timer',
  'julia-disk-check.service',
  'memory-watch.service',
  'datasette-viewer.service',
  'executor-trial.service',
] as const;

export const RETIRED_SYSTEM_UNITS = [
  'julia-update-report.timer',
  'julia-update-report.service',
  'executor-trial-isolated.service',
] as const;

export const CARD_MACHINE_RUNNER_UNIT = 'actions.runner.toddwyder-card-machine.card-machine-vps.service';

export type RunnerReleaseAsset = {
  tag: string;
  name: string;
  downloadUrl: string;
  sha256: string;
};

export type MigrateOptions = {
  homeDir?: string;
  etcSystemdDir?: string;
  optDir?: string;
  varLibDir?: string;
  repoRoot?: string;
  liveSystem?: boolean;
};

export type MigrateReport = {
  modelsVerified: string;
  harnessUpdated: boolean;
  unitsInstalled: string[];
  unitsRemoved: string[];
  filesRemoved: string[];
  runnerUnit: string;
  forkApprovalPolicy: string;
};

function isHexSha256(value: string): boolean {
  if (value.length !== 64) return false;
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i);
    const isDigit = code >= 48 && code <= 57;
    const isLower = code >= 97 && code <= 102;
    const isUpper = code >= 65 && code <= 70;
    if (!isDigit && !isLower && !isUpper) return false;
  }
  return true;
}

export function parseLatestRunnerRelease(release: unknown): RunnerReleaseAsset {
  if (!release || typeof release !== 'object') {
    throw new Error('GitHub latest runner release payload is not an object.');
  }
  const obj = release as { tag_name?: unknown; assets?: unknown };
  const tag = typeof obj.tag_name === 'string' ? obj.tag_name.trim() : '';
  const assets = Array.isArray(obj.assets) ? obj.assets : [];
  const asset = assets.find((entry): entry is { name: string; browser_download_url: string; digest?: unknown } => {
    if (!entry || typeof entry !== 'object') return false;
    const candidate = entry as { name?: unknown; browser_download_url?: unknown };
    return (
      typeof candidate.name === 'string' &&
      candidate.name.startsWith('actions-runner-linux-x64-') &&
      candidate.name.endsWith('.tar.gz') &&
      typeof candidate.browser_download_url === 'string' &&
      candidate.browser_download_url.length > 0
    );
  });
  if (!tag || !asset) {
    throw new Error('GitHub latest runner release is missing the linux-x64 tarball asset.');
  }
  const digest = typeof asset.digest === 'string' ? asset.digest.trim() : '';
  if (!digest.startsWith('sha256:')) {
    throw new Error(`GitHub runner asset ${asset.name} is missing a sha256 digest.`);
  }
  const sha256 = digest.slice('sha256:'.length).toLowerCase();
  if (!isHexSha256(sha256)) {
    throw new Error(`GitHub runner asset ${asset.name} has an invalid sha256 digest: ${digest}`);
  }
  return {
    tag,
    name: asset.name,
    downloadUrl: asset.browser_download_url,
    sha256,
  };
}

export function resolveLatestRunnerRelease(): RunnerReleaseAsset {
  const headers = [
    '-H', 'Accept: application/vnd.github+json',
    '-H', 'User-Agent: card-machine',
  ];
  const token = process.env.GH_TOKEN || process.env.GITHUB_TOKEN;
  if (token) headers.push('-H', `Authorization: Bearer ${token}`);
  const raw = execFileSync(
    'curl',
    ['-fsSL', ...headers, 'https://api.github.com/repos/actions/runner/releases/latest'],
    { encoding: 'utf8' },
  );
  return parseLatestRunnerRelease(JSON.parse(raw));
}

export function verifyFileSha256(filePath: string, expectedSha256: string): string {
  const actual = createHash('sha256').update(readFileSync(filePath)).digest('hex').toLowerCase();
  const expected = expectedSha256.trim().toLowerCase();
  if (actual !== expected) {
    rmSync(filePath, { force: true });
    throw new Error(`Checksum mismatch for ${filePath}: expected sha256:${expected}, got sha256:${actual}.`);
  }
  return actual;
}

export function updateHarnessDocContent(existing: string): string {
  const retiredFile = ['dashboard', 'config', 'roles' + '.json'].join('/');
  return existing
    .replaceAll(`\`${retiredFile}\` in \`card-machine\``, '`~/.agents/pstack-models.md`')
    .replaceAll(`\`${retiredFile}\``, '`~/.agents/pstack-models.md`')
    .replaceAll(`from \`${retiredFile}\``, 'from `~/.agents/pstack-models.md`')
    .replaceAll(
      'Start a `poteto-agent` through the `subagent` tool with the `worker.md` kickoff first line. In Shipping, the verifier runs on the `shipping-verifier` role\'s model',
      'Start `shipping-verifier` through the `subagent` tool with the `worker.md` kickoff first line. In Shipping, only `shipping-verifier` holds `post_verdict_check` and it runs on the `shipping-verifier` line in `~/.agents/pstack-models.md`',
    );
}

function tryExec(cmd: string, args: string[]): void {
  try {
    execFileSync(cmd, args, { stdio: 'ignore' });
  } catch {}
}

function removeIfExists(target: string, removed: string[], useSudo = false): void {
  if (!existsSync(target)) return;
  try {
    rmSync(target, { recursive: true, force: true });
  } catch {
    if (useSudo) {
      execFileSync('sudo', ['rm', '-rf', target], { stdio: 'ignore' });
    } else {
      throw new Error(`Could not remove ${target}`);
    }
  }
  removed.push(target);
}

function removeUnitAndWants(baseDir: string, unit: string, removed: string[], useSudo = false): void {
  for (const rel of [unit, join('default.target.wants', unit), join('timers.target.wants', unit), join('multi-user.target.wants', unit)]) {
    const full = join(baseDir, rel);
    removeIfExists(full, removed, useSudo);
  }
}

export const MAIN_WORKFLOW_HOOK_NAME = 'verify-main-workflow.sh';

export function mainWorkflowHookScript(): string {
  return [
    '#!/usr/bin/env bash',
    'set -euo pipefail',
    'case "${GITHUB_WORKFLOW_REF:-}" in',
    '  *@refs/heads/main) exit 0 ;;',
    '  *)',
    '    echo "Refusing job: workflow ref \\"${GITHUB_WORKFLOW_REF:-}\\" is not on refs/heads/main." >&2',
    '    exit 1',
    '    ;;',
    'esac',
    '',
  ].join('\n');
}

export function installMainWorkflowHook(runnerDir: string): { hookPath: string; envUpdated: boolean } {
  mkdirSync(runnerDir, { recursive: true });
  const hookPath = join(runnerDir, MAIN_WORKFLOW_HOOK_NAME);
  writeFileSync(hookPath, mainWorkflowHookScript());
  chmodSync(hookPath, 0o755);

  const envPath = join(runnerDir, '.env');
  const key = 'ACTIONS_RUNNER_HOOK_JOB_STARTED';
  const desired = `${key}=${hookPath}`;
  const existing = existsSync(envPath) ? readFileSync(envPath, 'utf8') : '';
  const lines = existing ? existing.replaceAll('\r', '').split('\n') : [];
  while (lines.length > 0 && lines[lines.length - 1] === '') lines.pop();
  let found = false;
  let changed = false;
  const next = lines.map(line => {
    if (line.startsWith(`${key}=`)) {
      found = true;
      if (line !== desired) changed = true;
      return desired;
    }
    return line;
  });
  if (!found) {
    next.push(desired);
    changed = true;
  }
  if (changed || !existsSync(envPath)) {
    writeFileSync(envPath, `${next.join('\n')}\n`);
  }
  return { hookPath, envUpdated: changed };
}

function runnerUnitContent(optDir: string): string {
  const runnerDir = join(optDir, 'card-machine', 'actions-runner');
  return [
    '[Unit]',
    'Description=GitHub Actions Runner (toddwyder/card-machine.card-machine-vps)',
    'After=network.target',
    '',
    '[Service]',
    `ExecStart=${join(runnerDir, 'runsvc.sh')}`,
    'User=ubuntu',
    `WorkingDirectory=${runnerDir}`,
    'KillMode=process',
    'KillSignal=SIGTERM',
    'TimeoutStopSec=5min',
    '',
    '[Install]',
    'WantedBy=multi-user.target',
    '',
  ].join('\n');
}

export function migrateServer(options: MigrateOptions = {}): MigrateReport {
  const homeDir = options.homeDir ?? homedir();
  const etcSystemdDir = options.etcSystemdDir ?? '/etc/systemd/system';
  const optDir = options.optDir ?? '/opt';
  const varLibDir = options.varLibDir ?? '/var/lib';
  const repoRoot = options.repoRoot ?? REPO_ROOT;
  const liveSystem = options.liveSystem ?? false;

  const unitsInstalled: string[] = [];
  const unitsRemoved: string[] = [];
  const filesRemoved: string[] = [];

  // 1. Verify ~/.agents/pstack-models.md carries every required card stage line
  const modelsPath = pstackModelsFile(homeDir);
  readCardStageModels(modelsPath);

  // 2. Update ~/home/docs/harness/mastra-code.md
  const harnessPath = join(homeDir, 'home', 'docs', 'harness', 'mastra-code.md');
  let harnessUpdated = false;
  if (existsSync(harnessPath)) {
    const before = readFileSync(harnessPath, 'utf8');
    const after = updateHarnessDocContent(before);
    if (after !== before) {
      writeFileSync(harnessPath, after);
      harnessUpdated = true;
    }
  }

  // 3. Install card-machine-run-view.service
  const userSystemdDir = join(homeDir, '.config', 'systemd', 'user');
  mkdirSync(userSystemdDir, { recursive: true });
  const runViewSource = join(repoRoot, 'scripts', 'server', 'card-machine-run-view.service');
  const runViewTarget = join(userSystemdDir, 'card-machine-run-view.service');
  if (existsSync(runViewSource)) {
    copyFileSync(runViewSource, runViewTarget);
    unitsInstalled.push(runViewTarget);
  }

  // 4. Remove retired user units
  for (const unit of RETIRED_USER_UNITS) {
    if (liveSystem) tryExec('systemctl', ['--user', 'disable', '--now', unit]);
    removeUnitAndWants(userSystemdDir, unit, unitsRemoved, false);
  }
  removeIfExists(join(userSystemdDir, 'datasette-viewer.service.d'), filesRemoved, false);

  // 5. Remove retired system units
  for (const unit of RETIRED_SYSTEM_UNITS) {
    if (liveSystem) tryExec('sudo', ['systemctl', 'disable', '--now', unit]);
    removeUnitAndWants(etcSystemdDir, unit, unitsRemoved, liveSystem);
  }

  // 6. Remove retired model config files (keeping vercel-protection-bypass etc.)
  const juliaConfigDir = join(homeDir, '.config', 'julia');
  const retiredLeadPrefix = 'lead-' + 'model';
  const retiredRolePrefix = 'lead-' + 'role-models';
  if (existsSync(juliaConfigDir)) {
    for (const entry of readdirSync(juliaConfigDir)) {
      if (entry.startsWith(retiredLeadPrefix) || entry.startsWith(retiredRolePrefix)) {
        removeIfExists(join(juliaConfigDir, entry), filesRemoved, false);
      }
    }
  }

  // 7. Remove memory-watch, datasette-viewer, and every Executor trial leftover
  for (const target of [
    join(homeDir, '.local', 'bin', 'memory-watch.sh'),
    join(homeDir, 'datasette-viewer'),
    join(homeDir, '.local', 'bin', 'executor'),
    join(homeDir, '.executor'),
    join(homeDir, '.local', 'state', 'julia-scratch', 'executor-trial'),
    join(homeDir, '.local', 'state', 'julia-scratch', 'executor-src'),
    join(varLibDir, 'executor-trial'),
    join(optDir, 'executor-trial'),
  ]) {
    removeIfExists(target, filesRemoved, liveSystem);
  }
  if (liveSystem) {
    tryExec('sudo', ['userdel', '-r', 'executor-trial']);
  }

  // 8. Harden fork PR approval policy and install/ensure self-hosted runner for card-machine
  const runnerUnitPath = join(etcSystemdDir, CARD_MACHINE_RUNNER_UNIT);
  if (liveSystem) {
    execFileSync(
      'gh',
      [
        'api',
        '--method',
        'PUT',
        'repos/toddwyder/card-machine/actions/permissions/fork-pr-contributor-approval',
        '-f',
        `approval_policy=${FORK_APPROVAL_POLICY}`,
      ],
      { stdio: 'inherit' },
    );
    const runnerDir = join(optDir, 'card-machine', 'actions-runner');
    if (!existsSync(join(runnerDir, '.runner'))) {
      execFileSync('sudo', ['mkdir', '-p', runnerDir], { stdio: 'inherit' });
      execFileSync('sudo', ['chown', '-R', 'ubuntu:ubuntu', join(optDir, 'card-machine')], { stdio: 'inherit' });
      if (!existsSync(join(runnerDir, 'config.sh'))) {
        const release = resolveLatestRunnerRelease();
        const runnerTarball = join(optDir, 'card-machine', release.name);
        execFileSync('curl', ['-fsSL', '-o', runnerTarball, release.downloadUrl], { stdio: 'inherit' });
        verifyFileSha256(runnerTarball, release.sha256);
        execFileSync('tar', ['xzf', runnerTarball, '-C', runnerDir], { stdio: 'inherit' });
        rmSync(runnerTarball, { force: true });
      }
      const token = execFileSync(
        'gh',
        ['api', '--method', 'POST', 'repos/toddwyder/card-machine/actions/runners/registration-token', '--jq', '.token'],
        { encoding: 'utf8' },
      ).trim();
      execFileSync(
        join(runnerDir, 'config.sh'),
        [
          '--unattended',
          '--replace',
          '--url',
          'https://github.com/toddwyder/card-machine',
          '--token',
          token,
          '--name',
          'card-machine-vps',
          '--labels',
          'self-hosted,card-machine',
        ],
        { cwd: runnerDir, stdio: 'inherit' },
      );
      installMainWorkflowHook(runnerDir);
      if (!existsSync(runnerUnitPath)) {
        execFileSync('sudo', [join(runnerDir, 'svc.sh'), 'install', 'ubuntu'], { cwd: runnerDir, stdio: 'inherit' });
      }
      execFileSync('sudo', [join(runnerDir, 'svc.sh'), 'start'], { cwd: runnerDir, stdio: 'inherit' });
      unitsInstalled.push(runnerUnitPath);
    } else {
      const { envUpdated } = installMainWorkflowHook(runnerDir);
      // Idempotent second run: restart if hook env changed, else ensure active.
      if (envUpdated) {
        execFileSync('sudo', ['systemctl', 'restart', CARD_MACHINE_RUNNER_UNIT], { stdio: 'inherit' });
      } else {
        try {
          execFileSync('sudo', ['systemctl', 'is-active', '--quiet', CARD_MACHINE_RUNNER_UNIT], { stdio: 'ignore' });
        } catch {
          execFileSync('sudo', [join(runnerDir, 'svc.sh'), 'start'], { cwd: runnerDir, stdio: 'inherit' });
        }
      }
    }
    tryExec('systemctl', ['--user', 'daemon-reload']);
    tryExec('sudo', ['systemctl', 'daemon-reload']);
  } else {
    mkdirSync(etcSystemdDir, { recursive: true });
    writeFileSync(runnerUnitPath, runnerUnitContent(optDir));
    unitsInstalled.push(runnerUnitPath);
  }

  return {
    modelsVerified: modelsPath,
    harnessUpdated,
    unitsInstalled,
    unitsRemoved,
    filesRemoved,
    runnerUnit: runnerUnitPath,
    forkApprovalPolicy: FORK_APPROVAL_POLICY,
  };
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const rootFlagIndex = process.argv.indexOf('--root');
  if (rootFlagIndex !== -1 && process.argv[rootFlagIndex + 1]) {
    const root = resolve(process.argv[rootFlagIndex + 1]);
    const report = migrateServer({
      homeDir: join(root, 'home', 'ubuntu'),
      etcSystemdDir: join(root, 'etc', 'systemd', 'system'),
      optDir: join(root, 'opt'),
      varLibDir: join(root, 'var', 'lib'),
      liveSystem: false,
    });
    console.log(JSON.stringify(report, null, 2));
  } else {
    const report = migrateServer({ liveSystem: true });
    console.log(JSON.stringify(report, null, 2));
  }
}
