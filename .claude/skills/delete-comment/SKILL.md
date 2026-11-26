---
name: delete-comment
description: Audit, categorize, and delete code comments in a target file, directory, or across the repository, moving Decision Records to docs/adr/, filing GitHub issues for Excuses, and ratcheting down .comment-ratchet.json. Use whenever cleaning up comments, triaging comment-lint failures, or reducing a ratchet budget.
---

# /delete-comment

Repeatable workflow to eliminate code comments without losing real architectural knowledge or sweeping hacky code under the rug.

## 1. Inventory Comments

Run the built-in scanner to list every comment in scope (or pass a specific file/directory):

```bash
node scripts/lint-comments.mjs --json
```

Inspect every comment alongside its surrounding code before deleting anything. Never blind-strip comments without classifying them first.

## 2. Categorise Every Comment

Assign each comment block to **exactly one** category:

| Category | Definition | Required Action |
|---|---|---|
| **Tautology** | Repeats what is already visible from the code (obvious one-liners, routine `@param`/`@returns`, section banners). | **Delete** the comment. |
| **Stale** | References symbols, parameters, files, behaviors, or external tools that no longer match the codebase. | **Delete** the comment. |
| **Excuse** | Justifies a hacky, fragile, incomplete, or workaround implementation (e.g., bare `catch {}` swallowing errors, `dt:escape`, regex parsing where AST exists, dead parameters kept "for symmetry", ad-hoc duplicates of existing helpers). | **Delete** the comment **and** file a GitHub issue (`gh issue create`) describing the hack, failure modes, and real fix (group closely related excuses into one issue rather than spamming duplicates). |
| **Decision Record** | Documents a non-obvious architectural, algorithmic, security, performance, invariant, or Odoo-compatibility decision that would be genuinely lost if deleted. | **Move** the decision and rationale into an ADR under `docs/adr/` (update an existing ADR if the topic already has one, or create the next numbered `docs/adr/NNNN-<topic>.md` and register it in `docs/adr/README.md`), then **delete** the inline comment. |

## 3. Apply Changes

1. Update or add the relevant ADRs in `docs/adr/`.
2. File GitHub issues for every **Excuse** group using `gh issue create` (check `gh issue list --state open` first to avoid duplicates).
3. Delete the audited comments cleanly:
   - Preserve line-1 shebangs (`#!/usr/bin/env ...`).
   - Never modify strings, template literals, or regex literals.
   - Collapse excess blank lines left behind by removed standalone comment blocks.
   - Remove trailing whitespace when deleting inline comments.

## 4. Tighten the Ratchet and Verify

```bash
npm run lint:comments:ratchet
npm run lint
npm test
```

- `.comment-ratchet.json` stores per-file comment-line caps (`budgets`). Unlisted files have an implicit cap of `0`.
- `npm run lint:comments:ratchet` can only **lower** budgets (and removes files that reach `0`); it refuses to raise any cap.
- `npm run lint` runs `--strict-ratchet`, failing if any file exceeds its cap **or** if a file dropped below its cap without tightening `.comment-ratchet.json`.

## 5. Report

Summarize:
1. Counts per category (**Tautology**, **Stale**, **Excuse**, **Decision Record**) across the audited files.
2. Links/numbers of any ADRs created or updated.
3. Links/numbers of any GitHub issues filed for **Excuse** items.
4. Exact lines of code shed (before vs. after) and remaining ratchet budget (if doing a partial PR).
