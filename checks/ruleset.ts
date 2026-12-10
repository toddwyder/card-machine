// The two managed repositories may only accept work through a rule that nobody can
// bypass. This reads the intended rule from rulesets/main.json and, at switch-on time,
// compares it with what GitHub reports for each repository. It is not wired into CI
// until the rule is actually on (PR 14), because before then the rule is deliberately
// absent and every check here would fail for the right reason.
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

export const RULESET_FILE = fileURLToPath(new URL('../rulesets/main.json', import.meta.url));
export const REPOS_FILE = fileURLToPath(new URL('../machine/repos.json', import.meta.url));
export const VERIFIER_APP_ID = 6003704;
export const ACTIONS_APP_ID = 15368;
export const REQUIRED_CONTEXTS = ['checks', 'review-names-head', 'card-verifier/verdict'];

export interface RequiredCheck {
  context: string;
  integration_id?: number;
}

export interface RulesetRule {
  type: string;
  parameters?: {
    require_code_owner_review?: boolean;
    strict_required_status_checks_policy?: boolean;
    required_status_checks?: RequiredCheck[];
  };
}

export interface Ruleset {
  id?: number;
  name: string;
  target: string;
  enforcement: string;
  conditions?: { ref_name?: { include?: string[]; exclude?: string[] } };
  rules: RulesetRule[];
  bypass_actors?: unknown[];
}

export interface RulesetSummary {
  id: number;
  name: string;
  target: string;
  enforcement: string;
}

export interface RepositoryFacts {
  allow_auto_merge?: boolean;
  default_branch?: string;
}

export interface ObservedRepository {
  slug: string;
  repository: RepositoryFacts;
  rulesets: RulesetSummary[];
  ruleset?: Ruleset;
}

export interface Finding {
  repo: string;
  message: string;
}

export interface RepoEntry {
  slug: string;
  linearTeamKey: string;
  liveAddress: string;
}

export function loadRepos(path: string = REPOS_FILE): RepoEntry[] {
  const parsed = JSON.parse(readFileSync(path, 'utf8')) as { repos?: RepoEntry[] };
  if (!Array.isArray(parsed.repos) || parsed.repos.length === 0) {
    throw new Error(`${path} does not list any repositories`);
  }
  return parsed.repos;
}

export function loadRuleset(path: string = RULESET_FILE): Ruleset {
  const parsed = JSON.parse(readFileSync(path, 'utf8')) as Ruleset;
  if (typeof parsed.name !== 'string' || parsed.name.length === 0) {
    throw new Error(`${path} does not name a ruleset`);
  }
  if (!Array.isArray(parsed.rules)) {
    throw new Error(`${path} does not list rules`);
  }
  return parsed;
}

function ruleOf(ruleset: Ruleset, type: string): RulesetRule | undefined {
  return ruleset.rules.find(rule => rule.type === type);
}

function includesMain(include: string[] | undefined): boolean {
  if (!include) return false;
  return include.includes('refs/heads/main') || include.includes('~DEFAULT_BRANCH');
}

export function checkRulesetShape(ruleset: Ruleset): string[] {
  const findings: string[] = [];
  const add = (message: string) => findings.push(message);

  if (ruleset.target !== 'branch') add(`ruleset targets ${ruleset.target}, not a branch`);
  if (ruleset.enforcement !== 'active') add(`ruleset enforcement is ${ruleset.enforcement}, not active`);
  if ((ruleset.bypass_actors ?? []).length > 0) add('ruleset has a bypass list; nobody may bypass it');
  if (!includesMain(ruleset.conditions?.ref_name?.include)) add('ruleset does not cover refs/heads/main');
  const excluded = ruleset.conditions?.ref_name?.exclude ?? [];
  if (excluded.length > 0) add(`ruleset excludes refs from main: ${excluded.join(', ')}`);

  const pullRequest = ruleOf(ruleset, 'pull_request');
  if (!pullRequest) add('ruleset does not require a pull request');
  else if (pullRequest.parameters?.require_code_owner_review !== true) {
    add('pull request rule does not require the code owner review');
  }

  const statusChecks = ruleOf(ruleset, 'required_status_checks');
  if (!statusChecks) add('ruleset does not require status checks');
  else {
    if (statusChecks.parameters?.strict_required_status_checks_policy !== true) {
      add('required status checks are not strict about the head being up to date');
    }
    const contexts = statusChecks.parameters?.required_status_checks ?? [];
    for (const required of REQUIRED_CONTEXTS) {
      const found = contexts.find(check => check.context === required);
      if (!found) add(`missing required check ${required}`);
      else if (required === 'card-verifier/verdict' && found.integration_id !== VERIFIER_APP_ID) {
        add(`required check card-verifier/verdict is not tied to app ${VERIFIER_APP_ID}`);
      } else if (required === 'review-names-head' && found.integration_id !== ACTIONS_APP_ID) {
        add(`required check review-names-head is not tied to GitHub Actions (app ${ACTIONS_APP_ID})`);
      }
    }
  }

  if (!ruleOf(ruleset, 'non_fast_forward')) add('ruleset allows force-pushes');
  return findings;
}

export function checkObservation(observed: ObservedRepository, expected: Ruleset): Finding[] {
  const findings: Finding[] = [];
  const add = (message: string) => findings.push({ repo: observed.slug, message });

  if (observed.repository.allow_auto_merge !== true) {
    add('repository does not allow auto-merge');
  }

  const summary = observed.rulesets.find(
    ruleset => ruleset.name === expected.name && ruleset.target === 'branch' && ruleset.enforcement === 'active',
  );
  if (!summary) {
    add(`no active branch ruleset named "${expected.name}"`);
    return findings;
  }

  const live = observed.ruleset;
  if (!live) {
    add(`ruleset "${expected.name}" has no detail to compare`);
    return findings;
  }
  if (live.id !== undefined && summary.id !== undefined && live.id !== summary.id) {
    add(`ruleset detail id ${live.id} does not match the listed id ${summary.id}`);
  }

  for (const message of checkRulesetShape(live)) add(message);
  for (const message of checkRulesetShape(expected)) add(`the checked-in rule is wrong: ${message}`);
  return findings;
}

export function checkObservations(observations: ObservedRepository[], expected: Ruleset): Finding[] {
  return observations.flatMap(observed => checkObservation(observed, expected));
}

interface FetchOptions {
  fetchImpl?: typeof fetch;
  token?: string;
  baseUrl?: string;
}

async function readJson(response: Response, what: string): Promise<unknown> {
  if (!response.ok) {
    throw new Error(`${what} returned HTTP ${response.status}`);
  }
  return response.json();
}

export async function fetchObservation(slug: string, options: FetchOptions = {}): Promise<ObservedRepository> {
  const fetchImpl = options.fetchImpl ?? fetch;
  const baseUrl = options.baseUrl ?? 'https://api.github.com';
  const headers: Record<string, string> = {
    Accept: 'application/vnd.github+json',
    'User-Agent': 'card-machine-ruleset-check',
  };
  if (options.token) headers.Authorization = `Bearer ${options.token}`;

  const repoPath = `${baseUrl}/repos/toddwyder/${slug}`;
  const repository = (await readJson(await fetchImpl(repoPath, { headers }), repoPath)) as RepositoryFacts;
  const listPath = `${repoPath}/rulesets`;
  const rulesets = (await readJson(await fetchImpl(listPath, { headers }), listPath)) as RulesetSummary[];

  let ruleset: Ruleset | undefined;
  const expectedName = loadRuleset().name;
  const listed = rulesets.find(entry => entry.name === expectedName);
  if (listed) {
    const detailPath = `${listPath}/${listed.id}`;
    ruleset = (await readJson(await fetchImpl(detailPath, { headers }), detailPath)) as Ruleset;
  }

  return { slug, repository, rulesets, ruleset };
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  const expected = loadRuleset();
  const repos = loadRepos();
  const token = process.env.GITHUB_TOKEN;
  const observations: ObservedRepository[] = [];
  for (const repo of repos) {
    observations.push(await fetchObservation(repo.slug, { token }));
  }
  const findings = checkObservations(observations, expected);
  if (findings.length > 0) {
    console.error(`Ruleset check failed:\n${findings.map(f => `${f.repo}: ${f.message}`).join('\n')}`);
    process.exitCode = 1;
  } else {
    console.log(`Both repositories require "${expected.name}": a pull request, checks, the verifier app's verdict and the code owner, with no bypass.`);
  }
}
