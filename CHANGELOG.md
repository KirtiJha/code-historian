# Changelog

All notable changes to the Code Historian extension are documented here. The
format is based on [Keep a Changelog](https://keepachangelog.com/).

## [Unreleased]

### Added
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
