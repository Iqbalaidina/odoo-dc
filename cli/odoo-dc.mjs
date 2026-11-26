#!/usr/bin/env node
import { execFileSync } from 'node:child_process';
import { appendFileSync } from 'node:fs';
import { buildTrace, createTraceId, formatTraceLine } from '../lib/error_trace.js';
import { existsSync, readFileSync, readdirSync, statSync, unlinkSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';

import { CONSOLE_VERSION, EngineError, createEngine } from '../lib/engine.js';
import { BUILDER_BOOL_FLAGS, BUILDER_VALUE_FLAGS, BUILDER_USAGE, builderBrief, isBuilderCommand, runBuilder } from './build.mjs';

const USAGE = `odoo-dc <command> [args] [--root <label|path|all>] [--addons <path>]... [--base <dir>] [--limit n] [--refresh] [--format brief|json|compact] [--fields a,b] [--include-data] [--no-cache]
        [--no-python-ast] [--python-bin <path>] [--python-ast-workers n]

Lookup commands (read-only, JSON on stdout unless --format brief):
  roots                          list detected addons roots
  doctor                         versions, roots, index and cache health, skipped files, warnings
  search <query> [--type t]      views by id/model/name/field/file ("res.partner form")
  view <xmlId>                   one view: source, line, fields, xpaths
  compose <xmlId> [--all] [--xpath <expr>]
                                 composed arch as XML (base + chain; --all = every inheritor;
                                 --xpath slices to matching subtree(s))
  related <xmlId> [--scope root] base view, direct inheritors (every indexed root), xpath patches, actions
  impact <xmlId>                 everything affected by editing a view: all inheritors (transitive,
                                 cross-root, primary/extensions tagged), actions opening it, fields it
                                 uses, compose skips
  actions [query] [--model m]    window actions
  action <xmlId>                 one window action (domain, context, target views, source)
  field <model> <field>          definition, views showing it, methods reading/writing it
                                 [--max-files n (60)] [--max-methods n (200)]
  triggers <model> <field>       reactive graph: @api.depends/onchange/constrains, related, inverse
                                 (cross-model + transitive) [--depth n (3)] [--module glob]
  grep <pattern>                 Odoo-aware regex search across modules [--in models|views|data|
                                 security|static|manifest|tests|all] [--module glob] [--model m]
                                 [--fixed] [-i|--ignore-case] [--installed-only]
  module <name>                  manifest overview, depends closure, reverse-depends & model counts
  xmlid <id-or-query>            universal XML/CSV record lookup & cross-references (incl. data/demo)
                                 [--py-refs] [--no-refs] [--model m] [--module glob]
  routes [query]                 @http.route endpoints & OWL/QWeb static assets
                                 [--type http|owl|all] [--module glob]
  pysearch <query> [--type method|function|model]
  pymodel <model>                fields + methods of a model
  pymethod <model> <name> [--step n] [--chain-only]
                                 override chain, super() targets, source (--chain-only skips source/flow)
  callers <model> <method>       call sites of a method: python bodies, view buttons/<function>,
                                 server actions [--limit n]. One positional = method only, no
                                 model filter.
  dupes [--modules a,b] [--model m] [--threshold 0.75] [--min-lines 8] [--min-tokens 12] [--limit 40]
                                 near-duplicate method bodies (token shingles); --modules takes
                                 globs ("sale_*")
  similar <model.method> [--threshold 0.5] [--limit 10]
                                 methods closest to one method (also "<model> <method>")
  access [query] [--type group|model|artifact]
                                 search groups, models and gated views/menus/actions (ACL index)
  group <xmlId>                  group trace: includes / included by, per-model R/W/C/D, record rules,
                                 everything it gates (short ids resolve when unique)
  acl <model>                    model trace: ACL per group, record rules, field-level groups, users of the model
  explain-access <model> [op]    why a read/write/create/unlink can be refused: ACL rows granting op,
                                 global rules (ANDed) and group rules (ORed) that apply, with domains.
                                 op = read|write|create|unlink (or r/w/c/u), default read
  lint <check> [--module glob] [--model m] [--odoo-version n]
                                 static lint checks:
                                   rules   record rules reading an archivable user x2many
                                   super   overrides that skip super()
                                   depends @api.depends/onchange/constrains & related= pointing to unknown fields
                                   acl     concrete models missing any ir.model.access row
                                   xpaths  extension views whose compose has skipped/unmatched locators
                                   version version footguns (Odoo <=12 depends_context/.count(); >=17 <tree>/attrs=)
                                   all     run every lint check in one report
  test-cmd <module> [--db d]     prints (never runs) the odoo-bin test command for one module
  gate <xmlId>                   view/menu/action trace: gating groups, menu chain, restricted nodes,
                                 each group's permissions on the model   [--scope root = this root only]
  get "<raw query string>"       any read action, e.g. 'action=module&module=sale'
  batch [--file cmds.json] [--schema]
                                 run many read commands in one process: a JSON array (or one
                                 object per line) of {"id","action",...} read from stdin or the
                                 file; prints one {"id","ok","result"|"brief"} line per item,
                                 exit 1 when any item failed, and one {"failed":n,"total":m}
                                 line on stderr. Read-only (no builder commands). Item keys:
                                 action plus q/query (search, pysearch, actions, access),
                                 xmlId (view, compose, related, impact, action, group, gate,
                                 inheritors), model + field (field), model (pymodel, acl),
                                 model + name (pymethod, callers, similar), modules
                                 (dupes), query (get). Per-item options: root, limit, type,
                                 scope, step, maxMethods, maxFiles, threshold, minLines,
                                 minTokens, modules, module, installedOnly, all, full,
                                 refresh, format ("brief"), fields ("a,b" projection), meta
                                 (false drops the global stats/errors from that line).
                                 --schema prints this contract as JSON and writes nothing.
  acl <model> [--rules] [--group g] [--granted-to g] [--perm w]
                                 --rules keeps only the record rules (no ACL rows, views, field groups)
                                 model trace; the filters keep only matching rows (group or a
                                 group it is granted to; --perm uses letters r/w/c/u, all must
                                 hold). omitted flags keep every row.

Root selection: no --root = the whole workspace for search/actions (every addons directory of it,
each hit tagged with its root) and for py*; view/compose/related/impact/action fall back through
every root until the id is found. --root <text> pins one collection, so the search no longer
crosses into core/base/enterprise. --root <text> = the one root whose label/path/
kind contains <text>. --root all = every root.
Roots default to discovery under --base (default $ODOO_DC_BASE, else the current directory);
--addons <path> (repeatable, or $ODOO_DC_ADDONS colon list) sets them explicitly.
--format brief prints one line per hit (search, actions, pysearch) or a short text report
(view, related, pymethod, pymodel, impact, field, group, acl, gate, builder). --full keeps wireframe trees (view, compose).
--fields a,b projects the top-level JSON keys (also works per batch item); it is not applied to
--format brief text; use --max-lines n to cap a brief report and --timing to print the elapsed ms
(brief: trailing "# elapsed" line, json: stderr). --no-meta drops the global stats/errors blocks from JSON results (batch:
per-item meta:false), so output only carries the answer.
--out file writes to a file. compose/impact merge at most 400 views per query; the payload sets
capped=true and impact warns when the cap (or the 200-child related list) truncates.
Errors: --trace (or ODOO_DC_TRACE=1) adds a \`trace\` object to the stderr error: trace id,
phase, command, args, backend, cause chain and stack. ODOO_DC_TRACE_FILE=<file> appends every
failure as one JSON line, for later inspection. The default error line is unchanged.
Install state: --db <name> runs ONE read-only select on ir_module_module through psql
(psql -X, session default_transaction_read_only=on, statement_timeout 5s); --installed <file> reads a one-module-per-line list
(offline); --installed-only drops rows whose module is known-uninstalled. Env fallbacks:
ODOO_DC_DB, ODOO_DC_INSTALLED, ODOO_DC_PSQL (psql binary, default "psql"). A psql failure is a
warning in the result's "installed" block, never exit 1; doctor reports the same block.
Module filter: --module <glob[,glob]> keeps only rows whose defining module matches ("*"
wildcard): pymodel, field, pysearch. --modules is the same filter for dupes. --limit bounds
every brief list (default 80) and prints "… N more (raise --limit or narrow with --module)"
when it cuts a list.

${BUILDER_USAGE}`;

const READ_ACTIONS = new Set([
  'roots', 'index', 'file', 'module', 'report', 'pyindex', 'pymethod', 'pymodel', 'fields',
  'search', 'compose', 'related', 'inheritors', 'flows', 'modelflows', 'actions', 'action', 'xpath', 'xpathbase', 'secindex', 'sectrace',
  'callers', 'dupes', 'similar', 'pybackend', 'errsearch', 'secrules',
  'triggers', 'grep', 'modinfo', 'xmlid', 'routes', 'lint',
]);

const COMMANDS = new Set([
  'roots', 'doctor', 'search', 'view', 'compose', 'related', 'impact', 'actions', 'action',
  'field', 'triggers', 'grep', 'module', 'xmlid', 'routes', 'pysearch', 'pymodel', 'pymethod', 'errors', 'callers', 'dupes', 'similar', 'access', 'group',
  'acl', 'gate', 'get', 'explain-access', 'lint', 'test-cmd',
]);

const BATCH_SCHEMA = {
  usage: 'odoo-dc batch [--file cmds.json] [--format brief] [--fields a,b] [--no-meta] [--schema]',
  readOnly: true,
  itemKeys: {
    action: 'required: one read command (search, view, compose, related, impact, action, actions, field, triggers, grep, module, xmlid, routes, pymodel, pymethod, pysearch, errors, callers, dupes, similar, access, group, acl, explain-access, lint, gate, get, roots, doctor)',
    id: 'optional line id (defaults to the item index)',
    q: 'search, pysearch, actions, access, errors, grep, xmlid, routes: query/pattern string (query is an alias)',
    query: 'get: raw query string; alias of q for search-like commands',
    xmlId: 'view, compose, related, impact, action, group, gate, inheritors, xmlid',
    model: 'field, triggers, grep, xmlid, pymodel, acl, explain-access, callers, similar, pymethod, errors, lint: model name',
    field: 'field, triggers: field name',
    name: 'pymethod, callers, similar, module: method or module name (callers/similar accept "model.method" too)',
    depth: 'triggers: max transitive depth (1..6, default 3)',
    in: 'grep: comma categories (models,views,data,security,static,manifest,tests,all)',
    fixed: 'boolean: grep literal substring match (no regex)',
    ignoreCase: 'boolean: grep case-insensitive match',
    pyRefs: 'boolean: xmlid also scans Python files for env.ref(...) strings',
    noRefs: 'boolean: xmlid skips reference listing',
    odooVersion: 'lint version: override detected Odoo major version (e.g. 12, 17, 18)',
    op: 'explain-access: operation (read|write|create|unlink)',
    check: 'lint: check name (rules|super|depends|acl|xpaths|version|all)',
    xpath: 'compose: XPath expression to slice the composed arch',
    chainOnly: 'boolean: pymethod omits source/flow and returns only the override chain',
    root: 'per-item root filter (label, path or id)',
    limit: 'per-item row limit',
    type: 'per-item type filter (search, pysearch, access, errors)',
    scope: 'per-item scope (root | workspace)',
    step: 'pymethod: override-chain step',
    maxMethods: 'field: max analysed methods (max-methods is an alias)',
    maxFiles: 'field: max view files (max-files is an alias)',
    modules: 'dupes: comma list of module globs (sale_*); module is the alias',
    module: 'pymodel, field, pysearch, lint: module glob filter (alias of modules here)',
    threshold: 'dupes, similar: similarity threshold (0.2…1)',
    minLines: 'dupes: minimum body line count (min-lines is an alias)',
    minTokens: 'dupes: minimum body token count (min-tokens is an alias)',
    installedOnly: 'boolean: drop rows whose module is known-uninstalled',
    all: 'boolean: compose every inheritor',
    full: 'boolean: keep wireframe data',
    rules: 'boolean: acl --rules keeps only record rules',
    refresh: 'boolean: force a reindex',
    format: 'brief: render the short text form instead of JSON',
    fields: 'a,b: top-level projection for this line (a JSON array is accepted too)',
    meta: 'false: drop the global stats/errors blocks from this line',
  },
  unknownKeyPolicy: 'fail the item with a hint (exit 1), never silently ignore it',
};

function projectionKeys(value) {
  if (Array.isArray(value)) return value.map((key) => String(key).trim()).filter(Boolean);
  if (typeof value !== 'string') return [];
  return value.split(',').map((key) => key.trim()).filter(Boolean);
}

function stripMeta(result) {
  if (result === null || typeof result !== 'object' || Array.isArray(result)) return result;
  const { stats, errors, ...rest } = result;
  return rest;
}

const NOT_FOUND = new Set(['unknown-view', 'unknown-action-record', 'unknown-file', 'unknown-model']);

const permText = (p) => (p ? `${p.read ? 'R' : '-'}${p.write ? 'W' : '-'}${p.create ? 'C' : '-'}${p.unlink ? 'D' : '-'}` : '----');

const KNOWN_VALUE_FLAGS = new Set([
  'base', 'addons', 'root', 'limit', 'format', 'fields', 'out', 'max-lines',
  'type', 'scope', 'model', 'step', 'max-methods', 'max-files', 'modules',
  'module', 'threshold', 'min-lines', 'min-tokens', 'db', 'installed', 'file',
  'group', 'granted-to', 'perm', 'prune-days', 'python-bin', 'python-ast-workers',
  'xpath', 'depth', 'in', 'odoo-version',
  ...BUILDER_VALUE_FLAGS,
]);

function parseArgs(argv) {
  const pos = [];
  const flags = new Map();
  const bool = new Set(['refresh', 'all', 'full', 'help', 'no-cache', 'include-data', 'prune', 'schema', 'no-meta', 'installed-only', 'no-python-ast', 'trace', 'rules', 'timing', 'chain-only', 'fixed', 'ignore-case', 'py-refs', 'no-refs', ...BUILDER_BOOL_FLAGS]);
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--') {
      for (let j = i + 1; j < argv.length; j += 1) pos.push(argv[j]);
      break;
    }
    if (arg === '-b') {
      flags.set('format', [...(flags.get('format') ?? []), 'brief']);
    } else if (arg === '-i') {
      flags.set('ignore-case', ['1']);
    } else if (arg.startsWith('--')) {
      const key = arg.slice(2);
      if (bool.has(key)) {
        flags.set(key, [...(flags.get(key) ?? []), '1']);
      } else if (KNOWN_VALUE_FLAGS.has(key)) {
        const value = argv[i += 1];
        if (value === undefined) throw usage(`--${key} needs a value`);
        flags.set(key, [...(flags.get(key) ?? []), value]);
      } else {
        throw usage(`unknown flag --${key}`);
      }
    } else pos.push(arg);
  }
  return { pos, flags };
}

function usage(message) {
  return Object.assign(new Error(message), { exitCode: 2, code: 'usage' });
}

const BRIEF_LIMIT = 80;

const ONLY_INSTALLED = Symbol('onlyInstalled');

function lastFlag(flags, key) {
  return flags.get(key)?.at(-1);
}

function moduleGlobs(value) {
  if (typeof value !== 'string') return [];
  return value.split(',')
    .map((glob) => glob.trim())
    .filter((glob) => glob.length > 0)
    .map((glob) => new RegExp(`^${glob.split('*').map((part) => part.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('.*')}$`, 'i'));
}

function moduleMatches(globs, module) {
  if (globs.length === 0) return true;
  return globs.some((re) => re.test(String(module ?? '')));
}

function hiddenHint(hidden, widen = 'raise --limit') {
  return `… ${hidden} more (${widen})`;
}

function installedFilterLine(filtered) {
  return Number.isFinite(filtered) && filtered > 0 ? `${filtered} row(s) dropped by --installed-only` : null;
}

function truncationLine(total, shown, widen) {
  return total !== undefined && total > shown ? hiddenHint(total - shown, widen) : `… list truncated (${widen})`;
}

function briefLimit(flags = new Map()) {
  const value = Number.parseInt(lastFlag(flags, 'limit') ?? '', 10);
  return Number.isFinite(value) && value > 0 ? value : BRIEF_LIMIT;
}

function attrSummary(attrs) {
  const entries = Object.entries(attrs ?? {})
    .filter(([, value]) => value !== null && value !== undefined && value !== '');
  if (entries.length === 0) return '-';
  const shown = entries.slice(0, 8).map(([key, value]) => `${key}=${typeof value === 'string' ? value : JSON.stringify(value)}`);
  return `${shown.join(' ')}${entries.length > shown.length ? ` (+${entries.length - shown.length})` : ''}`;
}

function splitModelMethod(args) {
  if (args.length >= 2) return [args[0], args[1]];
  const at = String(args[0] ?? '').lastIndexOf('.');
  if (at <= 0 || at === String(args[0]).length - 1) throw usage('similar needs <model.method> or <model> <method>');
  return [String(args[0]).slice(0, at), String(args[0]).slice(at + 1)];
}

function thresholdParam(value) {
  if (value === undefined || value === '') return '';
  const number = Number(value);
  if (!Number.isFinite(number) || number < 0.2 || number > 1) throw usage('--threshold must be a number between 0.2 and 1');
  return `&threshold=${enc(String(number))}`;
}

function filterByModule(rows, globs, modulesOf) {
  if (globs.length === 0) return rows;
  return rows.filter((row) => modulesOf(row).some((module) => moduleMatches(globs, module)));
}

function fieldModules(field) {
  const definers = [...new Set((field.definers ?? []).map((definer) => definer.module).filter(Boolean))];
  const declared = Array.isArray(field.modules) && field.modules.length > 0 ? field.modules : [];
  const modules = [...new Set([field.module, ...definers, ...declared].filter(Boolean))];
  return modules.length > 0 ? modules : ['?'];
}

function methodModules(method) {
  const defined = [...new Set((method.definitions ?? []).map((definition) => definition.module).filter(Boolean))];
  const modules = [...new Set([method.module, ...defined].filter(Boolean))];
  return modules.length > 0 ? modules : ['?'];
}

function fieldInModules(field, globs) {
  return moduleMatches(globs, field.module) || (field.definers ?? []).some((definer) => moduleMatches(globs, definer.module));
}

function filterPymodel(payload, value) {
  const globs = moduleGlobs(value);
  if (globs.length === 0) return payload;
  const fields = (payload.fields ?? []).filter((field) => fieldInModules(field, globs));
  const methods = (payload.methods ?? []).filter((method) => methodModules(method).some((module) => moduleMatches(globs, module)));
  return {
    ...payload,
    fields,
    methods,
    moduleFilter: {
      globs: value.split(',').map((glob) => glob.trim()).filter(Boolean),
      fields: fields.length,
      methods: methods.length,
      fieldTotal: (payload.fields ?? []).length,
      methodTotal: (payload.methods ?? []).length,
    },
  };
}

function withOnlyInstalled(engine) {
  if (engine[ONLY_INSTALLED] === true) return engine;
  const facade = {
    state: engine.state,
    read: (action, params) => {
      params.set('onlyInstalled', '1');
      return engine.read(action, params);
    },
  };
  Object.defineProperty(facade, ONLY_INSTALLED, { value: true });
  return facade;
}

function parseModuleLines(text) {
  const names = text.split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line.length > 0 && !line.startsWith('#'));
  return [...new Set(names)];
}

function psqlInstalledModules(db, binary) {
  const fromPsql = execFileSync(binary, [
    '-X', '-q', '-t', '-A', '-v', 'ON_ERROR_STOP=1', '-d', db,
    '-c', "select name from ir_module_module where state='installed' order by name",
  ], {
    encoding: 'utf8',
    timeout: 15_000,
    stdio: ['ignore', 'pipe', 'pipe'],
    env: {
      ...process.env,
      PGOPTIONS: ['-c default_transaction_read_only=on', "-c statement_timeout=5000", process.env.PGOPTIONS ?? ''].filter(Boolean).join(' '),
    },
  });
  return parseModuleLines(fromPsql);
}

function resolveInstalled(flags) {
  const db = lastFlag(flags, 'db') ?? process.env.ODOO_DC_DB;
  const file = lastFlag(flags, 'installed') ?? process.env.ODOO_DC_INSTALLED;
  const hasDb = db !== undefined && db !== '';
  const hasFile = file !== undefined && file !== '';
  if (!hasDb && !hasFile) return { modules: null, block: null, warning: null };
  const source = hasDb ? 'db' : 'file';
  const block = { source, db: null, file: null, count: 0, error: null };
  try {
    let modules;
    if (hasDb) {
      block.db = db;
      try {
        modules = psqlInstalledModules(db, process.env.ODOO_DC_PSQL ?? 'psql');
      } catch (error) {
        const detail = String(error.stderr || error.message || error).trim().split(/\r?\n/).filter(Boolean).at(-1) ?? 'psql failed';
        throw new Error(`psql -d ${db} failed: ${detail.slice(0, 240)}`);
      }
    } else {
      block.file = resolve(file);
      try {
        modules = parseModuleLines(readFileSync(block.file, 'utf8'));
      } catch (error) {
        throw new Error(`cannot read installed-module file ${block.file}: ${error.message}`);
      }
    }
    block.count = modules.length;
    return { modules, block, warning: null };
  } catch (error) {
    block.error = error.message;
    return { modules: null, block, warning: `install state unavailable: ${error.message}` };
  }
}

function warningEntry(existing, text) {
  const sample = Array.isArray(existing) ? existing[0] : undefined;
  return sample !== null && typeof sample === 'object' && 'message' in sample ? { code: 'installed-state', message: text } : text;
}

function withInstalled(result, installed) {
  if (installed === null || installed === undefined || installed.block === null) return result;
  if (result === null || typeof result !== 'object' || Array.isArray(result) || 'installed' in result) return result;
  const warnings = [...(Array.isArray(result.warnings) ? result.warnings : [])];
  if (installed.warning !== null) warnings.push(warningEntry(warnings, installed.warning));
  return { ...result, installed: installed.block, warnings };
}

async function get(engine, query) {
  const params = new URLSearchParams(query);
  const action = params.get('action') ?? 'roots';
  if (!READ_ACTIONS.has(action)) throw usage(`action=${action} is not a read-only action`);
  try {
    return JSON.parse(JSON.stringify(await engine.read(action, params)));
  } catch (error) {
    if (!(error instanceof EngineError)) throw error;
    throw Object.assign(new Error(error.message), { exitCode: 1, code: error.code, status: error.status });
  }
}

const enc = encodeURIComponent;
const escAttr = (v) => String(v).replace(/&/g, '&amp;').replace(/"/g, '&quot;').replace(/</g, '&lt;');

function treeToXml(node, depth = 0) {
  const pad = '  '.repeat(depth);
  const attrs = Object.entries(node.attrs ?? {}).map(([k, v]) => ` ${k}="${escAttr(v)}"`).join('');
  const mark = node.highlight ? `${pad}<!-- contributed by the selected view -->\n` : '';
  const text = (node.text ?? '').trim();
  if ((node.children ?? []).length === 0 && text === '') return `${mark}${pad}<${node.tag}${attrs}/>\n`;
  const inner = (text === '' ? '' : `${pad}  ${text}\n`) + node.children.map((c) => treeToXml(c, depth + 1)).join('');
  return `${mark}${pad}<${node.tag}${attrs}>\n${inner}${pad}</${node.tag}>\n`;
}

function slimCompose(payload, full) {
  if (full) return payload;
  const { composed, ...rest } = payload;
  return { ...rest, composedXml: composed ? treeToXml(composed) : null };
}

function slimView(view, full) {
  if (full) return view;
  const { preview, sourceRaw, arch, fieldText, ...rest } = view;
  return rest;
}

async function viewInRoot(engine, root, xmlId) {
  const found = await get(engine, `action=search&root=${enc(root.id)}&q=${enc(xmlId)}`);
  const hit = (found.items ?? []).find((v) => v.xmlId === xmlId || v.id === xmlId);
  if (hit === undefined) throw Object.assign(new Error(`view ${xmlId} not found in root ${root.label}`), { exitCode: 1, code: 'unknown-view' });
  const detail = await get(engine, `action=file&root=${enc(root.id)}&file=${enc(hit.file)}`);
  const view = (detail.views ?? []).find((v) => v.xmlId === hit.xmlId);
  if (view === undefined) throw Object.assign(new Error(`view ${hit.xmlId} missing from ${hit.file}`), { exitCode: 1, code: 'unknown-view' });
  return { detail, view, hit };
}

async function firstRootWith(roots, what, run) {
  let lastError;
  for (const root of roots) {
    try {
      const value = await run(root);
      return { root, value };
    } catch (error) {
      if (!NOT_FOUND.has(error.code)) throw error;
      lastError = error;
    }
  }
  const tried = roots.map((r) => r.label).join(', ');
  throw Object.assign(new Error(`${what} not found (roots tried: ${tried})${lastError ? ` — ${lastError.message}` : ''}`), { exitCode: 1, code: lastError?.code ?? 'not-found' });
}

async function indexOtherRoots(engine, roots, keep) {
  for (const root of roots) {
    if (root.id !== keep.id) await get(engine, `action=index&root=${enc(root.id)}`);
  }
}

async function searchRoot(engine, roots, root, q, type, refresh, scope = '') {
  const query = `action=search&root=${enc(root.id)}&q=${enc(q)}${type ? `&type=${enc(type)}` : ''}${scope}${refresh}`;
  let result = await get(engine, query);
  if ((result.items ?? []).some((v) => v.typeResolved === false && v.inheritId)) {
    await indexOtherRoots(engine, roots, root);
    result = await get(engine, query.replace(refresh, ''));
  }
  return result;
}

const warnedDataSkips = new Set();

async function impact(engine, roots, xmlId) {
  const { root, value } = await firstRootWith(roots, `view ${xmlId}`, async (r) => {
    const rel = await get(engine, `action=related&root=${enc(r.id)}&xmlId=${enc(xmlId)}`);
    if (rel.target === null || rel.target === undefined) throw Object.assign(new Error(`view ${xmlId} not found in root ${r.label}`), { exitCode: 1, code: 'unknown-view' });
    return rel;
  });
  const owner = roots.find((candidate) => candidate.id === value.targetRootId) ?? root;
  const [composed, own, inherited] = await Promise.all([
    get(engine, `action=compose&root=${enc(owner.id)}&xmlId=${enc(xmlId)}&mode=all`),
    viewInRoot(engine, owner, xmlId),
    get(engine, `action=inheritors&root=${enc(owner.id)}&xmlId=${enc(xmlId)}`),
  ]);
  const skipped = composed.skipped ?? [];
  const warnings = [];
  if (skipped.length > 0 || composed.skippedTotal > 0) warnings.push(`compose skipped ${composed.skippedTotal ?? skipped.length} operation(s); inheritor content may be missing from the merged arch`);
  if (composed.complete !== true) warnings.push('compose reported complete=false');
  if (composed.truncated) warnings.push('compose was truncated');
  if (composed.capped) warnings.push('compose stopped at its 400-view cap; the merged arch is incomplete (the inheritor list is complete)');
  if (inherited.capped) warnings.push('inheritor list capped at 1000; raise MAX_INHERITORS to see the rest');
  if ((value.duplicateChildren ?? 0) > 0) warnings.push(`${value.duplicateChildren} duplicate module copy(ies) collapsed to one xml id; the child paths list every copy`);
  if ((value.childrenTotal ?? 0) > (value.children ?? []).length) warnings.push(`direct inheritor list capped at ${(value.children ?? []).length} of ${value.childrenTotal}; childrenTotal has the real count`);
  if ((inherited.skippedDataFiles ?? 0) > 0 && !warnedDataSkips.has(owner.id)) {
    warnedDataSkips.add(owner.id);
    warnings.push(`${inherited.skippedDataFiles} data/demo XML file(s) are outside the view index; views declared there are not listed`);
  }
  if (composed.indexHealth?.truncated) warnings.push('the view index for this root hit maxFiles; results can be incomplete');
  if ((composed.indexHealth?.failed ?? 0) > 0) warnings.push(`${composed.indexHealth.failed} view file(s) in this root failed to parse`);
  return {
    xmlId,
    root: owner.label,
    model: value.target.model,
    type: value.target.type,
    file: `${value.target.file}:${value.target.line}`,
    rootId: value.targetRootId ?? root.id,
    parent: value.parent?.xmlId ?? null,
    directInheritors: (value.children ?? []).map((c) => c.xmlId),
    directInheritorsTotal: value.childrenTotal ?? (value.children ?? []).length,
    allInheritors: (inherited.inheritors ?? []).map((v) => ({ xmlId: v.xmlId, module: v.module, priority: v.priority, mode: v.mode, file: v.file })),
    transitive: (inherited.inheritors ?? []).some((v) => !(value.children ?? []).some((c) => c.xmlId === v.xmlId)),
    actions: (value.actions ?? []).map((a) => ({ xmlId: a.xmlId, name: a.name })),
    actionsTotal: value.actionsTotal ?? (value.actions ?? []).length,
    fields: own.view.fields ?? [],
    skipped,
    warnings,
  };
}

const WRITE_ENTRY_POINTS = new Set(['create', 'write', '_create', '_write']);

async function scanCreateWriteOverrides(engine, root, model, field, flags) {
  let payload;
  try {
    payload = await get(engine, `action=pymodel&root=${enc(root.id)}&model=${enc(model)}`);
  } catch {
    return [];
  }
  const quoted = new RegExp(`['"]${field.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}['"]`);
  const globs = moduleGlobs(lastFlag(flags, 'module'));
  const hits = [];
  for (const method of payload.methods ?? []) {
    if (!WRITE_ENTRY_POINTS.has(method.name)) continue;
    for (const def of method.definitions ?? []) {
      if (!moduleMatches(globs, def.module)) continue;
      const source = readMethodSource(root, def);
      if (source === null) continue;
      const mentions = [];
      source.text.split('\n').forEach((line, offset) => {
        if (quoted.test(line)) mentions.push(`L${source.start + offset}`);
      });
      if (mentions.length > 0) hits.push({ method: method.name, module: def.module, file: def.file, line: def.line, mentions: mentions.slice(0, 6) });
    }
  }
  return hits;
}

function readMethodSource(root, def) {
  const candidates = [join(root.path, def.file), join(root.path, '..', def.file), join(root.path, '..', '..', def.file)];
  const file = candidates.find((candidate) => existsSync(candidate));
  if (file === undefined) return null;
  let lines;
  try {
    lines = readFileSync(file, 'utf8').split('\n');
  } catch {
    return null;
  }
  const first = Math.max(0, def.line - 1);
  let defLine = first;
  while (defLine < lines.length && !/^\s*(async\s+)?def\s/.test(lines[defLine])) defLine += 1;
  if (defLine >= lines.length) return null;
  const indent = lines[defLine].match(/^\s*/)[0].length;
  let end = defLine + 1;
  while (end < lines.length) {
    const text = lines[end];
    if (text.trim() !== '' && text.match(/^\s*/)[0].length <= indent && !text.trim().startsWith('#')) break;
    end += 1;
  }
  return { start: defLine + 1, text: lines.slice(defLine, end).join('\n') };
}

function userFieldRefs(domain) {
  return [...new Set([...String(domain ?? '').matchAll(/\buser\.(\w+)/g)].map((match) => match[1]))];
}

async function modelFieldTypes(engine, root, model, cache) {
  if (cache.has(model)) return cache.get(model);
  let fields = new Map();
  try {
    const payload = await get(engine, `action=pymodel&root=${enc(root.id)}&model=${enc(model)}`);
    fields = new Map((payload.fields ?? []).map((field) => [field.name, field]));
  } catch {
  }
  cache.set(model, fields);
  return fields;
}

async function activeSensitiveUserFields(engine, root, domain, cache) {
  const refs = userFieldRefs(domain);
  if (refs.length === 0) return [];
  const userFields = await modelFieldTypes(engine, root, 'res.users', cache);
  const out = [];
  for (const name of refs) {
    const field = userFields.get(name);
    if (field === undefined || !/^(Many2many|One2many)$/.test(String(field.fieldType ?? ''))) continue;
    const comodel = field.comodel;
    if (typeof comodel !== 'string' || comodel.length === 0) continue;
    const comodelFields = await modelFieldTypes(engine, root, comodel, cache);
    if (comodelFields.has('active')) out.push({ field: name, comodel });
  }
  return out;
}

async function explainAccess(engine, root, scopeParam, refreshParam, model, opArg) {
  const ops = { r: 'read', w: 'write', c: 'create', u: 'unlink', read: 'read', write: 'write', create: 'create', unlink: 'unlink', delete: 'unlink' };
  const operation = ops[String(opArg ?? 'read').toLowerCase()];
  if (operation === undefined) throw usage('explain-access operation must be read, write, create or unlink (or r/w/c/u)');
  const trace = await get(engine, `action=sectrace&root=${enc(root.id)}&kind=model&id=${enc(model)}${scopeParam}${refreshParam}`);
  const cache = new Map();
  const acl = (trace.groups ?? []).filter((group) => group.perms?.[operation]).map((group) => ({ group: group.global ? '(everyone)' : group.group, alsoGrantedTo: group.grantedAlsoTo ?? [] }));
  const applying = (trace.rules ?? []).filter((rule) => rule.active !== false && rule.perms?.[operation]);
  const describe = async (rule) => ({
    xmlId: rule.xmlId, domain: rule.domain, groups: rule.groups ?? [], file: `${rule.file}:${rule.line}`,
    userX2many: (await activeSensitiveUserFields(engine, root, rule.domain, cache)).map((entry) => entry.field),
  });
  const globalRules = [];
  const groupRules = [];
  for (const rule of applying) (rule.global ? globalRules : groupRules).push(await describe(rule));
  const notes = [];
  if (acl.length === 0) notes.push(`No ir.model.access row grants ${operation}: any non-admin user is refused before record rules run.`);
  if (globalRules.length > 0) notes.push('Global rules are ANDed with everything else: failing any one refuses the operation, and adding groups cannot bypass them.');
  if (groupRules.length > 0) notes.push('Group rules are ORed across the groups a user belongs to; a user in none of those groups is not restricted by them.');
  if (globalRules.some((rule) => rule.userX2many.length > 0)) notes.push('A global rule reads a user x2many whose comodel is archivable: records archived there drop out of the list and their rows turn unreadable. See `odoo-dc lint rules`.');
  notes.push('The popup text is the same whether an ACL row, a global rule or a group rule refused; this list is the candidate set, not a verdict (no record data is read).');
  return { model: trace.model, operation, acl, globalRules, groupRules, notes };
}

async function lintRules(engine, root, scopeParam, modelFilter) {
  const payload = await get(engine, `action=secrules&root=${enc(root.id)}${scopeParam}`);
  const cache = new Map();
  const wanted = modelFilter === undefined ? null : String(modelFilter).replace(/[.\s]+/g, '_').toLowerCase();
  const findings = [];
  let checked = 0;
  for (const rule of payload.rules ?? []) {
    if (rule.active === false) continue;
    if (wanted !== null && rule.modelKey !== wanted) continue;
    checked += 1;
    for (const hit of await activeSensitiveUserFields(engine, root, rule.domain, cache)) {
      findings.push({
        code: 'x2many-active-test',
        xmlId: rule.xmlId, model: rule.model, file: rule.file, line: rule.line, global: rule.global,
        message: `domain reads user.${hit.field} (x2many to ${hit.comodel}, which has an active field): archived ${hit.comodel} records are hidden from that list, so rows tied to them become unreadable${rule.global ? ' for everyone (global rule)' : ''}. Prefer deprecating over archiving, or read the list with active_test=False.`,
      });
    }
  }
  const warnings = ['static check on rule domains and field metadata only; it does not read record data'];
  return { checked, findings, warnings };
}

function testCommand(base, module, db) {
  if (!/^\w+$/.test(module)) throw usage('test-cmd needs a plain module technical name');
  const conf = (() => {
    try {
      return readdirSync(base).filter((name) => name.endsWith('.conf')).sort()[0];
    } catch {
      return undefined;
    }
  })();
  const odooBin = ['odoo/odoo-bin', 'odoo-bin'].find((rel) => existsSync(join(base, rel))) ?? 'odoo/odoo-bin';
  const python = existsSync(join(base, 'venv/bin/python')) ? 'venv/bin/python' : 'python3';
  const database = db ?? '<dev-db>';
  const parts = [python, odooBin, ...(conf !== undefined ? ['-c', conf] : []), '-d', database, '-u', module, '--test-enable', '--test-tags', `/${module}`, '--no-http', '--stop-after-init'];
  const warnings = [];
  if (db === undefined) warnings.push('no --db (or ODOO_DC_DB): replace <dev-db> with a development database');
  if (/uat|prod|live/i.test(database)) warnings.push(`"${database}" looks like a non-development database; -u rewrites module data, use a dev copy`);
  if (conf === undefined) warnings.push('no *.conf found in the base directory; add -c <file>');
  warnings.push('never run two -u processes against one database');
  return { module, database, command: parts.join(' '), parts, warnings };
}

async function fieldReport(engine, roots, model, field, flags) {
  const num = (k, d) => { const v = Number.parseInt(flags.get(k)?.at(-1) ?? '', 10); return Number.isFinite(v) && v > 0 ? v : d; };
  const maxFiles = num('max-files', 60);
  const requestedMethods = Number.parseInt(flags.get('max-methods')?.at(-1) ?? '', 10);
  const first = roots[0];
  const methodLimit = Number.isFinite(requestedMethods) && requestedMethods > 0 ? `&maxMethods=${enc(String(requestedMethods))}` : '';
  const refresh = flags.has('refresh') ? '&refresh=1' : '';
  const flowReport = await get(engine, `action=modelflows&root=${enc(first.id)}&model=${enc(model)}&field=${enc(field)}${methodLimit}&scanWriters=1${refresh}`);

  const views = [];
  const viewErrors = [];
  let filesChecked = 0;
  let viewsTruncated = false;
  const seenFiles = new Set();
  for (const root of roots) {
    const found = await searchRoot(engine, roots, root, `${model} ${field}`, '', '');
    if (found.truncated) viewsTruncated = true;
    for (const item of (found.items ?? []).filter((i) => i.model === model)) {
      const key = `${root.id}\u0000${item.file}`;
      if (seenFiles.has(key)) continue;
      seenFiles.add(key);
      if (filesChecked >= maxFiles) { viewsTruncated = true; break; }
      filesChecked += 1;
      try {
        const detail = await get(engine, `action=file&root=${enc(root.id)}&file=${enc(item.file)}`);
        for (const v of detail.views ?? []) {
          if (v.model === model && (v.fields ?? []).includes(field)) {
            views.push({ xmlId: v.xmlId, type: v.type, mode: v.mode, file: `${item.file}:${v.line}`, root: root.label });
          }
        }
      } catch (error) {
        viewErrors.push({ file: item.file, error: error.message });
      }
    }
  }

  const methods = (flowReport.methods ?? []).map((row) => ({
    name: row.name, roles: row.roles, module: row.module, file: `${row.file}:${row.line}`, installed: row.installed ?? null,
  }));
  const externalWriters = (flowReport.externalWriters ?? []).map((row) => ({
    model: row.model, method: row.name, kind: row.kind ?? 'relation-flow', roles: row.roles, module: row.module, file: `${row.file}:${row.line}`, installed: row.installed ?? null,
  }));
  const globs = moduleGlobs(lastFlag(flags, 'module'));
  const definers = (flowReport.definition.definers ?? []).filter((definer) => moduleMatches(globs, definer.module));
  const keptMethods = filterByModule(methods, globs, (row) => [row.module]);

  const createWriteOverrides = await scanCreateWriteOverrides(engine, roots[0], model, field, flags);

  const warnings = [];
  if (externalWriters.length > 0) {
    const relModels = [...new Set(externalWriters.filter((row) => (row.kind ?? 'relation-flow') === 'relation-flow').map((row) => row.model))];
    const envSqlKinds = [...new Set(externalWriters.filter((row) => row.kind && row.kind !== 'relation-flow').map((row) => row.kind))];
    const parts = [];
    if (relModels.length > 0) parts.push(`relation fields on ${relModels.join(', ')}`);
    if (envSqlKinds.length > 0) parts.push(`static ${envSqlKinds.join('/')}`);
    warnings.push(`writes also come from ${parts.join(' and ')}; see externalWriters`);
  }
  if (keptMethods.every((row) => !(row.roles ?? []).includes('write')) && externalWriters.length === 0) {
    warnings.push('no static writer found among model methods, relation fields, env[model].write/create, or cr.execute SQL; dynamic writes remain unscanned');
  }
  if (viewsTruncated) warnings.push(`view search truncated (max ${maxFiles} files); raise --max-files`);
  if (flowReport.truncated) warnings.push(`only ${flowReport.analysed} of ${flowReport.total} methods analysed; raise --max-methods`);
  for (const warning of flowReport.warnings ?? []) warnings.push(warning);
  return {
    model,
    field,
    definition: {
      fieldType: flowReport.definition.fieldType,
      comodel: flowReport.definition.comodel,
      string: flowReport.definition.string,
      attrs: flowReport.definition.attrs,
      module: flowReport.definition.module,
      file: `${flowReport.definition.file}:${flowReport.definition.line}`,
      definitions: flowReport.definition.definitions,
      inverse: flowReport.definition.inverse ?? '',
      definers,
    },
    relation: flowReport.relation ?? flowReport.definition.relation ?? null,
    filtered: flowReport.filtered ?? 0,
    computeMethod: flowReport.computeMethod ?? null,
    views,
    methods: keptMethods,
    createWriteOverrides,
    externalWriters,
    ...(globs.length > 0 ? { moduleFilter: { globs: String(lastFlag(flags, 'module')).split(',').map((glob) => glob.trim()).filter(Boolean), definers: definers.length, definerTotal: (flowReport.definition.definers ?? []).length, methods: keptMethods.length } } : {}),
    errors: viewErrors,
    warnings,
  };
}

function groupByModules(rows, modulesOf) {
  const groups = new Map();
  for (const row of rows) {
    for (const module of modulesOf(row)) groups.set(module, [...(groups.get(module) ?? []), row]);
  }
  return new Map([...groups.entries()].sort(([left], [right]) => left.localeCompare(right)));
}

function groupedLines(lines, groups, limit, labelOf, noteOf = null) {
  if (groups.size === 0) {
    lines.push('  (none)');
    return 0;
  }
  let shown = 0;
  let hidden = 0;
  for (const [module, rows] of groups) {
    if (shown >= limit) {
      hidden += rows.length;
      continue;
    }
    const visible = rows.slice(0, limit - shown);
    lines.push(`  ${module} (${rows.length}): ${visible.map(labelOf).join(', ')}${noteOf === null ? '' : noteOf(module, rows)}`);
    shown += visible.length;
    hidden += rows.length - visible.length;
  }
  return hidden;
}

function installedNote(module, rows) {
  const states = rows.flatMap((row) => [
    row.installed,
    ...(Array.isArray(row.definers) ? row.definers : []).filter((definer) => definer.module === module).map((definer) => definer.installed),
    ...(Array.isArray(row.definitions) ? row.definitions : []).filter((definition) => definition.module === module).map((definition) => definition.installed),
  ]).filter((state) => state === true || state === false);
  return states.length > 0 && states.every((state) => state === false) ? '  uninstalled' : '';
}

function definerMarkers(definer) {
  const marks = [];
  if (definer.effective === true) marks.push('effective');
  if (definer.installed === true) marks.push('installed');
  else if (definer.installed === false) marks.push('uninstalled');
  return marks.join(' ');
}

function toBrief(cmd, r, flags = new Map()) {
  const lines = [];
  const limit = briefLimit(flags);
  if (cmd === 'roots') {
    const list = r.roots ?? [];
    lines.push(`roots (${list.length}):`);
    for (const rt of list) {
      const subs = (rt.subfolders ?? []).map((s) => `${s.name}${s.inConf ? '*' : ''}`).join(', ');
      lines.push(`  ${rt.label}\t${rt.path}${subs ? `\t[${subs}]` : ''}`);
    }
  } else if (cmd === 'search') {
    for (const v of r.items ?? []) lines.push([v.xmlId, v.model, `${v.type}${v.mode === 'extension' ? ' (ext)' : ''}`, `${v.file}:${v.line}`, v.rootLabel ?? ''].filter((part) => part !== '').join('\t'));
    if (r.truncated) lines.push(truncationLine(r.total, (r.items ?? []).length, 'raise --limit'));
    for (const w of r.warnings ?? []) lines.push(`WARNING ${w}`);
  } else if (cmd === 'actions') {
    for (const a of r.items ?? []) lines.push([a.xmlId, a.resModel, a.viewMode, a.target, a.file, a.rootLabel ?? ''].filter((part) => part !== '').join('\t'));
    if (r.truncated) lines.push(truncationLine(r.total, (r.items ?? []).length, 'raise --limit'));
    for (const w of r.warnings ?? []) lines.push(`WARNING ${w}`);
  } else if (cmd === 'pysearch') {
    for (const m of r.items ?? []) lines.push([m.kind, m.model ? `${m.model}.${m.name}` : m.name, m.module, `${m.file ?? ''}${m.line ? `:${m.line}` : ''}`].join('\t'));
    if (r.truncated) lines.push(truncationLine(r.total, (r.items ?? []).length, 'raise --limit or narrow with --module'));
    for (const w of r.warnings ?? []) lines.push(`WARNING ${w}`);
  } else if (cmd === 'impact') {
    lines.push(`${r.xmlId}  [${r.type}] ${r.model}  ${r.file}  (root: ${r.root})`);
    lines.push(`parent: ${r.parent ?? '-'}`);
    lines.push(`inheritors (${r.allInheritors.length}, direct ${r.directInheritors.length}${r.transitive === false ? ', no transitive' : ''}): ${r.allInheritors.map((v) => v.xmlId).join(', ') || '-'}`);
    lines.push(`actions (${r.actionsTotal}): ${r.actions.map((a) => a.xmlId).join(', ') || '-'}`);
    lines.push(`fields (${r.fields.length}): ${r.fields.join(', ')}`);
    for (const s of r.skipped) lines.push(`SKIPPED ${s.xmlId} ${s.reason} ${s.expr}`);
    for (const w of r.warnings) lines.push(`WARNING ${w}`);
  } else if (cmd === 'field') {
    const def = r.definition ?? {};
    lines.push(`${r.model}.${r.field}  ${def.fieldType ?? '?'}${def.comodel ? `(${def.comodel})` : ''}  ${def.file ?? ''}${r.computeMethod ? `  compute=${r.computeMethod}` : ''}`);
    const definers = def.definers ?? [];
    if (definers.length === 0) {
      if (r.moduleFilter !== undefined) lines.push(`definers: 0 of ${r.moduleFilter.definerTotal ?? 1} match the module filter`);
      else lines.push(`definers: 1\t${def.module ?? '?'}\t${def.file ?? ''}\teffective`);
    } else {
      lines.push(`definers (${definers.length}):`);
      for (const definer of definers.slice(0, limit)) {
        const type = definer.fieldType ?? def.fieldType ?? '';
        lines.push(`  ${definer.module}\t${definer.file}:${definer.line}\t${type}${definer.comodel ? `(${definer.comodel})` : ''}\t${attrSummary(definer.attrs)}\t${definerMarkers(definer)}`.trimEnd());
      }
      if (definers.length > limit) lines.push(`  ${hiddenHint(definers.length - limit, 'raise --limit')}`);
    }
    if (r.moduleFilter !== undefined) lines.push(`module filter: ${r.moduleFilter.globs.join(',')}`);
    const relation = r.relation ?? def.relation ?? null;
    const issues = relation?.issues ?? [];
    if (issues.length > 0) {
      lines.push(`relation: ${issues.length} issue(s)`);
      for (const issue of issues) lines.push(`WARNING ${issue.code}: ${issue.message ?? ''}`.trimEnd());
    } else if (relation !== null) lines.push('relation: ok');
    const filteredLine = installedFilterLine(r.filtered);
    if (filteredLine !== null) lines.push(filteredLine);
    const views = r.views ?? [];
    lines.push(`views (${views.length}):`);
    for (const v of views.slice(0, limit)) lines.push(`  ${v.xmlId}\t${v.type}${v.mode === 'extension' ? ' (ext)' : ''}\t${v.file}`);
    if (views.length > limit) lines.push(`  ${hiddenHint(views.length - limit, 'raise --limit or narrow with --module')}`);
    const overrides = r.createWriteOverrides ?? [];
    if (overrides.length > 0) {
      lines.push(`create/write overrides touching the field (${overrides.length}):`);
      for (const o of overrides) lines.push(`  ${o.method}\t${o.module}\t${o.file}:${o.line}\t${o.mentions.join(' ')}`);
    }
    const methods = r.methods ?? [];
    lines.push(`methods (${methods.length}):`);
    for (const m of methods.slice(0, limit)) lines.push(`  ${m.name}\t${(m.roles ?? []).join('+')}\t${m.file ?? ''}${m.installed === false ? '\tuninstalled' : ''}`);
    if (methods.length > limit) lines.push(`  ${hiddenHint(methods.length - limit, 'raise --limit or narrow with --module')}`);
    if ((r.externalWriters ?? []).length > 0) {
      lines.push(`external writers (${r.externalWriters.length}):`);
      for (const m of r.externalWriters.slice(0, limit)) lines.push(`  ${m.model}.${m.method}\t${(m.roles ?? []).join('+')}\t${m.file ?? ''}${m.installed === false ? '\tuninstalled' : ''}`);
    }
    const issuePrefixes = issues.map((issue) => `${issue.code}: `);
    for (const e of r.errors ?? []) lines.push(`ERROR ${e.file ?? e.method}: ${e.error}`);
    for (const w of r.warnings ?? []) if (!issuePrefixes.some((prefix) => String(w).startsWith(prefix))) lines.push(`WARNING ${w}`);
  } else if (cmd === 'view') {
    const v = r.view ?? {};
    lines.push(`${v.xmlId}  [${v.type ?? '?'}${v.mode === 'extension' ? ' ext' : ''}] ${v.model || '(no model)'}  ${r.file?.file ?? ''}:${v.line ?? ''}  (${r.root ?? ''})`);
    lines.push(`inherit: ${v.inheritId || '-'}  priority: ${v.priority || '-'}  fields: ${(v.fields ?? []).length}  xpaths: ${(v.xpaths ?? []).length}`);
    const viewFields = v.fields ?? [];
    if (viewFields.length > 0) {
      lines.push(`fields: ${viewFields.slice(0, limit).join(', ')}`);
      if (viewFields.length > limit) lines.push(`  ${hiddenHint(viewFields.length - limit, 'raise --limit')}`);
    }
    const acts = r.actions ?? [];
    lines.push(`actions (${acts.length}): ${acts.slice(0, limit).map((a) => a.xmlId).join(', ') || '-'}`);
    if (acts.length > limit) lines.push(`  ${hiddenHint(acts.length - limit, 'raise --limit')}`);
    for (const w of r.warnings ?? []) lines.push(`WARNING ${w}`);
  } else if (cmd === 'pymodel') {
    const fields = r.fields ?? [];
    const methods = r.methods ?? [];
    const filter = r.moduleFilter;
    const fieldTotal = filter?.fieldTotal ?? r.fieldCount ?? fields.length;
    const methodTotal = filter?.methodTotal ?? methods.length;
    lines.push(`${r.model}  ${filter ? `${fields.length} of ${fieldTotal}` : fieldTotal} fields  ${filter ? `${methods.length} of ${methodTotal}` : methodTotal} methods${r.description ? `  ${r.description}` : ''}${filter ? `  module ${filter.globs.join(',')}` : ''}`);
    lines.push('fields by module:');
    const fieldGroups = groupByModules(fields, (field) => [fieldModules(field)[0]]);
    const hiddenFields = groupedLines(lines, fieldGroups, limit, (field) => `${field.name}${fieldModules(field).length > 1 ? '*' : ''}`, installedNote);
    if (hiddenFields > 0) lines.push(`  ${hiddenHint(hiddenFields, 'raise --limit or narrow with --module')}`);
    const multiDefiners = fields.filter((field) => fieldModules(field).length > 1);
    if (multiDefiners.length > 0) {
      lines.push(`* defined in more than one module: ${multiDefiners.slice(0, limit).map((field) => `${field.name} (${fieldModules(field).join(', ')})`).join('; ')}`);
      if (multiDefiners.length > limit) lines.push(`  ${hiddenHint(multiDefiners.length - limit, 'raise --limit or narrow with --module')}`);
    }
    lines.push('methods by module:');
    const methodGroups = groupByModules(methods, (method) => methodModules(method));
    const hiddenMethods = groupedLines(lines, methodGroups, limit, (method) => method.name, installedNote);
    if (hiddenMethods > 0) lines.push(`  ${hiddenHint(hiddenMethods, 'raise --limit or narrow with --module')}`);
    const filteredLine = installedFilterLine(r.filtered);
    if (filteredLine !== null) lines.push(filteredLine);
    for (const w of r.warnings ?? []) lines.push(`WARNING ${w}`);
  } else if (cmd === 'errors') {
    const items = r.items ?? [];
    lines.push(`${r.total ?? items.length} raise statement${(r.total ?? items.length) === 1 ? '' : 's'}${r.truncated ? ` (showing ${items.length})` : ''}  backend ${r.backend ?? '?'}`);
    for (const item of items.slice(0, limit)) {
      lines.push(`  ${item.exception || '(re-raise)'}\t${item.model}.${item.method}\t${item.file}:${item.line}\t${item.message || '-'}${item.translated ? '  [translated]' : ''}`);
    }
    if (items.length > limit) lines.push(`  ${hiddenHint(items.length - limit, 'raise --limit')}`);
    for (const w of r.warnings ?? []) lines.push(`WARNING ${w}`);
  } else if (cmd === 'callers') {
    const counts = r.counts ?? {};
    const items = r.items ?? [];
    const python = counts.python ?? 0;
    const views = counts.views ?? 0;
    const serverActions = counts.serverActions ?? 0;
    const uncertain = counts.uncertain ?? items.filter((item) => item.kind === 'python' && item.certain === false).length;
    lines.push(`${r.model ? `${r.model}.` : ''}${r.method ?? r.name ?? '?'}  ${python} python${uncertain > 0 ? ` (${uncertain} uncertain)` : ''}  ${views} view${views === 1 ? '' : 's'}  ${serverActions} server action${serverActions === 1 ? '' : 's'}`);
    const shown = items.slice(0, limit);
    for (const item of shown) {
      const at = `${item.file}:${item.line}`;
      if (item.kind === 'python') lines.push(`  ${item.certain === false ? 'python?' : 'python'}\t${item.module}.${item.callerModel ?? item.model ?? '?'}.${item.method ?? r.method ?? ''}\t${at}`);
      else if (item.kind === 'view') lines.push(`  view\t${item.xmlId}\t${item.tag ?? ''}\t${at}`);
      else if (item.kind === 'server-action') lines.push(`  action\t${item.xmlId}\t${at}`);
      else lines.push(`  ${item.kind}\t${item.xmlId ?? ''}\t${at}`);
    }
    const hidden = Math.max(items.length, r.total ?? 0) - shown.length;
    if (hidden > 0) lines.push(hiddenHint(hidden, 'raise --limit'));
    else if (r.truncated === true) lines.push('… list truncated (raise --limit)');
    const filteredLine = installedFilterLine(r.filtered);
    if (filteredLine !== null) lines.push(filteredLine);
    for (const w of r.warnings ?? []) lines.push(`WARNING ${w}`);
    const caveatSeen = (r.warnings ?? []).some((w) => String(w).includes('certain=false'));
    if (uncertain > 0 && !caveatSeen) lines.push(`WARNING ${uncertain} python caller(s) use an unresolved receiver; they are listed with certain=false`);
  } else if (cmd === 'dupes') {
    const clusters = r.clusters ?? [];
    if (clusters.length === 0) {
      lines.push(`dupes  none at or above ${Number(r.threshold ?? 0.75).toFixed(2)}  (compared ${r.compared ?? 0}, candidates ${r.candidates ?? 0})`);
    }
    const shownClusters = clusters.slice(0, limit);
    for (const cluster of shownClusters) {
      const methods = cluster.methods ?? [];
      const size = cluster.size ?? methods.length;
      lines.push(`dupes  ${Number(cluster.score ?? 0).toFixed(2)}  ${size} method${size === 1 ? '' : 's'}  (${(cluster.models ?? []).join(', ')})`);
      for (const method of methods) lines.push(`  ${method.model}.${method.name}\t${method.file}:${method.line}\t${method.lines} lines`);
    }
    const hidden = Math.max(clusters.length, r.total ?? 0) - shownClusters.length;
    if (hidden > 0) lines.push(hiddenHint(hidden, 'raise --limit or narrow with --module'));
    else if (r.truncated === true) lines.push('… list truncated (raise --limit or narrow with --module)');
    const filteredLine = installedFilterLine(r.filtered);
    if (filteredLine !== null) lines.push(filteredLine);
    for (const w of r.warnings ?? []) lines.push(`WARNING ${w}`);
  } else if (cmd === 'similar') {
    const matches = r.matches ?? [];
    lines.push(`${r.model}.${r.method}  matches (${matches.length}):`);
    const shownMatches = matches.slice(0, limit);
    for (const match of shownMatches) lines.push(`  ${Number(match.score ?? 0).toFixed(2)}\t${match.model}.${match.name}\t${match.file}:${match.line}`);
    const hidden = Math.max(matches.length, r.total ?? 0) - shownMatches.length;
    if (hidden > 0) lines.push(hiddenHint(hidden, 'raise --limit or lower --threshold'));
    else if (r.truncated === true) lines.push('… list truncated (raise --limit or lower --threshold)');
    const filteredLine = installedFilterLine(r.filtered);
    if (filteredLine !== null) lines.push(filteredLine);
    for (const w of r.warnings ?? []) lines.push(`WARNING ${w}`);
  } else if (cmd === 'doctor') {
    lines.push(`odoo-dc ${r.odooDc}  console ${r.consoleVersion}  ${r.node}  base ${r.base}`);
    for (const workspace of r.workspaces ?? []) lines.push(`workspace ${workspace.path}  odoo ${workspace.version ?? 'unknown'}`);
    lines.push(`roots (${r.roots.length}):`);
    for (const row of r.roots) {
      lines.push(`  ${row.label}\t${row.path}\tfiles ${row.stats.files}\tviews ${row.stats.views}\tactions ${row.stats.actions}\tmodules ${row.stats.modules}\tskippedData ${row.stats.skippedData}`);
    }
    lines.push(`totals: files ${r.totals.files}  views ${r.totals.views}  actions ${r.totals.actions}  modules ${r.totals.modules}`);
    lines.push(`cache: ${r.cache.dir}  ${r.cache.enabled ? 'on' : 'off'}  ${r.cache.files} file(s)  ${(r.cache.bytes / 1048576).toFixed(1)} MB  (view ${r.cache.viewFiles}, python ${r.cache.pyFiles}, sec ${r.cache.secFiles ?? 0}, xmlid ${r.cache.xmlidFiles ?? 0})`);
    if (r.cache.pruned.files > 0) lines.push(`pruned: ${r.cache.pruned.files} file(s)  ${(r.cache.pruned.bytes / 1048576).toFixed(1)} MB`);
    const installed = r.installed;
    if (installed === undefined || installed.source === null) lines.push('installed: unknown (pass --db <name> or --installed <file>)');
    else lines.push(`installed: ${installed.source === 'db' ? `db ${installed.db ?? '?'}` : `file ${installed.file ?? '?'}`}  ${installed.count} module(s)${installed.error ? `  ERROR ${installed.error}` : ''}`);
    for (const warning of r.warnings) lines.push(`WARNING ${warning}`);
  } else if (cmd === 'compose') {
    const hdr = r.target ?? r.base ?? (r.chain ?? [])[0] ?? {};
    const viewCount = (r.chain ?? r.views ?? []).length;
    const filter = r.xpathFilter ? `  xpath=${r.xpathFilter.expr} (${r.xpathFilter.matches} match${r.xpathFilter.matches === 1 ? '' : 'es'})` : '';
    lines.push(`${hdr.xmlId ?? r.xmlId ?? '?'}  [${hdr.type ?? '?'}] ${hdr.model || '(no model)'}  views=${viewCount}  complete=${r.complete !== false ? 'yes' : 'no'}${r.skippedTotal ? `  skipped=${r.skippedTotal}` : ''}${filter}`);
    if (r.composedXml) lines.push(r.composedXml.replace(/\n$/, ''));
    else lines.push('(empty)');
    for (const s of r.skipped ?? []) lines.push(`SKIPPED ${s.xmlId ?? ''} ${s.reason ?? ''} ${s.expr ?? ''}`.trimEnd());
    for (const w of r.warnings ?? []) lines.push(`WARNING ${w}`);
  } else if (cmd === 'related') {
    const tgt = r.target ?? {};
    lines.push(`${tgt.xmlId}  [${tgt.type ?? '?'}] ${tgt.model || '(no model)'}  ${tgt.file}:${tgt.line}`);
    lines.push(`parent: ${r.parent?.xmlId ?? '-'}`);
    lines.push(`children (${r.childrenTotal}${(r.children ?? []).length < r.childrenTotal ? `, showing ${(r.children ?? []).length}` : ''}): ${(r.children ?? []).map((c) => c.xmlId).join(', ') || '-'}`);
    lines.push(`actions (${r.actionsTotal}): ${(r.actions ?? []).map((a) => a.xmlId).join(', ') || '-'}`);
  } else if (cmd === 'pymethod') {
    lines.push(`${r.model}.${r.name}  chain=${(r.chain ?? []).length}  selected=${r.selectedStep}`);
    for (const step of r.chain ?? []) {
      lines.push(`  ${step.step}\t${step.module}\t${step.file}:${step.line}\tsuper=${step.hasSuper ? 'y' : 'n'}${step.isBase ? ' base' : ''}${step.brokenChain && step.isBase !== true ? ' BROKEN' : ''}`);
    }
    for (const w of r.warnings ?? []) lines.push(`WARNING ${w}`);
  } else if (cmd === 'access') {
    for (const i of r.items ?? []) lines.push([i.kind === 'artifact' ? i.artifact : i.kind, i.id, i.name !== i.id ? i.name : '', i.detail].join('\t'));
    if (r.truncated) lines.push(truncationLine(r.total, (r.items ?? []).length, 'raise --limit or narrow with --module'));
    for (const e of r.errors ?? []) lines.push(`ISSUE ${e.file}:${e.line} ${e.message}`);
  } else if (cmd === 'group') {
    lines.push(`${r.group.xmlId}  ${r.group.name}  ${r.group.file}:${r.group.line}`);
    lines.push(`includes (${r.includes.length}): ${r.includes.map((g) => g.xmlId).join(', ') || '-'}`);
    lines.push(`included by (${r.includedBy.length}): ${r.includedBy.map((g) => g.xmlId).join(', ') || '-'}`);
    lines.push(`models (${r.models.length}):`);
    for (const m of r.models) {
      const inheritedFrom = (m.via ?? []).filter((entry) => entry.direct !== true).map((entry) => entry.group);
      lines.push(`  ${m.model}\t${permText(m)}${inheritedFrom.length > 0 ? `\tvia ${inheritedFrom.join(',')}` : ''}`);
    }
    lines.push(`rules (${r.rules.direct.length} direct, ${r.rules.inherited.length} inherited):`);
    for (const x of [...r.rules.direct, ...r.rules.inherited]) lines.push(`  ${x.xmlId}\t${x.modelKey}\t${permText(x.perms)}\t${x.domain}`);
    lines.push(`gates (${r.gates.length}):`);
    for (const g of r.gates) lines.push(`  ${g.kind}\t${g.owner}${g.tag ? ` <${g.tag}>` : ''}${g.negated ? ' (excluded)' : ''}\t${g.file}:${g.line}`);
    for (const w of r.warnings) lines.push(`WARNING ${w.message}`);
  } else if (cmd === 'acl' && r.rulesOnly === true) {
    lines.push(`${r.model}  (${r.key})  rules only`);
    lines.push(`rules (${r.rules.length}):`);
    for (const x of r.rules) lines.push(`  ${x.xmlId}\t${x.global ? 'GLOBAL' : x.groups.join(',')}\t${permText(x.perms)}\t${x.domain}`);
    for (const w of r.warnings) lines.push(`WARNING ${w.message}`);
  } else if (cmd === 'explain-access') {
    lines.push(`${r.model}  op=${r.operation}`);
    lines.push(`acl granting ${r.operation} (${r.acl.length}): ${r.acl.map((a) => a.group).join(', ') || 'NONE'}`);
    lines.push(`global rules, all must pass (${r.globalRules.length}):`);
    for (const x of r.globalRules) lines.push(`  ${x.xmlId}\t${x.domain}${x.userX2many.length ? `\t[reads user.${x.userX2many.join(', user.')}]` : ''}`);
    lines.push(`group rules, any may pass (${r.groupRules.length}):`);
    for (const x of r.groupRules) lines.push(`  ${x.xmlId}\t${x.groups.join(',')}\t${x.domain}`);
    for (const n of r.notes) lines.push(`NOTE ${n}`);
  } else if (cmd === 'lint') {
    const label = r.check ?? 'rules';
    lines.push(`lint ${label}: ${r.checked} checked, ${(r.findings ?? []).length} finding(s)${r.truncated ? ` (showing ${(r.findings ?? []).length} of ${r.total})` : ''}`);
    if (r.summary !== undefined) {
      lines.push(`  by check: ${Object.entries(r.summary).map(([k, v]) => `${k}=${v}`).join('  ')}`);
    }
    for (const f of (r.findings ?? []).slice(0, limit)) {
      const target = f.xmlId || (f.method ? `${f.model}.${f.method}` : f.model) || f.module || '-';
      lines.push(`  ${f.code}\t${target}\t${f.file}:${f.line}\n    ${f.message}`);
    }
    if ((r.findings ?? []).length > limit) lines.push(hiddenHint(r.findings.length - limit, 'raise --limit or narrow with --module'));
    for (const w of r.warnings ?? []) lines.push(`WARNING ${w}`);
  } else if (cmd === 'xmlid') {
    if (r.mode === 'exact') {
      lines.push(`xmlid ${r.query}  definitions=${r.totalDefinitions ?? (r.definitions ?? []).length}  references=${r.totalReferences ?? (r.references ?? []).length}`);
      lines.push('definitions:');
      for (const d of (r.definitions ?? []).slice(0, limit)) {
        lines.push(`  ${d.xmlId}\t${d.model || d.tag}\t${d.file}:${d.line}${d.installed === false ? '\tuninstalled' : ''}`);
      }
      if ((r.references ?? []).length > 0) {
        lines.push(`references (${r.totalReferences ?? r.references.length}):`);
        for (const ref of r.references.slice(0, limit)) {
          lines.push(`  ${ref.kind}\t${ref.owner || ref.module}\t${ref.file}:${ref.line}${ref.installed === false ? '\tuninstalled' : ''}`);
        }
        if ((r.totalReferences ?? r.references.length) > limit) lines.push(`  ${hiddenHint((r.totalReferences ?? r.references.length) - limit, 'raise --limit')}`);
      }
    } else {
      const items = r.items ?? [];
      lines.push(`xmlid search "${r.query}"  ${r.total ?? items.length} hit(s)${r.truncated ? ` (showing ${items.length})` : ''}`);
      for (const d of items.slice(0, limit)) {
        lines.push(`  ${d.xmlId}\t${d.model || d.tag}\t${d.file}:${d.line}${d.installed === false ? '\tuninstalled' : ''}`);
      }
    }
    const filteredLine = installedFilterLine(r.filtered);
    if (filteredLine !== null) lines.push(filteredLine);
    for (const w of r.warnings ?? []) lines.push(`WARNING ${w}`);
  } else if (cmd === 'routes') {
    const c = r.counts ?? {};
    const items = r.items ?? [];
    lines.push(`routes ${r.query ? `"${r.query}" ` : ''}(http=${c.http ?? 0} owl=${c.owl ?? 0}, total=${r.total ?? items.length})`);
    for (const item of items.slice(0, limit)) {
      if (item.kind === 'http') {
        const meth = (item.methods ?? []).length > 0 ? `[${item.methods.join(',')}] ` : '';
        lines.push(`  http\t${(item.paths ?? []).join(', ')}\t${meth}type=${item.type} auth=${item.auth}\t${item.module}.${item.className}.${item.method}\t${item.file}:${item.line}`);
      } else {
        const extra = item.template ? ` template=${item.template}` : item.inherit ? ` inherit=${item.inherit}` : item.category ? ` cat=${item.category}` : '';
        lines.push(`  ${item.kind}\t${item.name}${extra}\t${item.module}\t${item.file}:${item.line}`);
      }
    }
    if (items.length > limit) lines.push(hiddenHint(items.length - limit, 'raise --limit or narrow with --module'));
    const filteredLine = installedFilterLine(r.filtered);
    if (filteredLine !== null) lines.push(filteredLine);
    for (const w of r.warnings ?? []) lines.push(`WARNING ${w}`);
  } else if (cmd === 'test-cmd') {
    lines.push(r.command);
    for (const w of r.warnings) lines.push(`WARNING ${w}`);
  } else if (cmd === 'acl') {
    lines.push(`${r.model}  (${r.key})`);
    lines.push(`acl (${r.groups.length}):`);
    for (const g of r.groups) lines.push(`  ${g.global ? '(everyone)' : g.group}\t${permText(g.perms)}${g.grantedAlsoTo.length ? `\talso (${g.grantedAlsoTo.length}): ${g.grantedAlsoTo.join(', ')}` : ''}`);
    lines.push(`rules (${r.rules.length}):`);
    for (const x of r.rules) lines.push(`  ${x.xmlId}\t${x.global ? 'GLOBAL' : x.groups.join(',')}\t${permText(x.perms)}\t${x.domain}`);
    lines.push(`field groups (${(r.fieldGroups ?? []).length}):`);
    for (const f of r.fieldGroups ?? []) lines.push(`  ${f.name}\t${f.groups}\t${f.file}:${f.line}`);
    lines.push(`used by (${r.used.length}): ${r.used.slice(0, limit).map((u) => `${u.kind}:${u.xmlId}${u.gated ? '*' : ''}`).join(', ') || '-'}`);
    if (r.used.length > limit) lines.push(`  ${hiddenHint(r.used.length - limit, 'raise --limit')}`);
    for (const w of r.warnings) lines.push(`WARNING ${w.message}`);
  } else if (cmd === 'triggers') {
    const c = r.counts ?? {};
    const items = r.items ?? [];
    lines.push(`${r.model}.${r.field}  triggers=${r.total ?? items.length} (depends=${c.depends ?? 0} onchange=${c.onchange ?? 0} constrains=${c.constrains ?? 0} related=${c.related ?? 0} inverse=${c.inverse ?? 0}${c.transitive ? ` transitive=${c.transitive}` : ''})  depth<=${r.maxDepth ?? 3}`);
    for (const item of items.slice(0, limit)) {
      const target = item.method ? `${item.model}.${item.method}` : `${item.model}.${item.field}`;
      const comp = (item.computes ?? []).length > 0 && item.kind === 'depends' ? ` -> ${item.computes.join(',')}` : '';
      const via = item.via ? `  via ${item.via}` : '';
      lines.push(`  d${item.depth} ${item.kind}\t${target}${comp}\t(${item.path})\t${item.file}:${item.line}${via}${item.installed === false ? '\tuninstalled' : ''}`);
    }
    if (items.length > limit) lines.push(hiddenHint(items.length - limit, 'raise --limit or narrow with --module'));
    const filteredLine = installedFilterLine(r.filtered);
    if (filteredLine !== null) lines.push(filteredLine);
    for (const w of r.warnings ?? []) lines.push(`WARNING ${w}`);
  } else if (cmd === 'grep') {
    const items = r.items ?? [];
    lines.push(`grep /${r.pattern}/${r.ignoreCase ? 'i' : ''}  ${items.length} hit(s) in ${r.filesMatched ?? 0}/${r.filesScanned ?? 0} file(s)${r.filteredModules ? `  (${r.filteredModules} module(s) skipped)` : ''}`);
    for (const hit of items.slice(0, limit)) {
      const ctx = hit.context ? `[${hit.context}]` : '';
      lines.push(`  ${hit.file}:${hit.line}\t${ctx}\t${hit.text}`);
    }
    if (r.truncated) lines.push(hiddenHint(0, 'truncated; raise --limit or narrow with --module/--in').replace('… 0 more', '… truncated'));
    for (const w of r.warnings ?? []) lines.push(`WARNING ${w}`);
  } else if (cmd === 'module') {
    const m = r.manifest ?? {};
    const c = r.counts ?? {};
    lines.push(`${r.module}  ${m.name || ''}${m.version ? `  v${m.version}` : ''}  [${r.root?.label ?? ''}]  ${r.path}${r.installed === true ? '  installed' : r.installed === false ? '  uninstalled' : ''}`);
    if (m.summary) lines.push(`summary: ${m.summary}`);
    lines.push(`depends (${(r.depends ?? []).length}, closure ${(r.dependsClosure ?? []).length}): ${(r.depends ?? []).map((d) => `${d.module}${d.found === false ? ' (missing)' : ''}`).join(', ') || '-'}`);
    lines.push(`depended by (${(r.dependedBy ?? []).length} direct, ${(r.dependedByTransitive ?? []).length} transitive): ${(r.dependedBy ?? []).slice(0, limit).map((d) => d.module).join(', ') || '-'}`);
    if ((r.dependedBy ?? []).length > limit) lines.push(`  ${hiddenHint(r.dependedBy.length - limit, 'raise --limit')}`);
    lines.push(`counts: models=${c.modelsDefined ?? 0} (+${c.modelsExtended ?? 0} ext)  fields=${c.fields ?? 0}  methods=${c.methods ?? 0}  views=${c.views ?? 0}  actions=${c.actions ?? 0}  data=${c.dataFiles ?? 0}`);
    if ((r.modelsDefined ?? []).length > 0) lines.push(`defines: ${r.modelsDefined.slice(0, limit).join(', ')}`);
    if ((r.modelsExtended ?? []).length > 0) lines.push(`extends: ${r.modelsExtended.slice(0, limit).join(', ')}`);
    if ((m.data ?? []).length > 0) lines.push(`data: ${m.data.slice(0, limit).join(', ')}`);
    for (const w of r.warnings ?? []) lines.push(`WARNING ${w}`);
  } else if (cmd === 'gate') {
    const a = r.artifact;
    lines.push(`${a.xmlId}  [${a.kind}] ${a.model || '-'}  ${a.file}:${a.line}${a.action ? `  action=${a.action}` : ''}`);
    for (const m of r.menuChain) lines.push(`menu ${m.xmlId}\t${m.groups.map((g) => g.xmlId).join(', ') || 'open to all'}`);
    lines.push(`reach (${r.reach.length}):`);
    for (const g of r.reach) lines.push(`  ${g.group}\t${permText(g.perms)}`);
    lines.push(`nodes (${r.nodes.length}):`);
    for (const n of r.nodes) lines.push(`  <${n.tag}>:${n.line}\t${n.groups.map((g) => `${g.negated ? '!' : ''}${g.xmlId}`).join(', ')}`);
    for (const w of r.warnings) lines.push(`WARNING ${w.message}`);
  } else return null;
  return `${lines.join('\n')}\n`;
}

function detectWorkspaceVersion(workspace) {
  for (const rel of ['odoo/odoo/release.py', 'odoo/release.py', 'release.py']) {
    try {
      const text = readFileSync(join(workspace, rel), 'utf8');
      const match = /version_info\s*=\s*\((\d+),\s*(\d+)/.exec(text);
      if (match !== null) return Number(`${match[1]}.${match[2]}`);
    } catch {
    }
  }
  return null;
}

function formatChoice() {
  const fromFlags = cliFlags.get('format')?.at(-1);
  let value = fromFlags;
  if (value === undefined) {
    if (process.argv.includes('-b')) value = 'brief';
    else {
      const i = process.argv.indexOf('--format');
      if (i >= 0) value = process.argv[i + 1];
      else if (typeof process.env.ODOO_DC_FORMAT === 'string' && process.env.ODOO_DC_FORMAT.trim() !== '') {
        value = process.env.ODOO_DC_FORMAT.trim().toLowerCase();
      } else return 'json';
    }
  }
  if (value !== 'brief' && value !== 'json' && value !== 'compact') throw usage('--format must be brief, json or compact');
  return value;
}

async function doctorReport(engine, roots, base, flags = new Map(), installed = null) {
  const workspaceVersions = new Map();
  for (const root of roots) {
    if (typeof root.workspace === 'string' && root.workspace.length > 0 && !workspaceVersions.has(root.workspace)) {
      workspaceVersions.set(root.workspace, detectWorkspaceVersion(root.workspace));
    }
  }
  const rows = [];
  const totals = { files: 0, views: 0, actions: 0, modules: 0, skippedData: 0, failed: 0, truncatedRoots: 0 };
  for (const root of roots) {
    const payload = await get(engine, `action=index&root=${enc(root.id)}`);
    const stats = payload.stats ?? {};
    rows.push({
      id: root.id,
      label: root.label,
      path: root.path,
      kind: root.kind,
      workspace: root.workspace ?? '',
      stats: {
        files: stats.files ?? 0,
        views: stats.views ?? 0,
        actions: stats.actions ?? 0,
        modules: stats.modules ?? 0,
        candidates: stats.candidateFiles ?? 0,
        skippedData: stats.skippedData ?? 0,
        failed: stats.failed ?? 0,
        truncated: stats.truncated === true,
        builtAt: stats.builtAt ?? '',
      },
    });
    for (const key of ['files', 'views', 'actions', 'modules', 'skippedData', 'failed']) totals[key] += rows[rows.length - 1].stats[key];
    if (rows[rows.length - 1].stats.truncated) totals.truncatedRoots += 1;
  }
  const options = engine.state.options;
  const cache = { dir: options.cacheDir, enabled: options.diskCache === true, files: 0, bytes: 0, viewFiles: 0, viewBytes: 0, pyFiles: 0, pyBytes: 0, secFiles: 0, secBytes: 0, xmlidFiles: 0, xmlidBytes: 0, resultFiles: 0, resultBytes: 0 };
  const pruneDays = Number.parseInt(flags.get('prune-days')?.at(-1) ?? '30', 10);
  const pruneBefore = Date.now() - (Number.isFinite(pruneDays) && pruneDays >= 0 ? pruneDays : 30) * 86_400_000;
  const pruned = { files: 0, bytes: 0 };
  try {
    for (const name of readdirSync(cache.dir)) {
      let info;
      try {
        info = statSync(join(cache.dir, name));
      } catch {
        continue;
      }
      if (flags.has('prune') && info.mtimeMs < pruneBefore) {
        try {
          unlinkSync(join(cache.dir, name));
          pruned.files += 1;
          pruned.bytes += info.size;
          continue;
        } catch {
        }
      }
      cache.files += 1;
      cache.bytes += info.size;
      if (name.startsWith('py-')) {
        if (name.endsWith('.bin')) cache.pyFiles += 1;
        cache.pyBytes += info.size;
      } else if (name.startsWith('sec-')) {
        if (name.endsWith('.bin')) cache.secFiles += 1;
        cache.secBytes += info.size;
      } else if (name.startsWith('xmlid-')) {
        if (name.endsWith('.bin')) cache.xmlidFiles += 1;
        cache.xmlidBytes += info.size;
      } else if (name.startsWith('rs-')) {
        cache.resultFiles += 1;
        cache.resultBytes += info.size;
      } else if (name.endsWith('.json')) {
        cache.viewFiles += 1;
        cache.viewBytes += info.size;
      }
    }
  } catch {
  }
  const warnings = [];
  if (totals.truncatedRoots > 0) warnings.push(`${totals.truncatedRoots} root(s) hit maxFiles; the index is incomplete`);
  if (totals.failed > 0) warnings.push(`${totals.failed} view file(s) failed to parse`);
  if (totals.skippedData > 0) warnings.push(`${totals.skippedData} data/demo XML file(s) are outside the view index; views declared there read as unknown-view`);
  if (!cache.enabled) warnings.push('the disk cache is off; every run rebuilds the index');
  let pythonIndex = { configured: engine.state.options.pythonAst !== false, bin: engine.state.options.pythonBin, workers: engine.state.options.pythonAstWorkers };
  try {
    pythonIndex = await get(engine, 'action=pybackend');
  } catch {
    pythonIndex = { ...pythonIndex, available: false, reason: 'probe-failed' };
  }
  const installedBlock = installed?.block ?? { source: null, db: null, file: null, count: 0, error: null };
  if (installedBlock.source === null) warnings.push('install state unknown; pass --db <name> or --installed <file>');
  else if (installed?.warning !== null) warnings.push(installed.warning);
  let version = 'unknown';
  try {
    version = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8')).version ?? 'unknown';
  } catch {
  }
  return {
    odooDc: version,
    consoleVersion: CONSOLE_VERSION,
    node: process.version,
    base,
    workspaces: [...workspaceVersions.entries()].map(([path, odooVersion]) => ({ path, version: odooVersion })),
    roots: rows,
    totals,
    cache: { ...cache, pruned },
    installed: installedBlock,
    pythonIndex,
    warnings,
  };
}

const NOT_FOUND_CODES = new Set(['unknown-view', 'unknown-model', 'unknown-action', 'unknown-file', 'unknown-field', 'unknown-method', 'unknown-group', 'unknown-root', 'unknown-module']);

function searchHealth(parts) {
  const failed = parts.reduce((total, part) => total + (part.indexHealth?.failed ?? 0), 0);
  return {
    indexHealth: {
      truncated: parts.some((part) => part.indexHealth?.truncated === true || part.truncated === true),
      failed,
    },
  };
}

function projectResult(result, keys = []) {
  if (result === null || typeof result !== 'object' || Array.isArray(result)) return result;
  const withSchema = { schemaVersion: 1, ...result };
  if (keys.length === 0) return withSchema;
  const picked = { schemaVersion: 1 };
  for (const key of keys) if (key in withSchema) picked[key] = withSchema[key];
  return picked;
}

function wantsNoMeta(flags = cliFlags) {
  return flags.has('no-meta') || process.argv.includes('--no-meta') || /^(1|true|yes)$/i.test(process.env.ODOO_DC_NO_META ?? '');
}

function stripMetaForFlags(result) {
  return wantsNoMeta() ? stripMeta(result) : result;
}

function cliProjection() {
  const i = process.argv.indexOf('--fields');
  return i < 0 ? [] : projectionKeys(process.argv[i + 1]);
}

async function readStdin() {
  const chunks = [];
  for await (const chunk of process.stdin) chunks.push(chunk);
  return Buffer.concat(chunks).toString('utf8');
}

function parseBatchItems(text) {
  const trimmed = text.trim();
  if (trimmed.length === 0) return [];
  if (trimmed.startsWith('[')) {
    const parsed = JSON.parse(trimmed);
    if (!Array.isArray(parsed)) throw usage('batch: the JSON payload must be an array');
    return parsed;
  }
  return trimmed.split(/\r?\n/)
    .filter((line) => line.trim().length > 0)
    .map((line, index) => {
      try {
        return JSON.parse(line);
      } catch {
        throw usage(`batch: line ${index + 1} is not JSON`);
      }
    });
}

function batchArgv(item) {
  const action = typeof item.action === 'string' ? item.action.trim() : '';
  if (action.length === 0) throw usage('batch: every item needs an action');
  if (action === 'build' || action === 'model' || item.new === true || item.add === true || (action === 'module' && (item.name === 'new' || item.module === 'new'))) {
    throw usage(`batch is read-only; "${action}" is a builder command`);
  }
  const argv = [action];
  const push = (value) => {
    if (value !== undefined && value !== null && value !== '') argv.push(String(value));
  };
  switch (action) {
    case 'roots':
    case 'doctor':
      break;
    case 'search':
    case 'pysearch':
    case 'actions':
    case 'access':
      push(item.q ?? item.query);
      break;
    case 'view':
    case 'compose':
    case 'related':
    case 'impact':
    case 'action':
    case 'group':
    case 'gate':
    case 'inheritors':
      push(item.xmlId);
      break;
    case 'field':
    case 'triggers':
      push(item.model);
      push(item.field);
      break;
    case 'grep':
      push(item.q ?? item.query);
      break;
    case 'module':
      push(item.name ?? item.module);
      break;
    case 'xmlid':
      push(item.xmlId ?? item.q ?? item.query);
      break;
    case 'routes':
      push(item.q ?? item.query);
      break;
    case 'pymodel':
    case 'acl':
      push(item.model);
      break;
    case 'explain-access':
      push(item.model);
      push(item.op);
      break;
    case 'lint':
      push(item.check ?? 'rules');
      break;
    case 'pymethod':
      push(item.model);
      push(item.name);
      break;
    case 'callers':
      push(item.model);
      push(item.name);
      break;
    case 'errors':
      push(item.query ?? item.q);
      break;
    case 'similar':
      push(item.model);
      push(item.name);
      break;
    case 'dupes':
      break;
    case 'get':
      push(item.query ?? item.q);
      break;
    default:
      throw usage(`batch: unknown action "${action}"`);
  }
  return argv;
}

function batchFlags(item, globals) {
  const flags = new Map();
  const add = (key, value) => {
    if (value !== undefined && value !== null && value !== '') flags.set(key, [...(flags.get(key) ?? []), String(value)]);
  };
  add('root', item.root ?? globals.get('root')?.at(-1));
  add('limit', item.limit);
  add('type', item.type);
  add('scope', item.scope);
  add('model', item.model);
  add('step', item.step);
  add('max-methods', item.maxMethods ?? item['max-methods']);
  add('max-files', item.maxFiles ?? item['max-files']);
  add('modules', item.modules);
  add('module', item.module);
  if (item.modules !== undefined && item.module === undefined) flags.set('module', [...(flags.get('module') ?? []), String(item.modules)]);
  if (item.module !== undefined && item.modules === undefined) flags.set('modules', [...(flags.get('modules') ?? []), String(item.module)]);
  add('threshold', item.threshold);
  add('min-lines', item.minLines ?? item['min-lines']);
  add('min-tokens', item.minTokens ?? item['min-tokens']);
  add('xpath', item.xpath);
  add('depth', item.depth);
  add('in', item.in);
  add('odoo-version', item.odooVersion ?? item['odoo-version']);
  if (item.fixed === true) flags.set('fixed', ['1']);
  if (item.ignoreCase === true || item['ignore-case'] === true) flags.set('ignore-case', ['1']);
  if (item.pyRefs === true || item['py-refs'] === true) flags.set('py-refs', ['1']);
  if (item.noRefs === true || item['no-refs'] === true) flags.set('no-refs', ['1']);
  if (item.chainOnly === true || item['chain-only'] === true) flags.set('chain-only', ['1']);
  if (item.rules === true) flags.set('rules', ['1']);
  if (item.installedOnly === true || item['installed-only'] === true) flags.set('installed-only', ['1']);
  if (item.all === true) flags.set('all', ['1']);
  if (item.full === true) flags.set('full', ['1']);
  if (item.refresh === true) flags.set('refresh', ['1']);
  return flags;
}

async function runBatch(engine, base, flags, installed = null) {
  const file = flags.get('file')?.at(-1);
  let text;
  if (file !== undefined) {
    try {
      text = readFileSync(file, 'utf8');
    } catch (error) {
      throw usage(`batch: cannot read ${file}: ${error.message}`);
    }
  } else {
    text = await readStdin();
  }
  const items = parseBatchItems(text);
  const globalBrief = wantsBrief();
  const globalFields = flags.get('fields')?.at(-1);
  const globalNoMeta = wantsNoMeta(flags);
  const allowedKeys = new Set(Object.keys(BATCH_SCHEMA.itemKeys));
  let failures = 0;
  for (let index = 0; index < items.length; index += 1) {
    const item = items[index];
    const id = item !== null && typeof item === 'object' && (typeof item.id === 'string' || typeof item.id === 'number') ? item.id : index + 1;
    const started = Date.now();
    if (item === null || typeof item !== 'object' || Array.isArray(item)) {
      failures += 1;
      process.stdout.write(`${JSON.stringify({ id, ok: false, error: { code: 'bad-item', message: 'batch item must be an object' } })}\n`);
      continue;
    }
    const unknown = Object.keys(item).filter((key) => !allowedKeys.has(key));
    if (unknown.length > 0) {
      failures += 1;
      const hint = unknown.map((key) => {
        if (key === 'view' || key === 'xmlid') return `${key} → xmlId`;
        if (key === 'q' || key === 'query') return `${key} is only valid for search-like actions`;
        return key;
      }).join(', ');
      process.stdout.write(`${JSON.stringify({ id, ok: false, ms: Date.now() - started, error: { code: 'unknown-item-key', message: `unknown batch item key(s): ${hint}; run "batch --schema" for the contract` } })}\n`);
      continue;
    }
    try {
      const argv = batchArgv(item);
      const itemFlags = batchFlags(item, flags);
      const out = await runCommand(engine, base, argv[0], argv.slice(1), itemFlags, installed);
      const brief = item.format === 'brief' || (item.format === undefined && globalBrief);
      const textOut = brief ? (out.builder ? builderBrief(out.result) : toBrief(out.cmd, out.result, itemFlags)) : null;
      const keepMeta = item.meta !== undefined ? item.meta !== false : !globalNoMeta;
      let result = out.result;
      if (textOut === null && !keepMeta) result = stripMeta(result);
      if (textOut === null) result = projectResult(result, projectionKeys(item.fields !== undefined ? item.fields : globalFields));
      const line = textOut === null
        ? { id, ok: true, ms: Date.now() - started, result }
        : { id, ok: true, ms: Date.now() - started, brief: textOut };
      process.stdout.write(`${JSON.stringify(line)}\n`);
    } catch (error) {
      failures += 1;
      process.stdout.write(`${JSON.stringify({ id, ok: false, ms: Date.now() - started, error: { code: error.code ?? 'failed', message: error.message } })}\n`);
    }
  }
  if (failures > 0) {
    process.exitCode = 1;
    process.stderr.write(`${JSON.stringify({ failed: failures, total: items.length })}\n`);
  }
}

async function main() {
  const { pos, flags } = parseArgs(process.argv.slice(2));
  if (flags.has('help') || pos.length === 0) {
    process.stdout.write(`${USAGE}\n`);
    return flags.has('help') ? undefined : Promise.reject(usage('no command'));
  }
  cliFlags = flags;
  const one = (k) => flags.get(k)?.at(-1);
  const base = resolve(one('base') ?? process.env.ODOO_DC_BASE ?? process.cwd());
  const addons = [...(flags.get('addons') ?? []), ...(process.env.ODOO_DC_ADDONS ?? '').split(':').filter(Boolean)].map((p) => resolve(p));
  const installed = resolveInstalled(flags);
  const pythonWorkers = Number.parseInt(one('python-ast-workers') ?? '', 10);
  const engineOptions = {
    base,
    roots: addons,
    diskCache: !flags.has('no-cache'),
    includeData: flags.has('include-data'),
    installedModules: installed.modules,
    pythonAst: !flags.has('no-python-ast'),
    ...(one('python-bin') !== undefined ? { pythonBin: one('python-bin') } : {}),
    ...(Number.isFinite(pythonWorkers) && pythonWorkers > 0 ? { pythonAstWorkers: pythonWorkers } : {}),
  };
  const engine = createEngine(engineOptions);
  const [cmd, ...args] = pos;
  traceState.command = cmd;
  traceState.args = args;
  traceState.base = base;
  traceState.engine = engine;
  traceState.installed = installed;
  if (cmd === 'batch') {
    if (flags.has('schema')) {
      process.stdout.write(`${JSON.stringify(BATCH_SCHEMA, null, 2)}\n`);
      return undefined;
    }
    traceState.phase = 'cli:batch';
    await runBatch(engine, base, flags, installed);
    return undefined;
  }
  traceState.phase = `cli:run:${cmd}`;
  try {
    return await runCommand(engine, base, cmd, args, flags, installed);
  } catch (error) {
    if (!DATA_FALLBACK.has(cmd) || flags.has('include-data') || !NOT_FOUND_CODES.has(error.code)) throw error;
    const retry = createEngine({ ...engineOptions, includeData: true });
    traceState.engine = retry;
    const out = await runCommand(retry, base, cmd, args, flags, installed);
    const result = out.result !== null && typeof out.result === 'object' && !Array.isArray(out.result) ? out.result : null;
    if (result !== null) {
      result.warnings = [...(Array.isArray(result.warnings) ? result.warnings : []), 'found only after indexing data/demo XML files (--include-data); this lookup retried automatically'];
    }
    return out;
  }
}

const DATA_FALLBACK = new Set(['view', 'compose', 'related', 'impact']);

function groupMatches(xmlId, needle) {
  if (!needle) return true;
  const value = String(xmlId ?? '').toLowerCase();
  const wanted = String(needle).toLowerCase();
  return value === wanted || value.endsWith(`.${wanted}`) || value.includes(wanted);
}

function filterModelTrace(trace, one, rulesOnly = false) {
  if (trace === null || typeof trace !== 'object' || !Array.isArray(trace.groups)) return trace;
  if (rulesOnly) return { ...trace, groups: [], used: [], fieldGroups: [], rulesOnly: true };
  const group = one('group');
  const grantedTo = one('granted-to');
  const perm = String(one('perm') ?? '').toLowerCase().replace(/[^rwcu]/g, '');
  if (group === undefined && grantedTo === undefined && perm.length === 0) return trace;
  const ops = { r: 'read', w: 'write', c: 'create', u: 'unlink' };
  const groups = trace.groups.filter((row) => {
    const selfMatch = group === undefined || groupMatches(row.group, group);
    const grantMatch = grantedTo === undefined
      || groupMatches(row.group, grantedTo)
      || (row.grantedAlsoTo ?? []).some((granted) => groupMatches(granted, grantedTo));
    const permMatch = perm.length === 0 || [...perm].every((letter) => row.perms?.[ops[letter]] === true);
    return selfMatch && grantMatch && permMatch;
  });
  return { ...trace, groups, filters: { group: group ?? null, grantedTo: grantedTo ?? null, perm: perm || null } };
}

async function runCommand(engine, base, cmd, args, flags, installed = null) {
  const one = (k) => flags.get(k)?.at(-1);
  if (!COMMANDS.has(cmd) && !isBuilderCommand(cmd, args)) throw usage(`unknown command ${cmd}`);
  if (flags.has('installed-only')) engine = withOnlyInstalled(engine);

  const rootsPayload = await get(engine, 'action=roots');
  if (cmd === 'roots') return { cmd, result: rootsPayload };
  const allRoots = rootsPayload.roots ?? [];
  const want = one('root');
  let roots;
  if (want === undefined || want === 'all') roots = allRoots;
  else {
    const needle = want.toLowerCase();
    roots = allRoots.filter((r) => [r.id, r.label, r.path, r.kind].some((v) => typeof v === 'string' && v.toLowerCase().includes(needle)));
    if (roots.length > 1) roots = roots.slice(0, 1);
  }
  if (roots.length === 0) {
    const names = allRoots.map((r) => r.label).join(' | ');
    throw Object.assign(new Error(want === undefined ? `no addons root detected under ${base}; run it from an Odoo workspace or pass --base <dir> / set ODOO_DC_BASE` : `no root matches "${want}" (a module folder is not a root). Roots: ${names}`), { exitCode: 1, code: 'no-root' });
  }
  const picked = roots[0];
  const r = `root=${enc(picked.id)}`;
  const refresh = flags.has('refresh') ? '&refresh=1' : '';
  const need = (n, what) => { if (args.length < n) throw usage(`${cmd} needs ${what}`); };
  const limit = one('limit') === undefined ? '' : `&limit=${enc(one('limit'))}`;
  const lookup = want !== undefined && want !== 'all' ? [picked] : roots;
  const scopeParam = one('scope') === 'root' ? '&scope=root' : '';
  const qp = (key, value) => (value === undefined || value === '' ? '' : `&${key}=${enc(String(value))}`);
  const wrap = (result) => ({ cmd, result: withInstalled(result, installed) });

  if (isBuilderCommand(cmd, args)) {
    const result = await runBuilder({
      cmd, args, one, all: (k) => flags.get(k) ?? [], has: (k) => flags.has(k), allRoots, base, get: (query) => get(engine, query),
    });
    return { cmd, result, builder: true };
  }

  switch (cmd) {
    case 'doctor': return wrap(await doctorReport(engine, allRoots, base, flags, installed));
    case 'search': {
      need(1, '<query>');
      const query = args.join(' ');
      if (want === 'all') {
        const parts = [];
        for (const root of roots) parts.push(await searchRoot(engine, roots, root, query, one('type'), refresh));
        return wrap({ ...searchHealth(parts), items: parts.flatMap((p) => p.items ?? []), truncated: parts.some((p) => p.truncated), roots: roots.map((x) => x.label) });
      }
      const workspaceScope = want === undefined && one('scope') !== 'root' ? '&scope=workspace' : '';
      return wrap(await searchRoot(engine, roots, picked, query, one('type'), refresh, workspaceScope));
    }
    case 'view': {
      need(1, '<xmlId>');
      const { root, value } = await firstRootWith(lookup, `view ${args[0]}`, (x) => viewInRoot(engine, x, args[0]));
      const { views, reports, paperformats, ...file } = value.detail;
      return wrap({ root: root.label, file, view: slimView(value.view, flags.has('full')), actions: value.detail.actions });
    }
    case 'compose': {
      need(1, '<xmlId>');
      const xpathParam = one('xpath') ? `&xpath=${enc(one('xpath'))}` : '';
      const { root, value } = await firstRootWith(lookup, `view ${args[0]}`, (x) => get(engine, `action=compose&root=${enc(x.id)}&xmlId=${enc(args[0])}&mode=${flags.has('all') ? 'all' : 'chain'}${xpathParam}`));
      return wrap({ rootUsed: root.label, ...slimCompose(value, flags.has('full')) });
    }
    case 'related': {
      need(1, '<xmlId>');
      const { root, value } = await firstRootWith(lookup, `view ${args[0]}`, async (x) => {
        const rel = await get(engine, `action=related&root=${enc(x.id)}&xmlId=${enc(args[0])}${scopeParam}`);
        if (rel.target === null || rel.target === undefined) throw Object.assign(new Error(`view ${args[0]} not found in root ${x.label}`), { exitCode: 1, code: 'unknown-view' });
        return rel;
      });
      const owner = roots.find((candidate) => candidate.id === value.targetRootId) ?? root;
      return wrap({ rootUsed: owner.label, ...value });
    }
    case 'impact': need(1, '<xmlId>'); return wrap(await impact(engine, lookup, args[0]));
    case 'actions': {
      const query = args.join(' ');
      const scopeParam = want === undefined && one('scope') !== 'root' ? '&scope=workspace' : '';
      const fetchActions = (target) => get(engine, `action=actions&root=${enc(target.id)}&q=${enc(query)}${one('model') ? `&model=${enc(one('model'))}` : ''}${scopeParam}${limit}`);
      if (want === 'all') {
        const parts = [];
        for (const target of roots) parts.push(await get(engine, `action=actions&root=${enc(target.id)}&q=${enc(query)}${one('model') ? `&model=${enc(one('model'))}` : ''}${limit}`));
        const items = parts.flatMap((part) => part.items ?? []);
        return wrap({ ...parts[0], items, total: items.length, truncated: parts.some((part) => part.truncated), roots: roots.map((x) => x.label) });
      }
      return wrap(await fetchActions(picked));
    }
    case 'action': {
      need(1, '<xmlId>');
      const { root, value } = await firstRootWith(lookup, `action ${args[0]}`, (x) => get(engine, `action=action&root=${enc(x.id)}&xmlId=${enc(args[0])}`));
      return wrap({ rootUsed: root.label, ...value });
    }
    case 'field': need(2, '<model> <field>'); return wrap(await fieldReport(engine, roots, args[0], args[1], flags));
    case 'triggers': {
      need(2, '<model> <field>');
      const depthVal = one('depth');
      if (depthVal !== undefined) {
        const parsed = Number.parseInt(depthVal, 10);
        if (!/^\d+$/.test(depthVal.trim()) || !Number.isFinite(parsed) || parsed < 1 || parsed > 6) {
          throw usage(`--depth must be an integer between 1 and 6 (got "${depthVal}")`);
        }
      }
      return wrap(await get(engine, `action=triggers&${r}&model=${enc(args[0])}&field=${enc(args[1])}${qp('depth', depthVal)}${qp('module', one('module'))}${limit}${scopeParam}${refresh}`));
    }
    case 'grep': {
      need(1, '<pattern>');
      const pattern = args.join(' ');
      return wrap(await get(engine, `action=grep&${r}&q=${enc(pattern)}${qp('in', one('in'))}${qp('module', one('module'))}${qp('model', one('model'))}${flags.has('fixed') ? '&fixed=1' : ''}${flags.has('ignore-case') ? '&ignoreCase=1' : ''}${limit}${scopeParam}`));
    }
    case 'module': {
      need(1, '<name>');
      return wrap(await get(engine, `action=modinfo&${r}&module=${enc(args[0])}${scopeParam}${refresh}`));
    }
    case 'xmlid': {
      need(1, '<id-or-query>');
      const query = args.join(' ');
      return wrap(await get(engine, `action=xmlid&${r}&q=${enc(query)}${qp('model', one('model'))}${qp('module', one('module'))}${flags.has('py-refs') ? '&pyRefs=1' : ''}${flags.has('no-refs') ? '&refs=0' : ''}${limit}${scopeParam}${refresh}`));
    }
    case 'routes': {
      const query = args.join(' ').trim();
      return wrap(await get(engine, `action=routes&${r}${qp('q', query)}${qp('type', one('type'))}${qp('module', one('module'))}${limit}${scopeParam}${refresh}`));
    }
    case 'pysearch': {
      need(1, '<query>');
      const query = args.join(' ');
      const globs = moduleGlobs(one('module'));
      const applyModuleFilter = (payload) => {
        if (globs.length === 0) return payload;
        const items = filterByModule(payload.items ?? [], globs, (m) => [m.module]);
        return { ...payload, items, moduleFilter: { globs: one('module').split(',').map((glob) => glob.trim()).filter(Boolean) } };
      };
      const fetchPy = (target) => get(engine, `action=pyindex&root=${enc(target.id)}&q=${enc(query)}${one('type') ? `&type=${enc(one('type'))}` : ''}${limit}${refresh}`);
      const first = await fetchPy(picked);
      if ((first.items ?? []).length === 0 && want === undefined && roots.length > 1) {
        const items = [];
        for (const target of roots) items.push(...((await fetchPy(target)).items ?? []));
        return wrap(applyModuleFilter({ ...first, items, total: items.length, roots: roots.map((x) => x.label), fallback: true }));
      }
      return wrap(applyModuleFilter(first));
    }
    case 'pymodel': {
      need(1, '<model>');
      const payload = await get(engine, `action=pymodel&${r}&model=${enc(args[0])}${scopeParam}`);
      return wrap(filterPymodel(payload, one('module')));
    }
    case 'pymethod': need(2, '<model> <name>'); return wrap(await get(engine, `action=pymethod&${r}&model=${enc(args[0])}&name=${enc(args[1])}${one('step') ? `&step=${enc(one('step'))}` : ''}${flags.has('chain-only') ? '&chainOnly=1' : ''}`));
    case 'errors': {
      const query = args.join(' ').trim();
      return wrap(await get(engine, `action=errsearch&${r}${qp('q', query)}${qp('type', one('type'))}${qp('model', one('model'))}${limit}${scopeParam}`));
    }
    case 'callers': {
      need(1, '<method> (or <model> <method>)');
      const [model, name] = args.length >= 2 ? [args[0], args[1]] : [undefined, args[0]];
      return wrap(await get(engine, `action=callers&${r}${qp('name', name)}${qp('model', model)}${limit}${scopeParam}`));
    }
    case 'dupes':
      return wrap(await get(engine, `action=dupes&${r}${qp('modules', one('modules'))}${qp('model', one('model'))}${thresholdParam(one('threshold'))}${qp('minLines', one('min-lines'))}${qp('minTokens', one('min-tokens'))}${limit}${scopeParam}`));
    case 'similar': {
      need(1, '<model.method> (or <model> <method>)');
      const [model, name] = splitModelMethod(args);
      return wrap(await get(engine, `action=similar&${r}${qp('model', model)}${qp('name', name)}${thresholdParam(one('threshold'))}${limit}${scopeParam}`));
    }
    case 'access': return wrap(await get(engine, `action=secindex&${r}&q=${enc(args.join(' '))}${one('type') ? `&type=${enc(one('type'))}` : ''}${limit}${scopeParam}${refresh}`));
    case 'group': need(1, '<xmlId>'); return wrap(await get(engine, `action=sectrace&${r}&kind=group&id=${enc(args[0])}${scopeParam}${refresh}`));
    case 'acl': {
      need(1, '<model>');
      const trace = await get(engine, `action=sectrace&${r}&kind=model&id=${enc(args[0])}${scopeParam}${refresh}`);
      return wrap(filterModelTrace(trace, one, flags.has('rules')));
    }
    case 'explain-access': need(1, '<model> [read|write|create|unlink]'); return wrap(await explainAccess(engine, picked, scopeParam, refresh, args[0], args[1]));
    case 'lint': {
      const check = (args[0] ?? '').trim().toLowerCase();
      const valid = new Set(['rules', 'super', 'depends', 'acl', 'xpaths', 'version', 'all']);
      if (!valid.has(check)) throw usage('lint supports: rules | super | depends | acl | xpaths | version | all');
      const detectedVer = one('odoo-version') ?? detectWorkspaceVersion(picked.workspace || base) ?? '';
      if (check === 'rules') {
        const res = await lintRules(engine, picked, scopeParam, one('model'));
        return wrap({ check: 'rules', ...res });
      }
      if (check === 'all') {
        const parts = {};
        const findings = [];
        const warnings = [];
        let checked = 0;
        const rRules = await lintRules(engine, picked, scopeParam, one('model'));
        parts.rules = rRules.findings.length;
        checked += rRules.checked;
        findings.push(...rRules.findings.map((f) => ({ check: 'rules', ...f })));
        warnings.push(...rRules.warnings);
        for (const sub of ['super', 'depends', 'acl', 'xpaths', 'version']) {
          const res = await get(engine, `action=lint&${r}&check=${sub}${qp('module', one('module'))}${qp('model', one('model'))}${qp('odooVersion', detectedVer)}${limit}${scopeParam}`);
          parts[sub] = (res.findings ?? []).length;
          checked += res.checked ?? 0;
          findings.push(...(res.findings ?? []));
          for (const w of res.warnings ?? []) if (!warnings.includes(w)) warnings.push(w);
        }
        return wrap({ check: 'all', checked, summary: parts, total: findings.length, findings, warnings });
      }
      return wrap(await get(engine, `action=lint&${r}&check=${enc(check)}${qp('module', one('module'))}${qp('model', one('model'))}${qp('odooVersion', detectedVer)}${limit}${scopeParam}`));
    }
    case 'test-cmd': need(1, '<module>'); return wrap(testCommand(base, args[0], one('db') ?? process.env.ODOO_DC_DB));
    case 'gate': need(1, '<xmlId>'); return wrap(await get(engine, `action=sectrace&${r}&kind=artifact&id=${enc(args[0])}${scopeParam}${refresh}`));
    case 'get': need(1, '"<query string>"'); return wrap(await get(engine, `${args[0].includes('root=') ? '' : `${r}&`}${args[0]}`));
    default: throw usage(`unknown command ${cmd}`);
  }
}

function outPath() {
  const i = process.argv.indexOf('--out');
  return i > 0 ? process.argv[i + 1] : undefined;
}

function wantsBrief() {
  return formatChoice() === 'brief';
}

let cliFlags = new Map();

const traceState = {
  startedAt: Date.now(),
  command: null,
  args: [],
  phase: 'cli:start',
  base: null,
  engine: null,
  installed: null,
};

function backendSnapshot() {
  const state = traceState.engine?.state;
  if (state === undefined || state === null) return null;
  const status = state.pythonAstStatus ?? null;
  return {
    python: status?.backend ?? (state.options.pythonAst === false ? 'js' : 'not-built'),
    pythonVersion: status?.python ?? '',
    note: status?.note ?? '',
    cacheDir: state.options.cacheDir ?? null,
  };
}

function rootLabels() {
  try {
    return (traceState.engine?.roots() ?? []).map((root) => root.label ?? root.path);
  } catch {
    return [];
  }
}

function traceWarnings() {
  const out = [];
  if (traceState.installed?.warning) out.push(traceState.installed.warning);
  return out;
}

process.stdout.on('error', (error) => {
  if (error.code === 'EPIPE') process.exit(0);
  throw error;
});

main().then((out) => {
  if (out === undefined) return;
  const format = formatChoice();
  let brief = format === 'brief' ? (out.builder ? builderBrief(out.result) : toBrief(out.cmd, out.result, cliFlags)) : null;
  const maxLines = Number.parseInt(cliFlags.get('max-lines')?.at(-1) ?? '', 10);
  if (brief !== null && Number.isFinite(maxLines) && maxLines > 0) {
    const all = brief.replace(/\n$/, '').split('\n');
    if (all.length > maxLines) brief = `${all.slice(0, maxLines).join('\n')}\n... ${all.length - maxLines} more line(s); raise --max-lines\n`;
  }
  const elapsedLine = `# elapsed ${Date.now() - traceState.startedAt} ms`;
  if (cliFlags.has('timing')) {
    if (brief !== null) brief += `${elapsedLine}\n`;
    else process.stderr.write(`${elapsedLine}\n`);
  }
  const projected = projectResult(out.builder ? out.result : stripMetaForFlags(out.result), out.builder ? [] : cliProjection());
  const text = brief ?? (format === 'compact' ? `${JSON.stringify(projected)}\n` : `${JSON.stringify(projected, null, 2)}\n`);
  const target = outPath();
  if (target !== undefined) {
    writeFileSync(target, text);
    process.stdout.write(`${JSON.stringify({ wrote: target, bytes: text.length })}\n`);
  } else process.stdout.write(text);
}).catch((error) => {
  const traceWanted = cliFlags.has('trace') || /^(1|true|yes)$/i.test(process.env.ODOO_DC_TRACE ?? '');
  const traceFile = typeof process.env.ODOO_DC_TRACE_FILE === 'string' ? process.env.ODOO_DC_TRACE_FILE : '';
  const payload = { error: error.code ?? 'failed', message: error.message, status: error.status, ...(error.details ?? {}) };
  if (traceWanted || traceFile.length > 0) {
    const trace = buildTrace(error, {
      elapsedMs: Date.now() - traceState.startedAt,
      command: traceState.command,
      args: traceState.args,
      phase: traceState.phase,
      base: traceState.base,
      roots: rootLabels(),
      backend: backendSnapshot(),
      warnings: traceWarnings(),
      stack: true,
    });
    if (traceFile.length > 0) {
      try {
        appendFileSync(traceFile, formatTraceLine(trace));
      } catch {
      }
    }
    if (traceWanted) payload.trace = trace;
  }
  process.stderr.write(`${JSON.stringify(payload)}\n`);
  process.exitCode = NOT_FOUND_CODES.has(error.code) ? 3 : error.exitCode ?? 1;
});
