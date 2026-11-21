/**
 * Optional Python-`ast` backend for the Python index.
 *
 * The Harness host and the CLI discover files, apply size caps and own the cache;
 * this module only ships a file list to `python/odoo_dc_ast.py` and maps the
 * answer back to the shape `buildPythonIndex` already consumes. Every failure
 * (no interpreter, old Python, timeout, bad JSON, partial answer) returns null so
 * the caller can fall back to the in-process scanner — the tool must work on a
 * machine with no Python at all.
 *
 * Protocol (one request, one response, JSON on stdin/stdout):
 *   → { schemaVersion, files: [{ id, path, rel, module }] }
 *   ← { schemaVersion, files: [{ id, parsed }], errors: [{ id, rel, message }], stats }
 *
 * The script is stdlib-only (`ast`, `json`, `os`, `sys`, `time`), so the only
 * deployment requirement is Python 3.9+.
 */
import { spawn } from 'node:child_process';
import { availableParallelism } from 'node:os';
import { statSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

/** Protocol version; the script and this module move together. */
export const PYTHON_AST_SCHEMA_VERSION = 1;

/** Hard cap on the response size, so a runaway script cannot exhaust memory. */
const MAX_RESPONSE_BYTES = 512 * 1024 * 1024;
const MAX_STDERR_BYTES = 64 * 1024;
const DEFAULT_TIMEOUT_MS = 180_000;
const PROBE_TIMEOUT_MS = 15_000;

/** Absolute path of the sidecar script shipped next to this module. */
export function pythonAstScriptPath() {
  const here = dirname(fileURLToPath(import.meta.url));
  return join(here, '..', 'python', 'odoo_dc_ast.py');
}

/**
 * Run one child process with a stdin payload, a stdout cap and a timeout.
 * @param {string} command - interpreter (for example `python3`).
 * @param {string[]} args - arguments.
 * @param {string} input - data written to stdin.
 * @param {number} timeoutMs - kill the child after this many milliseconds.
 * @returns {Promise<{ code: number | null, signal: string | null, stdout: string, stderr: string, truncated: boolean, timedOut: boolean, error?: Error }>}
 */
function runChild(command, args, input, timeoutMs) {
  return new Promise((resolve) => {
    let child;
    try {
      child = spawn(command, args, { stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true });
    } catch (error) {
      resolve({ code: null, signal: null, stdout: '', stderr: '', truncated: false, timedOut: false, error });
      return;
    }
    let stdout = '';
    let stderr = '';
    let stdoutBytes = 0;
    let truncated = false;
    let timedOut = false;
    let settled = false;
    const finish = (extra = {}) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve({ code: extra.code ?? null, signal: extra.signal ?? null, stdout, stderr, truncated, timedOut, ...extra });
    };
    const timer = setTimeout(() => {
      timedOut = true;
      try { child.kill('SIGKILL'); } catch { /* already gone */ }
    }, timeoutMs);
    if (typeof timer.unref === 'function') timer.unref();
    child.stdout.setEncoding('utf8');
    child.stdout.on('data', (chunk) => {
      if (truncated) return;
      stdoutBytes += chunk.length;
      if (stdoutBytes > MAX_RESPONSE_BYTES) {
        truncated = true;
        try { child.kill('SIGKILL'); } catch { /* already gone */ }
        return;
      }
      stdout += chunk;
    });
    child.stderr.setEncoding('utf8');
    child.stderr.on('data', (chunk) => {
      if (stderr.length < MAX_STDERR_BYTES) stderr += chunk.slice(0, MAX_STDERR_BYTES);
    });
    child.on('error', (error) => finish({ error }));
    child.on('close', (code, signal) => finish({ code, signal }));
    child.stdin.on('error', () => { /* the child may exit before reading */ });
    try {
      child.stdin.end(input);
    } catch {
      // The error handler above reports it through `error`.
    }
  });
}

/**
 * Probe the interpreter once. Cached on the engine state by the caller.
 * @param {{ pythonBin?: string }} options - resolved engine options.
 * @returns {Promise<{ ok: boolean, version?: string, reason?: string, bin: string }>}
 */
export async function probePythonAst(options = {}) {
  const bin = typeof options.pythonBin === 'string' && options.pythonBin.length > 0 ? options.pythonBin : 'python3';
  const script = pythonAstScriptPath();
  try {
    statSync(script);
  } catch {
    return { ok: false, reason: `sidecar-script-missing:${script}`, bin };
  }
  const run = await runChild(bin, [script, '--probe'], '', PROBE_TIMEOUT_MS);
  if (run.error !== undefined) {
    return { ok: false, reason: `spawn-failed:${run.error.code ?? run.error.message}`, bin };
  }
  if (run.timedOut) return { ok: false, reason: 'probe-timeout', bin };
  if (run.code !== 0) {
    const first = run.stderr.trim().split('\n')[0] ?? '';
    return { ok: false, reason: `probe-exit-${run.code}:${first.slice(0, 120)}`, bin };
  }
  let payload;
  try {
    payload = JSON.parse(run.stdout);
  } catch {
    return { ok: false, reason: 'probe-bad-json', bin };
  }
  if (payload?.schemaVersion !== PYTHON_AST_SCHEMA_VERSION || payload.ok !== true || payload.hasUnparse !== true) {
    return { ok: false, reason: `probe-unsupported:python-${payload?.python ?? '?'}`, bin };
  }
  return { ok: true, version: String(payload.python ?? ''), bin };
}

/**
 * Send one file list to one sidecar process.
 * @param {{ pythonBin?: string, pythonAstTimeoutMs?: number }} options - resolved engine options.
 * @param {Array<{ id: number, abs: string, rel: string, module: string }>} files - files to parse (ids are global).
 * @returns {Promise<{ ok: true, parsed: Map<number, object>, errors: Array<object>, stats: object, python: string }
 *   | { ok: false, reason: string, errors?: Array<object> }>}
 */
async function runOne(options, files) {
  const bin = typeof options.pythonBin === 'string' && options.pythonBin.length > 0 ? options.pythonBin : 'python3';
  const timeout = Number.isFinite(options.pythonAstTimeoutMs) && options.pythonAstTimeoutMs > 0
    ? options.pythonAstTimeoutMs
    : DEFAULT_TIMEOUT_MS;
  const request = JSON.stringify({
    schemaVersion: PYTHON_AST_SCHEMA_VERSION,
    files: files.map((file) => ({ id: file.id, path: file.abs, rel: file.rel, module: file.module })),
  });
  const run = await runChild(bin, [pythonAstScriptPath()], request, timeout);
  if (run.error !== undefined) return { ok: false, reason: `spawn-failed:${run.error.code ?? run.error.message}` };
  if (run.timedOut) return { ok: false, reason: 'timeout' };
  if (run.truncated) return { ok: false, reason: 'response-too-large' };
  if (run.code !== 0) {
    const first = run.stderr.trim().split('\n')[0] ?? '';
    return { ok: false, reason: `exit-${run.code}:${first.slice(0, 160)}` };
  }
  let payload;
  try {
    payload = JSON.parse(run.stdout);
  } catch {
    return { ok: false, reason: 'bad-json' };
  }
  if (payload?.schemaVersion !== PYTHON_AST_SCHEMA_VERSION) return { ok: false, reason: 'schema-mismatch' };
  if (!Array.isArray(payload.files)) return { ok: false, reason: 'missing-files' };
  const parsed = new Map();
  for (const entry of payload.files) {
    if (entry === null || typeof entry !== 'object') continue;
    if (!Number.isInteger(entry.id)) continue;
    const value = entry.parsed;
    if (value === null || typeof value !== 'object') continue;
    if (!Array.isArray(value.classes) || !Array.isArray(value.functions)) continue;
    parsed.set(entry.id, value);
  }
  return {
    ok: true,
    parsed,
    errors: Array.isArray(payload.errors) ? payload.errors : [],
    stats: payload.stats ?? {},
    python: String(payload.python ?? ''),
  };
}

/**
 * Parse a file list with the sidecar, spread over a few processes.
 *
 * One Python process is single-threaded, so a full workspace costs ~14 s while
 * the JS scanner spends ~4 s on 16 threads. The chunks keep their global ids,
 * so merging is a plain Map union. Any failed chunk fails the whole batch: the
 * caller then falls back to the scanner for the entire build, which keeps the
 * similarity shingles internally consistent.
 *
 * @param {{ pythonBin?: string, pythonAstTimeoutMs?: number, pythonAstWorkers?: number }} options - resolved engine options.
 * @param {Array<{ id: number, abs: string, rel: string, module: string }>} files - files to parse.
 * @returns {Promise<{ ok: true, parsed: Map<number, object>, errors: Array<object>, stats: object, python: string }
 *   | { ok: false, reason: string }>}
 */
export async function runPythonAst(options, files) {
  if (files.length === 0) {
    return { ok: true, parsed: new Map(), errors: [], stats: { files: 0, parsed: 0, errors: 0 }, python: '' };
  }
  const cpus = typeof availableParallelism === 'function' ? availableParallelism() : 4;
  const configured = Number.isFinite(options.pythonAstWorkers) && options.pythonAstWorkers > 0
    ? Math.trunc(options.pythonAstWorkers)
    : Math.min(4, cpus);
  const workers = Math.max(1, Math.min(configured, files.length));
  const chunks = [];
  for (let index = 0; index < workers; index += 1) chunks.push([]);
  files.forEach((file, index) => chunks[index % workers].push(file));
  const results = await Promise.all(chunks.map((chunk) => runOne(options, chunk)));
  const parsed = new Map();
  const errors = [];
  const stats = { files: 0, parsed: 0, errors: 0 };
  let python = '';
  for (const result of results) {
    if (result.ok !== true) return { ok: false, reason: result.reason ?? 'chunk-failed' };
    for (const [id, value] of result.parsed) parsed.set(id, value);
    errors.push(...result.errors);
    stats.files += Number(result.stats?.files ?? 0);
    stats.parsed += Number(result.stats?.parsed ?? 0);
    stats.errors += Number(result.stats?.errors ?? 0);
    if (python.length === 0) python = result.python;
  }
  if (parsed.size === 0 && files.length > 0) {
    const firstError = errors[0] !== undefined ? String(errors[0].message ?? '') : '';
    return { ok: false, reason: `no-files-parsed:${firstError.slice(0, 120)}` };
  }
  return { ok: true, parsed, errors, stats, python };
}
