#!/usr/bin/env node
import { readFileSync } from 'node:fs';
import { execFile, execFileSync } from 'node:child_process';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { folderOwner } from './deletion-log.ts';
import { evaluateServerState, formatDryRun, formatReport, IN_USE_SPEC, type ServerSnapshot } from './server-in-use.ts';

const COLLECT_SCRIPT = `python3 - << 'PY'
import json, os, re, subprocess, time

def run(cmd):
    return subprocess.run(cmd, capture_output=True, text=True).stdout

def parse_units(cmd):
    out = []
    for line in run(cmd).splitlines():
        parts = line.split(None, 4)
        if len(parts) >= 4:
            out.append({'name': parts[0], 'load': parts[1], 'active': parts[2], 'sub': parts[3]})
    return out

def unit_files_by_state(scope):
    cmd = ['systemctl', 'list-unit-files', '--state=enabled', '--no-legend', '--plain']
    if scope == 'user':
        cmd.insert(1, '--user')
    return [line.split()[0] for line in run(cmd).splitlines() if line.strip()]

def last_changed_ms(path):
    # The newest change of the folder or anything inside it. A folder's own mtime ignores edits
    # to files within it, so it cannot say whether someone is working there.
    newest = None
    stack = [path]
    while stack:
        current = stack.pop()
        try:
            mtime = int(os.stat(current).st_mtime * 1000)
        except OSError:
            continue
        newest = mtime if newest is None else max(newest, mtime)
        if os.path.isdir(current) and not os.path.islink(current):
            try:
                stack.extend(os.path.join(current, name) for name in os.listdir(current))
            except OSError:
                pass
    return newest

def under(target, parent):
    return target == parent or target.startswith(parent.rstrip('/') + '/')

def process_uses(path):
    # Whether a running process works in the folder or holds a file inside it open. None means
    # /proc could not be read, which the check treats as in use.
    root = os.path.realpath(path)
    try:
        pids = [name for name in os.listdir('/proc') if name.isdigit()]
    except OSError:
        return None
    readable = 0
    for pid in pids:
        base = os.path.join('/proc', pid)
        try:
            os.stat(base)
        except OSError:
            continue
        readable += 1
        try:
            if under(os.path.realpath(os.readlink(os.path.join(base, 'cwd'))), root):
                return True
        except OSError:
            pass
        try:
            fds = os.listdir(os.path.join(base, 'fd'))
        except OSError:
            continue
        for fd in fds:
            try:
                if under(os.path.realpath(os.readlink(os.path.join(base, 'fd', fd))), root):
                    return True
            except OSError:
                pass
    return False if readable else None

def facts(path):
    return {'lastChangedMs': last_changed_ms(path), 'processUses': process_uses(path)}

def du_entries(base):
    if not os.path.isdir(base):
        return []
    items = []
    for name in sorted(os.listdir(base)):
        path = os.path.join(base, name)
        try:
            out = run(['du', '-sm', path]).strip()
            mb = int(out.split()[0]) if out else 0
        except Exception:
            mb = 0
        item = {'name': name, 'path': path, 'diskMb': mb, 'isDir': os.path.isdir(path)}
        item.update(facts(path))
        items.append(item)
    return items

# The operator's home, as the account running this check sees it. The check describes this
# machine's home, not a path copied from the one where it was written.
HOME = os.path.expanduser('~')

active_cards = []
runs_list = []
session_known = False
session_error = None
session_dir = os.environ.get('RUN_VIEW_SESSION_DIR', os.path.join(HOME, 'card-machine', '.artifacts', 'run-view'))
old_run_dir = os.environ.get('OLD_RUN_DIR', os.path.join(HOME, 'card-machine', '.artifacts', 'flow'))
record_path = os.path.join(session_dir, 'run.json')
LIVE_WITHIN_MS = 30000
try:
    if not os.path.exists(record_path):
        # Start has never run a card on this machine, so no card is running.
        session_known = True
    else:
        with open(record_path) as handle:
            record = json.load(handle)
        if not isinstance(record, dict) or not isinstance(record.get('card'), str):
            raise ValueError('the record names no card')
        # The session writes a beat every couple of seconds; a record with no beat and no end is a
        # run whose process is gone, so its folders are no longer kept for it.
        beat = record.get('heartbeatAt')
        live = not record.get('endedAt') and isinstance(beat, (int, float)) and time.time() * 1000 - beat < LIVE_WITHIN_MS
        session_known = True
        runs_list.append({'card': record['card'], 'status': str(record.get('status') or 'unknown'), 'ended': not live})
        if live:
            active_cards.append(record['card'])
except Exception as exc:
    # A record that cannot be read cannot say which card is running, so nothing is called ended.
    session_error = str(exc)
    session_known = False
    active_cards = []
    runs_list = []

ancestor_pids = set()
cur = os.getpid()
while cur > 1 and cur not in ancestor_pids:
    ancestor_pids.add(cur)
    try:
        stat = open(f'/proc/{cur}/stat').read()
        cur = int(stat[stat.rfind(')') + 2:].split()[1])
    except Exception:
        break

processes = []
ppid_of = {}
attached_pids = set()
for line in run(['ps', '-u', 'ubuntu', '-o', 'pid=,ppid=,rss=,args=']).splitlines():
    m = re.match(r'^\\s*(\\d+)\\s+(\\d+)\\s+(\\d+)\\s+(.*)$', line)
    if not m:
        continue
    pid, ppid, rss_kb, cmd = int(m.group(1)), int(m.group(2)), int(m.group(3)), m.group(4)
    ppid_of[pid] = ppid
    service_unit = None
    try:
        cg = open(f'/proc/{pid}/cgroup').read()
        matches = re.findall(r'([a-zA-Z0-9_.@-]+\\.service)', cg)
        if matches and matches[-1] != 'user@1000.service':
            service_unit = matches[-1]
    except Exception:
        pass
    attached = False
    if pid != os.getpid():
        try:
            attached = os.readlink(f'/proc/{pid}/fd/0').startswith(('/dev/pts/', '/dev/tty'))
        except Exception:
            pass
    if attached:
        attached_pids.add(pid)
    in_use_op = False
    if re.search(r'\\bop daemon\\b', cmd):
        try:
            cwd = os.readlink(f'/proc/{pid}/cwd')
            in_use_op = cwd == HOME or cwd == os.path.join(HOME, 'julia-builder')
        except Exception:
            pass
    processes.append({'pid': pid, 'ppid': ppid, 'rssKb': rss_kb, 'cmd': cmd, 'serviceUnit': service_unit, 'inUseOpDaemon': in_use_op, 'isSelfOrAncestor': pid in ancestor_pids, 'attachedToTerminal': attached})

operator_session = set(attached_pids)
for pid in list(ppid_of):
    walk = pid
    for _ in range(64):
        walk = ppid_of.get(walk)
        if not walk:
            break
        if walk in attached_pids:
            operator_session.add(pid)
            break
walk = None
for pid in attached_pids:
    walk = ppid_of.get(pid)
    while walk:
        operator_session.add(walk)
        walk = ppid_of.get(walk)
for proc in processes:
    proc['operatorSession'] = proc['pid'] in operator_session

checkouts = []
worktrees = []
seen_wt = set()
for name in sorted(os.listdir(HOME)):
    if not (name.startswith('julia-') or name.startswith('card-machine')):
        continue
    p = os.path.join(HOME, name)
    if os.path.isdir(p):
        out = run(['du', '-sm', p]).strip()
        mb = int(out.split()[0]) if out else 0
        checkouts.append({'path': p, 'diskMb': mb})
        for wline in run(['git', '-C', p, 'worktree', 'list', '--porcelain']).splitlines():
            if wline.startswith('worktree '):
                wp = wline.split(' ', 1)[1].strip()
                if wp not in seen_wt:
                    seen_wt.add(wp)
                    wout = run(['du', '-sm', wp]).strip() if os.path.exists(wp) else ''
                    wmb = int(wout.split()[0]) if wout else 0
                    entry = {'path': wp, 'diskMb': wmb}
                    if os.path.exists(wp):
                        entry.update(facts(wp))
                    worktrees.append(entry)

home_extras = []
for name in ('dist', '%ln'):
    p = os.path.join(HOME, name)
    if os.path.exists(p):
        out = run(['du', '-sm', p]).strip()
        mb = int(out.split()[0]) if out else 0
        home_extras.append({'name': name, 'path': p, 'diskMb': mb})

UNIT_DIRS = (os.path.join(HOME, '.config/systemd/user'), '/etc/systemd/user', '/etc/systemd/system',
             '/usr/lib/systemd/system', '/lib/systemd/system', '/usr/lib/systemd/user')
unit_files = {}
for unit_dir in UNIT_DIRS:
    for root, dirs, files in os.walk(unit_dir):
        # A .wants folder only holds links to units that live elsewhere.
        dirs[:] = sorted(name for name in dirs if not name.endswith(('.wants', '.requires')))
        for name in files:
            if not name.endswith(('.service', '.timer')):
                continue
            entry = {'file': os.path.join(root, name), 'values': {}, 'scope': 'user' if unit_dir.endswith('systemd/user') else 'system'}
            try:
                for line in open(entry['file'], errors='replace'):
                    line = line.strip()
                    for key in ('ExecStart', 'WorkingDirectory'):
                        if line.startswith(key + '=') and line[len(key) + 1:].strip():
                            entry['values'].setdefault(key, []).append(line[len(key) + 1:].strip())
            except Exception:
                continue
            unit_files.setdefault(name, entry)

# A unit's address can also come from a drop-in, so its text counts as the unit's own.
# systemd appends ExecStart lines and replaces WorkingDirectory, and an empty assignment
# clears what came before, so the drop-ins are read in order and applied the same way.
# systemd reads the lowest-priority unit folder first, so the last value applied is the one it obeys.
for unit_dir in reversed(UNIT_DIRS):
    for root, dirs, _files in os.walk(unit_dir):
        for drop_in_dir in sorted(d for d in dirs if d.endswith('.d')):
            entry = unit_files.get(drop_in_dir[:-2])
            if not entry:
                continue
            try:
                confs = sorted(os.listdir(os.path.join(root, drop_in_dir)))
            except OSError:
                continue
            for conf in confs:
                if not conf.endswith('.conf'):
                    continue
                try:
                    for line in open(os.path.join(root, drop_in_dir, conf), errors='replace'):
                        line = line.strip()
                        for key in ('ExecStart', 'WorkingDirectory'):
                            if not line.startswith(key + '='):
                                continue
                            value = line[len(key) + 1:].strip()
                            if not value:
                                entry['values'][key] = []
                            elif key == 'WorkingDirectory':
                                entry['values'][key] = [value]
                            else:
                                entry['values'].setdefault(key, []).append(value)
                except Exception:
                    continue

unit_files = {
    name: dict({'file': entry['file'], 'scope': entry['scope']}, **{key: ' '.join(vals) for key, vals in entry['values'].items() if vals})
    for name, entry in unit_files.items()
    if any(entry['values'].values())
}

print(json.dumps({
    'sessionKnown': session_known,
    'unitFiles': unit_files,
    'enabledUnits': sorted(set(unit_files_by_state('user') + unit_files_by_state('system'))),
    'sessionError': session_error,
    'activeCards': active_cards,
    'runs': runs_list,
    'userUnits': parse_units(['systemctl', '--user', 'list-units', '--type=service,timer', '--all', '--no-legend', '--plain']),
    'systemUnits': parse_units(['systemctl', 'list-units', '--type=service,timer', '--all', '--no-legend', '--plain']),
    'processes': processes,
    'checkouts': checkouts,
    'worktrees': worktrees,
    'scratchEntries': du_entries(os.path.join(HOME, '.local/state/julia-scratch')),
    'scratchCards': du_entries(os.path.join(HOME, '.local/state/julia-scratch/cards')),
    'builderArtifacts': du_entries(os.path.join(HOME, 'julia-builder/.artifacts')),
    'oldRunDir': old_run_dir,
    'oldRunEntries': du_entries(old_run_dir),
    'mastracodeEntries': du_entries(os.path.join(HOME, '.local/share/mastracode')),
    'homeExtras': home_extras,
}))
PY`;

type TargetOptions = { local: boolean; sshHost: string; sessionDir?: string | null };

type CollectOptions = {
  local?: boolean;
  sshHost?: string;
  sessionDir?: string | null;
  extraActiveCards?: string[];
};

type CleanOptions = { local?: boolean; sshHost?: string; logPath?: string };

// A cleanup script reads only these fields; an evaluation passed whole is accepted as it is.
type CleanupLeftover = {
  kind: string;
  name: string;
  pid?: number;
  file?: string;
  scope?: 'user' | 'system';
  rssMb?: number;
  diskMb?: number;
  reason?: string;
};

type CleanupTarget = {
  sessionKnown?: boolean;
  leftovers: CleanupLeftover[];
  [extra: string]: unknown;
};

function runTarget(script: string, { local, sshHost, sessionDir }: TargetOptions): string {
  const env = sessionDir ? { ...process.env, RUN_VIEW_SESSION_DIR: sessionDir } : process.env;
  if (local) {
    return execFileSync('bash', ['-s'], { input: script, encoding: 'utf8', maxBuffer: 16 * 1024 * 1024, env });
  }
  const remotePrefix = sessionDir ? `RUN_VIEW_SESSION_DIR=${JSON.stringify(sessionDir)} ` : '';
  return execFileSync('ssh', ['-o', 'BatchMode=yes', sshHost, `${remotePrefix}bash -s`], {
    input: script,
    encoding: 'utf8',
    maxBuffer: 16 * 1024 * 1024,
  });
}

async function runTargetAsync(script: string, { local, sshHost, sessionDir }: TargetOptions): Promise<string> {
  const env = sessionDir ? { ...process.env, RUN_VIEW_SESSION_DIR: sessionDir } : process.env;
  const cmd = local ? 'bash' : 'ssh';
  const args = local ? ['-s'] : ['-o', 'BatchMode=yes', sshHost, `${sessionDir ? `RUN_VIEW_SESSION_DIR=${JSON.stringify(sessionDir)} ` : ''}bash -s`];
  return await new Promise<string>((resolve, reject) => {
    const child = execFile(cmd, args, { encoding: 'utf8', maxBuffer: 16 * 1024 * 1024, env }, (err: Error | null, stdout: string) => {
      if (err) reject(err);
      else resolve(stdout);
    });
    child.stdin!.end(script);
  });
}

function parseSnapshot(raw: string, extraActiveCards?: string[]): ServerSnapshot {
  const snapshot = JSON.parse(raw) as ServerSnapshot;
  if (Array.isArray(extraActiveCards) && extraActiveCards.length > 0) {
    snapshot.activeCards = [...new Set([...(snapshot.activeCards ?? []), ...extraActiveCards])];
  }
  return snapshot;
}

export function collectSnapshot(options: CollectOptions = {}): ServerSnapshot {
  const local = options.local ?? process.platform === 'linux';
  const sshHost = options.sshHost ?? 'ovh';
  const sessionDir = options.sessionDir ?? process.env.RUN_VIEW_SESSION_DIR;
  const raw = runTarget(COLLECT_SCRIPT, { local, sshHost, sessionDir });
  return parseSnapshot(raw, options.extraActiveCards);
}

export async function collectSnapshotAsync(options: CollectOptions = {}): Promise<ServerSnapshot> {
  const local = options.local ?? process.platform === 'linux';
  const sshHost = options.sshHost ?? 'ovh';
  const sessionDir = options.sessionDir ?? process.env.RUN_VIEW_SESSION_DIR;
  const raw = await runTargetAsync(COLLECT_SCRIPT, { local, sshHost, sessionDir });
  return parseSnapshot(raw, options.extraActiveCards);
}

// A delete target can come from a card, so it is quoted, never interpolated.
const shellQuote = (value: string): string => `'${String(value).replace(/'/g, `'\\''`)}'`;

// The cleanup script may run on the machine over ssh, so the deletion log is written there, by the
// same one-line shape the rest of the check uses: when, which path, its size, when anything inside
// last changed, and what it belonged to. It runs before the folder is removed, because afterwards
// that size and last-change time no longer exist.
const LOG_DELETION_SCRIPT = [
  'import json,os,subprocess,sys,time',
  'p,o=sys.argv[1],sys.argv[2]',
  'try:',
  '    size=int(subprocess.run(["du","-sm",p],capture_output=True,text=True).stdout.split()[0])',
  'except Exception:',
  '    size=0',
  'newest=None',
  'for root,dirs,files in os.walk(p):',
  '    for item in [root]+[os.path.join(root,name) for name in files]:',
  '        try:',
  '            newest=max(newest or 0,int(os.stat(item).st_mtime*1000))',
  '        except OSError:',
  '            pass',
  'log=sys.argv[3] if len(sys.argv)>3 and sys.argv[3] else os.path.expanduser("~/.local/state/julia-disk-check/deletions.log")',
  'os.makedirs(os.path.dirname(log),exist_ok=True)',
  'stamp=time.strftime("%Y-%m-%dT%H:%M:%SZ",time.gmtime())',
  'changed=None if newest is None else time.strftime("%Y-%m-%dT%H:%M:%SZ",time.gmtime(newest/1000))',
  'line=json.dumps({"at":stamp,"path":p,"sizeMb":size,"lastChanged":changed,"owner":o})',
  'open(log,"a").write(line+"\\n")',
  'kept=open(log).read().splitlines()[-2000:]',
  'open(log,"w").write("\\n".join(kept)+"\\n")',
  'print(line)',
].join('\n');

const logDeletionCommand = (path: string, owner: string, logPath?: string): string =>
  `python3 -c ${shellQuote(LOG_DELETION_SCRIPT)} ${shellQuote(path)} ${shellQuote(owner)} ${shellQuote(logPath ?? '')} 2>/dev/null || true`;

// A killed process is recorded in the same log, in the same one-line shape, but nothing about it can
// be measured with du or a folder walk: its size is the memory it held, and it has no last-change
// time. The line is written before the kill, while the process still exists to be named.
const LOG_PROCESS_DELETION_SCRIPT = [
  'import json,os,sys,time',
  'p,m=sys.argv[1],int(float(sys.argv[2] or 0))',
  'log=sys.argv[3] if len(sys.argv)>3 and sys.argv[3] else os.path.expanduser("~/.local/state/julia-disk-check/deletions.log")',
  'os.makedirs(os.path.dirname(log),exist_ok=True)',
  'stamp=time.strftime("%Y-%m-%dT%H:%M:%SZ",time.gmtime())',
  'line=json.dumps({"at":stamp,"path":p,"sizeMb":m,"lastChanged":None,"owner":"process"})',
  'open(log,"a").write(line+"\\n")',
  'kept=open(log).read().splitlines()[-2000:]',
  'open(log,"w").write("\\n".join(kept)+"\\n")',
  'print(line)',
].join('\n');

const logProcessCommand = (pid: number, cmd: string, rssMb: number | undefined, logPath?: string): string =>
  `python3 -c ${shellQuote(LOG_PROCESS_DELETION_SCRIPT)} ${shellQuote(`process ${pid} ${cmd}`)} ${shellQuote(String(rssMb ?? 0))} ${shellQuote(logPath ?? '')} 2>/dev/null || true`;

// The leftover's name is `<pid> <command>`; the log line wants the command on its own, on one line
// and short enough to read back.
const processCommand = (item: CleanupLeftover, pid: number): string => {
  const prefix = `${pid} `;
  const name = item.name.startsWith(prefix) ? item.name.slice(prefix.length) : item.name;
  return name
    .replaceAll('\n', ' ')
    .replaceAll('\r', ' ')
    .replaceAll('\t', ' ')
    .split(' ')
    .filter(Boolean)
    .join(' ')
    .slice(0, 160);
};

function selfAncestorPids(): Set<number> {
  const skip = new Set<number>([process.pid, process.ppid]);
  let current = process.ppid;
  for (let depth = 0; depth < 16 && current > 1; depth += 1) {
    try {
      const stat = readFileSync(`/proc/${current}/stat`, 'utf8');
      const closeParen = stat.lastIndexOf(')');
      if (closeParen === -1) break;
      const fields = stat.slice(closeParen + 2).split(' ');
      const ppid = Number(fields[1]);
      if (!Number.isInteger(ppid) || ppid <= 1 || skip.has(ppid)) break;
      skip.add(ppid);
      current = ppid;
    } catch {
      break;
    }
  }
  return skip;
}

export function buildCleanScript(evaluation: CleanupTarget, options: { logPath?: string } = {}): string {
  // Only a readable session record counts. A state that cannot say which card is running is not
  // a licence to delete.
  if (evaluation.sessionKnown !== true) {
    return "echo 'Session record unreadable: keeping everything until it can be read' >&2";
  }
  if (evaluation.leftovers.length === 0) return '';

// A unit file outside this account's own folder belongs to root, so the file needs sudo
  // while the user session is still the one that has to let go of the unit.
  const removeUserUnitFile = (item: CleanupLeftover): string => {
    const userUnitDir = join(homedir(), '.config', 'systemd', 'user');
    const file = item.file ?? join(userUnitDir, item.name);
    const sudo = item.file && !item.file.startsWith(`${userUnitDir}/`) ? 'sudo -n ' : '';
    return `${sudo}rm -f ${shellQuote(file)} 2>/dev/null || true`;
  };

  const commands: string[] = [];

  const killedPids: number[] = [];
  const protectedPids = selfAncestorPids();
  const loggedFolders: string[] = [];
  for (const item of evaluation.leftovers) {
    switch (item.kind) {
      case 'process':
        if (item.pid) {
          const pid = Number(item.pid);
          if (!protectedPids.has(pid)) {
            commands.push(logProcessCommand(pid, processCommand(item, pid), item.rssMb, options.logPath));
            commands.push(`kill -9 ${pid} 2>/dev/null || true`);
            killedPids.push(pid);
          }
        }
        break;
      case 'user-unit':
        if (IN_USE_SPEC.userUnits.has(item.name) || IN_USE_SPEC.systemUnits.has(item.name)) {
          commands.push(`echo ${shellQuote(`refusing to delete protected unit ${item.name}`)} >&2`);
          break;
        }
        commands.push(`systemctl --user disable --now ${shellQuote(item.name)} 2>/dev/null || true`);
        commands.push(removeUserUnitFile(item));
        break;
      case 'system-unit':
        if (IN_USE_SPEC.systemUnits.has(item.name)) {
          commands.push(`echo ${shellQuote(`refusing to delete protected unit ${item.name}`)} >&2`);
          break;
        }
        commands.push(`sudo -n systemctl disable --now ${shellQuote(item.name)} 2>/dev/null || true`);
        commands.push(`sudo -n rm -f ${shellQuote(item.file ?? `/etc/systemd/system/${item.name}`)} 2>/dev/null || true`);
        break;
      case 'old-setup-unit':
        if (IN_USE_SPEC.userUnits.has(item.name) || IN_USE_SPEC.systemUnits.has(item.name)) {
          commands.push(`echo ${shellQuote(`refusing to delete protected unit ${item.name}`)} >&2`);
          break;
        }
        if (item.scope === 'user') {
          commands.push(`systemctl --user disable --now ${shellQuote(item.name)} 2>/dev/null || true`);
          commands.push(removeUserUnitFile(item));
        } else if (item.scope === 'system') {
          commands.push(`sudo -n systemctl disable --now ${shellQuote(item.name)} 2>/dev/null || true`);
          commands.push(`sudo -n rm -f ${shellQuote(item.file ?? `/etc/systemd/system/${item.name}`)} 2>/dev/null || true`);
        }
        break;
      case 'worktree':
      case 'checkout':
      case 'scratch':
      case 'scratch-card':
      case 'builder-artifact':
      case 'old-run':
      case 'mastracode':
      case 'home-extra':
        // Record the folder while it still has a size and a last-change time to record.
        loggedFolders.push(item.name);
        commands.push(`rm -rf ${shellQuote(item.name)}`);
        break;
      default:
        break;
    }
  }

  if (commands.some(c => c.includes('systemctl --user'))) {
    commands.push('systemctl --user daemon-reload');
    commands.push('systemctl --user reset-failed');
  }
  if (commands.some(c => c.includes('sudo -n systemctl'))) {
    commands.push('sudo -n systemctl daemon-reload');
  }
  commands.push('git -C /home/ubuntu/julia-builder worktree prune 2>/dev/null || true');
  commands.push('git -C /home/ubuntu/julia-next worktree prune 2>/dev/null || true');

  if (killedPids.length > 0) {
    commands.push(`for _i in $(seq 1 20); do alive=0; for p in ${killedPids.join(' ')}; do kill -0 "$p" 2>/dev/null && alive=1; done; [ "$alive" -eq 0 ] && break; sleep 0.1; done`);
  }

  // The same folder can be found by two scans (a worktree that is also a card copy); it is removed once.
  const unique = [...new Set(commands)];
  const logged = [...new Set(loggedFolders)].map(path =>
    logDeletionCommand(path, folderOwner(path), options.logPath),
  );
  return [...logged, ...unique].join('\n');
}

export function cleanLeftovers(evaluation: CleanupTarget, options: CleanOptions = {}): void {
  const local = options.local ?? process.platform === 'linux';
  const sshHost = options.sshHost ?? 'ovh';
  const script = buildCleanScript(evaluation, { logPath: options.logPath });
  if (!script) return;
  runTarget(script, { local, sshHost });
}

export async function cleanLeftoversAsync(evaluation: CleanupTarget, options: CleanOptions = {}): Promise<void> {
  const local = options.local ?? process.platform === 'linux';
  const sshHost = options.sshHost ?? 'ovh';
  const script = buildCleanScript(evaluation, { logPath: options.logPath });
  if (!script) return;
  await runTargetAsync(script, { local, sshHost });
}

function parseArgs(argv: string[]) {
  const out = { clean: false, json: false, dryRun: false, local: process.platform === 'linux', sshHost: 'ovh' };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--clean') out.clean = true;
    else if (arg === '--json') out.json = true;
    else if (arg === '--dry-run') out.dryRun = true;
    else if (arg === '--local') out.local = true;
    else if (arg === '--ssh' && argv[i + 1]) {
      out.local = false;
      out.sshHost = argv[++i];
    }
  }
  return out;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const args = parseArgs(process.argv.slice(2));
  let evaluation = evaluateServerState(collectSnapshot(args));
  if (args.dryRun) {
    const { planReclaim, readFreeBytes } = await import('./disk-reclaim.ts');
    const reclaim = planReclaim().map(step => ({ what: step.what, sizeMb: step.sizeMb }));
    const report = formatDryRun(evaluation, { freeBytes: readFreeBytes(), reclaim });
    console.log(args.json ? JSON.stringify({ evaluation, reclaim }, null, 2) : report);
    process.exitCode = 0;
  } else {
    if (args.clean && !evaluation.ok) {
      cleanLeftovers(evaluation, args);
      evaluation = evaluateServerState(collectSnapshot(args));
    }
    console.log(args.json ? JSON.stringify(evaluation, null, 2) : formatReport(evaluation));
    process.exitCode = evaluation.ok ? 0 : 1;
  }
}
