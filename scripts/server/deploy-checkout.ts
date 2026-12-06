// Put the serving checkout on the commit that was just merged, even when the checkout holds work.
//
// On 6 Dec the deploy run failed at its first step: `git checkout --detach "$GITHUB_SHA"` refused to
// move because the live checkout held the thirteen edited files of the slice that had just merged, so
// the run never installed or restarted anything and the merge was deployed by hand instead. The
// checkout is the one mission control serves from, so a build that edits it in place is not a
// hypothetical: it is the ordinary way to work here unless you remember to use a worktree.
//
// The fix is not `--force`, which would throw that work away. It is to save it first: stash the
// tracked edits and the untracked files under a message naming the commit, print where they went, and
// then move. Nothing is deleted, and the run log says what was displaced and how to get it back.
//
// Run by `.github/workflows/deploy-mission-control.yml` from the checkout itself:
//   node scripts/server/deploy-checkout.ts --sha "$GITHUB_SHA"
import { execFileSync } from 'node:child_process';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

export interface CheckoutResult {
  sha: string;
  previous: string;
  displaced: string[];
  stash: string;
}

interface Git {
  (args: string[], options?: { allowFailure?: boolean; raw?: boolean }): string;
}

// `--porcelain` is column-aligned, and the first column is blank for a file whose change is only in
// the worktree, so the status of an edited file starts with a space. Trimming the output would eat
// that column and turn `unit.service` into `nit.service`, so the raw option exists.
function gitIn(repository: string): Git {
  return (args, options = {}) => {
    try {
      const output = execFileSync('git', args, { cwd: repository, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
      return options.raw ? output : output.trim();
    } catch (error) {
      if (options.allowFailure) return '';
      throw error;
    }
  };
}

// Paths, not porcelain codes: the point is to name what the checkout was holding. The first three
// columns are the two status letters and a space, so the path starts at index 3 and the line is not
// trimmed first, which would eat one of them.
function dirtyPaths(status: string): string[] {
  return status
    .split('\n')
    .filter(line => line.length > 3)
    .map(line => line.slice(3))
    .map(path => (path.includes(' -> ') ? path.slice(path.indexOf(' -> ') + 4) : path));
}

// `--include-untracked` so a new file is saved too, and not `--all`, which would also take the
// gitignored `.artifacts/` the deploy writes its own record into.
export function moveCheckout(repository: string, sha: string): CheckoutResult {
  const git = gitIn(repository);
  const previous = git(['rev-parse', 'HEAD']);
  const displaced = dirtyPaths(git(['status', '--porcelain', '--untracked-files=all'], { raw: true }));
  let stash = '';
  if (displaced.length > 0) {
    git(['stash', 'push', '--include-untracked', '--message', `deploy ${sha}: work displaced by the deploy`]);
    stash = git(['rev-parse', '--short', 'refs/stash']);
  }
  git(['checkout', '--detach', sha]);
  const head = git(['rev-parse', 'HEAD']);
  if (head !== sha) throw new Error(`Checkout moved to ${head}, not ${sha}`);
  return { sha, previous, displaced, stash };
}

function main(): void {
  const at = process.argv.indexOf('--sha');
  const sha = at >= 0 ? process.argv[at + 1] : undefined;
  if (!sha) throw new Error('usage: deploy-checkout.ts --sha <commit>');
  const repository = process.env.DEPLOY_CHECKOUT ?? process.cwd();
  const result = moveCheckout(repository, sha);
  if (result.displaced.length > 0) {
    // Loud on purpose: a build that edited the serving checkout is worth seeing, and the work is not
    // lost, only moved. `git stash pop` puts it back on the commit the deploy arrived from.
    const where = `stash ${result.stash}, recover with 'git stash pop' once back on ${result.previous}`;
    process.stdout.write(`::warning::The checkout held ${String(result.displaced.length)} uncommitted path(s); saved to ${where}: ${result.displaced.join(', ')}\n`);
  }
  process.stdout.write(`checkout=${result.sha} previous=${result.previous} displaced=${String(result.displaced.length)}\n`);
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) main();
