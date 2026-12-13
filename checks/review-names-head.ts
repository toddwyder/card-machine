#!/usr/bin/env node
// CI check: the reviews on a pull request must name its current head commit, so a commit
// added after review is caught before merge. The record is GitHub's own review objects:
// GitHub stamps each with the commit the reviewer submitted against. A summary comment is
// an issue comment, not a review, so it never counts. Full shas are compared for equality;
// no text is read.
import { parseArgs } from 'node:util';
import { fileURLToPath } from 'node:url';
import { resolve } from 'node:path';

export const REVIEW_STATES = ['COMMENTED', 'APPROVED', 'CHANGES_REQUESTED', 'DISMISSED', 'PENDING'] as const;
export type ReviewState = (typeof REVIEW_STATES)[number];

export type ReviewRecord = { login: string; commitId: string; state: ReviewState };

export type ReviewerRead = { login: string; commitId: string; current: boolean };

export type Verdict =
  | { ok: true; reviewers: ReviewerRead[]; lines: string[] }
  | { ok: false; reason: 'no-reviews' | 'stale'; reviewers: ReviewerRead[]; lines: string[] };

const USAGE = `usage:
  node checks/review-names-head.ts --repo owner/name --pr N     (reads GitHub; needs GITHUB_TOKEN)
  node checks/review-names-head.ts --head <sha> --reviewed <sha> [--reviewed <sha> ...]`;

function isState(value: unknown): value is ReviewState {
  return REVIEW_STATES.some((state) => state === value);
}

/** The reviews that count: dismissed and pending ones are not a reviewer's word. */
function counted(review: ReviewRecord): boolean {
  return review.state !== 'DISMISSED' && review.state !== 'PENDING';
}

/** The author's login, or null when no author is known (offline mode). The author never reviews their own pull request. */
export function reviewNamesHead(headSha: string, reviews: ReviewRecord[], author: string | null): Verdict {
  const latest = new Map<string, ReviewRecord>();
  let ignored = 0;
  for (const review of reviews) {
    if (!counted(review)) continue;
    if (review.login === author) {
      ignored += 1;
      continue;
    }
    latest.delete(review.login); // a login's latest review replaces its earlier one
    latest.set(review.login, review);
  }
  const reviewers: ReviewerRead[] = [...latest.values()].map((review) => ({
    login: review.login,
    commitId: review.commitId,
    current: review.commitId === headSha,
  }));
  if (reviewers.length === 0) {
    const line =
      ignored > 0
        ? `no review of head ${headSha} by anyone but the author (${author}): ${ignored} ${ignored === 1 ? 'review' : 'reviews'} by the author ignored`
        : `no review of head ${headSha}: the pull request has no counted review`;
    return { ok: false, reason: 'no-reviews', reviewers, lines: [line] };
  }
  const lines = reviewers.map(
    (reader) => `${reader.login} read ${reader.commitId}${reader.current ? '' : ` (stale, head is ${headSha})`}`,
  );
  const stale = reviewers.some((reader) => !reader.current);
  return stale ? { ok: false, reason: 'stale', reviewers, lines } : { ok: true, reviewers, lines };
}

function asRecord(value: unknown, what: string): Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) throw new Error(`${what} is not an object`);
  return value as Record<string, unknown>;
}

/** Parse one review object from the API; anything unexpected is an error, never a pass. */
export function parseReview(value: unknown): ReviewRecord {
  const review = asRecord(value, 'review');
  const user = asRecord(review.user, 'review user');
  const { state, commit_id: commitId } = review;
  if (typeof user.login !== 'string' || user.login === '') throw new Error('review has no user login');
  if (typeof commitId !== 'string' || commitId === '') throw new Error(`review by ${user.login} has no commit_id`);
  if (!isState(state)) throw new Error(`review by ${user.login} has unknown state ${String(state)}`);
  return { login: user.login, commitId, state };
}

const API = 'https://api.github.com';

async function getJson(url: string, token: string): Promise<unknown> {
  const response = await fetch(url, {
    headers: { Accept: 'application/vnd.github+json', Authorization: `Bearer ${token}`, 'User-Agent': 'card-machine-review-names-head' },
  });
  if (!response.ok) throw new Error(`${url} returned HTTP ${response.status}`);
  return response.json();
}

export async function fetchHeadAndReviews(
  repo: string,
  pr: number,
  token: string,
): Promise<{ head: string; author: string; reviews: ReviewRecord[] }> {
  const pull = asRecord(await getJson(`${API}/repos/${repo}/pulls/${pr}`, token), 'pull request');
  const head = asRecord(pull.head, 'pull request head').sha;
  if (typeof head !== 'string' || head === '') throw new Error('pull request has no head sha');
  const author = asRecord(pull.user, 'pull request user').login;
  if (typeof author !== 'string' || author === '') throw new Error('pull request has no author login');
  const reviews: ReviewRecord[] = [];
  for (let page = 1; ; page += 1) {
    const body = await getJson(`${API}/repos/${repo}/pulls/${pr}/reviews?per_page=100&page=${page}`, token);
    if (!Array.isArray(body)) throw new Error('reviews response is not a list');
    reviews.push(...body.map(parseReview));
    if (body.length < 100) break;
  }
  return { head, author, reviews };
}

type Mode = { kind: 'live'; repo: string; pr: number } | { kind: 'offline'; head: string; reviewed: string[] } | { kind: 'usage'; why: string };

export function parseMode(argv: string[]): Mode {
  let values;
  try {
    ({ values } = parseArgs({
      args: argv,
      options: {
        repo: { type: 'string' },
        pr: { type: 'string' },
        head: { type: 'string' },
        reviewed: { type: 'string', multiple: true },
      },
      strict: true,
    }));
  } catch (error) {
    return { kind: 'usage', why: error instanceof Error ? error.message : String(error) };
  }
  const live = values.repo !== undefined || values.pr !== undefined;
  const offline = values.head !== undefined || values.reviewed !== undefined;
  if (live === offline) return { kind: 'usage', why: 'give either --repo and --pr, or --head and --reviewed' };
  if (live) {
    const pr = Number(values.pr);
    if (values.repo === undefined || values.pr === undefined || !Number.isInteger(pr) || pr < 1) {
      return { kind: 'usage', why: '--repo owner/name and --pr N (a positive whole number) go together' };
    }
    return { kind: 'live', repo: values.repo, pr };
  }
  if (values.head === undefined || values.head === '') return { kind: 'usage', why: '--head <sha> is required with --reviewed' };
  return { kind: 'offline', head: values.head, reviewed: values.reviewed ?? [] };
}

async function main(argv: string[]): Promise<number> {
  const mode = parseMode(argv);
  if (mode.kind === 'usage') {
    console.error(`${mode.why}\n${USAGE}`);
    return 2;
  }
  let head: string;
  let author: string | null;
  let reviews: ReviewRecord[];
  if (mode.kind === 'offline') {
    head = mode.head;
    author = null;
    reviews = mode.reviewed.map((commitId, index) => ({ login: `reviewer-${index + 1}`, commitId, state: 'COMMENTED' }));
  } else {
    const token = process.env.GITHUB_TOKEN;
    if (!token) {
      console.error(`GITHUB_TOKEN is not set\n${USAGE}`);
      return 2;
    }
    ({ head, author, reviews } = await fetchHeadAndReviews(mode.repo, mode.pr, token));
  }
  const verdict = reviewNamesHead(head, reviews, author);
  if (verdict.ok) {
    console.log(`Every reviewer read head ${head}:\n${verdict.lines.join('\n')}`);
    return 0;
  }
  console.error(`The review does not name head ${head}:\n${verdict.lines.join('\n')}`);
  return 1;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  process.exitCode = await main(process.argv.slice(2));
}
