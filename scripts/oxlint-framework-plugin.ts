// The two framework rules ESLint expressed through plugins that oxlint does not provide:
// a ban on hand-written loop syntax, and a requirement that every inline disable says why.

type Comment = { value: string; loc?: unknown };
type Context = {
  report: (input: { node?: unknown; loc?: unknown; message: string }) => void;
  sourceCode?: { getAllComments?: () => Comment[] };
  getSourceCode?: () => { getAllComments?: () => Comment[] };
};

const commentsOf = (context: Context): Comment[] =>
  context.sourceCode?.getAllComments?.() ?? context.getSourceCode?.().getAllComments?.() ?? [];

const descriptionOf = (value: string): string => {
  const separator = value.indexOf('--');
  return separator === -1 ? '' : value.slice(separator + 2).trim();
};

const rulesOf = (value: string): string => {
  const directive = /eslint-disable(?:-next-line|-line)?\s*(.*)$/.exec(value);
  if (!directive) return '';
  return (directive[1] ?? '').split('--')[0]?.trim() ?? '';
};

const plugin = {
  meta: { name: 'framework' },
  rules: {
    'no-loops': {
      meta: { schema: [] },
      create(context: Context) {
        const report = (node: unknown, kind: string): void =>
          context.report({
            node,
            message: `Do not use ${kind} loops. Use the workflow builder for repetition, retries and waits.`,
          });
        return {
          WhileStatement: (node: unknown) => report(node, 'while'),
          DoWhileStatement: (node: unknown) => report(node, 'do...while'),
          ForStatement: (node: unknown) => report(node, 'for'),
        };
      },
    },
    'described-disables': {
      meta: { schema: [] },
      create(context: Context) {
        return {
          Program() {
            for (const comment of commentsOf(context)) {
              if (!comment.value.includes('eslint-disable')) continue;
              if (!descriptionOf(comment.value)) {
                context.report({ loc: comment.loc, message: 'An inline disable needs a description after --.' });
              }
              if (!rulesOf(comment.value)) {
                context.report({ loc: comment.loc, message: 'An inline disable must name the rule it turns off.' });
              }
            }
          },
        };
      },
    },
  },
};

export default plugin;
