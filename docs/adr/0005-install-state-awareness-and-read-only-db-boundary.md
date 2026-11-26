# ADR 0005: Install-State Awareness and Read-Only CLI/DB Boundary

- **Status**: Accepted
- **Date**: 2026-11-24 (extracted from code comments)
- **Scope**: `lib/engine.js`, `cli/odoo-dc.mjs`, `lib/error_trace.js`

## Context

`odoo-dc` indexes addons directly from disk, where uninstalled or disabled modules sit alongside active ones. Reporting disabled modules as live misleads developers, while silently failing when no database is available would break offline use. Furthermore, the CLI must remain strictly read-only for lookup commands and safe to script in pipelines.

## Decision

1. **Three-valued install state (`true | false | null`)**:
   - `state.installedModules` is a `Set` when the caller provides an installed-module list (`--db` / `--installed` / `ODOO_DC_DB` / `ODOO_DC_INSTALLED`), and `null` when unknown. Every `installed` annotation derives from this single source.
   - `null` means "unknown", never a guess: `--installed-only` (`onlyInstalled=1`) drops only rows where `installed === false`, keeps `null` rows, and emits an explicit warning explaining that the filter was inconclusive.
   - Install filtering runs *after* per-action limits so `total` keeps meaning "unfiltered match count" while `filtered` reconciles the difference.
   - Every row naming a module is filtered consistently — including method flows and external writers in `modelflows` (`field`). In `pymethod`, dropping an uninstalled step renumbers remaining steps (`1..N`) and keeps `selectedStep` pointing at its definition. In `dupes`, dropping an uninstalled copy that leaves `< 2` methods drops the cluster.
   - In `pymodel`, a field row's `installed` reflects its effective definer while each entry in `definers` carries its own `installed` and `effective` state.
2. **Read-only-by-construction `psql` integration**:
   - `--db` takes precedence over `--installed` when both are supplied (live DB is the authority).
   - `psqlInstalledModules()` enforces read-only safety at three layers: `-X` skips `~/.psqlrc`, the SQL is a single constant `SELECT` (no string interpolation; DB name is passed via `argv`), and `PGOPTIONS` sets `default_transaction_read_only=on` with a statement timeout.
   - A failing `--db` probe degrades gracefully to `installedModules: null` with `installed.error` and a warning (exit 0, never exit 1).
3. **CLI contract & exit codes**:
   - Lookup commands are strictly read-only (`READ_ACTIONS` excludes `save`, `folders`, and POST-only actions). Only `cli/build.mjs` commands write, and only with `--apply`.
   - Command names are validated against `COMMANDS` / `isBuilderCommand` *before* root discovery so a typo exits `2` even outside an Odoo workspace.
   - Stable exit codes: `0` success, `1` runtime/engine error, `2` usage/flag error, `3` not-found (`NOT_FOUND_CODES`), so scripts can distinguish "absent" from "failed".
   - View commands (`view`, `compose`, `related`, `impact`) retry once with `includeData=1` on a not-found error so views declared in `data/` or `demo/` XML are found instead of returning a false `unknown-view`.
   - Data/demo skip warnings are emitted once per root per process (`warnedDataSkips`) rather than repeated on every `batch` line.
   - `EPIPE` on `process.stdout` exits cleanly (a closed pipe like `| head` is the reader's choice, not a failure).
   - `--trace` / `ODOO_DC_TRACE=1` and `ODOO_DC_TRACE_FILE` are strictly additive: they never change the default `{ error, code, message }` contract or exit code, and trace write failures never mask the original error.

## Consequences

- Safe offline operation with loud warnings when install state is unknown, and zero risk of mutating an Odoo database when `--db` is supplied.
- Predictable exit codes and JSON stderr errors make `odoo-dc` reliable for shell pipelines and AI agents.
