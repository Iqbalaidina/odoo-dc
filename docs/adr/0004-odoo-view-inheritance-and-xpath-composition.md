# ADR 0004: Odoo View Inheritance Composition and Practical XPath Semantics

- **Status**: Accepted
- **Date**: 2026-11-24 (extracted from code comments)
- **Scope**: `lib/engine.js`

## Context

Accurately previewing composed Odoo views (`compose`, `impact`, `xpath`, `lint xpaths`) without a live Odoo server requires faithfully reproducing Odoo's `ir.ui.view` inheritance resolution, `locate_node`, `apply_inheritance_specs`, and `ETXPath` subset from static files alone. Subtle divergences — such as loose short-id matching or wrong positional predicate semantics — silently attach views to the wrong parent or produce false-positive broken-xpath warnings.

## Decision

1. **Strict qualified XML-id matching**:
   - A qualified XML id (`module.record_id`) must match an exact qualified id (or owned record id). Falling back to the bare record-id tail would match unrelated views in other modules sharing common short names (e.g. `calendar.res_users_view_form` vs `mail.res_users_view_form`), corrupting inheritance trees or creating self-cycles.
   - Bare (unqualified) `inherit_id` references prefer the declaring module first.
2. **Approximating Odoo's `(priority, id)` application order without a database**:
   - Odoo applies inheritors ordered by `(priority, id)` where `id` is database creation order (a module's views are created after all of its dependencies).
   - Without DB IDs, `moduleDependencyRanks()` computes the longest transitive dependency path across manifests (including intermediate modules that own no views on the model, e.g. `stock_dropshipping -> sale_purchase_stock -> purchase_stock`), then breaks ties by `(module, file, declaration line)`.
   - `collectInheritanceTree()` walks inheritors depth-first (each inheritor followed immediately by its own inheritors).
   - `collectDescendants()` includes transitive `primary` copies (because editing a parent can break primary copies too) and collapses duplicate module copies to one entry per XML id.
3. **Odoo `locate_node` & `apply_inheritance_specs` parity**:
   - `<data>` wrappers inside extension arches are flattened transparently at any depth.
   - `xpath` specs evaluate as ETXPath with `.` bound to the arch root (there is no document node above it); `field` specs match the first `<field name="…">`; any other shorthand tag matches the first node of that tag whose attributes equal the spec's (excluding `position` and `version`, which compares against the arch root's `version`).
   - Positional predicates `//tag[n]` / `[last()]` group candidates per parent (matching XPath `descendant-or-self::node()/child::tag`), whereas `(//tag)[n]` selects by global document position.
   - `hasclass(*classes)` requires every listed class to be present; `or` binds looser than `and`; `descendant::` is strict while `//` and `descendant-or-self::` include the context node.
   - Unqualified `%(action_id)d` in XPath expressions is qualified with the owning view's module before matching canonicalized preview trees.
   - Empty `position="replace"` deletes the target node; `$0` inside replacement content moves a copy of the replaced node into that slot.
   - `complete: true` holds only when `missingBase === null && skipped.length === 0`.
4. **Sibling-inheritor verification in `lint xpaths`**:
   - A view's `no-match` skip in chain-only composition is re-checked against the base view composed in `mode=all` so locators targeting nodes added by a sibling inheritor do not false-positive.
5. **Action patch merging & report template graphs**:
   - Later modules can patch an `ir.actions.act_window` XML id with only changed fields; `collectIndexActions()` merges them into one action, selecting the record carrying `res_model` as primary before copying fields, and listing patches before the primary record when reconstructing sources.
   - `collectReportGraph()` follows static `<t t-call="...">` targets (ignoring dynamic QWeb expressions); an empty indexed template stub is valid and renders nothing rather than being flagged missing.

## Consequences

- Static `compose`, `impact`, and `lint xpaths` match Odoo runtime behavior across multi-module inheritance chains with low false-positive rates.
- Unresolved dynamic QWeb `t-call` expressions and unsupported XPath functions are explicitly surfaced via `skipped` / `complete: false` rather than guessed.
