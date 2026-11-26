import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import {
  evaluateRatchet,
  groupCommentBlocks,
  scanJsComments,
  scanPythonComments,
} from '../scripts/lint-comments.mjs';

test('scanJsComments ignores shebang, strings, templates, regexes, and division', () => {
  const src = [
    '#!/usr/bin/env node',
    'const url = "https://example.com/*not-comment*/";',
    "const single = '// also not a comment';",
    'const tpl = `hello // ${1 + 2} /* still string */`;',
    'const re = /\\/\\/|\\/\\*[\\s\\S]*?\\*\\//g;',
    'const div = (10 / 2) / 5;',
    'export { url, single, tpl, re, div };',
  ].join('\n');
  assert.equal(scanJsComments(src).length, 0);
});

test('scanJsComments detects line, inline, block, and JSDoc comments and groups consecutive lines', () => {
  const src = [
    '/** doc */',
    'export function f(x) {',
    '  // line one',
    '  // line two',
    '  const a = x + 1; // inline',
    '  /* block */',
    '  return a;',
    '}',
  ].join('\n');
  const raw = scanJsComments(src);
  assert.equal(raw.length, 5);
  const grouped = groupCommentBlocks(raw);
  assert.equal(grouped.length, 4);
  assert.equal(grouped[1].startLine, 3);
  assert.equal(grouped[1].endLine, 4);
  assert.equal(grouped[2].standalone, false);
});

test('scanPythonComments ignores shebang and strings, detects # comments and docstrings', () => {
  const src = [
    '#!/usr/bin/env python3',
    '"""Module doc."""',
    'URL = "http://example.com/#frag"',
    '# real comment',
    'def f():',
    '    """Fn doc."""',
    '    return 1',
  ].join('\n');
  const withDocs = scanPythonComments(src, true);
  assert.equal(withDocs.length, 3);
  const withoutDocs = scanPythonComments(src, false);
  assert.equal(withoutDocs.length, 1);
  assert.equal(withoutDocs[0].startLine, 4);
});

test('evaluateRatchet enforces budgets, rejects unlisted comments, and ratchets only downward', () => {
  const dir = mkdtempSync(join(tmpdir(), 'odoo-dc-ratchet-'));
  try {
    mkdirSync(join(dir, 'lib'), { recursive: true });
    const configPath = join(dir, '.comment-ratchet.json');
    writeFileSync(configPath, JSON.stringify({
      version: 1,
      scope: ['lib'],
      includePythonDocstrings: true,
      budgets: { 'lib/legacy.js': 2 },
    }, null, 2));

    writeFileSync(join(dir, 'lib', 'legacy.js'), '// one\nconst a = 1;\n// two\nexport { a };\n');
    writeFileSync(join(dir, 'lib', 'clean.js'), 'export const b = 2;\n');

    const passAtBudget = evaluateRatchet({ rootDir: dir, configPath });
    assert.equal(passAtBudget.ok, true);
    assert.equal(passAtBudget.tightenOpportunities.length, 0);

    writeFileSync(join(dir, 'lib', 'clean.js'), '// new comment\nexport const b = 2;\n');
    const failNew = evaluateRatchet({ rootDir: dir, configPath });
    assert.equal(failNew.ok, false);
    assert.equal(failNew.violations.length, 1);
    assert.equal(failNew.violations[0].file, 'lib/clean.js');
    assert.equal(failNew.violations[0].budget, 0);

    writeFileSync(join(dir, 'lib', 'clean.js'), 'export const b = 2;\n');
    writeFileSync(join(dir, 'lib', 'legacy.js'), '// one\nconst a = 1;\n// two\n// three\nexport { a };\n');
    const failExceed = evaluateRatchet({ rootDir: dir, configPath });
    assert.equal(failExceed.ok, false);
    assert.equal(failExceed.violations[0].file, 'lib/legacy.js');

    writeFileSync(join(dir, 'lib', 'legacy.js'), '// one\nexport const a = 1;\n');
    const loose = evaluateRatchet({ rootDir: dir, configPath, strictRatchet: true });
    assert.equal(loose.ok, false);
    assert.equal(loose.tightenOpportunities.length, 1);
    assert.deepEqual(loose.tightenOpportunities[0], { file: 'lib/legacy.js', found: 1, budget: 2 });

    const tightened = evaluateRatchet({ rootDir: dir, configPath, updateRatchet: true });
    assert.equal(tightened.ok, true);
    const saved1 = JSON.parse(readFileSync(configPath, 'utf8'));
    assert.deepEqual(saved1.budgets, { 'lib/legacy.js': 1 });

    writeFileSync(join(dir, 'lib', 'legacy.js'), 'export const a = 1;\n');
    evaluateRatchet({ rootDir: dir, configPath, updateRatchet: true });
    const saved2 = JSON.parse(readFileSync(configPath, 'utf8'));
    assert.deepEqual(saved2.budgets, {});
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
