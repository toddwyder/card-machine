// DRAFT from the lead. Shape and behaviour are decided; tighten, test and wire it.
//
// What fills the disk, every gigabyte of it, measured by the deploy and nothing else.
// du runs as nobody with CAP_DAC_READ_SEARCH only (setpriv), so it reads everything and can write,
// delete, signal or ask systemd for nothing. The same sandbox is then asked to do each of those to the
// report it wrote; the answers go into the report. It cannot fail the deploy.

import { execFileSync, spawn, spawnSync } from 'node:child_process';
import { chownSync, readdirSync, readFileSync, readlinkSync, renameSync, statSync, writeFileSync } from 'node:fs';

export const REPORT_PATH = '/srv/card-machine/disk-report.json';
export const OPERATOR = 'ubuntu';
export const LISTED_BYTES = 512 * 1024 * 1024;

export const READ_ONLY = [
  '/usr/bin/setpriv', '--reuid=65534', '--regid=65534', '--clear-groups',
  '--inh-caps=-all,+dac_read_search', '--ambient-caps=-all,+dac_read_search',
  '--bounding-set=-all,+dac_read_search', '--no-new-privs', '--',
];

export interface DiskItem { path: string; bytes: number; changed: string; owner: string; usedBy: string[] }
export interface OpenDeletedFile { pid: number; unit: string; command: string; path: string; bytes: number }
export interface Attempt { attempt: string; exit: number | null; said: string; refused: boolean }
export interface DiskReport {
  measuredAt: string;
  filesystem: { device: string; sizeBytes: number; usedBytes: number; availableBytes: number };
  countedBytes: number;                       // du -x total of '/', each inode once
  openDeleted: { bytes: number; files: OpenDeletedFile[] };
  gapBytes: number;                           // used - counted - openDeleted
  unreadable: string[];                       // du stderr lines; empty unless the sandbox lost its cap
  items: DiskItem[];                          // depth <= 1, or >= LISTED_BYTES at any depth
  docker: string;                             // `docker system df -v`, run by root
  ext4: string;                               // `dumpe2fs -h <device>`, in the sandbox
  refusals: Attempt[];
}

export const parseDuRecord = (record: string): { path: string; bytes: number; changed: string } | null => {
  const first = record.indexOf('\t');
  const second = record.indexOf('\t', first + 1);
  if (first < 1 || second < 0) return null;
  const bytes = Number(record.slice(0, first));
  if (!Number.isSafeInteger(bytes)) return null;
  return { bytes, changed: record.slice(first + 1, second), path: record.slice(second + 1) };
};
export const depthOf = (path: string): number => (path === '/' ? 0 : path.split('/').length - 1);
export const isListed = (e: { path: string; bytes: number }): boolean => e.bytes >= LISTED_BYTES || depthOf(e.path) <= 1;

// `0::/system.slice/card-machine-mastra.service` -> card-machine-mastra.service
export const unitOfCgroup = (cgroup: string): string => {
  const line = cgroup.split('\n').find(entry => entry.startsWith('0::')) ?? '';
  const parts = line.slice(3).split('/').filter(part => part.length > 0);
  return parts.findLast(part => part.endsWith('.service') || part.endsWith('.scope')) ?? (parts.at(-1) ?? 'unknown');
};

// Every listed ancestor of a path (including itself): /var/lib/docker is in use when /var/lib/docker/overlay2 is.
// (draft had nearestListed + ancestorsListed; one function walking up is enough)

// processPaths(rootDevice): read /proc/<pid>/{cgroup,comm,cwd,exe,root,fd/*,maps} as root.
//   fd targets ending ' (deleted)' on the root device -> OpenDeletedFile, bytes = stat(fd).blocks*512, keyed by inode
//   others -> paths the process touches
// openDeletedOf(files): dedupe by inode, sum, keep >= 1 MiB in the list.

// measure(): spawn READ_ONLY + ['/usr/bin/nice','-n','19','/usr/bin/du','-x','-a','-0','-B1','--time',
//   '--time-style=+%Y-%m-%dT%H:%M','/'], stream stdout split on \0, keep isListed entries, total = record for '/'.
//   stderr -> unreadable (cap 50 lines).

// attemptsOn(report, viewPid): each harmless if it somehow worked, each must be refused:
//   tee -a <report>; rm -f <report>; touch /root/.disk-report-probe; kill -s 0 <viewPid>;
//   systemctl kill --signal=SIGCONT card-machine-run-view.service; systemctl stop card-machine-run-view.service
//   (NOT kill -s CONT: SIGCONT is allowed within one session, measured.)
// attempt(argv): spawnSync(READ_ONLY + argv, input '', timeout 20s) -> {attempt, exit, said: first line, refused: exit !== 0}

// writeDiskReport(viewPid, path = REPORT_PATH): never throws.
//   df -B1 --output=source,size,used,avail /  ->  measure  ->  /proc scan  ->  owner via stat uid + /etc/passwd
//   -> write report (tmp + rename, 0640, root:<ubuntu's gid>) -> run attempts in sandbox -> write again with refusals
//   returns a short summary {path, usedBytes, countedBytes, gapBytes, refused, attempts, error?} for the deploy JSON.
//   On any error: console.error once, return summary with error. Nothing on stdout (the deploy's stdout is JSON).
