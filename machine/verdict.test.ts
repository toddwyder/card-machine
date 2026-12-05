import { test } from 'node:test';
import assert from 'node:assert/strict';
import { generateKeyPairSync } from 'node:crypto';
import {
  decideVerdict,
  endsWithVerifierName,
  laneReportText,
  publishVerdict,
  VERDICT_CHECK_NAME,
  type LaneInput,
  type LaneResult,
  type SpanRow,
  type VerdictInput,
} from './verdict.ts';

const HEAD = 'a'.repeat(40);
const VERIFIER_MODEL = { provider: 'commandcode.chat', model: 'deepseek/deepseek-v4.1-flash' };

function span(
  spanId: string,
  spanType: string,
  eventType: string,
  provider: string | null = VERIFIER_MODEL.provider,
  model: string | null = VERIFIER_MODEL.model,
): SpanRow {
  return { spanId, spanType, eventType, provider, model };
}

function traceOf(spanId = 'span-1'): SpanRow[] {
  return [
    span(spanId, 'model_inference', 'start'),
    span(spanId, 'model_inference', 'end'),
  ];
}

function result(overrides: Partial<LaneResult> = {}): LaneResult {
  return {
    lane: 'gates',
    headSha: HEAD,
    status: 'PASS',
    artifacts: [],
    findings: [],
    method: 'ran the tests at the head',
    ...overrides,
  };
}

function lane(name: string, overrides: Partial<LaneInput> = {}): LaneInput {
  return {
    name,
    exitCode: 0,
    unitStatus: 'completed',
    result: result({ lane: name }),
    trace: traceOf(`span-${name}`),
    fresh: true,
    ...overrides,
  };
}

function input(overrides: Partial<VerdictInput> = {}): VerdictInput {
  return {
    pr: { repo: 'card-machine', number: 108, headSha: HEAD, baseRefName: 'main' },
    run: {
      runId: 'run-1',
      rootAgentId: 'root-1',
      rootModel: 'deepseek/deepseek-v4.1-flash',
      builderModels: ['claude-sonnet-5-5'],
      verifierModel: VERIFIER_MODEL,
    },
    request: { verdict: 'PASS', notes: [] },
    call: { agentId: 'root-1', fromRoot: true },
    lanes: [lane('gates'), lane('live'), lane('diff-audit')],
    requiredChecks: [
      { name: 'checks', conclusion: 'success', headSha: HEAD },
      { name: 'package-tests', conclusion: 'success', headSha: HEAD },
      { name: 'web', conclusion: 'success', headSha: HEAD },
      { name: 'repository-hygiene', conclusion: 'success', headSha: HEAD },
      { name: 'changes', conclusion: 'success', headSha: HEAD },
    ],
    features: { features: [] },
    changedPaths: [],
    docsOnly: false,
    headSha: HEAD,
    ...overrides,
  };
}

function refusals(overrides: Partial<VerdictInput>): string[] {
  return decideVerdict(input(overrides)).reasons;
}

test('a clean three-lane swarm passes and prints every lane report verbatim', () => {
  const decision = decideVerdict(input());
  assert.deepEqual(decision.reasons, []);
  assert.equal(decision.post, true);
  assert.equal(decision.conclusion, 'success');
  assert.equal(decision.laneComments.length, 3);
  for (const name of ['gates', 'live', 'diff-audit']) {
    const comment = decision.laneComments.find(item => item.lane === name);
    assert.ok(comment);
    assert.ok(comment.body.includes(name));
    assert.ok(decision.summary.includes(name));
  }
  assert.ok(decision.summary.includes(VERIFIER_MODEL.provider));
  assert.ok(decision.summary.includes(VERIFIER_MODEL.model));
});

test('PASS+NOTES over an other finding passes when Root gives a reason', () => {
  const lanes = [
    lane('gates'),
    lane('live', {
      result: result({
        lane: 'live',
        findings: [{ kind: 'other', detail: 'slow first paint' }],
      }),
    }),
    lane('diff-audit'),
  ];
  const decision = decideVerdict(
    input({
      lanes,
      request: {
        verdict: 'PASS+NOTES',
        notes: [{ lane: 'live', kind: 'other', reason: 'cosmetic, no user path' }],
      },
    }),
  );
  assert.deepEqual(decision.reasons, []);
  assert.equal(decision.post, true);
  assert.ok(decision.summary.includes('cosmetic, no user path'));
});

test('an other finding without a Root reason is refused', () => {
  const lanes = [
    lane('gates'),
    lane('live', {
      result: result({ lane: 'live', findings: [{ kind: 'other', detail: 'slow' }] }),
    }),
    lane('diff-audit'),
  ];
  assert.ok(
    refusals({ lanes, request: { verdict: 'PASS+NOTES', notes: [] } }).some(reason =>
      reason.includes('no reason'),
    ),
  );
});

test('a plain PASS over any non-PASS lane is refused', () => {
  const lanes = [
    lane('gates'),
    lane('live', { result: result({ lane: 'live', status: 'ISSUES' }) }),
    lane('diff-audit'),
  ];
  assert.ok(refusals({ lanes }).some(reason => reason.includes('plain PASS')));
});

test('a model id ending in the verifier name is refused (S2)', () => {
  assert.equal(endsWithVerifierName('anthropic/claude-sonnet-4-6-verifier'), true);
  const lanes = [
    lane('gates', {
      trace: [
        span('s', 'model_inference', 'start', 'anthropic', 'claude-sonnet-4-6-verifier'),
        span('s', 'model_inference', 'end', 'anthropic', 'claude-sonnet-4-6-verifier'),
      ],
    }),
    lane('live'),
    lane('diff-audit'),
  ];
  assert.ok(refusals({ lanes }).some(reason => reason.includes("verifier's name")));
});

test('a lane that exited non-zero with a PASS is refused (S3)', () => {
  const lanes = [lane('gates', { exitCode: 1 }), lane('live'), lane('diff-audit')];
  assert.ok(refusals({ lanes }).some(reason => reason.includes('exited 1 and still reported PASS')));
});

test('a prose verdict before the structured result is refused (S4)', () => {
  const lanes = [
    lane('gates', { proseBeforeResult: true }),
    lane('live'),
    lane('diff-audit'),
  ];
  assert.ok(refusals({ lanes }).some(reason => reason.includes('prose verdict came before')));
});

test('a model span with no end event is refused (N2)', () => {
  const lanes = [
    lane('gates', { trace: [span('s', 'model_inference', 'start')] }),
    lane('live'),
    lane('diff-audit'),
  ];
  assert.ok(refusals({ lanes }).some(reason => reason.includes('no end event')));
});

test('a model span whose end lost its provider or model is refused (N2)', () => {
  const lanes = [
    lane('gates', {
      trace: [span('s', 'model_inference', 'start'), span('s', 'model_inference', 'end', null, null)],
    }),
    lane('live'),
    lane('diff-audit'),
  ];
  assert.ok(refusals({ lanes }).some(reason => reason.includes('ended with provider null')));
});

test('NULL start events alone still pass (N2)', () => {
  const lanes = [
    lane('gates', {
      trace: [
        span('s', 'model_inference', 'start', null, null),
        span('s', 'model_inference', 'end'),
      ],
    }),
    lane('live'),
    lane('diff-audit'),
  ];
  assert.deepEqual(refusals({ lanes }), []);
});

test('a model span on another model is refused', () => {
  const lanes = [
    lane('gates', {
      trace: [
        span('s', 'model_inference', 'start', 'anthropic', 'claude-sonnet-5-5'),
        span('s', 'model_inference', 'end', 'anthropic', 'claude-sonnet-5-5'),
      ],
    }),
    lane('live'),
    lane('diff-audit'),
  ];
  assert.ok(refusals({ lanes }).some(reason => reason.includes('not the verifier line')));
});

test('a stray memory or helper model span is refused (N3, N4)', () => {
  for (const spanType of ['memory_operation', 'helper', 'title']) {
    const lanes = [
      lane('gates', {
        trace: [...traceOf(), span('stray', spanType, 'start', 'openai', 'gpt-6.1-sol')],
      }),
      lane('live'),
      lane('diff-audit'),
    ];
    assert.ok(
      refusals({ lanes }).some(reason => reason.includes(`${spanType} span`)),
      `expected a refusal for ${spanType}`,
    );
  }
});

test('a stray span that resolves its model on the end row is refused (N3, N4)', () => {
  const lanes = [
    lane('gates', {
      trace: [
        ...traceOf(),
        span('stray', 'memory_operation', 'start', null, null),
        span('stray', 'memory_operation', 'end', 'openai', 'gpt-6.1-sol'),
      ],
    }),
    lane('live'),
    lane('diff-audit'),
  ];
  assert.ok(refusals({ lanes }).some(reason => reason.includes('memory_operation span')));
});

test('a lane whose trace holds no model span is refused', () => {
  const lanes = [lane('gates', { trace: [] }), lane('live'), lane('diff-audit')];
  assert.ok(refusals({ lanes }).some(reason => reason.includes('no model span')));
});

test('a model end event with no start event is refused (N2)', () => {
  const lanes = [
    lane('gates', { trace: [span('s', 'model_inference', 'end', null, null)] }),
    lane('live'),
    lane('diff-audit'),
  ];
  assert.ok(refusals({ lanes }).some(reason => reason.includes('without a start event')));
});

test('each blocking finding kind is refused', () => {
  for (const kind of ['failed-gate', 'failing-run-at-head', 'user-bug', 'wrong-shipped-doc']) {
    const lanes = [
      lane('gates'),
      lane('live', { result: result({ lane: 'live', findings: [{ kind, detail: 'x' }] }) }),
      lane('diff-audit'),
    ];
    assert.ok(
      refusals({ lanes }).some(reason => reason.includes(kind)),
      `expected a refusal for ${kind}`,
    );
  }
});

test('a red required check at the head is refused', () => {
  const requiredChecks = input().requiredChecks.map(check =>
    check.name === 'package-tests' ? { ...check, conclusion: 'failure' } : check,
  );
  assert.ok(
    refusals({ requiredChecks }).some(reason => reason.includes('package-tests is failure')),
  );
});

test('a required check green at another sha is refused', () => {
  const requiredChecks = input().requiredChecks.map(check =>
    check.name === 'web' ? { ...check, headSha: 'b'.repeat(40) } : check,
  );
  assert.ok(refusals({ requiredChecks }).some(reason => reason.includes('not at the head')));
});

test('a missing required check is refused', () => {
  const requiredChecks = input().requiredChecks.filter(check => check.name !== 'web');
  assert.ok(refusals({ requiredChecks }).some(reason => reason.includes('web is missing')));
});

test('a BLOCKED lane is refused', () => {
  const lanes = [
    lane('gates'),
    lane('live', { result: result({ lane: 'live', status: 'BLOCKED' }) }),
    lane('diff-audit'),
  ];
  const reasons = refusals({ lanes });
  assert.ok(reasons.some(reason => reason.includes('BLOCKED')));
});

test('a missing lane is refused', () => {
  assert.ok(refusals({ lanes: [lane('gates'), lane('live')] }).some(reason => reason.includes('diff-audit is missing')));
});

test('a lane that judged another head is refused', () => {
  const lanes = [
    lane('gates', { result: result({ headSha: 'c'.repeat(40) }) }),
    lane('live'),
    lane('diff-audit'),
  ];
  assert.ok(refusals({ lanes }).some(reason => reason.includes('judged')));
});

test('a lane whose unit did not complete is refused', () => {
  const lanes = [lane('gates', { unitStatus: 'failed' }), lane('live'), lane('diff-audit')];
  assert.ok(refusals({ lanes }).some(reason => reason.includes('did not complete')));
});

test('a missing feature artifact is refused', () => {
  const features = { features: [{ name: 'run-view', sourcePaths: ['dashboard/run.tsx'] }] };
  const reasons = refusals({ features, changedPaths: ['dashboard/run.tsx'] });
  assert.ok(reasons.some(reason => reason.includes('run-view changed with no artifact')));
  const withArtifact = [lane('gates'), lane('live'), lane('diff-audit')].map(item =>
    item.name === 'live'
      ? lane('live', { result: result({ lane: 'live', artifacts: ['screenshot: run-view page'] }) })
      : item,
  );
  assert.deepEqual(refusals({ features, changedPaths: ['dashboard/run.tsx'], lanes: withArtifact }), []);
});

test('a call from outside this run is refused', () => {
  assert.ok(
    refusals({ call: { agentId: 'owner-1', fromRoot: true } }).some(reason =>
      reason.includes("not this run's Root"),
    ),
  );
});

test("Root on a builder's model is refused", () => {
  const run = { ...input().run, rootModel: 'claude-sonnet-5-5' };
  assert.ok(refusals({ run }).some(reason => reason.includes('judge is the author')));
});

test('a head that moved after the lanes ran is refused', () => {
  assert.ok(refusals({ headSha: 'd'.repeat(40) }).some(reason => reason.includes('head moved')));
});

test('a docs-only change with no fresh diff-audit lane is refused', () => {
  const lanes = [lane('gates'), lane('live'), lane('diff-audit', { fresh: false })];
  assert.ok(refusals({ docsOnly: true, lanes }).some(reason => reason.includes('fresh diff-audit')));
});

test('a docs-only change with a fresh diff-audit lane passes', () => {
  const decision = decideVerdict(
    input({ docsOnly: true, lanes: [lane('diff-audit')] }),
  );
  assert.deepEqual(decision.reasons, []);
  assert.equal(decision.post, true);
});

test('lanes recorded at an earlier head carry across an unchanged patch id', () => {
  const EARLIER = 'b'.repeat(40);
  const carriedLane = (name: string) =>
    lane(name, { result: result({ lane: name, headSha: EARLIER }), fresh: false });
  const decision = decideVerdict(
    input({
      lanes: [carriedLane('gates'), carriedLane('live'), carriedLane('diff-audit')],
      verifiedPatchId: 'patch-1',
      headPatchId: 'patch-1',
    }),
  );
  assert.deepEqual(decision.reasons, []);
  assert.equal(decision.post, true);
  assert.ok(decision.summary.includes('patch is unchanged'));
});

test('an earlier-head lane does not carry when the patch id changed', () => {
  const EARLIER = 'b'.repeat(40);
  const carriedLane = (name: string) =>
    lane(name, { result: result({ lane: name, headSha: EARLIER }), fresh: false });
  const reasons = refusals({
    lanes: [carriedLane('gates'), carriedLane('live'), carriedLane('diff-audit')],
    verifiedPatchId: 'patch-1',
    headPatchId: 'patch-2',
  });
  assert.ok(reasons.some(reason => reason.includes('judged')));
});

test('a finding kind the gate does not know is refused', () => {
  const lanes = [
    lane('gates'),
    lane('live', {
      result: result({
        lane: 'live',
        findings: [{ kind: 'failing-run-at-headh', detail: 'a typo must not pass' }],
      }),
    }),
    lane('diff-audit'),
  ];
  assert.ok(refusals({ lanes }).some(reason => reason.includes('not one the gate knows')));
});

test('Root asking for FAIL always posts a failing check', () => {
  const decision = decideVerdict(input({ request: { verdict: 'FAIL', notes: [] } }));
  assert.equal(decision.post, true);
  assert.equal(decision.conclusion, 'failure');
  assert.equal(decision.laneComments.length, 3);
});

test('a refused verdict posts nothing', async () => {
  const decision = decideVerdict(input({ lanes: [] }));
  assert.equal(decision.post, false);
  assert.deepEqual(decision.laneComments, []);
  const result = await publishVerdict({
    decision,
    input: input(),
    credentials: { appId: 1, privateKeyPem: 'unused' },
    fetchImpl: async () => {
      throw new Error('a refused verdict must not reach GitHub');
    },
  });
  assert.deepEqual(result, { posted: false });
});

test('an allowed verdict posts the required check from the verifier app and one comment per lane', async () => {
  const calls: { url: string; body: unknown; authorization: string }[] = [];
  const fetchImpl = (async (url: string, init: RequestInit) => {
    const headers = init.headers as Record<string, string>;
    calls.push({
      url,
      body: JSON.parse(String(init.body)),
      authorization: headers.Authorization,
    });
    return new Response(JSON.stringify({ id: 99 }), { status: 200 });
  }) as unknown as typeof fetch;

  const decision = decideVerdict(input());
  const result = await publishVerdict({
    decision,
    input: input(),
    token: 'verifier-token',
    fetchImpl,
  });
  assert.deepEqual(result, { posted: true, checkRunId: 99 });

  const checkCall = calls.find(call => call.url.includes('/check-runs'));
  assert.ok(checkCall);
  assert.equal((checkCall.body as { name: string }).name, VERDICT_CHECK_NAME);
  assert.equal((checkCall.body as { head_sha: string }).head_sha, HEAD);
  assert.equal((checkCall.body as { conclusion: string }).conclusion, 'success');
  assert.ok((checkCall.body as { output: { summary: string } }).output.summary.includes('gates'));
  assert.equal(checkCall.authorization, 'Bearer verifier-token');

  const comments = calls.filter(call => call.url.includes('/comments'));
  assert.equal(comments.length, 3);
  assert.ok(comments.every(call => call.authorization === 'Bearer verifier-token'));
});

test('the production token asks only for the grants the verifier app holds', async () => {
  const calls: { url: string; body?: { permissions?: Record<string, string> } }[] = [];
  const fetchImpl = (async (url: string, init?: RequestInit) => {
    calls.push({ url, body: init?.body ? JSON.parse(String(init.body)) : undefined });
    if (url.endsWith('/app/installations')) {
      return new Response(
        JSON.stringify([{ id: 7, account: { login: 'toddwyder' } }]),
        { status: 200 },
      );
    }
    if (url.includes('/access_tokens')) {
      return new Response(JSON.stringify({ token: 'minted', expires_at: '' }), {
        status: 200,
      });
    }
    return new Response(JSON.stringify({ id: 1 }), { status: 200 });
  }) as unknown as typeof fetch;

  const { privateKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
  const decision = decideVerdict(input());
  await publishVerdict({
    decision,
    input: input(),
    credentials: {
      appId: 1,
      privateKeyPem: privateKey.export({ type: 'pkcs8', format: 'pem' }).toString(),
    },
    fetchImpl,
  });
  const mint = calls.find(call => call.url.includes('/access_tokens'));
  assert.deepEqual(mint?.body?.permissions, {
    checks: 'write',
    pull_requests: 'write',
    metadata: 'read',
  });
});

test('laneReportText is the recorded result, unedited', () => {
  const recorded = result({ lane: 'gates', artifacts: ['test-log: 71 passed'] });
  const text = laneReportText(lane('gates', { result: recorded }));
  assert.ok(text.includes(JSON.stringify(recorded, null, 2)));
});
