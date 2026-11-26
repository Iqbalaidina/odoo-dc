# ADR 0001: Tolerant Hand-Written XML Parser

- **Status**: Accepted
- **Date**: 2026-11-24 (extracted from code comments)
- **Scope**: `lib/parse.js`

## Context

Odoo addons contain thousands of XML view, template, report, and action files across multiple Odoo versions (12–18+). Real-world Odoo corpora routinely contain markup quirks that strict XML parsers (or DOM parsers) reject: unescaped `&` in attribute values, boolean-like attributes without values, QWeb directives, CDATA sections, comments containing markup, and occasionally malformed files. At the same time, callers need exact byte spans (`sourceStart`/`sourceEnd`, `archStart`/`archEnd`, and direct `<field>` spans) to splice edits back without reformatting the rest of the file, and the corpus-wide indexer must stay fast across tens of thousands of files.

## Decision

1. **Hand-written, zero-dependency, tolerant scanner (`lib/parse.js`)**:
   - Never throw on malformed input; return whatever could be recovered alongside a `warnings` list.
   - Maintain exact character/byte offsets into BOM-stripped source text so callers can splice edits back byte-identically.
2. **Two-tier parse paths (`indexViewFile` vs `parseViewFile`)**:
   - `indexViewFile` skips preview tree construction and dedented arch strings, lazily parsing attributes only on tags that matter (`<field>`, `<button>`, `<function>`, top-level records), so indexing stays fast across full workspaces.
   - `parseViewFile` builds the full preview tree, raw/dedented sources, report/paperformat metadata, and exact editable spans.
   - Inside `parseArch`, metadata (`fields`, `xpaths`, `locators`) is collected independently of `MAX_PREVIEW_NODES` so caps on preview trees never truncate field/locator metadata.
   - Extension arches frequently contain multiple top-level locators (`<xpath/>`, `<field position=.../>`) with no wrapping tag; `parseArch` wraps them in a `{ tag: '#arch', virtual: true }` root that serializers unwrap on emit.
3. **Odoo record & call-site semantics**:
   - Only direct `<field>` children of `<record>` are inspected; nested subtrees (such as arch bodies) are skipped so inner markup is never mistaken for record metadata.
   - An explicit `<field name="mode">primary</field>` turns an inheriting view into a new primary view rather than an extension of its parent.
   - Server actions (`ir.actions.server` with `state="code"`) are indexed separately from window actions (`ir.actions.act_window` / `ir.actions.act_window.view`) so window-action listings stay clean while `callers` can still discover method calls inside inline server-action `code` bodies (bounded by `MAX_ACTION_CALLS`).
   - View method call sites (`collectViewCalls`) inspect `<function name="…"/>` and `<button name="…">` whose `type` is absent or `"object"`; buttons with `type="action"|"edit"|"delete"|"workflow"|"set"` do not invoke Python record methods. Line numbers are reported as absolute file lines.
4. **Canonical `%(xml_id)d` / `%(xml_id)s` qualification (`qualifyXmlIdRefs`)**:
   - Odoo resolves `%(xml_id)d` and `%(xml_id)s` to numeric database IDs at load time, so base arches and inheriting locators match on the resolved ID. Because a static file corpus has no database IDs, unqualified references are qualified with the owning view's module and `d`/`s` are canonicalized to one form.

## Consequences

- Zero npm dependencies and deterministic, sub-second indexing on large Odoo workspaces.
- Malformed third-party addons degrade gracefully with warnings instead of aborting workspace indexing.
- Any new Odoo XML construct (e.g. new action models or template forms) must be explicitly added to the scanner.
