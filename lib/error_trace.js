import { randomBytes } from 'node:crypto';

export const TRACE_VERSION = 1;

const MAX_CAUSES = 5;

const MAX_STACK_LINES = 30;

const MAX_ARGS = 8;

export function createTraceId() {
  return `trc_${randomBytes(6).toString('hex')}`;
}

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

export function formatTraceLine(trace) {
  return `${JSON.stringify(trace)}\n`;
}
