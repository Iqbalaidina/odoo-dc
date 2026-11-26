#!/usr/bin/env node
import { spawnSync } from 'node:child_process';
import { existsSync, readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { dirname, extname, join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const JS_EXTS = new Set(['.js', '.mjs', '.cjs']);
const PY_EXTS = new Set(['.py']);
const DEFAULT_SCOPE = ['lib', 'cli', 'python', 'scripts', 'test'];
const SKIP_DIRS = new Set(['node_modules', '.git', 'dist', 'build', '.cache']);
const REGEX_PRECEDING_KEYWORDS = new Set([
  'return', 'throw', 'case', 'in', 'of', 'typeof', 'void', 'delete',
  'new', 'await', 'yield', 'else', 'do', 'export', 'default',
]);

export function scanJsComments(src) {
  const comments = [];
  const lines = src.split('\n');
  let i = 0;
  let line = 1;
  let col = 1;
  const n = src.length;
  let prevToken = 'start';
  const tplStack = [];

  const advance = () => {
    if (src[i] === '\n') {
      line += 1;
      col = 1;
    } else {
      col += 1;
    }
    i += 1;
  };

  if (src.startsWith('#!')) {
    while (i < n && src[i] !== '\n') advance();
  }

  while (i < n) {
    const ch = src[i];
    if (ch === ' ' || ch === '\t' || ch === '\r' || ch === '\n') {
      advance();
      continue;
    }
    if (ch === '/' && src[i + 1] === '/') {
      const startLine = line;
      const startCol = col;
      const startIdx = i;
      let text = '';
      while (i < n && src[i] !== '\n') {
        text += src[i];
        advance();
      }
      const before = lines[startLine - 1].slice(0, startCol - 1);
      comments.push({
        kind: 'line',
        startLine,
        endLine: startLine,
        startCol,
        startIdx,
        endIdx: i,
        standalone: before.trim() === '',
        text,
      });
      continue;
    }
    if (ch === '/' && src[i + 1] === '*') {
      const startLine = line;
      const startCol = col;
      const startIdx = i;
      let text = '/*';
      advance();
      advance();
      while (i < n && !(src[i] === '*' && src[i + 1] === '/')) {
        text += src[i];
        advance();
      }
      if (i < n) {
        text += '*/';
        advance();
        advance();
      }
      const endLine = line;
      const before = lines[startLine - 1].slice(0, startCol - 1);
      const after = lines[endLine - 1].slice(col - 1);
      comments.push({
        kind: 'block',
        startLine,
        endLine,
        startCol,
        startIdx,
        endIdx: i,
        standalone: before.trim() === '' && after.trim() === '',
        text,
      });
      continue;
    }
    if (ch === '"' || ch === "'") {
      const quote = ch;
      advance();
      while (i < n && src[i] !== quote) {
        if (src[i] === '\\') advance();
        if (i < n) advance();
      }
      if (i < n) advance();
      prevToken = 'expr-end';
      continue;
    }
    if (ch === '`') {
      advance();
      while (i < n) {
        if (src[i] === '\\') {
          advance();
          if (i < n) advance();
          continue;
        }
        if (src[i] === '`') {
          advance();
          prevToken = 'expr-end';
          break;
        }
        if (src[i] === '$' && src[i + 1] === '{') {
          advance();
          advance();
          tplStack.push(0);
          prevToken = 'other';
          break;
        }
        advance();
      }
      continue;
    }
    if (tplStack.length > 0 && ch === '{') {
      tplStack[tplStack.length - 1] += 1;
      advance();
      prevToken = 'other';
      continue;
    }
    if (tplStack.length > 0 && ch === '}') {
      if (tplStack[tplStack.length - 1] === 0) {
        tplStack.pop();
        advance();
        while (i < n) {
          if (src[i] === '\\') {
            advance();
            if (i < n) advance();
            continue;
          }
          if (src[i] === '`') {
            advance();
            prevToken = 'expr-end';
            break;
          }
          if (src[i] === '$' && src[i + 1] === '{') {
            advance();
            advance();
            tplStack.push(0);
            prevToken = 'other';
            break;
          }
          advance();
        }
        continue;
      }
      tplStack[tplStack.length - 1] -= 1;
      advance();
      prevToken = 'other';
      continue;
    }
    if (ch === '/') {
      if (prevToken !== 'expr-end') {
        advance();
        let inClass = false;
        while (i < n) {
          if (src[i] === '\\') {
            advance();
            if (i < n) advance();
            continue;
          }
          if (src[i] === '[') inClass = true;
          else if (src[i] === ']') inClass = false;
          else if (src[i] === '/' && !inClass) {
            advance();
            break;
          } else if (src[i] === '\n') {
            break;
          }
          advance();
        }
        while (i < n && /[a-z]/i.test(src[i])) advance();
        prevToken = 'expr-end';
        continue;
      }
      advance();
      prevToken = 'other';
      continue;
    }
    if (/[A-Za-z_$]/.test(ch)) {
      let id = '';
      while (i < n && /[A-Za-z0-9_$]/.test(src[i])) {
        id += src[i];
        advance();
      }
      prevToken = REGEX_PRECEDING_KEYWORDS.has(id) ? 'other' : 'expr-end';
      continue;
    }
    if (/[0-9]/.test(ch)) {
      while (i < n && /[0-9a-fA-FxXoObBn._]/.test(src[i])) advance();
      prevToken = 'expr-end';
      continue;
    }
    if (ch === ')' || ch === ']') {
      advance();
      prevToken = 'expr-end';
      continue;
    }
    if ((ch === '+' && src[i + 1] === '+') || (ch === '-' && src[i + 1] === '-')) {
      advance();
      advance();
      prevToken = 'expr-end';
      continue;
    }
    advance();
    prevToken = 'other';
  }

  return comments;
}

export function scanPythonCommentsFallback(src) {
  const comments = [];
  const lines = src.split('\n');
  let i = 0;
  let line = 1;
  let col = 1;
  const n = src.length;

  const advance = () => {
    if (src[i] === '\n') {
      line += 1;
      col = 1;
    } else {
      col += 1;
    }
    i += 1;
  };

  if (src.startsWith('#!')) {
    while (i < n && src[i] !== '\n') advance();
  }

  while (i < n) {
    const ch = src[i];
    if (ch === '#') {
      const startLine = line;
      const startCol = col;
      const startIdx = i;
      let text = '';
      while (i < n && src[i] !== '\n') {
        text += src[i];
        advance();
      }
      const before = lines[startLine - 1].slice(0, startCol - 1);
      comments.push({
        kind: 'line',
        startLine,
        endLine: startLine,
        startCol,
        startIdx,
        endIdx: i,
        standalone: before.trim() === '',
        text,
      });
      continue;
    }
    if (ch === '"' || ch === "'") {
      const triple = src[i + 1] === ch && src[i + 2] === ch;
      const q = ch;
      advance();
      if (triple) {
        advance();
        advance();
        while (i < n) {
          if (src[i] === '\\') {
            advance();
            if (i < n) advance();
            continue;
          }
          if (src[i] === q && src[i + 1] === q && src[i + 2] === q) {
            advance();
            advance();
            advance();
            break;
          }
          advance();
        }
      } else {
        while (i < n && src[i] !== q && src[i] !== '\n') {
          if (src[i] === '\\') advance();
          if (i < n) advance();
        }
        if (i < n && src[i] === q) advance();
      }
      continue;
    }
    advance();
  }

  return comments;
}

export function scanPythonComments(src, includeDocstrings = true) {
  const pyScript = [
    'import ast, io, json, sys, tokenize',
    'raw = sys.stdin.buffer.read()',
    'text = raw.decode("utf-8")',
    'lines = text.splitlines()',
    'out = []',
    'for tok in tokenize.tokenize(io.BytesIO(raw).readline):',
    '    if tok.type == tokenize.COMMENT:',
    '        ln, col = tok.start',
    '        if ln == 1 and tok.string.startswith("#!"):',
    '            continue',
    '        before = lines[ln - 1][:col]',
    '        out.append({"kind": "line", "startLine": ln, "endLine": ln, "startCol": col + 1, "standalone": before.strip() == "", "text": tok.string})',
    'if sys.argv[1] == "1":',
    '    tree = ast.parse(text)',
    '    for node in ast.walk(tree):',
    '        if isinstance(node, (ast.Module, ast.ClassDef, ast.FunctionDef, ast.AsyncFunctionDef)):',
    '            if node.body and isinstance(node.body[0], ast.Expr) and isinstance(node.body[0].value, ast.Constant) and isinstance(node.body[0].value.value, str):',
    '                ds = node.body[0]',
    '                out.append({"kind": "docstring", "startLine": ds.lineno, "endLine": ds.end_lineno, "startCol": ds.col_offset + 1, "standalone": True, "text": "\\n".join(lines[ds.lineno - 1:ds.end_lineno])})',
    'out.sort(key=lambda c: (c["startLine"], c["startCol"]))',
    'sys.stdout.write(json.dumps(out))',
  ].join('\n');

  const res = spawnSync('python3', ['-c', pyScript, includeDocstrings ? '1' : '0'], {
    input: Buffer.from(src, 'utf8'),
    encoding: 'utf8',
  });
  if (res.status === 0 && res.stdout) {
    return JSON.parse(res.stdout);
  }
  return scanPythonCommentsFallback(src);
}

export function groupCommentBlocks(comments) {
  const groups = [];
  for (const c of comments) {
    const prev = groups[groups.length - 1];
    if (
      prev
      && prev.kind === 'line'
      && prev.standalone
      && c.kind === 'line'
      && c.standalone
      && c.startLine === prev.endLine + 1
    ) {
      prev.endLine = c.endLine;
      prev.endIdx = c.endIdx;
      prev.text += `\n${c.text}`;
      prev.rawCount += 1;
    } else {
      groups.push({ ...c, rawCount: 1 });
    }
  }
  return groups;
}

export function collectScopedFiles(rootDir, scopeDirs) {
  const out = [];
  const walk = (dir) => {
    let entries;
    try {
      entries = readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    entries.sort((a, b) => a.name.localeCompare(b.name));
    for (const entry of entries) {
      if (SKIP_DIRS.has(entry.name)) continue;
      const full = join(dir, entry.name);
      if (entry.isDirectory()) {
        walk(full);
      } else if (entry.isFile()) {
        const ext = extname(entry.name);
        if (JS_EXTS.has(ext) || PY_EXTS.has(ext)) {
          out.push(relative(rootDir, full).replaceAll('\\', '/'));
        }
      }
    }
  };
  for (const s of scopeDirs) {
    const target = resolve(rootDir, s);
    if (!existsSync(target)) continue;
    const st = statSync(target);
    if (st.isDirectory()) walk(target);
    else if (st.isFile()) out.push(relative(rootDir, target).replaceAll('\\', '/'));
  }
  return out.sort();
}

export function scanFileComments(rootDir, relPath, includePythonDocstrings = true) {
  const abs = resolve(rootDir, relPath);
  const src = readFileSync(abs, 'utf8');
  const ext = extname(relPath);
  const raw = PY_EXTS.has(ext)
    ? scanPythonComments(src, includePythonDocstrings)
    : scanJsComments(src);
  const blocks = groupCommentBlocks(raw);
  const standaloneLines = blocks
    .filter((b) => b.standalone)
    .reduce((sum, b) => sum + (b.endLine - b.startLine + 1), 0);
  const inlineCount = blocks.filter((b) => !b.standalone).length;
  const commentLines = raw.reduce((sum, c) => sum + (c.endLine - c.startLine + 1), 0);
  return {
    file: relPath,
    blocks,
    blockCount: blocks.length,
    rawCount: raw.length,
    commentLines,
    standaloneLines,
    inlineCount,
  };
}

export function loadRatchetConfig(configPath) {
  if (!existsSync(configPath)) {
    return {
      version: 1,
      scope: DEFAULT_SCOPE,
      includePythonDocstrings: true,
      budgets: {},
    };
  }
  const parsed = JSON.parse(readFileSync(configPath, 'utf8'));
  return {
    version: parsed.version ?? 1,
    scope: Array.isArray(parsed.scope) ? parsed.scope : DEFAULT_SCOPE,
    includePythonDocstrings: parsed.includePythonDocstrings !== false,
    budgets: parsed.budgets && typeof parsed.budgets === 'object' ? parsed.budgets : {},
  };
}

export function evaluateRatchet({ rootDir, configPath, updateRatchet = false, strictRatchet = false }) {
  const config = loadRatchetConfig(configPath);
  const files = collectScopedFiles(rootDir, config.scope);
  const results = files.map((f) => scanFileComments(rootDir, f, config.includePythonDocstrings));
  const violations = [];
  const tightenOpportunities = [];
  const nextBudgets = {};

  for (const r of results) {
    const budget = Object.prototype.hasOwnProperty.call(config.budgets, r.file)
      ? config.budgets[r.file]
      : 0;
    if (r.commentLines > budget) {
      violations.push({
        file: r.file,
        found: r.commentLines,
        budget,
        firstLine: r.blocks[0]?.startLine ?? 1,
        sample: (r.blocks[0]?.text ?? '').split('\n')[0].slice(0, 100),
      });
    } else if (r.commentLines < budget) {
      tightenOpportunities.push({
        file: r.file,
        found: r.commentLines,
        budget,
      });
    }
    if (r.commentLines > 0) {
      nextBudgets[r.file] = Math.min(budget, r.commentLines);
    }
  }

  for (const budgetedFile of Object.keys(config.budgets)) {
    if (!results.some((r) => r.file === budgetedFile)) {
      tightenOpportunities.push({
        file: budgetedFile,
        found: 0,
        budget: config.budgets[budgetedFile],
        removed: true,
      });
    }
  }

  if (updateRatchet && violations.length === 0) {
    const sortedBudgets = Object.fromEntries(
      Object.entries(nextBudgets).sort(([a], [b]) => a.localeCompare(b)),
    );
    const updated = {
      version: config.version,
      scope: config.scope,
      includePythonDocstrings: config.includePythonDocstrings,
      budgets: sortedBudgets,
    };
    writeFileSync(configPath, `${JSON.stringify(updated, null, 2)}\n`, 'utf8');
  }

  const totalBlocks = results.reduce((s, r) => s + r.blockCount, 0);
  const totalStandaloneLines = results.reduce((s, r) => s + r.standaloneLines, 0);
  const totalInline = results.reduce((s, r) => s + r.inlineCount, 0);
  const ok = violations.length === 0 && (!strictRatchet || tightenOpportunities.length === 0);

  return {
    ok,
    filesScanned: results.length,
    totalBlocks,
    totalStandaloneLines,
    totalInline,
    violations,
    tightenOpportunities,
    results,
  };
}

function parseCliArgs(argv) {
  const opts = {
    rootDir: resolve(dirname(fileURLToPath(import.meta.url)), '..'),
    configPath: null,
    updateRatchet: false,
    strictRatchet: false,
    json: false,
  };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--ratchet' || arg === '--update-ratchet') opts.updateRatchet = true;
    else if (arg === '--strict-ratchet') opts.strictRatchet = true;
    else if (arg === '--json') opts.json = true;
    else if (arg === '--root' && argv[i + 1]) opts.rootDir = resolve(argv[++i]);
    else if (arg === '--config' && argv[i + 1]) opts.configPath = resolve(argv[++i]);
    else {
      process.stderr.write(`Unknown argument: ${arg}\n`);
      process.exit(2);
    }
  }
  if (!opts.configPath) opts.configPath = join(opts.rootDir, '.comment-ratchet.json');
  return opts;
}

const isMain = process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  const opts = parseCliArgs(process.argv.slice(2));
  const report = evaluateRatchet(opts);
  if (opts.json) {
    process.stdout.write(`${JSON.stringify(report, null, 2)}\n`);
  } else {
    if (report.violations.length > 0) {
      process.stderr.write(`Comment ban violated in ${report.violations.length} file(s):\n`);
      for (const v of report.violations) {
        process.stderr.write(`  ${v.file}:${v.firstLine} has ${v.found} comment line(s) (ratchet budget: ${v.budget}) — ${v.sample}\n`);
      }
      process.stderr.write('Delete tautologies/stale comments, file an issue for excuses, or move non-obvious decisions to docs/adr/.\n');
    }
    if (report.tightenOpportunities.length > 0 && !opts.updateRatchet) {
      const stream = opts.strictRatchet ? process.stderr : process.stdout;
      stream.write(`Ratchet can be tightened for ${report.tightenOpportunities.length} file(s) (run with --ratchet):\n`);
      for (const t of report.tightenOpportunities) {
        stream.write(`  ${t.file}: ${t.budget} -> ${t.found}\n`);
      }
    }
    if (report.ok) {
      process.stdout.write(
        `comment-lint: OK (${report.filesScanned} files scanned, ${report.totalBlocks} comment blocks, ${report.totalStandaloneLines} standalone lines)\n`,
      );
    }
  }
  process.exit(report.ok ? 0 : 1);
}
