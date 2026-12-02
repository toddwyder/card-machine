// A comment written with Todd's own key does not notify him, so the notice is the pair the
// existing stop-ping route uses: a comment on JUL-276, then an issueReminder he is
// notified about. No service issue is created. The sender lives here, outside the dashboard
// process, so it still works while the dashboard is down.
import { linearGraphQL, postCommentToIssueId } from '../../scripts/linear-cli.ts';
import type { LinearComment, LinearFetch } from '../../scripts/linear-cli.ts';

export const DASHBOARD_CARD = 'JUL-276';
export const TODD_PROFILE = 'https://linear.app/julia-next/profiles/toddwyder';
const REMINDER_LEAD_MS = 30_000;
const ISSUE_ID_QUERY = 'query DashboardIssueId($id: String!) { issue(id: $id) { id } }';
const REMINDER_MUTATION = `mutation DashboardReminder($id: String!, $at: DateTime!) { issueReminder(id: $id, reminderAt: $at) { success } }`;

const oneLine = (value: unknown, limit = 400): string => String(value ?? '').replace(/\s+/g, ' ').trim().slice(0, limit);

export const KINDS: readonly string[] = Object.freeze(['down', 'recovery']);

export type DashboardNotice = {
  kind?: string;
  detail?: string;
  address?: string;
  at?: string;
  downSince?: string | null;
};

export function dashboardNotice({ kind, detail = '', address = '', at = new Date().toISOString(), downSince = null }: DashboardNotice = {}): string {
  if (kind === undefined || !KINDS.includes(kind)) throw new Error(`unknown dashboard notice kind: ${kind}`);
  const where = address ? ` at ${address}` : '';
  if (kind === 'down') {
    return [
      `${TODD_PROFILE} Julia dashboard is down.`,
      '',
      `Its health check${where} failed three times in a row, about a minute apart.`,
      `Last failure at ${at}: ${oneLine(detail) || 'the health check did not answer'}.`,
      '',
      'The unit restarts on its own, and this is the only notice while it stays down: one more follows when it answers again.',
      'Nothing is needed from you.',
    ].join('\n');
  }
  const since = downSince ? ` It went down at ${downSince}.` : '';
  return [
    `${TODD_PROFILE} Julia dashboard is answering again.`,
    '',
    `Its health check${where} passed at ${at}, after three failures in a row.${since}`,
    'Nothing is needed from you.',
  ].join('\n');
}

export type CardAlertOptions = {
  body?: string;
  apiKey?: string;
  fetchImpl?: LinearFetch;
  card?: string;
};

export type CardAlert = {
  comment: string | null;
  commentId: string | null;
  reminded: boolean;
  remindAt: string;
};

export async function sendCardAlert({ body, apiKey, fetchImpl = fetch, card = DASHBOARD_CARD }: CardAlertOptions = {}): Promise<CardAlert> {
  const { issue } = await linearGraphQL(ISSUE_ID_QUERY, { id: card }, { apiKey, fetchImpl }) as { issue?: { id?: string } };
  const issueId = issue?.id;
  if (typeof issueId !== 'string' || !issueId) throw new Error(`no issue id for ${card}`);
  const comment: LinearComment = await postCommentToIssueId(issueId, body, { apiKey, fetchImpl });
  const remindAt = new Date(Date.now() + REMINDER_LEAD_MS).toISOString();
  const { issueReminder } = await linearGraphQL(REMINDER_MUTATION, { id: issueId, at: remindAt }, { apiKey, fetchImpl }) as { issueReminder?: { success?: boolean } };
  if (!issueReminder?.success) throw new Error(`issueReminder did not report success for ${card}`);
  return { comment: comment.url ?? null, commentId: comment.id ?? null, reminded: issueReminder.success, remindAt };
}

export async function sendDashboardNotice(notice: DashboardNotice, { apiKey, fetchImpl = fetch, card = DASHBOARD_CARD }: Omit<CardAlertOptions, 'body'> = {}): Promise<CardAlert & { kind: string | undefined }> {
  const body = dashboardNotice(notice);
  const sent = await sendCardAlert({ body, apiKey, fetchImpl, card });
  return { kind: notice.kind, ...sent };
}
