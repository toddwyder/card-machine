# Single role-model reader

`machine/models.ts` reads `~/.agents/pstack-models.md` or `PSTACK_MODELS_FILE`. It parses role lines and resolves the requested role. The four former machine stage roles are no longer required. Start remains stopped and does not read a model.

## Proof

Run `node --test machine/models.test.ts scripts/check-role-models.test.ts` and `node scripts/check-role-models.ts`. Capture parsed role results, the missing-role/file errors, and the planted second-reader refusal. Use temporary fixture files rather than changing the live models file for a negative test.

The only model-reader code is `machine/models.ts`. Agent-facing docs name roles or model kinds, never specific model IDs. The e2e configuration is model-less and contains no keyed provider.
