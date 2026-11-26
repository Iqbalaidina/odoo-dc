# ADR 0002: Dual Python Index (AST Sidecar with JS Scanner Fallback)

- **Status**: Accepted
- **Date**: 2026-11-24 (extracted from code comments)
- **Scope**: `python/odoo_dc_ast.py`, `lib/python_sidecar.js`, `lib/python.js`, `lib/engine.js`

## Context

`odoo-dc` must run cleanly on machines with only Node.js (zero npm dependencies, optional Python), yet regex/indentation scanning of Python (`lib/python.js`) cannot match Python's own parser on complex decorators, multiline expressions, nested scopes, `raise` message unwrapping, or `env[model].write`/`cr.execute` tracking. Meanwhile, spawning a single Python process over ~10,000–29,000 Odoo methods takes ~14 seconds, compared to ~4 seconds in Node.

## Decision

1. **Optional Python 3.9+ stdlib-only `ast` sidecar (`python/odoo_dc_ast.py`)**:
   - Communicates via one JSON request on `stdin` and one JSON response on `stdout` (`schemaVersion: 1`, `files: [{ id, path, rel, module }]` -> `{ schemaVersion, files: [{ id, parsed }], errors, stats }`). Supports `--probe` for fast availability checks.
   - Requires Python 3.9+ because Python 3.8 lacks `ast.unparse`. Uses stdlib only (`ast`, `json`, `os`, `re`, `sys`, `time`).
   - Never imports Odoo, opens a database, or touches a running server: pure `ast` over source text.
   - Spreads batches across multiple worker processes (`pythonAstWorkers`, default 4) preserving global file IDs for a plain `Map` merge.
2. **All-or-nothing batch fallback & backend-scoped caching**:
   - A single stat pass feeds whichever backend runs, so switching backends never alters the input file set.
   - If the interpreter is missing, too old, times out, returns invalid JSON, or any worker chunk fails, the entire build falls back to the in-process JS scanner (`lib/python.js`) rather than mixing AST and JS parses in one build. Mixing backends would corrupt `dupes`/`similar` shingle comparisons.
   - The active backend (`ast` vs `js`) is hashed into the disk cache key (`pythonCachePaths`), so an AST build and a JS scanner build never load each other's caches.
   - Every file whose `stat()` succeeded — even Python 2 files that fail `ast.parse` — is recorded in the cache manifest so parse errors do not bust the disk cache on every subsequent run.
3. **Cross-backend parity invariants**:
   - `STOP_WORDS` in `python/odoo_dc_ast.py` mirrors `KEYWORDS` in `lib/python.js` so both backends filter identical noise.
   - `literal()` strips quotes from string constants while keeping other field attributes as Python source text (`"[('a', 'A')]"`, `"False"`, `"1.5"`), so downstream consumers (`parseSelectionLiteral`, `lib/builder.js`) work identically across backends.
   - `body_tokens()` uses a compiled regex scan rather than a character loop (~3× faster across 29,000 methods with an identical token stream).
   - `analyze_body()` traverses only statements inside `node.body`, excluding decorators, default argument values, and type annotations from call lists.
4. **Python directory discovery (`PY_RELEVANT_DIRS`)**:
   - Includes both `models/` and singular `model/` (plus `wizard/`, `report/`, `controllers/`, and module-root `.py` files) because real OCA/Odoo addons (e.g. `stock_operating_unit/model/`) use singular `model/`.

## Consequences

- Full AST fidelity whenever Python 3.9+ is installed, with seamless degradation to Node-only environments.
- Cache keys and parity invariants must be maintained whenever either backend's output shape changes (`PY_BUILD_CACHE_VERSION` and `PYTHON_AST_SCHEMA_VERSION`).
