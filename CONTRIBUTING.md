# Contributing to Code Historian

Thanks for your interest in improving Code Historian! This guide covers the
basics of getting set up and the conventions we follow.

## Development setup

```bash
git clone https://github.com/KirtiJha/code-historian.git
cd code-historian
npm install
npm run build      # one-off build
npm run watch      # rebuild on change
```

Press **F5** in VS Code to launch the extension in an Extension Development Host.

## Packaging (.vsix)

The extension is **bundled** with esbuild, so most dependencies are inlined into
`dist/extension.js` and live in `devDependencies`. The exceptions are native
modules that can't be bundled (`@lancedb/lancedb`, `apache-arrow`, and the
optional neural-embedding runtime). The rule:

> A package belongs in `dependencies` **iff** it's in the esbuild `--external`
> list. Everything else is `devDependencies`.

`vsce` ships only `dependencies` from `node_modules`, so this keeps the `.vsix`
to exactly the runtime closure. **Do not** blanket-ignore `node_modules` in
`.vscodeignore` — that drops the native binaries and the packaged extension
breaks on install (CI guards against this).

Because the native binaries are per-platform (~74 MB each), build **one `.vsix`
per target** rather than a universal one:

```bash
npm run package:target            # host platform
node scripts/package-target.mjs darwin-arm64   # a specific target
```

The `Release` GitHub Actions workflow does this for all targets on a tag push.

## Quality gates

Every change must pass the same checks CI runs:

```bash
npm run lint        # eslint (0 errors required)
npm run typecheck   # tsc --noEmit
npm test            # vitest unit tests
npm run build       # esbuild bundle
```

Please add unit tests for any new pure logic. Tests live in `test/` and run
with [Vitest](https://vitest.dev). Keep testable logic in modules that do **not**
import `vscode` (see `src/services/bm25.ts`, `src/services/localEmbedding.ts`,
`src/services/sanitize.ts`, `src/webview/ui/diffUtils.ts` for the pattern) so it
can be exercised without the extension host.

## Architecture overview

| Area | Location |
|------|----------|
| Extension entry point | `src/extension.ts` |
| Change capture | `src/services/capture.ts` |
| Metadata DB (SQLite via sql.js) | `src/database/metadata.ts` |
| Vector store (LanceDB) | `src/database/vectorStore.ts` |
| Embeddings (local / Ollama / HF / OpenAI) | `src/services/embedding.ts` |
| Hybrid search + RRF | `src/services/search.ts` |
| BM25 keyword ranking | `src/services/bm25.ts` |
| LLM orchestration | `src/services/llm.ts` |
| Restoration | `src/services/restoration.ts` |
| Chat participant | `src/chat/participant.ts` |
| Webview UI (React) | `src/webview/ui/` |

## Commit & PR conventions

1. Branch from `main`.
2. Keep PRs focused; describe what changed and why.
3. Make sure all quality gates pass.
4. Update `CHANGELOG.md` under an "Unreleased" heading.

## Security

API keys are stored in VS Code's encrypted `SecretStorage`. Never log secrets,
and never write them to settings.json. Retrieved code-history context is treated
as untrusted input when building LLM prompts — preserve that boundary.
