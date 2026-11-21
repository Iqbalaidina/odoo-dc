/**
 * Error traces for the CLI and the Host route.
 *
 * A trace answers "which command failed, in which phase, with which inputs and
 * backend, and what did it come from" without changing the normal error
 * contract: the plain `{ error, code, message }` line stays the default, and a
 * `trace` object is added only when the caller asks for it.
 *
 * Pure functions here; writing the trace file is the caller's job.
 */
import { randomBytes } from 'node:crypto';

/** Trace payload version; bump when a field changes meaning. */
export const TRACE_VERSION = 1;

/** Maximum causes kept from an `Error.cause` chain. */
const MAX_CAUSES = 5;

/** Maximum stack lines kept. */
const MAX_STACK_LINES = 30;

/** Maximum arguments kept (a long batch argv is not a trace). */
const MAX_ARGS = 8;

/** One short, sortable, unique id: `trc_` + 12 hex characters. */
export function createTraceId() {
  return `trc_${randomBytes(6).toString('hex')}`;
}

/**
 * Describe the `cause` chain of one error, nearest cause first.
 * `Error.cause` is standard in Node 16+; the CLI's wrapped errors keep their
 * cause so a psql failure or a sidecar failure stays visible.
 * @param {unknown} error - thrown value.
 * @param {number} [limit] - maximum causes.
 * @returns {Array<{ name: string, code: string, message: string, status?: number }>}
 */
export function errorCauseChain(error, limit = MAX_CAUSES) {
  const out = [];
  let current = error !== null && typeof error === 'object' ? error.cause : undefined;
  while (current !== undefined && current !== null && out.length < limit) {
    if (current instanceof Error) {
      out.push({
        name: current.name,
        code: typeof current.code === 'string' ? current.code : '',
        message: String(current.message ?? '').slice(0, 500),
        ...(Number.isFinite(current.status) ? { status: current.status } : {}),
      });
      current = current.cause;
    } else {
      out.push({ name: 'value', code: '', message: String(current).slice(0, 500) });
      break;
    }
  }
  return out;
}

/**
 * Build the trace object of one failure.
 *
 * @param {unknown} error - thrown value.
 * @param {object} [info] - what the caller knows about the run.
 * @param {number} [info.elapsedMs] - time since the command started.
 * @param {string} [info.command] - CLI command name.
 * @param {string[]} [info.args] - positional arguments.
 * @param {string} [info.phase] - pipeline stage (`cli:setup`, `cli:run`, `engine:compose`, ...).
 * @param {string} [info.base] - workspace base directory.
 * @param {string[]} [info.roots] - addons root labels.
 * @param {object} [info.backend] - backend state (`{ python: 'ast'|'js', note, version }`).
 * @param {Array<string|object>} [info.warnings] - warnings collected before the failure.
 * @param {boolean} [info.stack] - include the stack (default false).
 * @param {string} [info.id] - reuse an id (file + stderr share one).
 * @returns {object} trace payload.
 */
export function buildTrace(error, info = {}) {
  const message = error instanceof Error ? error.message : String(error);
  const trace = {
    version: TRACE_VERSION,
    id: typeof info.id === 'string' && info.id.length > 0 ? info.id : createTraceId(),
    at: new Date().toISOString(),
    elapsedMs: Number.isFinite(info.elapsedMs) ? Math.max(0, Math.round(info.elapsedMs)) : null,
    command: typeof info.command === 'string' ? info.command : null,
    args: Array.isArray(info.args) ? info.args.slice(0, MAX_ARGS).map((arg) => String(arg).slice(0, 300)) : [],
    phase: typeof info.phase === 'string' ? info.phase : null,
    base: typeof info.base === 'string' ? info.base : null,
    roots: Array.isArray(info.roots) ? info.roots.slice(0, 12).map((root) => String(root).slice(0, 200)) : [],
    backend: info.backend !== null && typeof info.backend === 'object' ? info.backend : null,
    warnings: Array.isArray(info.warnings)
      ? info.warnings.slice(0, 10).map((warning) => (warning !== null && typeof warning === 'object' ? { code: warning.code ?? '', message: String(warning.message ?? '').slice(0, 300) } : String(warning).slice(0, 300)))
      : [],
    error: {
      name: error instanceof Error ? error.name : 'value',
      code: error !== null && typeof error === 'object' && typeof error.code === 'string' ? error.code : '',
      status: error !== null && typeof error === 'object' && Number.isFinite(error.status) ? error.status : null,
      message: String(message).slice(0, 1000),
    },
    cause: errorCauseChain(error),
  };
  if (info.stack === true && error instanceof Error && typeof error.stack === 'string') {
    trace.stack = error.stack.split('\n').slice(0, MAX_STACK_LINES);
  }
  return trace;
}

/**
 * One JSON line for the trace file (`ODOO_DC_TRACE_FILE`).
 * @param {object} trace - built trace.
 * @returns {string} newline-terminated JSON.
 */
export function formatTraceLine(trace) {
  return `${JSON.stringify(trace)}\n`;
}
