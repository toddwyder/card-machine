#!/usr/bin/env node
// One-shot server migration for JUL-434, run by whoever lands PR 88:
// - Writes stage and verifier lines into ~/.agents/pstack-models.md matching roles.json today
// - Updates ~/home/docs/harness/mastra-code.md to reference ~/.agents/pstack-models.md and shipping-verifier
// - Installs card-machine-run-view.service and registers the self-hosted GitHub Actions runner for card-machine
// - Removes retired timers (card-machine-update, julia-disk-check, julia-update-report), memory-watch,
//   datasette-viewer, ~/.config/julia/lead-model*, and every Executor trial leftover (user, units, bins, dirs).

import { execFileSync } from 'node:child_process';
import { copyFileSync, existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = dirname(fileURLToPath(import.meta.url));
export const REPO_ROOT = resolve(HERE, '..');

export const STAGE_MODEL_LINES: ReadonlyArray<readonly [string, string]> = [
  ['build', 'commandcode/deepseek/deepseek-v4.1-flash'],
  ['babysit', 'commandcode/deepseek/deepseek-v4.1-flash'],
  ['shipping', 'commandcode/deepseek/deepseek-v4.1-flash'],
  ['shipping-verifier', 'openai/gpt-6.1-sol'],
  ['remediation', 'commandcode/deepseek/deepseek-v4.1-flash'],
  ['retro', 'commandcode/deepseek/deepseek-v4.1-flash'],
  ['memory', 'commandcode/deepseek/deepseek-v4.1-flash'],
];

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

export type MigrateOptions = {
  homeDir?: string;
  etcSystemdDir?: string;
  optDir?: string;
  varLibDir?: string;
  repoRoot?: string;
  liveSystem?: boolean;
};

export type MigrateReport = {
  modelsUpdated: string;
  harnessUpdated: boolean;
  unitsInstalled: string[];
  unitsRemoved: string[];
  filesRemoved: string[];
  runnerUnit: string;
};

export function upsertStageModelLines(existing: string): string {
  const lines = existing ? existing.replaceAll('\r', '').split('\n') : [];
  while (lines.length > 0 && lines[lines.length - 1] === '') lines.pop();
  const wanted = new Map(STAGE_MODEL_LINES.map(([k, v]) => [k.toLowerCase(), `${k}: ${v}`]));
  const seen = new Set<string>();
  const out: string[] = [];

  for (const line of lines) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith('#')) {
      out.push(line);
      continue;
    }
    const colon = trimmed.indexOf(':');
    if (colon <= 0) {
      out.push(line);
      continue;
    }
    const key = trimmed.slice(0, colon).trim().toLowerCase();
    if (wanted.has(key)) {
      out.push(wanted.get(key)!);
      seen.add(key);
    } else {
      out.push(line);
    }
  }

  for (const [key, value] of STAGE_MODEL_LINES) {
    if (!seen.has(key.toLowerCase())) {
      out.push(`${key}: ${value}`);
    }
  }
  return `${out.join('\n')}\n`;
}

export function updateHarnessDocContent(existing: string): string {
  return existing
    .replaceAll('`dashboard/config/roles.json` in `card-machine`', '`~/.agents/pstack-models.md`')
    .replaceAll('`dashboard/config/roles.json`', '`~/.agents/pstack-models.md`')
    .replaceAll('from `dashboard/config/roles.json`', 'from `~/.agents/pstack-models.md`')
    .replaceAll('Start a `poteto-agent` through the `subagent` tool with the `worker.md` kickoff first line. In Shipping, the verifier runs on the `shipping-verifier` role\'s model', 'Start `shipping-verifier` through the `subagent` tool with the `worker.md` kickoff first line. In Shipping, only `shipping-verifier` holds `post_verdict_check` and it runs on the `shipping-verifier` line in `~/.agents/pstack-models.md`');
}

function tryExec(cmd: string, args: string[]): void {
  try {
    execFileSync(cmd, args, { stdio: 'ignore' });
  } catch {}
}

function removeIfExists(target: string, removed: string[]): void {
  if (!existsSync(target)) return;
  rmSync(target, { recursive: true, force: true });
  removed.push(target);
}

function removeUnitAndWants(baseDir: string, unit: string, removed: string[]): void {
  for (const rel of [unit, join('default.target.wants', unit), join('timers.target.wants', unit), join('multi-user.target.wants', unit)]) {
    const full = join(baseDir, rel);
    if (existsSync(full)) {
      rmSync(full, { recursive: true, force: true });
      removed.push(full);
    }
  }
}

function runnerUnitContent(optDir: string): string {
  return [
    '[Unit]',
    'Description=GitHub Actions Runner (toddwyder-card-machine.card-machine-vps)',
    'After=network-online.target',
    '',
    '[Service]',
    `ExecStart=${join(optDir, 'card-machine', 'actions-runner', 'runsvc.sh')}`,
    'User=ubuntu',
    `WorkingDirectory=${join(optDir, 'card-machine', 'actions-runner')}`,
    'KillMode=process',
    'KillSignal=SIGTERM',
    'TimeoutStopSec=5min',
    '',
    '[Install]',
    'WantedBy=multi-user.target',
    '',
  ].join('\n');
}

export function migrateServer({
  homeDir = homedir(),
  etcSystemdDir = '/etc/systemd/system',
  optDir = '/opt',
  varLibDir = '/var/lib',
  repoRoot = REPO_ROOT,
  liveSystem = false,
}: MigrateOptions = {}): MigrateReport {
  const unitsInstalled: string[] = [];
  const unitsRemoved: string[] = [];
  const filesRemoved: string[] = [];

  // 1. Update ~/.agents/pstack-models.md
  const modelsPath = join(homeDir, '.agents', 'pstack-models.md');
  mkdirSync(dirname(modelsPath), { recursive: true });
  const currentModels = existsSync(modelsPath) ? readFileSync(modelsPath, 'utf8') : '';
  writeFileSync(modelsPath, upsertStageModelLines(currentModels));

  // 2. Update ~/home/docs/harness/mastra-code.md if present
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
  const runViewSrc = join(repoRoot, 'scripts', 'server', 'card-machine-run-view.service');
  const runViewDest = join(userSystemdDir, 'card-machine-run-view.service');
  if (existsSync(runViewSrc)) {
    copyFileSync(runViewSrc, runViewDest);
    unitsInstalled.push(runViewDest);
  }

  // 4. Remove retired user units
  for (const unit of RETIRED_USER_UNITS) {
    if (liveSystem) tryExec('systemctl', ['--user', 'disable', '--now', unit]);
    removeUnitAndWants(userSystemdDir, unit, unitsRemoved);
  }
  removeIfExists(join(userSystemdDir, 'datasette-viewer.service.d'), filesRemoved);

  // 5. Remove retired system units
  for (const unit of RETIRED_SYSTEM_UNITS) {
    if (liveSystem) tryExec('sudo', ['systemctl', 'disable', '--now', unit]);
    removeUnitAndWants(etcSystemdDir, unit, unitsRemoved);
  }

  // 6. Remove lead-model* and lead-role-models* files (keeping vercel-protection-bypass etc.)
  const juliaConfigDir = join(homeDir, '.config', 'julia');
  if (existsSync(juliaConfigDir)) {
    for (const entry of readdirSync(juliaConfigDir)) {
      if (entry.startsWith('lead-model') || entry.startsWith('lead-role-models')) {
        removeIfExists(join(juliaConfigDir, entry), filesRemoved);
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
    removeIfExists(target, filesRemoved);
  }
  if (liveSystem) {
    tryExec('sudo', ['userdel', '-r', 'executor-trial']);
  }

  // 8. Install self-hosted GitHub Actions runner unit for card-machine
  mkdirSync(etcSystemdDir, { recursive: true });
  const runnerUnitPath = join(etcSystemdDir, CARD_MACHINE_RUNNER_UNIT);
  if (liveSystem) {
    const runnerDir = join(optDir, 'card-machine', 'actions-runner');
    if (!existsSync(join(runnerDir, '.runner'))) {
      execFileSync('sudo', ['mkdir', '-p', runnerDir], { stdio: 'inherit' });
      execFileSync('sudo', ['chown', '-R', 'ubuntu:ubuntu', join(optDir, 'card-machine')], { stdio: 'inherit' });
      const token = execFileSync(
        'gh',
        ['api', '--method', 'POST', 'repos/toddwyder/card-machine/actions/runners/registration-token', '--jq', '.token'],
        { encoding: 'utf8' },
      ).trim();
      const runnerTarball = '/tmp/actions-runner-linux-x64.tar.gz';
      if (!existsSync(join(runnerDir, 'config.sh'))) {
        execFileSync('curl', ['-fsSL', '-o', runnerTarball, 'https://github.com/actions/runner/releases/latest/download/actions-runner-linux-x64-2.323.0.tar.gz'], { stdio: 'inherit' });
        execFileSync('tar', ['xzf', runnerTarball, '-C', runnerDir], { stdio: 'inherit' });
      }
      execFileSync(join(runnerDir, 'config.sh'), [
        '--unattended',
        '--replace',
        '--url', 'https://github.com/toddwyder/card-machine',
        '--token', token,
        '--name', 'card-machine-vps',
        '--labels', 'self-hosted,card-machine',
      ], { cwd: runnerDir, stdio: 'inherit' });
      execFileSync('sudo', [join(runnerDir, 'svc.sh'), 'install', 'ubuntu'], { cwd: runnerDir, stdio: 'inherit' });
      execFileSync('sudo', [join(runnerDir, 'svc.sh'), 'start'], { cwd: runnerDir, stdio: 'inherit' });
    }
    tryExec('systemctl', ['--user', 'daemon-reload']);
    tryExec('sudo', ['systemctl', 'daemon-reload']);
  } else {
    writeFileSync(runnerUnitPath, runnerUnitContent(optDir));
    unitsInstalled.push(runnerUnitPath);
  }

  return {
    modelsUpdated: modelsPath,
    harnessUpdated,
    unitsInstalled,
    unitsRemoved,
    filesRemoved,
    runnerUnit: runnerUnitPath,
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
