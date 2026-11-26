# ADR 0007: Pure Builder Planning and Atomic Safe-Apply

- **Status**: Accepted
- **Date**: 2026-11-24 (extracted from code comments)
- **Scope**: `lib/builder.js`, `lib/builder_apply.js`, `lib/engine.js`, `cli/build.mjs`

## Context

Scaffolding new Odoo modules, models, views, and ACL rows touches real workspace files that may not be under version control or may belong to upstream Odoo core/enterprise addons. Writing partial output on validation errors or clobbering concurrent edits risks corrupting a developer's workspace.

## Decision

1. **Pure planning separated from disk I/O (`lib/builder.js`)**:
   - `plannedPaths(spec)` tells callers which files to read; `buildPlan(spec, ctx)` takes their current contents in `ctx.existing` and returns `{ ok, files, warnings, errors }` with zero filesystem access.
   - **Fail fast**: any validation error empties `files` so nothing is ever half-planned.
   - **Non-blocking warnings**: advisory issues (missing `name` field, unknown comodel, naming conventions, unverified mixin fields such as `mail.thread`) warn without blocking generation.
   - `classifyFields(fields, closure)` is the single shared reachability test used by both `buildPlan` and `fieldtokens` (`yes` = some definer in depends closure, `no`, or `maybe` for legacy single-definer indexes), ensuring the CLI/UI and plan generator never disagree.
   - `builderModelsFromPython()` lowercases field types for wide/searchable classification, keeps full multi-definer provenance, and resolves the *rank-sorted* first definer (`resolveModel(...).modules[0]`) for models referenced by the spec so ACL `model_*` XML IDs never point at an inheritor's module.
   - `builderMeta()` is the single source of truth for supported field types, flags, presets, view types, and limits.
2. **Dry-run by default and defensive atomic writes (`cli/build.mjs`, `lib/builder_apply.js`)**:
   - All builder CLI commands dry-run by default (printing plan + LCS line diff, exiting `0`); only `--apply` writes to disk.
   - **Target guard (`assertWritableTarget`)**: only an addons directory inside a discovered, non-core root is writable; every plan path must stay strictly inside that directory (no absolute paths, no `..`).
   - **Pre-flight validation before the first write**: `create` refuses existing files; `patch` refuses files whose on-disk text changed since planning (`stale-file`). In `readIfExists`, both `ENOENT` and `ENOTDIR` return `undefined` (a parent that is a file fails cleanly during write/rollback).
   - **Atomic per-file replacement & rollback**: patched files get a `<file>.bak` backup (unless `--no-backup`) and are written via temp file + `rename` in the same directory. If any write fails midway, files created so far are removed and patched files are restored, with any rollback errors reported explicitly.
   - **Transitive `dependsClosure`**: walks manifests across every root (core included), skipping unfound external dependencies (Odoo enforces those at install time; the closure only narrows view-field reachability).

## Consequences

- Planning is 100% deterministic and unit-testable without disk fixtures.
- Accidental writes to Odoo core addons, stale overwrites, and half-applied scaffolds are prevented by construction.
- Note: textual regex patching of `__manifest__.py` and `__init__.py` in `lib/builder.js` is tracked for replacement with an AST/token-aware patcher in GitHub issue #1.
