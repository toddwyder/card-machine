// The verdict gate: the one place a card-verifier pass can reach GitHub as the required check.
//
// Everything here is decided from records the host wrote, never from an agent's prose. Root asks
// for a verdict; this file decides whether the rules allow it to be published, and prints every
// lane report verbatim so Todd can read what the verifier actually did.

import { z } from 'zod';
import {
  VERIFIER_APP_ID,
  mintInstallationToken,
  type AppCredentials,
} from './github-app-identity.ts';

export const VERDICT_CHECK_NAME = 'card-verifier/verdict';
export const VERIFIER_BOT_NAME = 'todd-card-verifier[bot]';
export const SWARM_LANES = ['gates', 'live', 'diff-audit'] as const;

export const BLOCKING_FINDING_KINDS = [
  'failed-gate',
  'failing-run-at-head',
  'user-bug',
  'wrong-shipped-doc',
] as const;

// The only finding kind that may pass with Root's reason. Anything else is either blocking or a
// kind this gate does not know, and an unknown kind is refused rather than waved through.
export const NON_BLOCKING_FINDING_KINDS = ['other'] as const;

// The verifier app holds only these grants. Asking for anything else — issues:write included —
// is refused by GitHub with a 422, so the lane comments are posted through the pull request's
// issue thread with the pull_requests grant it does hold. GitHub still posts them as
// todd-card-verifier[bot].
export const VERIFIER_TOKEN_PERMISSIONS = Object.freeze({
  checks: 'write',
  pull_requests: 'write',
  metadata: 'read',
});

// A lane result is what the host writes to verdicts/<headSha>/<lane>/result.json.
export const laneResultSchema = z.object({
  lane: z.string(),
  headSha: z.string(),
  status: z.enum(['PASS', 'ISSUES', 'FAIL', 'BLOCKED']),
  artifacts: z.array(z.string()),
  findings: z.array(z.object({ kind: z.string(), detail: z.string() })),
  method: z.string(),
});

export type LaneResult = z.infer<typeof laneResultSchema>;

// One row of a verifier unit's observability.duckdb span_events table. Start and end events are
// separate rows that share a spanId, which is why an end event has to be looked for by spanId.
export type SpanRow = {
  spanId: string;
  spanType: string;
  eventType: string;
  provider: string | null;
  model: string | null;
};

export type LaneInput = {
  name: string;
  exitCode: number;
  unitStatus: 'completed' | 'failed' | 'unknown';
  result: unknown;
  // Set when the lane's transcript shows it wrote its verdict in prose before the structured
  // result the gate reads. A verdict that was decided before the evidence is not a verdict.
  proseBeforeResult?: boolean;
  trace: SpanRow[];
  // True when this lane result was produced against the head being judged, not carried over.
  fresh: boolean;
};

export type RequiredCheck = { name: string; conclusion: string; headSha: string };

export type FeatureMap = {
  features: { name: string; sourcePaths: string[] }[];
};

export type VerdictInput = {
  pr: { repo: string; number: number; headSha: string; baseRefName: string };
  run: {
    runId: string;
    rootAgentId: string;
    rootModel: string;
    builderModels: string[];
    verifierModel: { provider: string; model: string };
  };
  // What Root asked for, taken from its structured result rather than its prose.
  request: {
    verdict: 'PASS' | 'PASS+NOTES' | 'FAIL';
    notes: { lane: string; kind: string; reason: string }[];
  };
  call: { agentId: string; fromRoot: boolean };
  lanes: LaneInput[];
  requiredChecks: RequiredCheck[];
  // The feature map as it exists on the base commit, so a head cannot rename its way past it.
  features: FeatureMap;
  changedPaths: string[];
  docsOnly: boolean;
  headSha: string;
  verifiedPatchId?: string;
  headPatchId?: string;
};

export type VerdictDecision = {
  // False means nothing is posted anywhere: the refusal is the whole answer.
  post: boolean;
  conclusion: 'success' | 'failure';
  reasons: string[];
  summary: string;
  laneComments: { lane: string; body: string }[];
};

const MODEL_SPAN_TYPES = new Set(['model_inference', 'model_generation', 'model_step']);
const STRAY_MODEL_SPAN_TYPES = new Set(['memory_operation', 'helper', 'title']);

export function endsWithVerifierName(modelId: string): boolean {
  const last = modelId.split('/').pop() ?? '';
  return last === 'verifier' || last.endsWith('-verifier') || last.endsWith('_verifier');
}

export function laneReportText(lane: LaneInput): string {
  return `Lane \`${lane.name}\` result, recorded by the host:\n\n\`\`\`json\n${JSON.stringify(
    lane.result,
    null,
    2,
  )}\n\`\`\``;
}

function spanKey(row: SpanRow): string {
  return row.spanId;
}

// N2: a model call whose end event never arrived, or whose end event lost its provider or model,
// cannot be traced to a model. Start events alone may be null: those rows are written before the
// provider answers, and the end row is the evidence.
export function auditSpans(
  lane: LaneInput,
  verifierModel: { provider: string; model: string },
): string[] {
  const reasons: string[] = [];
  const ends = new Map<string, SpanRow>();
  const starts = new Set<string>();
  const modelSpanIds = new Set<string>();
  for (const row of lane.trace) {
    if (!MODEL_SPAN_TYPES.has(row.spanType)) continue;
    modelSpanIds.add(row.spanId);
    if (row.eventType === 'end') ends.set(spanKey(row), row);
    if (row.eventType === 'start') starts.add(spanKey(row));
  }
  if (modelSpanIds.size === 0) {
    reasons.push(
      `lane ${lane.name}: the trace holds no model span, so the lane's work cannot be traced to a model`,
    );
  }
  for (const spanId of modelSpanIds) {
    const end = ends.get(spanId);
    if (!end) {
      reasons.push(`lane ${lane.name}: model span ${spanId} has no end event`);
      continue;
    }
    if (!starts.has(spanId)) {
      reasons.push(`lane ${lane.name}: model span ${spanId} ended without a start event`);
      continue;
    }
    if (!end.provider || !end.model) {
      reasons.push(
        `lane ${lane.name}: model span ${spanId} ended with provider ${String(
          end.provider,
        )} and model ${String(end.model)}`,
      );
      continue;
    }
    if (
      end.provider !== verifierModel.provider ||
      end.model !== verifierModel.model
    ) {
      reasons.push(
        `lane ${lane.name}: model span ${spanId} ran on ${end.provider}/${end.model}, not the verifier line ${verifierModel.provider}/${verifierModel.model}`,
      );
    }
    if (endsWithVerifierName(end.model)) {
      reasons.push(
        `lane ${lane.name}: model id ${end.model} ends in the verifier's name, so it names no real model`,
      );
    }
  }
  // N3/N4: observational memory or a helper resolving a model on its own would be a second model
  // inside a one-model unit, so any such span that names a model is a refusal. The model is
  // resolved on the end row in a real trace, so both events are read.
  const straySpans = new Set<string>();
  for (const row of lane.trace) {
    if (!STRAY_MODEL_SPAN_TYPES.has(row.spanType)) continue;
    if (!row.provider && !row.model) continue;
    if (straySpans.has(row.spanId)) continue;
    straySpans.add(row.spanId);
    reasons.push(
      `lane ${lane.name}: ${row.spanType} span ${row.spanId} resolved a model (${String(
        row.provider,
      )}/${String(row.model)}) on its own`,
    );
  }
  return reasons;
}

function checkLane(
  lane: LaneInput,
  input: VerdictInput,
  reasons: string[],
  carried: boolean,
): LaneResult | null {
  if (lane.unitStatus !== 'completed') {
    reasons.push(`lane ${lane.name}: the unit did not complete (${lane.unitStatus})`);
  }
  const parsed = laneResultSchema.safeParse(lane.result);
  if (!parsed.success) {
    reasons.push(`lane ${lane.name}: no structured result the gate can read`);
    return null;
  }
  const result = parsed.data;
  if (lane.proseBeforeResult) {
    reasons.push(
      `lane ${lane.name}: a prose verdict came before the structured result, so the result was decided first and justified after`,
    );
  }
  if (lane.exitCode !== 0 && result.status === 'PASS') {
    reasons.push(
      `lane ${lane.name}: exited ${lane.exitCode} and still reported PASS`,
    );
  }
  if (result.headSha !== input.pr.headSha && !carried) {
    reasons.push(
      `lane ${lane.name}: judged ${result.headSha}, not the head ${input.pr.headSha}`,
    );
  }
  if (result.status === 'BLOCKED') {
    reasons.push(`lane ${lane.name}: BLOCKED, so the run has no answer for this head`);
  }
  for (const finding of result.findings) {
    if ((BLOCKING_FINDING_KINDS as readonly string[]).includes(finding.kind)) {
      reasons.push(`lane ${lane.name}: finding ${finding.kind}: ${finding.detail}`);
    } else if (!(NON_BLOCKING_FINDING_KINDS as readonly string[]).includes(finding.kind)) {
      reasons.push(
        `lane ${lane.name}: finding kind ${finding.kind} is not one the gate knows, so it cannot pass`,
      );
    }
  }
  reasons.push(...auditSpans(lane, input.run.verifierModel));
  return result;
}

export function decideVerdict(input: VerdictInput): VerdictDecision {
  const reasons: string[] = [];
  const lanesByName = new Map(input.lanes.map(lane => [lane.name, lane]));

  if (!input.call.fromRoot || input.call.agentId !== input.run.rootAgentId) {
    reasons.push(
      `the call came from ${input.call.agentId}, not this run's Root ${input.run.rootAgentId}`,
    );
  }
  if (input.run.builderModels.includes(input.run.rootModel)) {
    reasons.push(
      `Root runs on ${input.run.rootModel}, which is also a builder line, so the judge is the author`,
    );
  }
  if (input.headSha !== input.pr.headSha) {
    reasons.push(`the head moved to ${input.headSha} after the lanes ran on ${input.pr.headSha}`);
  }

  for (const check of input.requiredChecks) {
    if (check.headSha !== input.pr.headSha) {
      reasons.push(`required check ${check.name} is green at ${check.headSha}, not at the head`);
      continue;
    }
    if (check.conclusion !== 'success') {
      reasons.push(`required check ${check.name} is ${check.conclusion}, not green`);
    }
  }
  for (const name of ['checks', 'package-tests', 'web', 'repository-hygiene', 'changes']) {
    if (!input.requiredChecks.some(check => check.name === name)) {
      reasons.push(`required check ${name} is missing at the head`);
    }
  }

  const carried =
    Boolean(input.verifiedPatchId) &&
    input.verifiedPatchId === input.headPatchId &&
    !input.docsOnly;

  const results = new Map<string, LaneResult>();
  const required = input.docsOnly ? ['diff-audit'] : [...SWARM_LANES];
  for (const name of required) {
    const lane = lanesByName.get(name);
    if (!lane) {
      reasons.push(`lane ${name} is missing`);
      continue;
    }
    if (input.docsOnly && name === 'diff-audit' && !lane.fresh) {
      reasons.push('a docs-only change needs a fresh diff-audit lane on the head');
    }
    const result = checkLane(lane, input, reasons, carried);
    if (result) results.set(name, result);
  }

  const laneStatuses: string[] = [];
  for (const name of required) {
    const result = results.get(name);
    if (!result) continue;
    if (result.status !== 'PASS' && result.status !== 'ISSUES') {
      reasons.push(`lane ${name} reported ${result.status}`);
    }
    laneStatuses.push(`${name}=${result.status}`);
  }

  if (input.request.verdict === 'FAIL') {
    return {
      post: true,
      conclusion: 'failure',
      reasons,
      summary: renderSummary(input, reasons, laneStatuses, 'Root asked for FAIL.'),
      laneComments: input.lanes.map(lane => ({ lane: lane.name, body: laneReportText(lane) })),
    };
  }

  if (input.request.verdict === 'PASS' || input.request.verdict === 'PASS+NOTES') {
    // A plain PASS demands every lane PASS. PASS+NOTES may carry an `other` finding, but Root has
    // to say why it is not a refusal for each one.
    for (const lane of input.lanes) {
      const parsed = laneResultSchema.safeParse(lane.result);
      if (!parsed.success) continue;
      for (const finding of parsed.data.findings) {
        if (finding.kind === 'other') {
          if (input.request.verdict === 'PASS') {
            reasons.push(
              `lane ${lane.name}: an other finding needs a PASS+NOTES and Root's reason`,
            );
            continue;
          }
          const note = input.request.notes.find(
            item => item.lane === lane.name && item.kind === finding.kind,
          );
          if (!note || !note.reason.trim()) {
            reasons.push(`lane ${lane.name}: Root gave no reason for overruling an other finding`);
          }
        }
      }
      if (input.request.verdict === 'PASS' && parsed.data.status !== 'PASS') {
        reasons.push(`lane ${lane.name}: a plain PASS needs every lane PASS`);
      }
    }
    // A doc read from the base map: every feature the head touched needs an artifact a lane saw.
    for (const feature of input.features.features) {
      const touched = feature.sourcePaths.some(changedPath =>
        input.changedPaths.some(path => path === changedPath),
      );
      if (!touched) continue;
      const seen = input.lanes.some(lane =>
        laneResultSchema.safeParse(lane.result).success
          ? (laneResultSchema.parse(lane.result) as LaneResult).artifacts.some(artifact =>
              artifact.includes(feature.name),
            )
          : false,
      );
      if (!seen) {
        reasons.push(`feature ${feature.name} changed with no artifact a verifier saw`);
      }
    }
  }

  if (reasons.length > 0) {
    return {
      post: false,
      conclusion: 'failure',
      reasons,
      summary: renderSummary(input, reasons, laneStatuses, 'The rules refuse this verdict.'),
      laneComments: [],
    };
  }

  const summaryNote = carried ? ' The patch is unchanged.' : '';
  return {
    post: true,
    conclusion: 'success',
    reasons,
    summary: renderSummary(
      input,
      reasons,
      laneStatuses,
      `Root asked for ${input.request.verdict}.${summaryNote}`,
    ),
    laneComments: input.lanes.map(lane => ({ lane: lane.name, body: laneReportText(lane) })),
  };
}

function renderSummary(
  input: VerdictInput,
  reasons: string[],
  laneStatuses: string[],
  title: string,
): string {
  const lines: string[] = [
    `### ${VERDICT_CHECK_NAME}`,
    '',
    `${title} Head \`${input.pr.headSha}\` on \`${input.pr.baseRefName}\`.`,
    '',
    `Traced model: \`${input.run.verifierModel.provider}/${input.run.verifierModel.model}\``,
    `Root model: \`${input.run.rootModel}\``,
    `Lanes: ${laneStatuses.join(', ') || 'none'}`,
  ];
  if (input.request.notes.length > 0) {
    lines.push('', "Root's reasons:");
    for (const note of input.request.notes) {
      lines.push(`- ${note.lane} (${note.kind}): ${note.reason}`);
    }
  }
  if (reasons.length > 0) {
    lines.push('', 'Refused:');
    for (const reason of reasons) lines.push(`- ${reason}`);
  }
  lines.push('', 'Lane reports:');
  for (const lane of input.lanes) {
    lines.push('', laneReportText(lane));
  }
  return lines.join('\n');
}

export async function publishVerdict({
  decision,
  input,
  credentials,
  token: injectedToken,
  fetchImpl = fetch,
  baseUrl = 'https://api.github.com',
}: {
  decision: VerdictDecision;
  input: VerdictInput;
  credentials?: AppCredentials;
  // Tests hand in a token so they never sign a JWT; production always mints from the verifier app.
  token?: string;
  fetchImpl?: typeof fetch;
  baseUrl?: string;
}): Promise<{ posted: boolean; checkRunId?: number }> {
  if (!decision.post) return { posted: false };

  const token =
    injectedToken ??
    (
      await mintInstallationToken({
        credentials: credentials as AppCredentials,
        permissions: { ...VERIFIER_TOKEN_PERMISSIONS },
        repositories: [input.pr.repo],
        fetchImpl,
      })
    ).token;
  const api = async (path: string, body: unknown): Promise<{ id?: number }> => {
    const response = await fetchImpl(`${baseUrl}${path}`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${token}`,
        Accept: 'application/vnd.github+json',
        'Content-Type': 'application/json',
        'User-Agent': 'card-machine-verifier',
      },
      body: JSON.stringify(body),
    });
    if (!response.ok) {
      throw new Error(`GitHub ${path} returned ${response.status}`);
    }
    return (await response.json()) as { id?: number };
  };

  const check = await api(`/repos/toddwyder/${input.pr.repo}/check-runs`, {
    name: VERDICT_CHECK_NAME,
    head_sha: input.pr.headSha,
    status: 'completed',
    conclusion: decision.conclusion,
    output: { title: `Verdict ${decision.conclusion}`, summary: decision.summary.slice(0, 65000) },
  });
  for (const comment of decision.laneComments) {
    await api(`/repos/toddwyder/${input.pr.repo}/issues/${input.pr.number}/comments`, {
      body: comment.body,
    });
  }
  return { posted: true, checkRunId: check.id };
}

export { VERIFIER_APP_ID };
