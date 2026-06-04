# Changelog

All notable changes to the Code Historian extension are documented here. The
format is based on [Keep a Changelog](https://keepachangelog.com/).

## [Unreleased]

### Added
- **Built-in neural embeddings.** The zero-config `local` provider now runs a
  small sentence-transformer (all-MiniLM-L6-v2, 384-dim) locally via
  Transformers.js — no API key, no server, weights cached after a one-time
  ~23 MB download. This substantially improves semantic-search recall over the
  previous hashing embedding, which is kept as an automatic fallback when the
  ONNX runtime can't load (e.g. unsupported platform). The model loads in the
  background so activation is never blocked.
  - When the embedding backend changes (hashing → neural, or a provider switch),
    the vector index is automatically rebuilt so old and new vectors are never
    mixed. A backend signature is tracked in the metadata DB to detect this.
  - Added `embedAllPending()` to drain the full backlog when re-indexing.
  - `@xenova/transformers` is an **optional** dependency: if it (or its native
    ONNX runtime) isn't installed, the extension still works on the hashing
    fallback. *Packaging note:* like the existing `@lancedb/lancedb` dependency,
    it is loaded at runtime from `node_modules`, so a packaged `.vsix` must ship
    it (platform-specific packaging is recommended to keep size down).
- **Symbol extraction.** Captured changes now record the functions/classes they
  touched (via VS Code's document symbol provider), so symbol history, the
  clickable symbol tags, and symbol-aware search actually work. Also records the
  active function/class for each change.
- **Inline history CodeLens.** Unobtrusive lenses above a file ("N changes in
  history") and its functions/classes ("k versions"), gated by
  `codeHistorian.ui.showInlineHistory`. Click to jump to the file or symbol
  history.
- **Undo a restore.** Restoring now offers a one-click Undo via a native
  notification (backed by the existing backup mechanism).
- **Native diff actions.** "Compare with current" opens VS Code's diff editor
  (file now ↔ before this change); "Open diff" shows the change's unified diff
  with syntax highlighting.
- **`codeHistorian.debug` setting** to opt into verbose DEBUG logging.
- DB-layer integration tests (compression, BM25 ranking, bookmarks, retention,
  symbol/file lookup) running against sql.js in Node.

### Fixed
- **Broken packaged extension (`.vsix`).** The bundle externalizes native
  modules (`@lancedb/lancedb`, `apache-arrow`) that can't be inlined, but
  `.vscodeignore` blanket-excluded `node_modules`, so a packaged `.vsix` shipped
  **zero** dependency files — the vector store binary was missing and the
  extension would fail on install (it only worked when run from source). Now:
  - `dependencies` contains only the externalized (must-ship) packages;
    everything that esbuild bundles is a `devDependency`, so vsce ships exactly
    the runtime closure (verified: the native binary is now in the `.vsix`).
  - Platform-specific packaging (`npm run package:target`, plus a `Release`
    GitHub Actions workflow building one `.vsix` per OS/arch) keeps size sane —
    each binary is ~74 MB, so a single all-platforms package would be ~370 MB.
  - CI now fails if the native vector-store binary ever falls out of the package
    again.
  - Removed a stale `--external:vectordb` flag (package no longer used).
- **Duplicate embeddings.** Changes were embedded before their rows were
  inserted, leaving `embedding_id` NULL and causing re-embedding (a duplicate
  vector) on every restart. Embedding now happens after the flush.
- **File history** used an absolute path against relative-path records and
  returned nothing; it now matches correctly.
- API keys and full settings are no longer written to the output channel, and
  the output panel no longer pops open on every settings save.

### Added (previously)
- **Zero-config built-in embeddings.** A new `local` embedding provider (now the
  default) produces deterministic vectors with no API key, model download, or
  local server, so semantic search works on first run.
- **Symbol time-travel.** "Show Symbol History" command (Command Palette and
  editor context menu) plus clickable symbol tags in the timeline and a
  dedicated symbol input in the Search panel.
- **Bookmarks.** Pin important changes (e.g. "before the refactor") from the
  timeline, change-detail panel, and search results (star toggle), with a
  "Bookmarks" view in the Search panel. Backed by a new bookmarks table and the
  "Toggle Bookmark for Change" command.
- **Local reranker.** A free, offline BM25-based reranker now refines the top
  search candidates by default (no API key required).
- **Real BM25 keyword ranking** for keyword search (candidate retrieval + BM25
  scoring) instead of unranked `LIKE` matching.
- **Keyboard shortcuts** for Open Timeline (`Ctrl/Cmd+Shift+H`) and Search
  History (`Ctrl/Cmd+Alt+F`).
- **Automatic retention enforcement** on startup: prunes changes (and their
  vectors) older than `maxHistoryDays`, then vacuums to reclaim space.
- **Encrypted secret storage** for all API keys, with automatic migration of any
  plaintext keys out of `settings.json`.
- Unit test suite (Vitest) and GitHub Actions CI (lint, typecheck, test, build).
- Getting-started walkthrough content (`media/walkthrough/`).
- `CONTRIBUTING.md` and this changelog.

### Fixed
- Saves no longer silently drop changes when no debounced edit preceded them.
- Batch inserts are now wrapped in a transaction (all-or-nothing).
- Diffs are gzip-compressed at rest (the previously unused `diff_compressed`
  column) and transparently decompressed on read.
- Timeline diff fallback now shows deletions too (proper LCS diff), not just
  additions.
- Corrupt metadata databases are detected on load and rebuilt (the corrupt file
  is preserved alongside).
- Rename restoration is now implemented (moves the file back to its old path).
- The `local` reranker is implemented instead of a silent passthrough stub.
- Hardened the RAG prompt against prompt injection from retrieved file content.
- Hardened vector deletion against quote injection and capped vector `topK`.
- Bounded the in-memory document snapshot cache to avoid unbounded growth.
- Stats are cached (60s) to avoid full-table scans on every webview refresh.
- Fixed the broken `chat` module re-export.
- Fixed the broken eslint configuration and the Get-Started walkthrough links.
- Removed leftover `console.log` debugging from the webview.

### Changed
- Markdown rendering in chat now supports links and fenced code blocks and parses
  emphasis more robustly.
- Documentation (README) updated to accurately describe keyword search (BM25, not
  FTS5), keybindings, and per-provider API-key settings.

## [1.0.0]
- Initial release: automatic change capture, hybrid RAG search, `@historian`
  chat participant, restoration, and the timeline UI.
