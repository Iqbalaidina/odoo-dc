# ADR 0003: Transport-Free Core, Workspace Discovery, and Disk Caching

- **Status**: Accepted
- **Date**: 2026-11-24 (extracted from code comments)
- **Scope**: `lib/engine.js`

## Context

The engine serves both the standalone `odoo-dc` CLI and the Harness browser plugin HTTP route. Real Odoo workspaces vary widely in layout: flat roots (`odoo/addons`), nested client/OCA collections (`custom_addons/<client>/<module>`, `custom-addons/OCA/<repo>/<module>`), and co-located enterprise trees (`enterprise`, `enterprise12`, `custom-addons/enterprise`). Queries like `search`, `actions`, `compose`, and `field` frequently span custom, enterprise, and core roots, while repeated CLI calls need low latency.

## Decision

1. **Transport-free engine boundary**:
   - `lib/engine.js` owns root discovery, XML/Python/security/xmlid indexes, and `readAction()`. It never imports the CLI or HTTP layer, throwing `EngineError(code, status, message, body)` for adapters to map to exit codes or HTTP responses.
   - `createEngine({ base, roots, host, installedModules })` owns one state object whose caches live for the lifetime of the facade. Explicit `roots` never consult `host`.
2. **Bounded multi-root discovery & enterprise deduplication**:
   - `countManifests(dir, maxDepth)` probes up to depth 3 with a directory cap so nested collections are discovered cheaply without scanning huge non-Odoo trees.
   - Never register an ancestor of an already-discovered addons root (e.g. `odoo/` above `odoo/addons`).
   - Enterprise directories are exposed as their own root and added to the containing custom root's `excludes` list so enterprise modules are never indexed twice.
   - Every module directory is recorded during XML walks even if it has no views, because its `__manifest__.py` is still needed for dependency ordering.
   - Under `static/`, only `static/src/xml/` is walked for view/QWeb templates; the rest of the asset tree cannot hold view records.
   - Files declaring only window actions (no views) remain listed in index summaries so action lookups and cross-root resolution can open them.
3. **Workspace-wide default scope & cross-root resolution**:
   - `search`, `actions`, and Python queries default to `scope=workspace` across every addons root of the workspace (tagging each hit with its root) so a partial hit in one collection cannot hide a better hit in another; `--root <name>` or `--scope root` narrows to a single root.
   - Primary-view type lookups accumulate in `state.globalTypes`; indexing a new root re-resolves extension view types already cached in other roots so custom extensions of core views display the right view type.
   - Action detail resolution indexes sibling roots on demand when `view_id` or `act_window.view` references are not found in the owning root.
4. **Tiered in-memory and atomic disk caching**:
   - In-memory Python and security indexes persist for the lifetime of the process (read-only modes) until an explicit `refresh=1` or `clearRootCachesAfterBuild()` (which drops every `${rootPath}\0*` walk-cache variant so newly scaffolded modules appear immediately).
   - Disk caches (`views`, `py`, `sec`, `xmlid`, and per-query `modelflows` result caches) validate freshness via per-file `mtime`/`ctime`/`size` manifests or SHA-1 file fingerprints, and write via temp-file + atomic `rename` so concurrent processes never observe half-written caches.
   - `modelflows` checks a disk result cache keyed by scope, model, field, flags, install-state signature, and backend before loading the 25–50 MB Python index; if a full-workspace build is already in memory (`indexMode === 'full-cache'`), external writer scans reuse it rather than loading a second time.

## Consequences

- Cross-root Odoo inheritance (custom -> enterprise -> core) resolves out of the box without manual root juggling.
- Repeated CLI queries skip full index loads whenever source file stats are unchanged.
- Any change to persisted index payload shapes requires bumping `DISK_CACHE_VERSION`, `PY_BUILD_CACHE_VERSION`, `RESULT_CACHE_VERSION`, or `XMLID_BUILD_CACHE_VERSION`.
