# Architecture Decision Records (ADRs)

Non-obvious architectural, algorithmic, safety, and Odoo-compatibility decisions for `odoo-dc` live here rather than in inline code comments.

| ADR | Title | Scope |
|---|---|---|
| [0001](0001-tolerant-hand-written-xml-parser.md) | Tolerant Hand-Written XML Parser | `lib/parse.js` |
| [0002](0002-dual-python-index-ast-sidecar-and-js-fallback.md) | Dual Python Index (AST Sidecar with JS Scanner Fallback) | `python/odoo_dc_ast.py`, `lib/python_sidecar.js`, `lib/python.js`, `lib/engine.js` |
| [0003](0003-workspace-discovery-multi-root-and-caching.md) | Transport-Free Core, Workspace Discovery, and Disk Caching | `lib/engine.js` |
| [0004](0004-odoo-view-inheritance-and-xpath-composition.md) | Odoo View Inheritance Composition and Practical XPath Semantics | `lib/engine.js` |
| [0005](0005-install-state-awareness-and-read-only-db-boundary.md) | Install-State Awareness and Read-Only CLI/DB Boundary | `lib/engine.js`, `cli/odoo-dc.mjs`, `lib/error_trace.js` |
| [0006](0006-static-analysis-contracts-callers-relations-similarity-security.md) | Static Analysis Contracts (Callers, Relations, Similarity, Security) | `lib/python.js`, `lib/python_index.js`, `lib/engine.js`, `lib/security.js` |
| [0007](0007-builder-pure-planning-and-atomic-apply-safety.md) | Pure Builder Planning and Atomic Safe-Apply | `lib/builder.js`, `lib/builder_apply.js`, `lib/engine.js`, `cli/build.mjs` |
