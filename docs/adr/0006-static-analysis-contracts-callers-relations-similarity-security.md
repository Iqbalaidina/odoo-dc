# ADR 0006: Static Analysis Contracts (Callers, Relations, Similarity, Security)

- **Status**: Accepted
- **Date**: 2026-11-24 (extracted from code comments)
- **Scope**: `lib/python.js`, `lib/python_index.js`, `lib/engine.js`, `lib/security.js`

## Context

Static analysis of Odoo addons lacks runtime type information and database state. Each analyzer (`callers`, `field` relational sanity, `dupes`/`similar`, `pymodel`/`pymethod`, `acl`/`security`) must define clear precision/recall trade-offs, deterministic ordering, and bounded resource usage so results stay actionable and reproducible across runs.

## Decision

1. **Python index ordering & multi-definer field provenance**:
   - `computeModuleOrder()` topologically orders modules from manifest `depends` (ignoring undiscovered deps, breaking cycles alphabetically).
   - Every module declaring a field is retained in `definers[]` (sorted by approximate load order, then file and line; last entry is `effective`) so both `field`/`pymodel` and `lib/builder.js` depends-reachability checks know all definers.
   - Duplicate declarations from the same `(file, line)` (when a module sits under two scanned roots) are deduplicated by source position.
   - `resolveModel()` shallow-copies `definers` rows because callers annotate them with `effective` / `installed` while the underlying Python index is shared and disk-cached.
   - In `resolveMethodChain()`, `brokenChain` is only true when `index > 0 && !hasSuper` (the base definition has no `super()` to call).
2. **Callers recall-over-silence & kind interleaving (`lib/engine.js`)**:
   - Unresolved Python receivers (local variables, service lookups) and server actions whose `ir.model` Many2one target cannot be resolved offline are retained with `certain: false` rather than dropped: "who calls X" must never falsely answer "nobody" for want of static types.
   - `viewCallerRows()` emits one row per view (first call site in document order) so one form doesn't flood the list.
   - `interleaveRows()` merges Python, view, and server-action queues round-robin via cursors (without mutating the input arrays) so a long Python caller list cannot hide view buttons or server actions, while `counts` reflects returned rows (`sum === items.length`) and `total` preserves the unfiltered count.
   - `callers` always emits explicit warnings that dynamic dispatch (`getattr`/`eval`/`env[...]`) and `<function>` tags in security/menu XML are outside its static scan.
3. **Relational sanity checks (`relationReport`)**:
   - Static check on `One2many` declarations flags missing inverse (`None` counts as absent), unknown comodel (suppressing redundant missing-inverse errors for the same root cause), missing inverse field on comodel, and wrong inverse target (`inverse-target-mismatch`), which loads silently in Odoo but yields empty recordsets at runtime.
   - When `modelflows` runs on a model-scoped index and the comodel is absent from that scoped index, it widens the build once to `[model, comodel]` so valid comodels in other modules are not falsely flagged unknown.
   - Positional arguments of `fields.Selection([('a', 'A')])` and `fields.One2many('comodel', 'inverse_id')` are preserved alongside keyword forms.
4. **Method similarity & duplicate-logic clustering (`dupes`, `similar`)**:
   - Normalises method bodies only (excluding method names, comments, and statement-opening docstrings; mapping strings -> `S`, numbers -> `N`, lowercasing identifiers, single-char operators) so re-indenting or renaming literals/comments/docstrings does not hide copies.
   - Computes bottom-48 5-gram MinHash sketches via cross-platform FNV-1a 32-bit integer arithmetic (`SHINGLE_MIN_TOKENS = 12`).
   - Clusters via inverted shingle index (dropping postings `> MAX_SHINGLE_POSTING = 400`), Jaccard score, and union-find (capped at `MAX_DUPE_PAIRS = 200_000` with explicit warnings).
   - `--model` in `dupes` filters the *report*, not the candidate pool, so cross-model duplicates remain discoverable (reporting `hiddenByModel` in warnings). Ties break by larger cluster size first (higher maintenance cost).
   - `similar` compares every usable definition in the target method's override chain and keeps the best score, because an effective override is often a thin `super()` wrapper over a substantial base body.
5. **Static security / ACL modeling (`lib/security.js`)**:
   - Pure, no-I/O analysis; unreadable files/rows are reported in `errors`, never silently dropped.
   - `modelKey()` normalizes dotted model names and `model_*` XML IDs to lowercase underscore keys because Odoo's `model_res_partner` mapping is lossy when model names contain underscores.
   - `refsInEval()` ignores Many2many removal commands `(3, …)` / `(5, …)` because they revoke rather than grant group membership.
   - Missing `perm_*` fields on XML access records default to `true` (matching Odoo's default).
   - Groups referenced only in rules/ACLs/attributes still receive graph nodes in the index so traces never drop referenced groups.

## Consequences

- Every static analyzer explicitly documents its blind spots via `warnings` / `certain: false` / `truncated` rather than returning silently incomplete answers.
- Persisted shingle sketches remain stable across platforms and runs as long as FNV-1a and token normalization stay unchanged.
