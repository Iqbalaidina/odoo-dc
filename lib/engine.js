import { existsSync, readdirSync, readFileSync, realpathSync, statSync } from 'node:fs';
import { mkdir, readdir, readFile, rename, stat, writeFile } from 'node:fs/promises';
import { basename, dirname, join, relative, resolve, sep } from 'node:path';
import { createHash } from 'node:crypto';
import v8 from 'node:v8';
import { homedir } from 'node:os';
import { indexViewFile, parseArch, parseViewFile, qualifyXmlIdRefs, scanRecordFields } from './parse.js';
import { parsePythonFile, parseSelectionLiteral } from './python.js';
import { buildPythonIndex, resolveMethodChain, findCallers, findCallees, findRelatedDefinitions, searchPython, resolveModel } from './python_index.js';
import { buildMethodFlow } from './python_flow.js';
import { buildSecurityIndex, modelDisplay, parseAccessCsv, parseSecurityXml, searchSecurity, traceArtifact, traceGroup, traceModel } from './security.js';
import { builderMeta, classifyFields, detectOdooVersion } from './builder.js';
import { ApplyError, dependsClosure, locateModule, readPlanContext } from './builder_apply.js';
import { probePythonAst, runPythonAst } from './python_sidecar.js';

export const CONSOLE_VERSION = 26;

const DISK_CACHE_VERSION = 3;

const DEFAULT_CACHE_TTL_MS = 20_000;

const DEFAULT_INDEX_CONCURRENCY = 16;

const COMPOSE_CACHE_TTL_MS = 30_000;

const PARSE_CACHE_LIMIT = 240;

const MAX_PY_FILES = 12_000;

const MAX_PY_MODULES = 3_000;

const MAX_PY_FILE_BYTES = 1_048_576;

const PY_CACHE_TTL_MS = 60_000;

const PY_FILE_CACHE_LIMIT = 80;

const PY_RELEVANT_DIRS = ['models', 'model', 'wizard', 'report', 'controllers'];

const WALK_CACHE_TTL_MS = 30_000;

const DEFAULT_MAX_FILES = 8_000;

const DEFAULT_MAX_FILE_BYTES = 4 * 1024 * 1024;

const MAX_INSTALLED_MODULES = 20_000;

const ROOTS_TTL_MS = 15_000;

const MAX_DETAIL_VIEWS = 400;

const MAX_SEARCH_RESULTS = 200;

const MAX_RELATED_RESULTS = 200;

const MAX_QUERY_LENGTH = 200;

const MAX_RELATIVE_PATH = 512;

const WALK_DEPTH = 10;

const DETAIL_BUDGET_BYTES = 3.5 * 1024 * 1024;

const FILE_CACHE_LIMIT = 24;

const MAX_EXTRA_ROOTS = 8;

const ENTERPRISE_PATTERN = /^(odoo[-_])?enterprise([-_]?\d+)?$/i;

export const MAX_EDIT_BODY_BYTES = 4 * 1024 * 1024;

export const MAX_EDIT_SOURCE = 2 * 1024 * 1024;

const MAX_COMPOSE_DEPTH = 20;

const MAX_COMPOSED_NODES = 12_000;

const MAX_COMPOSE_VIEWS = 400;

const MAX_RANK_MODULES = 400;

const MAX_MODULE_VIEWS = 1_000;

const MAX_REPORT_TEMPLATES = 40;

const MAX_REPORT_DEPTH = 6;

const MAX_ACTIONS_RESULTS = 400;

const MAX_ACTION_VIEWS = 30;

const MAX_RELATED_ACTIONS = 50;

const MAX_XPATH_EXPR = 2_000;

export const MAX_XPATH_PAYLOAD = 64 * 1024;

const MAX_XPATH_MATCHES = 24;

const MAX_CALLER_LIMIT = 1_000;

const DEFAULT_CALLER_LIMIT = 100;

const MAX_CALLER_SCAN = 2_000;

const MAX_DUPE_PAIRS = 200_000;

const MAX_SHINGLE_POSTING = 400;

const MAX_DUPE_CLUSTER_METHODS = 60;

const MAX_DUPE_PATTERNS = 40;

const RELATIONAL_FIELD_TYPES = new Set(['Many2one', 'One2many', 'Many2many', 'Many2oneReference']);

const O2M_INVERSE_TYPES = new Set(['Many2one', 'Many2oneReference']);

const MAX_RELATION_MODULES = 24;

export const MAX_BUILD_BODY_BYTES = 256 * 1024;

export const MAX_FIELD_TOKENS = 400;

const BUILDER_FIELD_TYPES = new Set(['char', 'text', 'html', 'integer', 'float', 'monetary', 'boolean', 'date', 'datetime', 'selection', 'binary', 'many2one', 'one2many', 'many2many']);

const SKIP_DIRECTORIES = new Set([
  'node_modules',
  '.git',
  '.hg',
  '.svn',
  '__pycache__',
  'venv',
  '.venv',
  '.tox',
  'site-packages',
  '.mypy_cache',
  '.pytest_cache',
  '.odoo-data',
  '.testdata',
  'htmlcov',
  'i18n',
  'readme',
  'migrations',
  'doc',
  'docs',
]);

const ROOT_SUFFIXES = [
  ['custom-addons', 'Custom addons'],
  ['custom_addons', 'Custom addons'],
  ['custom', 'Custom addons'],
  ['addons', 'Addons'],
  ['odoo/addons', 'Odoo core addons'],
  ['odoo/odoo/addons', 'Odoo base addons'],
  ['odoo', 'Odoo'],
];

export function resolveConfig(config) {
  const source = config !== null && typeof config === 'object' ? config : {};
  const roots = [];
  if (Array.isArray(source.roots)) {
    for (const entry of source.roots) {
      if (typeof entry === 'string' && entry.length > 0) {
        roots.push({ path: entry, label: basename(entry) || entry });
      } else if (entry !== null && typeof entry === 'object' && typeof entry.path === 'string' && entry.path.length > 0) {
        roots.push({ path: entry.path, label: typeof entry.label === 'string' && entry.label.length > 0 ? entry.label : basename(entry.path) || entry.path });
      }
    }
  }
  return {
    roots,
    cacheTtlMs: clampInt(source.cacheTtlMs, DEFAULT_CACHE_TTL_MS, 2_000, 600_000),
    indexConcurrency: clampInt(source.indexConcurrency, DEFAULT_INDEX_CONCURRENCY, 1, 64),
    maxFiles: clampInt(source.maxFiles, DEFAULT_MAX_FILES, 100, 20_000),
    exclude: Array.isArray(source.exclude) ? source.exclude.filter((x)=>typeof x==='string') : [],
    maxFileBytes: clampInt(source.maxFileBytes, DEFAULT_MAX_FILE_BYTES, 64 * 1024, 32 * 1024 * 1024),
    allowEdits: source.allowEdits !== false,
    backupOnSave: source.backupOnSave !== false,
    includeData: source.includeData === true,
    pythonAst: source.pythonAst !== false,
    pythonBin: typeof source.pythonBin === 'string' && source.pythonBin.length > 0
      ? source.pythonBin
      : (typeof process.env.ODOO_DC_PYTHON === 'string' && process.env.ODOO_DC_PYTHON.length > 0 ? process.env.ODOO_DC_PYTHON : 'python3'),
    pythonAstTimeoutMs: clampInt(source.pythonAstTimeoutMs, 180_000, 5_000, 1_800_000),
    pythonAstWorkers: clampInt(source.pythonAstWorkers, 4, 1, 16),
    installedModules: Array.isArray(source.installedModules)
      ? [...new Set(source.installedModules.filter((name) => typeof name === 'string' && name.length > 0))].slice(0, MAX_INSTALLED_MODULES)
      : null,
    diskCache: source.diskCache === true && process.env.ODOO_DC_CACHE !== '0',
    cacheDir: typeof source.cacheDir === 'string' && source.cacheDir.length > 0
      ? resolve(source.cacheDir)
      : resolve(process.env.ODOO_DC_CACHE_DIR ?? join(homedir(), '.cache', 'odoo-dc')),
  };
}

function clampInt(value, fallback, min, max) {
  const number = typeof value === 'number' ? value : Number.parseInt(String(value ?? ''), 10);
  if (!Number.isFinite(number)) return fallback;
  return Math.min(max, Math.max(min, Math.trunc(number)));
}

export function encodeRootId(path) {
  return Buffer.from(path, 'utf8').toString('base64url');
}

export function decodeRootId(id) {
  if (typeof id !== 'string' || id.length === 0 || id.length > 4096) return undefined;
  try {
    const text = Buffer.from(id, 'base64url').toString('utf8');
    return text.length > 0 ? text : undefined;
  } catch {
    return undefined;
  }
}

export function isDataPath(relPath) {
  const lower = relPath.toLowerCase().replaceAll('\\', '/');
  return lower.includes('/data/') || lower.startsWith('data/')
    || lower.includes('/demo/') || lower.startsWith('demo/');
}

export function isCandidateViewFile(relPath, options = {}) {
  const lower = relPath.toLowerCase().replaceAll('\\', '/');
  const base = lower.slice(lower.lastIndexOf('/') + 1);
  if (!base.endsWith('.xml')) return false;
  if (lower.includes('/views/') || lower.startsWith('views/')) return true;
  if (options.includeData === true && isDataPath(relPath)) return true;
  if (lower.includes('/view/') || lower.startsWith('view/')) return true;
  if (lower.includes('/templates/') || lower.startsWith('templates/')) return true;
  if (lower.includes('/template/') || lower.startsWith('template/')) return true;
  if (lower.includes('/wizards/') || lower.startsWith('wizards/')) return true;
  if (lower.includes('/report/') || lower.startsWith('report/')) return true;
  if (lower.includes('/reports/') || lower.startsWith('reports/')) return true;
  if (lower.includes('/static/src/xml/') || lower.startsWith('static/src/xml/')) return true;
  if (lower.includes('/wizard/') || lower.startsWith('wizard/')) return true;
  return base.includes('view');
}

function countManifests(dir, maxDepth) {
  let count = 0;
  let visited = 0;
  const visit = (current, depth) => {
    if (count >= 25 || visited >= 800) return;
    let entries;
    try {
      entries = readdirSync(current, { withFileTypes: true });
    } catch {
      return;
    }
    if (entries.some((entry) => entry.name === '__manifest__.py' && entry.isFile())) {
      count += 1;
      return;
    }
    if (depth >= maxDepth) return;
    for (const entry of entries) {
      if (!entry.isDirectory()) continue;
      if (visited >= 800 || count >= 25) return;
      if (SKIP_DIRECTORIES.has(entry.name) || entry.name.startsWith('.') || entry.name.startsWith('_')) continue;
      visited += 1;
      visit(join(current, entry.name), depth + 1);
    }
  };
  visit(dir, 0);
  return count;
}

function isPathInside(path, ancestor) {
  return path === ancestor || path.startsWith(ancestor + sep);
}

function rootKind(dir) {
  try {
    if (statSync(join(dir, '__manifest__.py')).isFile()) return 'module';
  } catch {
  }
  return countManifests(dir, 3) > 0 ? 'addons' : 'workspace';
}

function buildTypeLookup(entries) {
  const byXmlId = new Map();
  const byShortId = new Map();
  const parentByXmlId = new Map();
  const parentByShortId = new Map();
  for (const entry of entries.values()) {
    for (const view of entry.views) {
      if (view.inheritId) {
        if (view.xmlId !== '' && !parentByXmlId.has(view.xmlId)) parentByXmlId.set(view.xmlId, view.inheritId);
        if (view.id !== '' && !parentByShortId.has(view.id)) parentByShortId.set(view.id, view.inheritId);
      }
      if (view.mode !== 'primary' || view.type === 'unknown' || view.type === '') continue;
      if (view.xmlId !== '' && !byXmlId.has(view.xmlId)) byXmlId.set(view.xmlId, view.type);
      if (view.id !== '' && !byShortId.has(view.id)) byShortId.set(view.id, view.type);
    }
  }
  return { byXmlId, byShortId, parentByXmlId, parentByShortId };
}

function resolveViewType(lookup, view) {
  if (view.mode !== 'extension' || view.type !== 'unknown' || view.inheritId === '') return;
  const seen = new Set();
  let reference = String(view.inheritId);
  for (let hop = 0; hop < 12 && reference.length > 0; hop += 1) {
    const shortId = reference.includes('.') ? reference.slice(reference.lastIndexOf('.') + 1) : reference;
    const resolved = lookup.byXmlId.get(reference) ?? lookup.byShortId.get(shortId);
    if (resolved !== undefined) {
      view.type = resolved;
      view.typeResolved = true;
      return;
    }
    const parent = lookup.parentByXmlId?.get(reference) ?? lookup.parentByShortId?.get(shortId);
    if (parent === undefined || seen.has(parent)) return;
    seen.add(parent);
    reference = String(parent);
  }
}

export function mergeTypeLookup(target, source) {
  let added = 0;
  for (const [key, value] of source.byXmlId) {
    if (target.byXmlId.has(key)) continue;
    target.byXmlId.set(key, value);
    added += 1;
  }
  for (const [key, value] of source.byShortId) {
    if (target.byShortId.has(key)) continue;
    target.byShortId.set(key, value);
  }
  if (target.parentByXmlId === undefined) target.parentByXmlId = new Map();
  if (target.parentByShortId === undefined) target.parentByShortId = new Map();
  for (const [key, value] of source.parentByXmlId ?? []) {
    if (!target.parentByXmlId.has(key)) target.parentByXmlId.set(key, value);
  }
  for (const [key, value] of source.parentByShortId ?? []) {
    if (!target.parentByShortId.has(key)) target.parentByShortId.set(key, value);
  }
  return added;
}

function restateTypes(data) {
  const byType = Object.create(null);
  for (const entry of data.entries.values()) {
    for (const view of entry.views) byType[view.type] = (byType[view.type] ?? 0) + 1;
  }
  data.stats.byType = byType;
  for (const file of data.files) {
    const types = Object.create(null);
    for (const view of data.entries.get(file.path)?.views ?? []) types[view.type] = (types[view.type] ?? 0) + 1;
    file.types = types;
  }
}

function findEnterpriseRoots(basePath) {
  const found = [];
  const seen = new Set();
  const consider = (candidate) => {
    try {
      if (!statSync(candidate).isDirectory()) return;
    } catch {
      return;
    }
    if (countManifests(candidate, 3) === 0) return;
    let canonical;
    try {
      canonical = realpathSync(candidate);
    } catch {
      return;
    }
    if (seen.has(canonical)) return;
    seen.add(canonical);
    found.push(canonical);
  };
  const scanChildren = (dir) => {
    let children = [];
    try {
      children = readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    children.sort((left, right) => left.name.localeCompare(right.name));
    for (const child of children) {
      if (child.isDirectory() && ENTERPRISE_PATTERN.test(child.name)) consider(join(dir, child.name));
    }
  };
  scanChildren(basePath);
  for (const [suffix] of ROOT_SUFFIXES) scanChildren(join(basePath, suffix));
  return found;
}

export function hostFromBase(base) {
  return {
    workspaces: () => [{ path: base, title: basename(base) }],
    defaultDirectory: () => base,
  };
}

export function discoverRootsFor(host, options) {
  const roots = [];
  const seen = new Set();

  const push = (path, label, meta = {}) => {
    let canonical;
    try {
      canonical = realpathSync(path);
      if (!statSync(canonical).isDirectory()) return;
    } catch {
      return;
    }
    if (seen.has(canonical)) return;
    seen.add(canonical);
    roots.push({
      id: encodeRootId(canonical),
      path: canonical,
      label,
      kind: rootKind(canonical),
      workspace: typeof meta.workspace === 'string' ? meta.workspace : '',
      workspaceLabel: typeof meta.workspaceLabel === 'string' ? meta.workspaceLabel : '',
    });
  };

  if (options.roots.length > 0) {
    for (const entry of options.roots) push(resolve(entry.path), entry.label);
    populateRootSubfolders(roots);
    return roots;
  }
  const excluded = new Set(options.exclude);

  const bases = [];
  const seenBases = new Set();
  const workspaces = host.workspaces();
  for (const workspace of workspaces) {
    if (workspace === null || typeof workspace !== 'object' || typeof workspace.path !== 'string') continue;
    let canonical;
    try {
      canonical = realpathSync(workspace.path);
    } catch {
      continue;
    }
    if (seenBases.has(canonical)) continue;
    seenBases.add(canonical);
    const title = typeof workspace.title === 'string' && workspace.title.length > 0 ? workspace.title : basename(canonical) || canonical;
    bases.push({ path: canonical, label: title });
  }
  try {
    const fallback = host.defaultDirectory();
    if (typeof fallback === 'string' && fallback.length > 0) {
      const canonical = realpathSync(fallback);
      if (!seenBases.has(canonical)) {
        seenBases.add(canonical);
        bases.push({ path: canonical, label: basename(canonical) || canonical });
      }
    }
  } catch {
  }

  for (const base of bases) {
    let foundConventional = false;
    for (const [suffix, label] of ROOT_SUFFIXES) {
      const candidate = join(base.path, suffix);
      try {
        if (!statSync(candidate).isDirectory()) continue;
      } catch {
        continue;
      }
      if (countManifests(candidate, 3) === 0) continue;
      if (roots.some((entry) => isPathInside(entry.path, candidate))) continue;
      if (excluded.has(basename(candidate))) continue;
      push(candidate, `${base.label} · ${label}`, { workspace: base.path, workspaceLabel: base.label });
      foundConventional = true;
    }
    if (!foundConventional && countManifests(base.path, 2) > 0) push(base.path, base.label, { workspace: base.path, workspaceLabel: base.label });
    if (foundConventional) {
      let extras = 0;
      let children = [];
      try {
        children = readdirSync(base.path, { withFileTypes: true });
      } catch {
        children = [];
      }
      children.sort((left, right) => left.name.localeCompare(right.name));
      for (const child of children) {
        if (extras >= MAX_EXTRA_ROOTS) break;
        if (!child.isDirectory()) continue;
        const name = child.name;
        if (name.startsWith('.') || name.startsWith('_') || SKIP_DIRECTORIES.has(name)) continue;
        const candidate = join(base.path, name);
        if (roots.some((entry) => isPathInside(entry.path, candidate) || isPathInside(candidate, entry.path))) continue;
        if (countManifests(candidate, 2) === 0) continue;
        if (excluded.has(name)) continue;
        push(candidate, `${base.label} · ${name}`, { workspace: base.path, workspaceLabel: base.label });
        extras += 1;
      }
    }
    for (const enterprisePath of findEnterpriseRoots(base.path)) {
      if (roots.some((entry) => entry.path === enterprisePath)) continue;
      if (roots.some((entry) => isPathInside(entry.path, enterprisePath))) continue;
      for (const entry of roots) {
        if (!isPathInside(enterprisePath, entry.path)) continue;
        entry.exclude = Array.isArray(entry.exclude) ? entry.exclude : [];
        if (!entry.exclude.includes(enterprisePath)) entry.exclude.push(enterprisePath);
      }
      push(enterprisePath, `${base.label} · Enterprise addons`, { workspace: base.path, workspaceLabel: base.label });
    }
  }
  populateRootSubfolders(roots);
  return roots;
}

function readWorkspaceConfAddonsPaths(basePath) {
  const paths = new Set();
  if (typeof basePath !== 'string' || basePath.length === 0) return paths;
  let entries = [];
  try {
    entries = readdirSync(basePath, { withFileTypes: true });
  } catch {
    return paths;
  }
  const confFiles = entries.filter((entry) => entry.isFile() && entry.name.toLowerCase().endsWith('.conf')).slice(0, 8);
  for (const entry of confFiles) {
    const filePath = join(basePath, entry.name);
    let text = '';
    try {
      const info = statSync(filePath);
      if (!info.isFile() || info.size > 131_072) continue;
      text = readFileSync(filePath, 'utf8');
    } catch {
      continue;
    }
    for (const match of text.matchAll(/^\s*addons_path\s*=\s*(.+)$/gm)) {
      for (const token of match[1].split(',')) {
        const trimmed = token.trim();
        if (trimmed.length === 0) continue;
        try {
          const canonical = realpathSync(resolve(basePath, trimmed));
          paths.add(canonical);
        } catch {
        }
      }
    }
  }
  return paths;
}

function populateRootSubfolders(roots) {
  const confCache = new Map();
  const confFor = (workspace) => {
    if (!workspace) return new Set();
    if (!confCache.has(workspace)) confCache.set(workspace, readWorkspaceConfAddonsPaths(workspace));
    return confCache.get(workspace);
  };
  for (const root of roots) {
    root.subfolders = [];
    root.hasConf = false;
    if (root.kind === 'module') continue;
    const baseExcludes = Array.isArray(root.exclude) ? root.exclude : [];
    let entries = [];
    try {
      entries = readdirSync(root.path, { withFileTypes: true });
    } catch {
      continue;
    }
    entries.sort((left, right) => left.name.localeCompare(right.name));
    const collections = [];
    const directModules = [];
    const confPaths = confFor(root.workspace);
    for (const entry of entries) {
      if (!entry.isDirectory()) continue;
      if (entry.name.startsWith('.') || entry.name.startsWith('_') || SKIP_DIRECTORIES.has(entry.name)) continue;
      const candidate = join(root.path, entry.name);
      let canonical;
      try {
        canonical = realpathSync(candidate);
      } catch {
        continue;
      }
      if (baseExcludes.some((excluded) => isPathInside(canonical, excluded) || isPathInside(candidate, excluded))) continue;
      const isModule = existsSync(join(canonical, '__manifest__.py'));
      if (isModule) {
        directModules.push({ name: entry.name, path: canonical, kind: 'module', inConf: confPaths.has(canonical) });
      } else if (countManifests(canonical, 3) > 0) {
        collections.push({ name: entry.name, path: canonical, kind: 'collection', inConf: confPaths.has(canonical) });
      }
    }
    if (collections.length > 0 && collections.length + directModules.length <= 60) {
      const combined = [...collections, ...directModules];
      root.subfolders = combined;
      root.hasConf = combined.some((folder) => folder.inConf);
    }
  }
}

function disabledNamesForRoot(state, root) {
  const valid = new Set((root.subfolders ?? []).map((folder) => folder.name));
  if (valid.size === 0) return new Set();
  const dynamic = state.disabledFolders?.get(root.path);
  if (dynamic !== undefined) {
    return new Set([...dynamic].filter((name) => valid.has(name)));
  }
  const configured = Array.isArray(state.options?.exclude) ? state.options.exclude : [];
  return new Set(configured.filter((name) => valid.has(name)));
}

function effectiveExcludes(state, root) {
  const out = [...(root.exclude ?? [])];
  const disabled = disabledNamesForRoot(state, root);
  if (disabled.size === 0) return out;
  for (const folder of root.subfolders ?? []) {
    if (!disabled.has(folder.name)) continue;
    const joined = join(root.path, folder.name);
    if (!out.includes(joined)) out.push(joined);
    if (folder.path && !out.includes(folder.path)) out.push(folder.path);
  }
  return out;
}

export function serializeRoot(state, root) {
  const disabled = disabledNamesForRoot(state, root);
  return {
    id: root.id,
    path: root.path,
    label: root.label,
    kind: root.kind,
    workspace: root.workspace ?? '',
    workspaceLabel: root.workspaceLabel ?? '',
    hasConf: root.hasConf === true,
    subfolders: (root.subfolders ?? []).map((folder) => ({
      name: folder.name,
      kind: folder.kind,
      inConf: folder.inConf === true,
      enabled: !disabled.has(folder.name),
    })),
  };
}

export function rootsFor(host, state) {
  const now = Date.now();
  if (state.rootsCache.roots !== null && now - state.rootsCache.at < ROOTS_TTL_MS) return state.rootsCache.roots;
  const roots = discoverRootsFor(host, state.options);
  state.rootsCache = { at: now, roots };
  return roots;
}

export function resolveRoot(roots, id) {
  if (id === null || id.length === 0) {
    return roots.length > 0 ? { root: roots[0] } : { error: 'no-roots' };
  }
  const path = decodeRootId(id);
  if (path === undefined) return { error: 'unknown-root' };
  const root = roots.find((entry) => entry.path === path);
  return root === undefined ? { error: 'unknown-root' } : { root };
}

async function mapLimit(items, limit, worker) {
  let cursor = 0;
  const runners = Math.max(1, Math.min(limit, items.length || 1));
  const run = async () => {
    while (true) {
      const position = cursor;
      cursor += 1;
      if (position >= items.length) return;
      await worker(items[position], position);
    }
  };
  await Promise.all(Array.from({ length: runners }, run));
}

export async function collectCandidateFiles(rootPath, options, excludes = []) {
  const files = [];
  const modules = new Map();
  let truncated = false;
  let skippedData = 0;
  const excluded = Array.isArray(excludes) ? excludes : [];
  const rootManifest = existsSync(join(rootPath, '__manifest__.py'));
  if (rootManifest) modules.set(basename(rootPath), rootPath);
  let level = [{
    abs: rootPath,
    rel: '',
    module: rootManifest ? basename(rootPath) : '',
    group: rootManifest ? basename(rootPath) : '',
    depth: 0,
  }];
  while (level.length > 0) {
    const next = [];
    await mapLimit(level, 12, async (item) => {
      if (files.length >= options.maxFiles) {
        truncated = true;
        return;
      }
      if (item.rel !== '' && excluded.some((exclude) => isPathInside(item.abs, exclude))) return;
      let entries;
      try {
        entries = await readdir(item.abs, { withFileTypes: true });
      } catch {
        return;
      }
      let dirModule = item.module;
      let dirGroup = item.group;
      const hasManifest = entries.some((entry) => entry.name === '__manifest__.py' && entry.isFile());
      if (hasManifest && item.rel !== '') {
        const module = basename(item.abs);
        const parent = item.rel.includes('/') ? item.rel.slice(0, item.rel.lastIndexOf('/')) : '';
        dirModule = module;
        dirGroup = parent === '' ? module : parent;
        modules.set(module, item.abs);
      }
      entries.sort((left, right) => left.name.localeCompare(right.name));
      for (const entry of entries) {
        if (files.length >= options.maxFiles) {
          truncated = true;
          break;
        }
        const childRel = item.rel === '' ? entry.name : `${item.rel}/${entry.name}`;
        if (entry.isDirectory()) {
          if (item.depth >= WALK_DEPTH) continue;
          if (SKIP_DIRECTORIES.has(entry.name)) continue;
          if (entry.name === 'static') {
            const xmlDir = join(item.abs, 'static', 'src', 'xml');
            if (existsSync(xmlDir)) next.push({ abs: xmlDir, rel: `${childRel}/src/xml`, module: dirModule, group: dirGroup, depth: item.depth + 3 });
            continue;
          }
          next.push({ abs: join(item.abs, entry.name), rel: childRel, module: dirModule, group: dirGroup, depth: item.depth + 1 });
        } else if (entry.isFile() && entry.name.toLowerCase().endsWith('.xml')) {
          if (isCandidateViewFile(childRel, options)) files.push({ abs: join(item.abs, entry.name), rel: childRel, module: dirModule, group: dirGroup });
          else if (isDataPath(childRel)) skippedData += 1;
        }
      }
    });
    level = next;
  }
  return { files, truncated, modules, skippedData };
}

async function collectCandidateFilesCached(state, rootPath, options, forceWalk, excludes = []) {
  const key = `${rootPath}\u0000${[...(excludes ?? [])].sort().join('|')}`;
  const cached = state.walkCache.get(key);
  if (!forceWalk && cached !== undefined && Date.now() - cached.at < WALK_CACHE_TTL_MS) {
    return { files: cached.files, truncated: cached.truncated, modules: cached.modules ?? new Map(), skippedData: cached.skippedData ?? 0 };
  }
  const collected = await collectCandidateFiles(rootPath, options, excludes ?? []);
  state.walkCache.set(key, { at: Date.now(), files: collected.files, truncated: collected.truncated, modules: collected.modules, skippedData: collected.skippedData ?? 0 });
  return collected;
}

function finalizeIndexTypes(state, rootPath, entries) {
  const typeLookup = buildTypeLookup(entries);
  const added = mergeTypeLookup(state.globalTypes, typeLookup);
  for (const entry of entries.values()) {
    for (const view of entry.views) resolveViewType(state.globalTypes, view);
  }
  if (added > 0) {
    for (const [path, cached] of state.indexCache) {
      if (path === rootPath || cached.data === undefined) continue;
      let changed = false;
      for (const entry of cached.data.entries.values()) {
        for (const view of entry.views) {
          if (view.mode !== 'extension' || view.type !== 'unknown') continue;
          resolveViewType(state.globalTypes, view);
          if (view.typeResolved === true) changed = true;
        }
      }
      if (changed) restateTypes(cached.data);
    }
  }
  return typeLookup;
}

function summarizeEntries(entries) {
  const files = [];
  const byType = Object.create(null);
  const byModule = new Map();
  let actions = 0;
  for (const entry of entries.values()) {
    if (entry.views.length === 0 && (entry.actions?.length ?? 0) === 0) continue;
    const types = Object.create(null);
    for (const view of entry.views) {
      types[view.type] = (types[view.type] ?? 0) + 1;
      byType[view.type] = (byType[view.type] ?? 0) + 1;
    }
    const actionCount = (entry.actions ?? []).filter((action) => action.kind !== 'windowView').length;
    actions += actionCount;
    files.push({
      path: entry.rel,
      module: entry.module,
      group: entry.group,
      views: entry.views.length,
      types,
      actions: actionCount,
      mtimeMs: entry.mtimeMs,
    });
    const key = entry.module === '' ? '—' : entry.module;
    byModule.set(key, (byModule.get(key) ?? 0) + entry.views.length);
  }
  files.sort((left, right) => left.group.localeCompare(right.group) || left.module.localeCompare(right.module) || left.path.localeCompare(right.path));
  return { files, byType, byModule, actions };
}

function statsFromSummary(summary, extra = {}) {
  return {
    files: summary.files.length,
    candidateFiles: extra.candidateFiles ?? 0,
    views: summary.files.reduce((total, file) => total + file.views, 0),
    actions: summary.actions ?? 0,
    modules: summary.byModule.size,
    byType: summary.byType,
    byModule: Object.fromEntries([...summary.byModule.entries()].sort((left, right) => left[0].localeCompare(right[0]))),
    parsed: extra.parsed ?? 0,
    reused: extra.reused ?? 0,
    skippedTooLarge: extra.skippedTooLarge ?? 0,
    skippedData: extra.skippedData ?? 0,
    failed: extra.failed ?? 0,
    truncated: extra.truncated ?? false,
    builtAt: new Date().toISOString(),
  };
}

export function rebuildLocators(state) {
  state.moduleDirCache.clear();
  state.moduleDepsCache.clear();
  state.viewLocator.clear();
  state.viewShortLocator.clear();
  state.modelLocator.clear();
  state.childrenByParent.clear();
  for (const [rootPath, cached] of state.indexCache) {
    const data = cached.data;
    if (data === undefined || data.entries === undefined) continue;
    if (data.modules !== undefined) {
      for (const [name, dir] of data.modules) {
        if (typeof name === 'string' && name.length > 0 && !state.moduleDirCache.has(name)) state.moduleDirCache.set(name, dir);
      }
    }
    for (const entry of data.entries.values()) {
      if (typeof entry.module === 'string' && entry.module.length > 0 && !state.moduleDirCache.has(entry.module)) {
        const segments = String(entry.rel ?? '').split('/');
        const index = segments.lastIndexOf(entry.module);
        if (index >= 0) state.moduleDirCache.set(entry.module, join(rootPath, ...segments.slice(0, index + 1)));
      }
      for (const view of entry.views) {
        if (typeof view.xmlId !== 'string' || view.xmlId.length === 0) continue;
        const location = { rootPath, module: entry.module, file: entry.rel, view };
        if (!state.viewLocator.has(view.xmlId)) state.viewLocator.set(view.xmlId, location);
        if (view.id.length > 0 && !state.viewShortLocator.has(view.id)) state.viewShortLocator.set(view.id, location);
        const modelKey = typeof view.model === 'string' ? view.model : '';
        let bucket = state.modelLocator.get(modelKey);
        if (bucket === undefined) {
          bucket = new Map();
          state.modelLocator.set(modelKey, bucket);
        }
        if (!bucket.has(view.xmlId)) bucket.set(view.xmlId, location);
        if (typeof view.inheritId === 'string' && view.inheritId.length > 0) {
          const parentXmlId = view.inheritId.includes('.') ? view.inheritId : `${entry.module}.${view.inheritId}`;
          let children = state.childrenByParent.get(parentXmlId);
          if (children === undefined) {
            children = [];
            state.childrenByParent.set(parentXmlId, children);
          }
          children.push(location);
        }
      }
    }
  }
}

async function indexOneFile(state, item, previous) {
  let info;
  try {
    info = await stat(item.abs);
  } catch {
    return { status: 'failed' };
  }
  if (!info.isFile()) return { status: 'skipped' };
  if (info.size > state.options.maxFileBytes) return { status: 'too-large' };
  const cached = previous?.get(item.rel);
  if (cached !== undefined && cached.mtimeMs === info.mtimeMs && cached.size === info.size && cached.ctimeMs === info.ctimeMs) {
    return { status: 'reused', entry: cached };
  }
  let text;
  try {
    text = await readFile(item.abs, 'utf8');
  } catch {
    return { status: 'failed' };
  }
  let indexed;
  try {
    indexed = indexViewFile(text, { moduleName: item.module, filePath: item.rel });
  } catch {
    return { status: 'failed' };
  }
  const views = Array.isArray(indexed.views) ? indexed.views.filter((view) => typeof view.id === 'string' && view.id.length > 0) : [];
  const actions = Array.isArray(indexed.actions)
    ? indexed.actions.filter((action) => typeof action.id === 'string' && action.id.length > 0)
    : [];
  const serverActions = Array.isArray(indexed.serverActions)
    ? indexed.serverActions.filter((action) => typeof action.id === 'string' && action.id.length > 0)
    : [];
  return {
    status: 'parsed',
    entry: {
      rel: item.rel,
      module: item.module,
      group: item.group,
      mtimeMs: info.mtimeMs,
      ctimeMs: info.ctimeMs,
      size: info.size,
      views,
      actions,
      serverActions,
      otherRecordCount: indexed.otherRecordCount ?? 0,
    },
  };
}

function diskCachePath(state, root, excludes) {
  const key = createHash('sha1')
    .update([DISK_CACHE_VERSION, root.path, state.options.maxFiles, [...excludes].sort().join('|')].join('\u0000'))
    .digest('hex');
  return join(state.options.cacheDir, `${key}.json`);
}

async function loadDiskCache(state, root, excludes) {
  if (!state.options.diskCache) return undefined;
  const file = diskCachePath(state, root, excludes);
  try {
    const parsed = JSON.parse(await readFile(file, 'utf8'));
    if (parsed.version !== DISK_CACHE_VERSION || parsed.root !== root.path || !Array.isArray(parsed.entries)) return undefined;
    return new Map(parsed.entries);
  } catch {
    return undefined;
  }
}

async function saveDiskCache(state, root, excludes, data) {
  if (!state.options.diskCache) return;
  const file = diskCachePath(state, root, excludes);
  try {
    await mkdir(dirname(file), { recursive: true });
    const text = JSON.stringify({
      version: DISK_CACHE_VERSION,
      root: root.path,
      builtAt: new Date().toISOString(),
      entries: [...data.entries.entries()],
    });
    const temp = `${file}.${process.pid}.tmp`;
    await writeFile(temp, text);
    await rename(temp, file);
  } catch {
  }
}

async function rebuildIndex(state, root, previous, forceWalk = false, excludes) {
  const options = state.options;
  const collected = await collectCandidateFilesCached(state, root.path, options, forceWalk, excludes ?? effectiveExcludes(state, root));
  const slots = new Array(collected.files.length);
  let parsed = 0;
  let reused = 0;
  let failed = 0;
  let skippedTooLarge = 0;
  let cursor = 0;
  const workers = Math.max(1, Math.min(options.indexConcurrency, collected.files.length || 1));
  const worker = async () => {
    while (true) {
      const position = cursor;
      cursor += 1;
      if (position >= collected.files.length) return;
      const outcome = await indexOneFile(state, collected.files[position], previous);
      slots[position] = outcome;
      if (outcome.status === 'parsed') parsed += 1;
      else if (outcome.status === 'reused') reused += 1;
      else if (outcome.status === 'too-large') skippedTooLarge += 1;
      else if (outcome.status === 'failed') failed += 1;
    }
  };
  await Promise.all(Array.from({ length: workers }, worker));

  const entries = new Map();
  for (const slot of slots) {
    if (slot !== undefined && slot.entry !== undefined) entries.set(slot.entry.rel, slot.entry);
  }
  const typeLookup = finalizeIndexTypes(state, root.path, entries);
  const summary = summarizeEntries(entries);
  const stats = statsFromSummary(summary, {
    candidateFiles: collected.files.length,
    parsed,
    reused,
    skippedTooLarge,
    skippedData: collected.skippedData ?? 0,
    failed,
    truncated: collected.truncated,
  });
  return { files: summary.files, entries, stats, typeLookup, modules: collected.modules };
}

export function ensureIndex(state, root, refresh) {
  const cached = state.indexCache.get(root.path);
  if (!refresh && cached?.data !== undefined && Date.now() - cached.at < state.options.cacheTtlMs) return Promise.resolve(cached.data);
  if (cached?.promise !== undefined) return cached.promise;
  const promise = (async () => {
    const excludes = effectiveExcludes(state, root);
    let previous = cached?.data?.entries;
    if (previous === undefined && refresh !== true) previous = await loadDiskCache(state, root, excludes);
    const data = await rebuildIndex(state, root, previous, refresh === true, excludes);
    state.indexCache.set(root.path, { at: Date.now(), data });
    rebuildLocators(state);
    if (data.stats.parsed > 0 || refresh === true) await saveDiskCache(state, root, excludes, data);
    return data;
  })();
  promise.catch(() => {
    state.indexCache.delete(root.path);
  });
  state.indexCache.set(root.path, { at: cached?.at ?? 0, promise });
  return promise;
}

export function resolveFileUnderRoot(root, rel) {
  if (typeof rel !== 'string' || rel.length === 0 || rel.length > MAX_RELATIVE_PATH) return undefined;
  const normalized = rel.replaceAll('\\', '/');
  if (normalized.startsWith('/') || normalized.includes('\0')) return undefined;
  const segments = normalized.split('/');
  if (segments.some((segment) => segment.length === 0 || segment === '.' || segment === '..')) return undefined;
  if (!normalized.toLowerCase().endsWith('.xml')) return undefined;
  const abs = resolve(root.path, normalized);
  const prefix = root.path.endsWith(sep) ? root.path : root.path + sep;
  if (!abs.startsWith(prefix)) return undefined;
  return { rel: normalized, abs };
}

/**
 * Locate the block that starts at a 1-based line of a Python file: a method or
 * class (with its decorators above) or a multi-line field declaration. The end
 * is the last line before the next non-blank line indented no deeper than the
 * start; closing brackets at the start indent stay inside the block.
 * @param {Array<string>} lines - file lines without EOLs.
 * @param {number} line - 1-based line the index reported (def/class/field line).
 * @returns {{ start: number, end: number } | null} 1-based inclusive range.
 */
export function pythonSectionRange(lines, line) {
  if (!Number.isInteger(line) || line < 1 || line > lines.length) return null;
  const indentOf = (text) => text.length - text.trimStart().length;
  const blank = (text) => text.trim().length === 0;
  let start = line;
  if (blank(lines[start - 1])) return null;
  const base = indentOf(lines[start - 1]);
  while (start > 1) {
    const prev = lines[start - 2];
    if (!blank(prev) && indentOf(prev) === base && /^\s*@/.test(prev)) start -= 1;
    else break;
  }
  let end = line;
  for (let index = line; index < lines.length; index += 1) {
    const text = lines[index];
    if (blank(text)) continue;
    const indent = indentOf(text);
    if (indent > base || (indent === base && /^\s*[)\]}]/.test(text))) end = index + 1;
    else break;
  }
  return { start, end };
}

export function resolvePythonFileUnderRoot(root, rel) {
  if (typeof rel !== 'string' || rel.length === 0 || rel.length > MAX_RELATIVE_PATH) return undefined;
  const normalized = rel.replaceAll('\\', '/');
  if (normalized.startsWith('/') || normalized.includes('\0')) return undefined;
  const segments = normalized.split('/');
  if (segments.some((segment) => segment.length === 0 || segment === '.' || segment === '..')) return undefined;
  if (!normalized.toLowerCase().endsWith('.py')) return undefined;
  const abs = resolve(root.path, normalized);
  const prefix = root.path.endsWith(sep) ? root.path : root.path + sep;
  if (!abs.startsWith(prefix)) return undefined;
  return { rel: normalized, abs };
}

function viewSummary(view) {
  const {
    id, xmlId, kind, name, model, type, rawType, inheritId, mode, priority, line, fieldCount, typeResolved,
  } = view;
  return { id, xmlId, kind, name, model, type, rawType, inheritId, mode, priority, line, fieldCount: fieldCount ?? 0, typeResolved: typeResolved === true };
}

function scoreView(query, view, entry) {
  let score = 0;
  const xmlId = String(view.xmlId ?? '').toLowerCase();
  const name = String(view.name ?? '').toLowerCase();
  const model = String(view.model ?? '').toLowerCase();
  const inheritId = String(view.inheritId ?? '').toLowerCase();
  const module = String(entry.module ?? '').toLowerCase();
  const file = String(entry.rel ?? '').toLowerCase();
  if (xmlId === query) score += 1_000;
  else if (xmlId.endsWith(`.${query}`)) score += 850;
  else if (xmlId.includes(query)) score += 700;
  if (model === query) score += 800;
  else if (model.includes(query)) score += 500;
  if (name === query) score += 600;
  else if (name.includes(query)) score += 350;
  if (view.type === query) score += 450;
  const fieldText = String(view.fieldText ?? '').toLowerCase();
  if (fieldText.length > 0) {
    if (fieldText.split(' ').includes(query)) score += 550;
    else if (fieldText.includes(query)) score += 300;
  }
  if (inheritId.includes(query)) score += 250;
  if (module === query) score += 200;
  else if (file.includes(query)) score += 120;
  return score + 40;
}

function searchIndex(index, rawQuery, typeFilter, limit, lookup) {
  const query = rawQuery.trim().toLowerCase();
  const tokens = query.split(/\s+/).filter((token) => token.length > 0);
  const items = [];
  let total = 0;
  for (const [rel, entry] of index.entries) {
    const fileLower = rel.toLowerCase();
    for (const view of entry.views) {
      if (lookup !== undefined) resolveViewType(lookup, view);
      if (typeFilter !== '' && view.type !== typeFilter) continue;
      const haystacks = [
        String(view.xmlId ?? '').toLowerCase(),
        String(view.name ?? '').toLowerCase(),
        String(view.model ?? '').toLowerCase(),
        String(view.type ?? '').toLowerCase(),
        String(view.inheritId ?? '').toLowerCase(),
        String(view.id ?? '').toLowerCase(),
        String(view.fieldText ?? '').toLowerCase(),
        String(entry.module ?? '').toLowerCase(),
        fileLower,
      ];
      if (!tokens.every((token) => haystacks.some((haystack) => haystack.includes(token)))) continue;
      total += 1;
      items.push({
        file: rel,
        module: entry.module,
        group: entry.group,
        ...viewSummary(view),
        score: scoreView(query, view, entry),
      });
    }
  }
  items.sort((left, right) => right.score - left.score || String(left.xmlId).localeCompare(String(right.xmlId)));
  return { items: items.slice(0, limit), total, truncated: total > limit };
}

function findView(index, xmlId) {
  const wanted = xmlId.trim();
  if (wanted.length === 0) return null;
  const qualified = wanted.includes('.');
  const shortId = qualified ? wanted.slice(wanted.lastIndexOf('.') + 1) : wanted;
  let fallback = null;
  for (const [rel, entry] of index.entries) {
    for (const view of entry.views) {
      if (view.xmlId === wanted) return { file: rel, module: entry.module, group: entry.group, view };
      if (!qualified && view.id === wanted) return { file: rel, module: entry.module, group: entry.group, view };
      if (!qualified && fallback === null && (view.xmlId === shortId || view.id === shortId)) {
        fallback = { file: rel, module: entry.module, group: entry.group, view };
      }
    }
  }
  return fallback;
}

function inheritRefMatches(ref, view) {
  const value = String(ref ?? '').trim().toLowerCase();
  if (value.length === 0) return false;
  const xmlId = String(view.xmlId ?? '').toLowerCase();
  const id = String(view.id ?? '').toLowerCase();
  if (value === xmlId) return true;
  if (value.includes('.')) return false;
  return value === id;
}

function resolveParentAcross(indexes, ref, module) {
  const wanted = String(ref ?? '').trim();
  if (wanted.length === 0) return null;
  if (wanted.includes('.')) {
    for (const entry of indexes) {
      const found = findView(entry.index, wanted);
      if (found !== null) return found;
    }
    return null;
  }
  for (const entry of indexes) {
    for (const [rel, fileEntry] of entry.index.entries) {
      if (fileEntry.module !== module) continue;
      for (const view of fileEntry.views) {
        if (view.id === wanted) return { file: rel, module: fileEntry.module, group: fileEntry.group, view };
      }
    }
  }
  for (const entry of indexes) {
    const found = findView(entry.index, wanted);
    if (found !== null) return found;
  }
  return null;
}

async function crossRootIndexes(state, roots, root, scoped) {
  const primary = await ensureIndex(state, root, false);
  if (!scoped) {
    for (const candidate of roots) {
      if (candidate.path === root.path) continue;
      if (state.indexCache.get(candidate.path)?.data !== undefined) continue;
      try {
        await ensureIndex(state, candidate, false);
      } catch {
      }
    }
  }
  const indexes = [];
  for (const candidate of roots) {
    if (scoped && candidate.path !== root.path) continue;
    const data = state.indexCache.get(candidate.path)?.data;
    if (data !== undefined) indexes.push({ rootPath: candidate.path, index: data });
  }
  if (!indexes.some((entry) => entry.index === primary)) indexes.unshift({ rootPath: root.path, index: primary });
  return indexes;
}

function relatedIndex(indexes, xmlId, lookup) {
  let match = null;
  let matchRootPath = null;
  for (const entry of indexes) {
    const found = findView(entry.index, xmlId);
    if (found !== null) {
      match = found;
      matchRootPath = entry.rootPath;
      break;
    }
  }
  if (match === null) return { target: null, targetRootId: null, parent: null, children: [], childrenTotal: 0, actions: [], actionsTotal: 0 };
  if (lookup !== undefined) resolveViewType(lookup, match.view);
  const target = { file: match.file, module: match.module, group: match.group, ...viewSummary(match.view) };
  const parentMatch = match.view.inheritId.length > 0 ? resolveParentAcross(indexes, match.view.inheritId, match.module) : null;
  if (parentMatch !== null && lookup !== undefined) resolveViewType(lookup, parentMatch.view);
  const childMap = new Map();
  for (const { rootPath, index } of indexes) {
    for (const [rel, entry] of index.entries) {
      for (const view of entry.views) {
        if (view.inheritId.length === 0) continue;
        if (lookup !== undefined) resolveViewType(lookup, view);
        if (!inheritRefMatches(view.inheritId, match.view)) continue;
        const path = { file: rel, module: entry.module, group: entry.group, rootId: encodeRootId(rootPath) };
        const existing = childMap.get(view.xmlId);
        if (existing === undefined) childMap.set(view.xmlId, { ...path, ...viewSummary(view), paths: [path] });
        else existing.paths.push(path);
      }
    }
  }
  const children = [...childMap.values()].sort((left, right) => String(left.xmlId).localeCompare(String(right.xmlId)));
  for (const child of children) if (child.paths.length === 1) delete child.paths;
  const referencing = relatedActions(indexes, match.view);
  let skippedDataFiles = 0;
  for (const { index } of indexes) skippedDataFiles += index.stats.skippedData ?? 0;
  return {
    target,
    targetRootId: encodeRootId(matchRootPath),
    parent: parentMatch === null ? null : { file: parentMatch.file, module: parentMatch.module, group: parentMatch.group, ...viewSummary(parentMatch.view) },
    children: children.slice(0, MAX_RELATED_RESULTS),
    childrenTotal: children.length,
    duplicateChildren: children.reduce((total, child) => total + (child.paths === undefined ? 0 : child.paths.length - 1), 0),
    skippedDataFiles,
    actions: referencing.actions,
    actionsTotal: referencing.actionsTotal,
  };
}

function buildViewRefLookup(index) {
  const lookup = new Map();
  for (const [rel, entry] of index.entries) {
    for (const view of entry.views) {
      const location = { rootPath: null, module: entry.module, file: rel, view };
      if (typeof view.xmlId === 'string' && view.xmlId.length > 0) lookup.set(view.xmlId, location);
      if (typeof view.id === 'string' && view.id.length > 0 && !lookup.has(view.id)) lookup.set(view.id, location);
    }
  }
  return lookup;
}

function resolveActionViewRef(lookup, state, ref, currentRootId) {
  const value = String(ref ?? '').trim();
  if (value.length === 0) return null;
  const local = lookup.get(value) ?? lookup.get(shortIdOf(value));
  const location = local !== undefined
    ? local
    : state.viewLocator.get(value) ?? (value.includes('.') ? undefined : state.viewShortLocator.get(shortIdOf(value)));
  if (location === undefined) return null;
  const view = location.view;
  return {
    found: true,
    xmlId: view.xmlId,
    id: view.id,
    name: view.name,
    type: view.type,
    archMode: view.mode,
    file: location.file,
    module: location.module,
    rootId: location.rootPath === null ? currentRootId : encodeRootId(location.rootPath),
  };
}

function collectIndexActions(index) {
  const rawWindows = [];
  const links = [];
  for (const [rel, entry] of index.entries) {
    for (const action of entry.actions ?? []) {
      const row = { ...action, file: rel, module: entry.module, group: entry.group };
      if (row.kind === 'windowView') links.push(row);
      else rawWindows.push(row);
    }
  }

  const mergedByXmlId = new Map();
  for (const row of rawWindows) {
    const key = typeof row.xmlId === 'string' && row.xmlId.length > 0 ? row.xmlId : `${row.file}\u0000${row.id}`;
    const merged = mergedByXmlId.get(key);
    if (merged === undefined) {
      mergedByXmlId.set(key, {
        ...row,
        definitions: [{ module: row.module, file: row.file, line: row.line }],
      });
      continue;
    }
    merged.definitions.push({ module: row.module, file: row.file, line: row.line });
    if ((typeof merged.id !== 'string' || merged.id.length === 0) && typeof row.id === 'string') merged.id = row.id;
    if ((typeof merged.resModel !== 'string' || merged.resModel.length === 0) && typeof row.resModel === 'string' && row.resModel.length > 0) {
      merged.module = row.module;
      merged.file = row.file;
      merged.line = row.line;
    }
    for (const field of ['name', 'resModel', 'viewMode', 'viewId', 'target', 'usage', 'domain', 'context', 'bindingModel']) {
      const current = merged[field];
      const incoming = row[field];
      if ((typeof current !== 'string' || current.length === 0) && typeof incoming === 'string' && incoming.length > 0) {
        merged[field] = incoming;
      }
    }
  }
  const windows = [...mergedByXmlId.values()];

  const byRef = new Map();
  for (const action of windows) {
    byRef.set(action.xmlId, action);
    if (typeof action.id === 'string' && action.id.length > 0) byRef.set(action.id, action);
    const short = shortIdOf(action.xmlId);
    if (!byRef.has(short)) byRef.set(short, action);
  }

  const linksByAction = new Map();
  for (const link of links) {
    const ref = String(link.actWindowId ?? '').trim();
    if (ref.length === 0) continue;
    const action = byRef.get(ref) ?? byRef.get(shortIdOf(ref));
    if (action === undefined) continue;
    if (!linksByAction.has(action)) linksByAction.set(action, []);
    linksByAction.get(action).push(link);
  }

  for (const action of windows) {
    const views = [];
    const explicit = (linksByAction.get(action) ?? [])
      .slice()
      .sort((left, right) => (Number.parseInt(left.sequence, 10) || 0) - (Number.parseInt(right.sequence, 10) || 0));
    for (const link of explicit) {
      if (typeof link.viewId !== 'string' || link.viewId.length === 0) continue;
      const mode = typeof link.viewMode === 'string' && link.viewMode.length > 0 ? link.viewMode : '';
      views.push({ mode, viewRef: link.viewId, sequence: Number.parseInt(link.sequence, 10) || 0, source: 'link' });
    }
    const modes = String(action.viewMode ?? '')
      .split(',')
      .map((mode) => mode.trim())
      .filter((mode) => mode.length > 0);
    if (typeof action.viewId === 'string' && action.viewId.length > 0 && modes.length > 0 && !views.some((item) => item.mode === modes[0])) {
      views.unshift({ mode: modes[0], viewRef: action.viewId, sequence: -1, source: 'view_id' });
    } else if (typeof action.viewId === 'string' && action.viewId.length > 0 && modes.length === 0) {
      views.unshift({ mode: '', viewRef: action.viewId, sequence: -1, source: 'view_id' });
    }
    for (const mode of modes) {
      if (!views.some((item) => item.mode === mode)) {
        views.push({ mode, viewRef: '', sequence: 0, source: 'default' });
      }
    }
    action.views = views.slice(0, MAX_ACTION_VIEWS);
  }

  windows.sort((left, right) => String(left.module).localeCompare(String(right.module)) || String(left.xmlId).localeCompare(String(right.xmlId)));
  return { actions: windows, links, total: windows.length };
}

function actionSummary(action, state, lookup, currentRootId) {
  return {
    id: action.id,
    xmlId: action.xmlId,
    kind: action.kind,
    name: action.name,
    resModel: action.resModel,
    viewMode: action.viewMode,
    target: action.target,
    usage: action.usage,
    module: action.module,
    file: action.file,
    line: action.line,
    definitions: Array.isArray(action.definitions) ? action.definitions.slice(0, 12) : [],
    definitionCount: Array.isArray(action.definitions) ? action.definitions.length : 1,
    views: (action.views ?? []).map((entry) => {
      const resolved = entry.viewRef.length > 0 ? resolveActionViewRef(lookup, state, entry.viewRef, currentRootId) : null;
      return {
        mode: entry.mode,
        viewRef: entry.viewRef,
        sequence: entry.sequence,
        source: entry.source,
        found: resolved !== null,
        ...(resolved ?? {}),
      };
    }),
  };
}

function scoreAction(query, action) {
  const xmlId = String(action.xmlId ?? '').toLowerCase();
  const name = String(action.name ?? '').toLowerCase();
  const model = String(action.resModel ?? '').toLowerCase();
  const file = String(action.file ?? '').toLowerCase();
  let score = 0;
  if (xmlId === query) score += 1_000;
  else if (xmlId.endsWith(`.${query}`)) score += 850;
  else if (xmlId.includes(query)) score += 700;
  if (model === query) score += 800;
  else if (model.includes(query)) score += 500;
  if (name === query) score += 600;
  else if (name.includes(query)) score += 350;
  if (file.includes(query)) score += 120;
  return score;
}

function searchActions(rows, rawQuery, modelFilter, kindFilter) {
  const query = rawQuery.trim().toLowerCase();
  const tokens = query.split(/\s+/).filter((token) => token.length > 0);
  const items = [];
  let total = 0;
  for (const row of rows) {
    if (kindFilter.length > 0 && row.kind !== kindFilter) continue;
    if (modelFilter.length > 0 && row.resModel !== modelFilter) continue;
    const haystacks = [
      String(row.xmlId ?? '').toLowerCase(),
      String(row.name ?? '').toLowerCase(),
      String(row.resModel ?? '').toLowerCase(),
      String(row.viewMode ?? '').toLowerCase(),
      String(row.module ?? '').toLowerCase(),
      String(row.file ?? '').toLowerCase(),
      row.views.map((view) => `${view.viewRef} ${view.xmlId ?? ''} ${view.mode}`).join(' ').toLowerCase(),
    ];
    if (!tokens.every((token) => haystacks.some((haystack) => haystack.includes(token)))) continue;
    total += 1;
    items.push({ ...row, score: scoreAction(query, row) });
  }
  items.sort((left, right) => right.score - left.score || String(left.module).localeCompare(String(right.module)) || String(left.xmlId).localeCompare(String(right.xmlId)));
  return { items, total, truncated: total > MAX_ACTIONS_RESULTS };
}

function relatedActions(indexes, view) {
  const rows = [];
  const seen = new Set();
  for (const { index } of indexes) {
    const { actions } = collectIndexActions(index);
    for (const action of actions) {
      const matchingModes = [];
      for (const entry of action.views ?? []) {
        if (entry.viewRef.length === 0) continue;
        if (inheritRefMatches(entry.viewRef, view)) matchingModes.push(entry.mode);
      }
      if (matchingModes.length === 0) continue;
      const mode = matchingModes[0] ?? '';
      const key = `${action.xmlId}\u0000${mode}`;
      if (seen.has(key)) continue;
      seen.add(key);
      rows.push({
        id: action.id,
        xmlId: action.xmlId,
        name: action.name,
        resModel: action.resModel,
        viewMode: action.viewMode,
        mode,
        target: action.target,
        module: action.module,
        file: action.file,
        line: action.line,
      });
    }
  }
  rows.sort((left, right) => String(left.xmlId).localeCompare(String(right.xmlId)));
  return { actions: rows.slice(0, MAX_RELATED_ACTIONS), actionsTotal: rows.length };
}

function locatorNodeLabel(node) {
  if (node === null || node === undefined) return '';
  const attrs = node.attrs ?? {};
  const parts = [];
  if (typeof attrs.name === 'string' && attrs.name.length > 0) parts.push(`@name=${attrs.name}`);
  else if (typeof attrs.id === 'string' && attrs.id.length > 0) parts.push(`@id=${attrs.id}`);
  if (typeof attrs.string === 'string' && attrs.string.length > 0) parts.push(`string=${attrs.string}`);
  return parts.length > 0 ? `${node.tag}[${parts.join(' ')}]` : node.tag;
}

function describeLocatorMatches(tree, matches) {
  const paths = new Map();
  const walk = (node, prefix) => {
    if (node === null || node === undefined) return;
    const label = locatorNodeLabel(node);
    const path = prefix.length > 0 ? `${prefix} > ${label}` : label;
    paths.set(node, path);
    const children = Array.isArray(node.children) ? node.children : [];
    for (const child of children) walk(child, path);
  };
  walk(tree, '');
  return matches.slice(0, MAX_XPATH_MATCHES).map((match) => ({
    tag: match.node.tag,
    name: typeof match.node.attrs?.name === 'string' ? match.node.attrs.name : '',
    label: locatorNodeLabel(match.node),
    path: paths.get(match.node) ?? locatorNodeLabel(match.node),
    depth: (paths.get(match.node) ?? '').split(' > ').length - 1,
    parentTag: match.parent?.tag ?? '',
    siblingIndex: match.index,
  }));
}

async function composeLocatedChain(state, roots, start) {
  const locations = [];
  const seen = new Set();
  let current = start;
  let missingBase = null;
  while (current !== undefined && locations.length < MAX_COMPOSE_DEPTH) {
    const key = `${current.rootPath}\u0000${current.view.xmlId}`;
    if (seen.has(key)) {
      missingBase = current.view.inheritId || null;
      break;
    }
    seen.add(key);
    locations.unshift(current);
    if (typeof current.view.inheritId !== 'string' || current.view.inheritId.length === 0) break;
    const parent = await locateView(null, state, roots, current.view.inheritId);
    if (parent === undefined) {
      missingBase = current.view.inheritId;
      break;
    }
    current = parent;
  }
  const fileCache = new Map();
  const chain = [];
  for (const location of locations) {
    const parsed = await loadLocatedView(location, fileCache, state);
    if (parsed !== null) chain.push({ xmlId: parsed.xmlId, preview: parsed.preview });
  }
  const composition = composePreviewTrees(chain);
  return {
    tree: composition.tree,
    chain: locations,
    missingBase,
    skippedTotal: composition.skipped.length,
    complete: missingBase === null && composition.skipped.length === 0,
  };
}

async function resolveXPathTree(state, roots, location, mode) {
  const own = mode === 'own';
  const isExtension = typeof location.view.inheritId === 'string' && location.view.inheritId.length > 0;
  if (own) {
    const fileCache = new Map();
    const parsed = await loadLocatedView(location, fileCache, state);
    return { tree: parsed === null ? null : parsed.preview, scope: 'own', baseXmlId: location.view.xmlId, missingBase: null, complete: true };
  }
  if (isExtension) {
    const parent = await locateView(null, state, roots, location.view.inheritId);
    if (parent === undefined) {
      return { tree: null, scope: 'base', baseXmlId: location.view.inheritId, missingBase: location.view.inheritId, complete: false };
    }
    const composition = await composeLocatedChain(state, roots, parent);
    return {
      tree: composition.tree,
      scope: 'base',
      baseXmlId: parent.view.xmlId,
      missingBase: composition.missingBase,
      complete: composition.complete,
    };
  }
  const composition = await composeLocatedChain(state, roots, location);
  return {
    tree: composition.tree,
    scope: 'base',
    baseXmlId: location.view.xmlId,
    missingBase: composition.missingBase,
    complete: composition.complete,
  };
}

async function evaluateXPathScope(state, roots, location, expr, mode) {
  const { tree, scope, baseXmlId, missingBase, complete } = await resolveXPathTree(state, roots, location, mode);
  const normalized = qualifyXmlIdRefs(expr, location.module);
  const supported = supportsLocator(normalized);
  const matches = supported && tree !== null ? evaluateLocator(tree, normalized) : [];
  return {
    scope,
    baseXmlId,
    missingBase,
    complete,
    supported,
    treeRootTag: tree === null ? '' : tree.tag === '#arch' ? (tree.children ?? []).map((child) => child.tag).join(',') : tree.tag,
    matchCount: matches.length,
    matches: tree === null ? [] : describeLocatorMatches(tree, matches),
  };
}

export async function computeXPathPayload(host, state, roots, root, params) {
  const xmlId = String(params.xmlId ?? '').trim().slice(0, 300);
  const expr = String(params.expr ?? '').trim();
  if (xmlId.length === 0) throw new RequestError(400, 'missing-xml-id', 'A view xml id is required.');
  if (expr.length === 0) throw new RequestError(400, 'missing-expr', 'An xpath expression is required.');
  if (expr.length > MAX_XPATH_EXPR) throw new RequestError(400, 'expr-too-long', 'The xpath expression is too long.');
  const payload = typeof params.payload === 'string' ? params.payload : '';
  if (payload.length > MAX_XPATH_PAYLOAD) throw new RequestError(413, 'payload-too-large', 'The locator payload is too large.');
  const index = await ensureIndex(state, root, false);
  const target = findView(index, xmlId);
  if (target === null) throw new RequestError(404, 'unknown-view', 'That view id is not defined in this addons root.');
  const location = { rootPath: root.path, module: target.module, file: target.file, view: target.view };
  const result = await evaluateXPathScope(state, roots, location, expr, params.mode === 'own' ? 'own' : 'base');
  let payloadInfo = null;
  if (payload.trim().length > 0) {
    const parsed = parseArch(payload, { moduleName: target.module });
    payloadInfo = {
      valid: parsed.root !== null,
      rootTag: parsed.root === null
        ? ''
        : parsed.root.virtual === true
          ? (parsed.root.children ?? []).map((child) => child.tag).join(',')
          : parsed.root.tag,
      fieldCount: parsed.fields.length,
      xpathCount: parsed.xpaths.length,
      error: parsed.error ?? null,
    };
  }
  return {
    target: { ...viewSummary(target.view), file: target.file, module: target.module, rootId: root.id },
    expr,
    mode: params.mode === 'own' ? 'own' : 'base',
    ...result,
    payload: payloadInfo,
  };
}

function previewByteWeight(node, budget = { count: 0 }) {
  if (node === null || node === undefined || budget.count >= 4_000) return 0;
  budget.count += 1;
  let weight = 96;
  const children = Array.isArray(node.children) ? node.children : [];
  for (const child of children) weight += previewByteWeight(child, budget);
  return weight;
}

export async function readFileDetail(state, root, file, fallback) {
  let info;
  try {
    info = await stat(file.abs);
  } catch {
    const error = new Error('This file is no longer available.');
    error.code = 'missing-file';
    throw error;
  }
  if (!info.isFile()) {
    const error = new Error('This path is not a file.');
    error.code = 'missing-file';
    throw error;
  }
  const cacheKey = `${root.path}\u0000${file.rel}`;
  const cached = state.fileCache.get(cacheKey);
  if (cached !== undefined && cached.mtimeMs === info.mtimeMs && cached.size === info.size) {
    state.fileCache.delete(cacheKey);
    state.fileCache.set(cacheKey, cached);
    return cached.payload;
  }
  if (info.size > state.options.maxFileBytes) {
    const error = new Error('This XML file is larger than the configured read limit.');
    error.code = 'file-too-large';
    throw error;
  }
  const text = await readFile(file.abs, 'utf8');
  const parsed = parseViewFile(text, { moduleName: fallback?.module ?? '', filePath: file.rel });
  const parsedViews = parsed.views.filter((view) => typeof view.id === 'string' && view.id.length > 0);
  if (state.globalTypes !== undefined) {
    for (const view of parsedViews) resolveViewType(state.globalTypes, view);
  }
  const details = [];
  let budget = 0;
  for (const view of parsedViews.slice(0, MAX_DETAIL_VIEWS)) {
    const cost = (view.arch?.length ?? 0) + (view.source?.length ?? 0) + (view.sourceRaw?.length ?? 0) + previewByteWeight(view.preview) + 2048;
    if (budget + cost > DETAIL_BUDGET_BYTES) {
      details.push({ ...viewSummary(view), detailOmitted: true });
      continue;
    }
    budget += cost;
    details.push(view);
  }
  const payload = {
    file: file.rel,
    module: fallback?.module ?? '',
    group: fallback?.group ?? '',
    mtimeMs: info.mtimeMs,
    size: info.size,
    viewCount: parsedViews.length,
    otherRecordCount: parsed.otherRecordCount ?? 0,
    warnings: Array.isArray(parsed.warnings) ? parsed.warnings.slice(0, 20) : [],
    reports: Array.isArray(parsed.reports) ? parsed.reports.slice(0, 30) : [],
    paperformats: Array.isArray(parsed.paperformats) ? parsed.paperformats.slice(0, 30) : [],
    actions: Array.isArray(parsed.actions) ? parsed.actions.slice(0, 100) : [],
    truncated: parsedViews.length > MAX_DETAIL_VIEWS,
    views: details,
  };
  state.fileCache.set(cacheKey, { mtimeMs: info.mtimeMs, size: info.size, payload });
  while (state.fileCache.size > FILE_CACHE_LIMIT) {
    const oldest = state.fileCache.keys().next().value;
    if (oldest === undefined) break;
    state.fileCache.delete(oldest);
  }
  return payload;
}

export class EngineError extends Error {
  constructor(code, status, message, body) {
    super(message);
    this.name = 'EngineError';
    this.code = code;
    this.status = status;
    if (body !== undefined) this.body = body;
  }
}

export class RequestError extends Error {
  constructor(status, code, message) {
    super(message);
    this.name = 'RequestError';
    this.status = status;
    this.code = code;
  }
}

export function formatArchSlot(original, archText) {
  const first = original.search(/\S/);
  if (first === -1) return undefined;
  const tail = /\S\s*$/.exec(original);
  const last = tail === null ? original.length - 1 : tail.index;
  const prefix = original.slice(0, first);
  const suffix = original.slice(last + 1);
  const baseIndent = prefix.slice(prefix.lastIndexOf('\n') + 1);
  const trimmed = String(archText).replace(/^\s*\n/, '').replace(/\s+$/, '');
  const lines = trimmed.split('\n').map((line) => line.replace(/\s+$/, ''));
  const body = lines
    .map((line, index) => (index === 0 || line.length === 0 ? line : baseIndent + line))
    .join('\n');
  return prefix + body + suffix;
}

export async function updateIndexAfterSave(state, root, file) {
  state.fileCache.delete(`${root.path}\u0000${file.rel}`);
  state.parseCache.delete(`${root.path}\u0000${file.rel}`);
  state.composeCache.clear();
  state.secCache.clear();
  state.xmlIdCache.clear();
  state.reportCache.clear();
  state.composeInflight.clear();
  state.reportInflight.clear();
  const data = state.indexCache.get(root.path)?.data;
  if (data === undefined) return;
  let info;
  try {
    info = await stat(file.abs);
  } catch {
    state.indexCache.delete(root.path);
    return;
  }
  let text;
  try {
    text = await readFile(file.abs, 'utf8');
  } catch {
    state.indexCache.delete(root.path);
    return;
  }
  const previous = data.entries.get(file.rel);
  let indexed;
  try {
    indexed = indexViewFile(text, { moduleName: previous?.module ?? '', filePath: file.rel });
  } catch {
    state.indexCache.delete(root.path);
    return;
  }
  const views = Array.isArray(indexed.views) ? indexed.views.filter((view) => typeof view.id === 'string' && view.id.length > 0) : [];
  const actions = Array.isArray(indexed.actions)
    ? indexed.actions.filter((action) => typeof action.id === 'string' && action.id.length > 0)
    : [];
  const serverActions = Array.isArray(indexed.serverActions)
    ? indexed.serverActions.filter((action) => typeof action.id === 'string' && action.id.length > 0)
    : [];
  data.entries.set(file.rel, {
    rel: file.rel,
    module: previous?.module ?? '',
    group: previous?.group ?? '',
    mtimeMs: info.mtimeMs,
    size: info.size,
    views,
    actions,
    serverActions,
    otherRecordCount: indexed.otherRecordCount ?? 0,
  });
  data.typeLookup = finalizeIndexTypes(state, root.path, data.entries);
  const summary = summarizeEntries(data.entries);
  data.files = summary.files;
  data.stats = statsFromSummary(summary, {
    candidateFiles: data.stats.candidateFiles,
    parsed: data.stats.parsed,
    reused: data.stats.reused,
    skippedTooLarge: data.stats.skippedTooLarge,
    failed: data.stats.failed,
    truncated: data.stats.truncated,
  });
  state.indexCache.set(root.path, { at: Date.now(), data });
  rebuildLocators(state);
}

export function withSaveLock(state, key, run) {
  const previous = state.saveLocks.get(key) ?? Promise.resolve();
  const next = previous.then(run, run);
  const settled = next.catch(() => {});
  state.saveLocks.set(key, settled);
  settled.then(() => {
    if (state.saveLocks.get(key) === settled) state.saveLocks.delete(key);
  });
  return next;
}

function builderFieldType(fieldType) {
  const type = String(fieldType ?? '').toLowerCase();
  return BUILDER_FIELD_TYPES.has(type) ? type : undefined;
}

export function builderModelsFromPython(data, options = {}) {
  const needed = options.needed instanceof Set ? options.needed : new Set();
  const map = new Map();
  for (const model of data?.models ?? []) {
    const fieldMap = data.modelFields?.get(model.name);
    const fields = [];
    if (fieldMap !== undefined) {
      for (const field of fieldMap.values()) {
        const type = builderFieldType(field.fieldType);
        if (type === undefined) continue;
        fields.push({
          name: field.name,
          type,
          string: field.string ?? '',
          module: field.module ?? '',
          modules: Array.isArray(field.modules) && field.modules.length > 0 ? [...field.modules] : (field.module ? [field.module] : []),
          definitions: field.definitions ?? 1,
        });
      }
    }
    let owner = model.modules?.[0] ?? '';
    if (needed.has(model.name)) {
      const resolved = resolveModel(data, model.name);
      if (Array.isArray(resolved?.modules) && resolved.modules.length > 0) owner = resolved.modules[0];
    }
    map.set(model.name, { module: owner, mixins: Array.isArray(model.mixins) ? [...model.mixins] : [], fields });
  }
  return map;
}

export function builderSpecModels(spec) {
  const names = new Set();
  for (const model of spec.models ?? []) {
    if (typeof model?.name === 'string') names.add(model.name);
    for (const field of model?.fields ?? []) {
      const comodel = typeof field === 'string' ? field.split(':')[2] : field?.comodel;
      if (typeof comodel === 'string' && comodel.includes('.')) names.add(comodel);
    }
  }
  for (const entry of [...(spec.views ?? []), ...(spec.access ?? [])]) {
    if (typeof entry?.model === 'string') names.add(entry.model);
  }
  return names;
}

export function clearPythonCachesAfterSave(state) {
  state.pyCache.clear();
  state.pyFileCache.clear();
  state.flowCache.clear();
  state.secCache.clear();
  state.xmlIdCache.clear();
}

export function clearRootCachesAfterBuild(state, root) {
  state.indexCache.delete(root.path);
  const prefix = `${root.path}\u0000`;
  for (const key of [...state.walkCache.keys()]) {
    if (key.startsWith(prefix)) state.walkCache.delete(key);
  }
  state.fileCache.clear();
  state.parseCache.clear();
  state.composeCache.clear();
  state.reportCache.clear();
  state.composeInflight.clear();
  state.reportInflight.clear();
  state.pyCache.clear();
  state.flowCache.clear();
  state.manifestCache.clear();
  state.secCache.clear();
  state.xmlIdCache.clear();
  state.globalTypes = { byXmlId: new Map(), byShortId: new Map() };
  for (const cached of state.indexCache.values()) {
    if (cached?.data?.typeLookup !== undefined) mergeTypeLookup(state.globalTypes, cached.data.typeLookup);
  }
  rebuildLocators(state);
}

export function applyErrorStatus(code) {
  if (code === 'core-root' || code === 'outside-roots') return 403;
  if (code === 'file-exists' || code === 'stale-file') return 409;
  if (code === 'bad-path' || code === 'plan-not-ok' || code === 'bad-plan') return 400;
  return 500;
}

export function resolveRelativeDir(root, rel) {
  if (typeof rel !== 'string' || rel.length === 0 || rel.length > MAX_RELATIVE_PATH) return undefined;
  const normalized = rel.replaceAll('\\', '/').replace(/\/+$/, '');
  if (normalized.length === 0 || normalized.startsWith('/') || normalized.includes('\0')) return undefined;
  const segments = normalized.split('/');
  if (segments.some((segment) => segment.length === 0 || segment === '.' || segment === '..')) return undefined;
  const abs = resolve(root.path, ...segments);
  const prefix = root.path.endsWith(sep) ? root.path : root.path + sep;
  return abs.startsWith(prefix) ? abs : undefined;
}

export async function detectWorkspaceVersion(root) {
  const bases = [root.workspace, root.path].filter((value) => typeof value === 'string' && value.length > 0);
  for (const base of bases) {
    for (const rel of ['odoo/odoo/release.py', 'odoo/release.py']) {
      try {
        const version = detectOdooVersion(await readFile(join(base, rel), 'utf8'));
        if (version !== undefined) return version;
      } catch (error) {
        if (error.code !== 'ENOENT' && error.code !== 'ENOTDIR') throw error;
      }
    }
  }
  return undefined;
}

function shortIdOf(xmlId) {
  return xmlId.includes('.') ? xmlId.slice(xmlId.lastIndexOf('.') + 1) : xmlId;
}

async function locateView(host, state, roots, xmlId) {
  const qualified = typeof xmlId === 'string' && xmlId.includes('.');
  const lookup = () => {
    const exact = state.viewLocator.get(xmlId);
    if (exact !== undefined) return exact;
    if (qualified) return undefined;
    return state.viewShortLocator.get(shortIdOf(xmlId));
  };
  const direct = lookup();
  if (direct !== undefined) return direct;
  for (const candidate of roots) {
    if (state.indexCache.get(candidate.path)?.data !== undefined) continue;
    try {
      await ensureIndex(state, candidate, false);
    } catch {
      continue;
    }
    const found = lookup();
    if (found !== undefined) return found;
  }
  return undefined;
}

async function loadLocatedView(location, fileCache, state = null) {
  const key = `${location.rootPath}\u0000${location.file}`;
  const abs = join(location.rootPath, ...location.file.split('/'));
  let parsed;
  const requestHit = fileCache !== null && fileCache !== undefined ? fileCache.get(key) : undefined;
  if (requestHit !== undefined) {
    parsed = requestHit;
  }
  if (parsed === undefined && state !== null && state !== undefined) {
    const cached = state.parseCache.get(key);
    if (cached !== undefined) {
      try {
        const info = await stat(abs);
        if (info.mtimeMs === cached.mtimeMs && info.size === cached.size) {
          parsed = cached.parsed;
        } else {
          state.parseCache.delete(key);
        }
      } catch {
        state.parseCache.delete(key);
      }
    }
  }
  if (parsed === undefined) {
    let info = null;
    let text;
    try {
      info = await stat(abs);
      text = await readFile(abs, 'utf8');
    } catch {
      text = undefined;
    }
    parsed = text === undefined ? null : parseViewFile(text, { moduleName: location.module, filePath: location.file });
    if (state !== null && state !== undefined) {
      state.parseCache.set(key, {
        mtimeMs: info === null ? 0 : info.mtimeMs,
        size: info === null ? 0 : info.size,
        parsed,
      });
      while (state.parseCache.size > PARSE_CACHE_LIMIT) {
        const oldest = state.parseCache.keys().next().value;
        if (oldest === undefined) break;
        state.parseCache.delete(oldest);
      }
    }
    if (fileCache !== null && fileCache !== undefined) fileCache.set(key, parsed);
  }
  if (parsed === null) return null;
  return parsed.views.find((view) => view.xmlId === location.view.xmlId || view.id === location.view.id) ?? null;
}

function locatorBracketEnd(text, start) {
  let quote = '';
  let depth = 0;
  for (let index = start; index < text.length; index += 1) {
    const character = text[index];
    if (quote !== '') {
      if (character === quote) quote = '';
      continue;
    }
    if (character === '"' || character === "'") {
      quote = character;
      continue;
    }
    if (character === '[') {
      depth += 1;
      continue;
    }
    if (character === ']') {
      depth -= 1;
      if (depth === 0) return index;
    }
  }
  return -1;
}

const EXPLICIT_AXES = {
  ancestor: 'ancestor',
  'ancestor-or-self': 'ancestor-or-self',
  child: 'child',
  descendant: 'descendant-strict',
  'descendant-or-self': 'descendant-or-self',
  following: 'following',
  'following-sibling': 'following-sibling',
  parent: 'parent',
  preceding: 'preceding',
  'preceding-sibling': 'preceding-sibling',
  self: 'self',
};

export function parseLocator(expression) {
  const text = String(expression).trim();
  if (!text.startsWith('/') && !text.startsWith('.')) return null;
  let body = text;
  let relative = false;
  if (body === '.' || body.startsWith('./')) {
    relative = true;
    body = body === '.' ? '' : body.slice(1);
    if (body === '') return [{ axis: 'self', tag: '', predicates: [] }];
  } else if (body.startsWith('.')) {
    return null;
  }
  const steps = [];
  let index = 0;
  while (index < body.length) {
    let axis;
    if (body.startsWith('//', index)) {
      axis = 'descendant';
      index += 2;
    } else if (body[index] === '/') {
      axis = 'child';
      index += 1;
    } else {
      return null;
    }
    if (body.startsWith('..', index)) {
      steps.push({ axis: 'parent', tag: '', predicates: [] });
      index += 2;
      continue;
    }
    const explicit = /^([A-Za-z-]+)::/.exec(body.slice(index));
    if (explicit !== null && Object.prototype.hasOwnProperty.call(EXPLICIT_AXES, explicit[1])) {
      axis = EXPLICIT_AXES[explicit[1]];
      index += explicit[0].length;
    }
    const name = /^[A-Za-z_][\w:.-]*|\*/.exec(body.slice(index));
    if (name === null) return null;
    const tag = name[0] === '*' ? '*' : name[0];
    index += name[0].length;
    const predicates = [];
    while (index < body.length && body[index] === '[') {
      const end = locatorBracketEnd(body, index);
      if (end === -1) return null;
      predicates.push(body.slice(index + 1, end));
      index = end + 1;
    }
    steps.push({ axis, tag, predicates });
    if (index < body.length && body[index] !== '/') return null;
  }
  if (steps.length === 0) return null;
  if (relative) steps[0].relative = true;
  return steps;
}

function parseChildStep(text) {
  const match = /^([A-Za-z_][\w:.-]*|\*)\s*((?:\[[\s\S]*\])*)$/.exec(text);
  if (match === null) return null;
  const predicates = [];
  let rest = match[2].trim();
  while (rest.length > 0) {
    if (rest[0] !== '[') return null;
    const end = locatorBracketEnd(rest, 0);
    if (end === -1) return null;
    predicates.push(rest.slice(1, end));
    rest = rest.slice(end + 1).trim();
  }
  return { tag: match[1], predicates };
}

function collectDescendantEntries(node, parent, index, out) {
  out.push({ node, parent, index });
  const children = Array.isArray(node.children) ? node.children : [];
  for (let position = 0; position < children.length; position += 1) {
    collectDescendantEntries(children[position], node, position, out);
  }
}

function splitTopLevelLogical(text) {
  const parts = [];
  let depth = 0;
  let quote = '';
  let current = '';
  let index = 0;
  const flush = () => {
    const value = current.trim();
    if (value !== '') parts.push({ op: 'value', value });
    current = '';
  };
  while (index < text.length) {
    const character = text[index];
    if (quote !== '') {
      if (character === quote) quote = '';
      current += character;
      index += 1;
      continue;
    }
    if (character === '"' || character === "'") {
      quote = character;
      current += character;
      index += 1;
      continue;
    }
    if (character === '(') {
      depth += 1;
      current += character;
      index += 1;
      continue;
    }
    if (character === ')') {
      depth -= 1;
      current += character;
      index += 1;
      continue;
    }
    if (depth === 0) {
      const operator = /^(and|or)\b/i.exec(text.slice(index));
      if (operator !== null) {
        flush();
        parts.push({ op: operator[1].toLowerCase() });
        index += operator[0].length;
        continue;
      }
    }
    current += character;
    index += 1;
  }
  flush();
  return parts;
}

function applyPositionalPredicate(entries, wanted, last) {
  const groups = new Map();
  for (const entry of entries) {
    if (!groups.has(entry.parent)) groups.set(entry.parent, []);
    groups.get(entry.parent).push(entry);
  }
  const order = new Map();
  entries.forEach((entry, index) => {
    if (!order.has(entry.node)) order.set(entry.node, index);
  });
  const selected = [];
  for (const group of groups.values()) {
    if (last) selected.push(group[group.length - 1]);
    else if (wanted >= 1 && wanted <= group.length) selected.push(group[wanted - 1]);
  }
  selected.sort((left, right) => order.get(left.node) - order.get(right.node));
  return selected;
}

function applyAtomicPredicate(entries, predicate) {
  const text = predicate.trim();
  if (text.length === 0) return entries;
  const negated = /^not\(\s*([\s\S]*?)\s*\)$/i.exec(text);
  if (negated !== null) {
    const excluded = new Set(applyLocatorPredicate(entries, negated[1]).map((entry) => entry.node));
    return entries.filter((entry) => !excluded.has(entry.node));
  }
  const hasAttribute = /^@([\w:.-]+)$/.exec(text);
  if (hasAttribute !== null) return entries.filter((entry) => entry.node.attrs?.[hasAttribute[1]] !== undefined);
  const hasClass = /^hasclass\(\s*(.*?)\s*\)$/i.exec(text);
  if (hasClass !== null) {
    const classes = [...hasClass[1].matchAll(/(['"])(.*?)\1/g)].map((match) => match[2]);
    if (classes.length === 0) return [];
    return entries.filter((entry) => {
      const nodeClasses = String(entry.node.attrs?.class ?? '').split(/\s+/);
      return classes.every((name) => nodeClasses.includes(name));
    });
  }
  const containsText = /^contains\(\s*text\(\)\s*,\s*(['"])(.*?)\1\s*\)$/i.exec(text);
  if (containsText !== null) {
    return entries.filter((entry) => String(entry.node.text ?? '').includes(containsText[2]));
  }
  const contains = /^contains\(\s*@([\w:.-]+)\s*,\s*(['"])(.*?)\2\s*\)$/.exec(text);
  if (contains !== null) {
    return entries.filter((entry) => String(entry.node.attrs?.[contains[1]] ?? '').includes(contains[3]));
  }
  const localName = /^(?:local-name|name)\(\)\s*=\s*(['"])(.*?)\1$/.exec(text);
  if (localName !== null) {
    return entries.filter((entry) => entry.node.tag === localName[2]);
  }
  const attribute = /^@([\w:.-]+)\s*=\s*(['"])(.*?)\2$/.exec(text);
  if (attribute !== null) {
    return entries.filter((entry) => String(entry.node.attrs?.[attribute[1]] ?? '') === attribute[3]);
  }
  if (text === 'last()') return applyPositionalPredicate(entries, null, true);
  const position = /^(\d+)$/.exec(text);
  if (position !== null) return applyPositionalPredicate(entries, Number.parseInt(position[1], 10), false);
  const childStep = parseChildStep(text);
  if (childStep !== null) {
    return entries.filter((entry) => {
      const children = Array.isArray(entry.node.children) ? entry.node.children : [];
      let candidates = children
        .map((child, position) => ({ node: child, parent: entry.node, index: position }))
        .filter((candidate) => childStep.tag === '*' || candidate.node.tag === childStep.tag);
      for (const childPredicate of childStep.predicates) candidates = applyLocatorPredicate(candidates, childPredicate);
      return candidates.length > 0;
    });
  }
  return [];
}

function applyAtomicPredicateAll(entries, predicates) {
  let result = entries;
  for (const predicate of predicates) result = applyAtomicPredicate(result, predicate);
  return result;
}

function applyLocatorPredicate(entries, predicate) {
  const parts = splitTopLevelLogical(String(predicate));
  if (parts.length === 0) return entries;
  if (parts.length === 1 && parts[0].op === 'value') {
    return applyAtomicPredicate(entries, parts[0].value);
  }
  const clauses = [];
  let currentClause = [];
  for (const part of parts) {
    if (part.op === 'or') {
      if (currentClause.length > 0) {
        clauses.push(currentClause);
        currentClause = [];
      }
    } else if (part.op === 'and') {
    } else {
      currentClause.push(part.value);
    }
  }
  if (currentClause.length > 0) clauses.push(currentClause);
  if (clauses.length > 1) {
    const seen = new Set();
    const union = [];
    for (const clause of clauses) {
      for (const entry of applyAtomicPredicateAll(entries, clause)) {
        if (seen.has(entry.node)) continue;
        seen.add(entry.node);
        union.push(entry);
      }
    }
    return union;
  }
  return applyAtomicPredicateAll(entries, clauses[0] ?? []);
}

export function supportsLocator(expression) {
  const text = String(expression).trim();
  if (parseLocator(text) !== null) return true;
  const grouped = /^\(\s*([\s\S]+?)\s*\)\s*\[\s*(\d+|last\(\))\s*\]$/.exec(text);
  return grouped !== null && supportsLocator(grouped[1]);
}

function expandLocatorAxis(step, entry, allEntries, orderIndex, firstStep, push) {
  const axis = step.axis;
  if (axis === 'self') {
    push(entry);
    return;
  }
  if (axis === 'child') {
    if (firstStep && step.relative !== true) {
      push(entry);
      return;
    }
    const children = Array.isArray(entry.node.children) ? entry.node.children : [];
    for (let position = 0; position < children.length; position += 1) {
      push({ node: children[position], parent: entry.node, index: position });
    }
    return;
  }
  if (axis === 'descendant' || axis === 'descendant-or-self') {
    const subtree = [];
    collectDescendantEntries(entry.node, entry.parent, entry.index, subtree);
    for (const descendant of subtree) push(descendant);
    return;
  }
  if (axis === 'descendant-strict') {
    const subtree = [];
    collectDescendantEntries(entry.node, entry.parent, entry.index, subtree);
    for (let index = 1; index < subtree.length; index += 1) push(subtree[index]);
    return;
  }
  if (axis === 'parent') {
    if (entry.parent === null) return;
    const parentIndex = orderIndex.get(entry.parent);
    if (parentIndex !== undefined) push(allEntries[parentIndex]);
    return;
  }
  if (axis === 'ancestor' || axis === 'ancestor-or-self') {
    if (axis === 'ancestor-or-self') push(entry);
    let parentNode = entry.parent;
    while (parentNode !== null) {
      const parentIndex = orderIndex.get(parentNode);
      if (parentIndex === undefined) break;
      const parentEntry = allEntries[parentIndex];
      push(parentEntry);
      parentNode = parentEntry.parent;
    }
    return;
  }
  if (axis === 'following-sibling' || axis === 'preceding-sibling') {
    const siblings = entry.parent !== null ? (Array.isArray(entry.parent.children) ? entry.parent.children : []) : [];
    if (axis === 'following-sibling') {
      for (let position = entry.index + 1; position < siblings.length; position += 1) {
        push({ node: siblings[position], parent: entry.parent, index: position });
      }
    } else {
      for (let position = entry.index - 1; position >= 0; position -= 1) {
        push({ node: siblings[position], parent: entry.parent, index: position });
      }
    }
    return;
  }
  if (axis === 'following' || axis === 'preceding') {
    const documentIndex = orderIndex.get(entry.node);
    if (documentIndex === undefined) return;
    if (axis === 'following') {
      const descendants = new Set();
      const subtree = [];
      collectDescendantEntries(entry.node, entry.parent, entry.index, subtree);
      for (const descendant of subtree) descendants.add(descendant.node);
      for (let index = documentIndex + 1; index < allEntries.length; index += 1) {
        if (!descendants.has(allEntries[index].node)) push(allEntries[index]);
      }
    } else {
      const ancestors = new Set();
      let parentNode = entry.parent;
      while (parentNode !== null) {
        ancestors.add(parentNode);
        const parentIndex = orderIndex.get(parentNode);
        parentNode = parentIndex !== undefined ? allEntries[parentIndex].parent : null;
      }
      for (let index = documentIndex - 1; index >= 0; index -= 1) {
        if (!ancestors.has(allEntries[index].node)) push(allEntries[index]);
      }
    }
  }
}

export function evaluateLocator(root, expression) {
  const text = String(expression).trim();
  const grouped = /^\(\s*([\s\S]+?)\s*\)\s*\[\s*(\d+|last\(\))\s*\]$/.exec(text);
  if (grouped !== null) {
    const matches = evaluateLocator(root, grouped[1]);
    if (grouped[2] === 'last()') return matches.length === 0 ? [] : [matches[matches.length - 1]];
    const wanted = Number.parseInt(grouped[2], 10);
    return wanted >= 1 && wanted <= matches.length ? [matches[wanted - 1]] : [];
  }
  const steps = parseLocator(text);
  if (steps === null) return [];
  const allEntries = [];
  collectDescendantEntries(root, null, -1, allEntries);
  const orderIndex = new Map();
  allEntries.forEach((entry, index) => orderIndex.set(entry.node, index));
  let entries = [{ node: root, parent: null, index: -1 }];
  let firstStep = true;
  for (const step of steps) {
    const candidates = [];
    const seen = new Set();
    const pushUnique = (entry) => {
      if (seen.has(entry.node)) return;
      seen.add(entry.node);
      candidates.push(entry);
    };
    for (const entry of entries) {
      expandLocatorAxis(step, entry, allEntries, orderIndex, firstStep, pushUnique);
    }
    firstStep = false;
    if (step.tag !== '' && step.tag !== '*') {
      for (let index = candidates.length - 1; index >= 0; index -= 1) {
        if (candidates[index].node.tag !== step.tag) candidates.splice(index, 1);
      }
    }
    let filtered = candidates;
    for (const predicate of step.predicates) filtered = applyLocatorPredicate(filtered, predicate);
    entries = filtered;
    if (entries.length === 0) return [];
  }
  return entries;
}

function inheritanceContent(operation) {
  const children = Array.isArray(operation.children) ? operation.children : [];
  return children
    .filter((child) => child.tag !== 'attribute')
    .map((child) => JSON.parse(JSON.stringify(child)));
}

function substituteMovedNode(content, original) {
  const visit = (node) => {
    if (node === null || typeof node !== 'object') return;
    if (typeof node.text === 'string' && node.text.trim() === '$0') {
      node.text = '';
      if (!Array.isArray(node.children)) node.children = [];
      node.children.push(JSON.parse(JSON.stringify(original)));
      return;
    }
    for (const child of Array.isArray(node.children) ? node.children : []) visit(child);
  };
  for (const node of content) visit(node);
}

function markContributed(nodes) {
  for (const node of nodes) {
    node.highlight = true;
    if (!Array.isArray(node.children)) node.children = [];
  }
}

function locatorLiteral(value) {
  return value.includes("'") ? `"${value}"` : `'${value}'`;
}

function operationLocator(operation) {
  const attrs = operation.attrs ?? {};
  if (operation.tag === 'xpath') return typeof attrs.expr === 'string' ? attrs.expr : '';
  if (operation.tag === 'field' && attrs.name !== undefined) return `//field[@name=${locatorLiteral(String(attrs.name))}]`;
  let locator = `//${operation.tag}`;
  for (const [name, value] of Object.entries(attrs)) {
    if (name === 'position' || name === 'version') continue;
    locator += `[@${name}=${locatorLiteral(String(value))}]`;
  }
  return locator;
}

function inheritanceOperations(preview) {
  const operations = [];
  const visit = (node) => {
    if (node === null || node === undefined) return;
    if (node.virtual === true || node.tag === 'data') {
      for (const child of Array.isArray(node.children) ? node.children : []) visit(child);
      return;
    }
    operations.push(node);
  };
  visit(preview);
  return operations;
}

function matchInheritanceOperation(tree, operation) {
  const attrs = operation.attrs ?? {};
  if (operation.tag === 'xpath') {
    const expr = typeof attrs.expr === 'string' ? attrs.expr : '';
    if (expr.trim().length === 0) return { status: 'missing-locator' };
    const matches = evaluateLocator(tree, expr);
    return matches.length === 0 ? { status: 'no-match' } : { status: 'ok', match: matches[0] };
  }
  if (attrs.version !== undefined && String(tree.attrs?.version ?? '') !== String(attrs.version)) return { status: 'no-match' };
  const entries = [];
  collectDescendantEntries(tree, null, -1, entries);
  for (const entry of entries) {
    const node = entry.node;
    if (node.tag !== operation.tag) continue;
    if (operation.tag === 'field') {
      if (String(node.attrs?.name ?? '') !== String(attrs.name ?? '')) continue;
      return { status: 'ok', match: entry };
    }
    let same = true;
    for (const [name, value] of Object.entries(attrs)) {
      if (name === 'position' || name === 'version') continue;
      if (String(node.attrs?.[name] ?? '') !== String(value)) {
        same = false;
        break;
      }
    }
    if (same) return { status: 'ok', match: entry };
  }
  return { status: 'no-match' };
}

export function composePreviewTrees(chain, options = {}) {
  const result = { tree: null, applied: 0, skipped: [], truncated: false };
  if (chain.length === 0) return result;
  const base = chain[0].preview;
  if (base === null || base === undefined) return result;
  let tree = JSON.parse(JSON.stringify(base));
  let nodeCount = 0;
  const count = (node) => {
    nodeCount += 1;
    if (nodeCount > MAX_COMPOSED_NODES) result.truncated = true;
    for (const child of node.children ?? []) count(child);
  };
  count(tree);

  for (let level = 1; level < chain.length && !result.truncated; level += 1) {
    const preview = chain[level].preview;
    if (preview === null || preview === undefined) continue;
    const operations = inheritanceOperations(preview);
    const isClickedView = options.highlightAll === true || level === chain.length - 1;
    for (const operation of operations) {
      const position = String(operation.attrs?.position ?? 'inside').toLowerCase();
      const expression = operationLocator(operation);
      const lookup = matchInheritanceOperation(tree, operation);
      if (lookup.status !== 'ok') {
        const skipped = { xmlId: chain[level].xmlId, expr: expression, reason: lookup.status };
        if (lookup.status === 'no-match') skipped.note = 'target node is absent from the composed arch';
        result.skipped.push(skipped);
        continue;
      }
      const match = lookup.match;
      if (position === 'attributes') {
        for (const attribute of operation.children ?? []) {
          if (attribute.tag !== 'attribute') continue;
          const name = attribute.attrs?.name;
          if (name === undefined) continue;
          const value = typeof attribute.text === 'string' && attribute.text.length > 0
            ? attribute.text
            : attribute.attrs?.value ?? '';
          if (!match.node.attrs) match.node.attrs = {};
          match.node.attrs[name] = value;
          if (isClickedView) match.node.highlight = true;
        }
        result.applied += 1;
        continue;
      }
      if (position === 'move') {
        result.skipped.push({ xmlId: chain[level].xmlId, expr: expression, reason: 'unsupported-position' });
        continue;
      }
      const content = inheritanceContent(operation);
      if (position === 'replace') {
        substituteMovedNode(content, match.node);
        if (isClickedView) markContributed(content);
        if (match.parent === null) {
          if (content.length === 0) {
            result.skipped.push({ xmlId: chain[level].xmlId, expr: expression, reason: 'root-replace' });
            continue;
          }
          if (content.length === 1) tree = content[0];
          else tree = { tag: '#arch', attrs: {}, children: content, text: '', virtual: true };
        } else {
          match.parent.children.splice(match.index, 1, ...content);
        }
        for (const node of content) count(node);
        result.applied += 1;
        continue;
      }
      if (content.length === 0) {
        result.applied += 1;
        continue;
      }
      if (isClickedView) markContributed(content);
      if (position === 'before' || position === 'after') {
        if (match.parent === null) {
          result.skipped.push({ xmlId: chain[level].xmlId, expr: expression, reason: 'root-sibling' });
          continue;
        }
        match.parent.children.splice(match.index + (position === 'after' ? 1 : 0), 0, ...content);
      } else {
        if (!Array.isArray(match.node.children)) match.node.children = [];
        match.node.children.push(...content);
      }
      for (const node of content) count(node);
      result.applied += 1;
    }
  }
  result.tree = tree;
  return result;
}

function viewPriority(view) {
  const parsed = Number.parseInt(String(view.priority ?? ''), 10);
  return Number.isFinite(parsed) ? parsed : 16;
}

function moduleDeps(state, module) {
  const cached = state.moduleDepsCache.get(module);
  if (cached !== undefined) return cached;
  const dir = state.moduleDirCache?.get(module);
  let deps = [];
  if (typeof dir === 'string') {
    try {
      deps = manifestDepends(readFileSync(join(dir, '__manifest__.py'), 'utf8'));
    } catch {
      deps = [];
    }
  }
  state.moduleDepsCache.set(module, deps);
  return deps;
}

function moduleDependencyRanks(state, locations) {
  const ranks = new Map();
  const visiting = new Set();
  let resolved = 0;
  const depth = (name) => {
    const known = ranks.get(name);
    if (known !== undefined) return known;
    if (visiting.has(name) || resolved >= MAX_RANK_MODULES) return 0;
    visiting.add(name);
    resolved += 1;
    let rank = 0;
    for (const dep of moduleDeps(state, name)) rank = Math.max(rank, depth(dep) + 1);
    visiting.delete(name);
    ranks.set(name, rank);
    return rank;
  };
  for (const location of locations) {
    if (typeof location.module === 'string' && location.module.length > 0) depth(location.module);
  }
  return ranks;
}

function compareInheritors(left, right, ranks) {
  const priority = viewPriority(left.view) - viewPriority(right.view);
  if (priority !== 0) return priority;
  const rank = (ranks.get(left.module) ?? 0) - (ranks.get(right.module) ?? 0);
  if (rank !== 0) return rank;
  if (left.module !== right.module) return left.module.localeCompare(right.module);
  if (left.file !== right.file) return left.file.localeCompare(right.file);
  const line = (left.view.line ?? 0) - (right.view.line ?? 0);
  if (line !== 0) return line;
  return left.view.xmlId.localeCompare(right.view.xmlId);
}

function collectInheritanceTree(state, base) {
  const bucket = state.modelLocator.get(typeof base.view.model === 'string' ? base.view.model : '');
  const ordered = [base];
  let capped = false;
  if (bucket === undefined) return { locations: ordered, capped };
  const locations = [...bucket.values()];
  const ranks = moduleDependencyRanks(state, locations);
  const visited = new Set([`${base.rootPath}\u0000${base.view.xmlId}`]);
  const inheritorsOf = (parent) => {
    const candidates = [];
    for (const location of locations) {
      if (location.view.mode !== 'extension') continue;
      if (typeof location.view.inheritId !== 'string' || location.view.inheritId.length === 0) continue;
      if (!inheritRefMatches(location.view.inheritId, parent.view)) continue;
      candidates.push(location);
    }
    candidates.sort((left, right) => compareInheritors(left, right, ranks));
    return candidates;
  };
  const visit = (parent) => {
    for (const child of inheritorsOf(parent)) {
      const key = `${child.rootPath}\u0000${child.view.xmlId}`;
      if (visited.has(key)) continue;
      if (ordered.length >= MAX_COMPOSE_VIEWS) {
        capped = true;
        return;
      }
      visited.add(key);
      ordered.push(child);
      visit(child);
    }
  };
  visit(base);
  return { locations: ordered, capped };
}

const MAX_INHERITORS = 1_000;

function collectDescendants(state, xmlId) {
  const entries = [];
  const seen = new Set([xmlId]);
  const queue = [xmlId];
  let capped = false;
  while (queue.length > 0 && !capped) {
    const parent = queue.shift();
    const bucket = state.childrenByParent.get(parent);
    if (bucket === undefined) continue;
    const unique = new Map();
    for (const location of bucket) {
      if (!unique.has(location.view.xmlId)) unique.set(location.view.xmlId, location);
    }
    for (const location of unique.values()) {
      const key = location.view.xmlId;
      if (seen.has(key)) continue;
      if (entries.length >= MAX_INHERITORS) {
        capped = true;
        break;
      }
      seen.add(key);
      entries.push(location);
      queue.push(key);
    }
  }
  entries.sort((left, right) => String(left.view.xmlId).localeCompare(String(right.view.xmlId)));
  return { entries, capped };
}

async function composeView(host, state, roots, requestedRoot, xmlId, mode = 'chain') {
  const index = await ensureIndex(state, requestedRoot, false);
  const target = findView(index, xmlId);
  if (target === null) return null;
  const targetLocation = { rootPath: requestedRoot.path, module: target.module, file: target.file, view: target.view };
  let locations = [];
  let ancestorLocations = [];
  let missingBase = null;
  let composedCapped = false;
  if (mode === 'all') {
    for (const candidate of roots) {
      if (state.indexCache.get(candidate.path)?.data !== undefined) continue;
      try {
        await ensureIndex(state, candidate, false);
      } catch {
      }
    }
    const ancestors = [];
    const seen = new Set([`${targetLocation.rootPath}\u0000${targetLocation.view.xmlId}`]);
    let parentRef = targetLocation.view.inheritId;
    while (typeof parentRef === 'string' && parentRef.length > 0 && ancestors.length < MAX_COMPOSE_DEPTH) {
      const parent = await locateView(host, state, roots, parentRef);
      if (parent === undefined) {
        missingBase = parentRef;
        break;
      }
      const key = `${parent.rootPath}\u0000${parent.view.xmlId}`;
      if (seen.has(key)) {
        missingBase = parentRef;
        break;
      }
      seen.add(key);
      ancestors.unshift(parent);
      parentRef = parent.view.inheritId;
    }
    const tree = collectInheritanceTree(state, targetLocation);
    locations = ancestors.concat(tree.locations);
    ancestorLocations = ancestors;
    composedCapped = tree.capped;
  } else {
    const seen = new Set();
    let current = targetLocation;
    while (current !== undefined && locations.length < MAX_COMPOSE_DEPTH) {
      const key = `${current.rootPath}\u0000${current.view.xmlId}`;
      if (seen.has(key)) {
        missingBase = current.view.inheritId || null;
        break;
      }
      seen.add(key);
      locations.unshift(current);
      if (typeof current.view.inheritId !== 'string' || current.view.inheritId.length === 0) {
        missingBase = null;
        break;
      }
      const parent = await locateView(host, state, roots, current.view.inheritId);
      if (parent === undefined) {
        missingBase = current.view.inheritId;
        break;
      }
      current = parent;
    }
  }

  const fileCache = new Map();
  const chain = [];
  for (const location of locations) {
    const parsed = await loadLocatedView(location, fileCache, state);
    if (parsed === null) continue;
    chain.push({ xmlId: parsed.xmlId, preview: parsed.preview });
  }
  const composition = composePreviewTrees(chain, { highlightAll: mode === 'all' });
  const viewEntries = locations.map((location) => ({
      xmlId: location.view.xmlId,
      name: location.view.name,
      model: location.view.model,
      type: location.view.type,
      mode: location.view.mode,
      priority: location.view.priority,
      file: location.file,
      module: location.module,
      rootId: encodeRootId(location.rootPath),
    }));
  return {
    target: { ...viewSummary(target.view), file: target.file, module: target.module, rootId: requestedRoot.id },
    mode,
    chain: viewEntries,
    views: viewEntries,
    ancestors: ancestorLocations.map((location) => ({
      xmlId: location.view.xmlId,
      module: location.module,
      file: location.file,
      rootId: encodeRootId(location.rootPath),
    })),
    capped: composedCapped,
    inheritedCount: Math.max(0, locations.length - 1),
    composed: composition.tree,
    applied: composition.applied,
    skipped: composition.skipped.slice(0, 20),
    skippedTotal: composition.skipped.length,
    skippedByView: composition.skipped.reduce((counts, entry) => {
      counts[entry.xmlId] = (counts[entry.xmlId] ?? 0) + 1;
      return counts;
    }, {}),
    truncated: composition.truncated,
    indexHealth: {
      truncated: index.stats.truncated === true,
      failed: index.stats.failed ?? 0,
    },
    missingBase,
    complete: missingBase === null && composition.skipped.length === 0,
    highlightMode: mode === 'all' ? 'all' : 'clicked',
    highlightXmlId: mode === 'all' ? null : target.view.xmlId,
  };
}

function templateCallsOf(node, out = new Set()) {
  if (node === null || node === undefined) return out;
  const call = node.attrs?.['t-call'];
  if (typeof call === 'string' && call.length > 0 && !call.includes('{{') && !call.includes('${')) {
    out.add(call);
  }
  for (const child of Array.isArray(node.children) ? node.children : []) templateCallsOf(child, out);
  return out;
}

async function collectReportGraph(host, state, roots, requestedRoot, xmlId) {
  const index = await ensureIndex(state, requestedRoot, false);
  const target = findView(index, xmlId);
  if (target === null) return null;
  const start = { rootPath: requestedRoot.path, module: target.module, file: target.file, view: target.view };
  const fileCache = new Map();
  const templates = {};
  const missing = [];
  const seen = new Set([start.view.xmlId]);
  const queue = [{ location: start, depth: 0 }];
  const truncated = { templates: false, depth: false };
  let rootXmlId = start.view.xmlId;

  while (queue.length > 0) {
    const { location, depth } = queue.shift();
    const parsed = await loadLocatedView(location, fileCache, state);
    const key = parsed !== null && parsed.xmlId.length > 0 ? parsed.xmlId : location.view.xmlId;
    if (parsed === null) {
      missing.push(key);
      continue;
    }
    if (key === start.view.xmlId) rootXmlId = key;
    templates[key] = {
      preview: parsed.preview,
      file: location.file,
      module: location.module,
      model: parsed.model,
      id: parsed.id,
      kind: parsed.kind,
      depth,
    };
    if (parsed.preview === null) continue;
    for (const call of templateCallsOf(parsed.preview)) {
      if (seen.has(call)) continue;
      seen.add(call);
      if (Object.keys(templates).length + queue.length >= MAX_REPORT_TEMPLATES) {
        truncated.templates = true;
        continue;
      }
      if (depth + 1 > MAX_REPORT_DEPTH) {
        truncated.depth = true;
        continue;
      }
      const parent = await locateView(host, state, roots, call);
      if (parent === undefined) {
        missing.push(call);
        continue;
      }
      queue.push({ location: parent, depth: depth + 1 });
    }
  }

  return {
    target: { ...viewSummary(target.view), file: target.file, module: target.module, rootId: requestedRoot.id },
    rootXmlId,
    templates,
    missing: missing.slice(0, 30),
    missingTotal: missing.length,
    templateCount: Object.keys(templates).length,
    truncated,
  };
}

function touchesField(name, field) {
  return name === field || name.startsWith(`${field}.`);
}

async function flowRowsForField(state, data, model, field, maxMethods) {
  const names = [...new Set(data.methods
    .filter((method) => method.model === model && method.kind === 'method')
    .map((method) => method.name))].sort();
  const analysed = names.slice(0, maxMethods);
  const rows = [];
  const fileLines = new Map();
  for (const name of analysed) {
    const selected = resolveMethodChain(data, model, name)[0];
    if (selected === undefined) continue;
    const key = `${selected.rootPath}\u0000${selected.file}`;
    let lines = fileLines.get(key);
    if (lines === undefined) {
      lines = (await readPythonFile(state, selected.rootPath, selected.file)).split(/\r?\n/);
      fileLines.set(key, lines);
    }
    const slice = lines.slice(selected.line - 1, Math.min(selected.endLine, selected.line - 1 + 400));
    if (!slice.some((line) => line.includes(field))) continue;
    let flow = null;
    const flowKey = `${data.stats?.builtAt ?? ''}\u0000${selected.rootPath}\u0000${selected.file}\u0000${selected.line}\u0000${selected.endLine}`;
    const cachedFlow = state.flowCache?.get(flowKey);
    if (cachedFlow !== undefined) {
      flow = cachedFlow;
    } else {
      try {
        flow = buildMethodFlow(slice, {
          line: selected.line,
          args: selected.args,
          decorators: selected.decorators,
          model: selected.model,
          name: selected.name,
          superCalls: selected.superCalls,
        });
      } catch {
        flow = null;
      }
      if (state.flowCache !== undefined) {
        if (state.flowCache.size >= 2_000) state.flowCache.clear();
        state.flowCache.set(flowKey, flow);
      }
    }
    if (flow === null) continue;
    const roles = new Set();
    for (const entry of flow.fields ?? []) if (touchesField(entry.name, field)) roles.add(entry.source === 'depends' ? 'depends' : 'read');
    for (const entry of flow.outputs?.writes ?? []) if (touchesField(entry.name, field)) roles.add('write');
    if (roles.size === 0) continue;
    rows.push({ name, roles: [...roles], module: selected.module, file: selected.file, line: selected.line });
  }
  return { rows, analysed: analysed.length, total: names.length, truncated: analysed.length < names.length };
}

async function externalWritersForField(state, data, model, field, maxModels = 20) {
  const candidates = [];
  for (const [name, fields] of data.modelFields ?? []) {
    if (name === model) continue;
    for (const value of fields.values()) {
      if (value.comodel === model) {
        candidates.push(name);
        break;
      }
    }
    if (candidates.length >= maxModels) break;
  }
  const perModel = candidates.map(() => []);
  await mapLimit(candidates, 8, async (candidate, index) => {
    try {
      const flows = await flowRowsForField(state, data, candidate, field, 200);
      perModel[index] = flows.rows
        .filter((row) => (row.roles ?? []).includes('write'))
        .map((row) => ({ model: candidate, kind: 'relation-flow', ...row }));
    } catch {
    }
  });
  const rows = perModel.flat();
  const seen = new Set(rows.map((r) => `${r.model}\u0000${r.name}\u0000${r.file}\u0000${r.line}`));
  const modelMeta = (data.models ?? []).find((m) => m.name === model);
  const expectedTable = (modelMeta?.table && modelMeta.table.length > 0 ? modelMeta.table : model.replaceAll('.', '_')).toLowerCase();
  let envMatches = 0;
  let sqlMatches = 0;
  for (const method of data.methods ?? []) {
    for (const ew of method.envWrites ?? []) {
      if (ew.model !== model) continue;
      if (!Array.isArray(ew.fields) || !ew.fields.includes(field)) continue;
      const mOwner = method.model || method.className || '(func)';
      const key = `${mOwner}\u0000${method.name}\u0000${method.file}\u0000${ew.line}`;
      if (seen.has(key)) continue;
      seen.add(key);
      envMatches += 1;
      rows.push({
        model: mOwner,
        name: method.name,
        method: method.name,
        kind: `env-${ew.op}`,
        roles: [`env-${ew.op}`],
        module: method.module,
        file: method.file,
        line: ew.line,
      });
    }
    for (const st of method.sqlTouches ?? []) {
      if (st.table !== expectedTable) continue;
      const matchesField = Array.isArray(st.fields) && st.fields.includes(field);
      if (!matchesField && st.op !== 'DELETE') continue;
      const mOwner = method.model || method.className || '(func)';
      const key = `${mOwner}\u0000${method.name}\u0000${method.file}\u0000${st.line}\u0000sql`;
      if (seen.has(key)) continue;
      seen.add(key);
      sqlMatches += 1;
      rows.push({
        model: mOwner,
        name: method.name,
        method: method.name,
        kind: `sql-${st.op.toLowerCase()}`,
        roles: [`sql-${st.op.toLowerCase()}`],
        module: method.module,
        file: method.file,
        line: st.line,
      });
    }
  }
  return {
    rows,
    candidates: candidates.length,
    scanned: candidates.length,
    envMatches,
    sqlMatches,
    truncated: candidates.length >= maxModels,
  };
}

async function ensureModelPythonIndex(state, scopeKey, models, collected) {
  const modelList = Array.isArray(models) ? models : [models];
  const key = `model\u0000${scopeKey}\u0000${modelList.join('+')}`;
  let cache = state.pyCache.get(key);
  if (cache === undefined) {
    cache = { at: 0, data: null, promise: null };
    state.pyCache.set(key, cache);
  }
  if (cache.data !== null) return cache.data;
  if (cache.promise !== null) return cache.promise;
  const promise = (async () => {
    const manifests = new Map();
    const entries = [];
    let truncated = false;
    let backendNote = '';
    let backendUsed = 'js';
    for (const { root, data: walked } of collected) {
      if (walked.truncated) truncated = true;
      for (const [name, info] of walked.modules) {
        if (!manifests.has(name)) manifests.set(name, { depends: info.depends ?? [], name, rel: info.rel });
      }
      const jobs = [];
      await mapLimit(walked.files, 32, async (item) => {
        let text;
        try {
          text = await readFile(item.abs, 'utf8');
        } catch {
          return;
        }
        if (!modelList.some((name) => text.includes(name))) return;
        jobs.push({ rootPath: root.path, abs: item.abs, rel: item.rel, module: item.module });
      });
      const parsedJobs = await parsePythonJobs(state, jobs);
      entries.push(...parsedJobs.entries);
      backendNote = parsedJobs.note;
      backendUsed = parsedJobs.backend;
    }
    const data = buildPythonIndex(entries, manifests);
    data.stats = { ...data.stats, truncated, model: modelList[0], models: modelList, scoped: true, backend: backendUsed, backendNote };
    cache.at = Date.now();
    cache.data = data;
    cache.promise = null;
    return data;
  })();
  cache.promise = promise;
  promise.catch(() => {
    cache.promise = null;
  });
  return promise;
}

async function loadModelFlowIndex(state, scope, walked, models) {
  const cachedMem = state.pyCache.get(scope.key)?.data;
  if (cachedMem !== undefined && cachedMem !== null) return { data: cachedMem, indexMode: 'full-cache' };
  const scopedKey = `${scope.key}\u0000model:${models.join('+')}`;
  const backend = await pythonBackend(state);
  const cachedScoped = await loadPythonBuild(state, scope.scoped, scopedKey, walked.excludes, walked.files, backend.kind);
  if (cachedScoped !== undefined) return { data: cachedScoped, indexMode: 'scoped-cache' };
  const cachedFull = await loadPythonBuild(state, scope.scoped, scope.key, walked.excludes, walked.files, backend.kind);
  if (cachedFull !== undefined) return { data: cachedFull, indexMode: 'full-cache' };
  const data = await ensureModelPythonIndex(state, scope.key, models, walked.collected);
  const metas = [];
  await mapLimit(walked.files, 32, async (file) => {
    try {
      const info = await stat(file.abs);
      metas.push({ rootPath: file.rootPath, file: file.rel, mtimeMs: info.mtimeMs, ctimeMs: info.ctimeMs, size: info.size });
    } catch {
    }
  });
  await savePythonBuild(state, scope.scoped, scopedKey, walked.excludes, data, metas, backend.kind);
  return { data, indexMode: 'scoped' };
}

const PY_SKIP_DIRECTORIES = new Set([
  ...SKIP_DIRECTORIES, 'tests', 'migrations', 'upgrade', 'i18n', 'static', 'security',
  'data', 'demo', 'doc', 'docs', 'lib', '__pycache__', 'node_modules', '.git', '.venv',
  'vendors', 'vendor',
]);

function manifestDepends(text) {
  const match = /['"]depends['"]\s*:\s*\[([\s\S]*?)\]/.exec(text) ?? /depends\s*=\s*\[([\s\S]*?)\]/.exec(text);
  if (match === null) return [];
  return [...match[1].matchAll(/['"]([\w.]+)['"]/g)].map((entry) => entry[1]);
}

async function collectPythonModules(rootPath, excludes = []) {
  const modules = new Map();
  const files = [];
  const excluded = Array.isArray(excludes) ? excludes : [];
  let truncated = false;
  let level = [{ abs: rootPath, rel: '', module: '', moduleRel: '', depth: 0 }];
  while (level.length > 0) {
    const next = [];
    await mapLimit(level, 12, async (item) => {
      if (item.rel !== '' && excluded.some((exclude) => isPathInside(item.abs, exclude))) return;
      let entries;
      try {
        entries = await readdir(item.abs, { withFileTypes: true });
      } catch {
        return;
      }
      entries.sort((left, right) => left.name.localeCompare(right.name));
      const hasManifest = entries.some((entry) => entry.name === '__manifest__.py' && entry.isFile());
      let module = item.module;
      let moduleRel = item.moduleRel;
      if (hasManifest) {
        const name = basename(item.abs);
        module = name;
        moduleRel = item.rel;
        if (!modules.has(name) && modules.size < MAX_PY_MODULES) {
          modules.set(name, { name, rel: item.rel, dir: item.abs, depends: [] });
        } else if (modules.size >= MAX_PY_MODULES) {
          truncated = true;
        }
      }
      for (const entry of entries) {
        const childRel = item.rel === '' ? entry.name : `${item.rel}/${entry.name}`;
        if (entry.isDirectory()) {
          if (item.depth >= 10) continue;
          if (PY_SKIP_DIRECTORIES.has(entry.name)) continue;
          next.push({ abs: join(item.abs, entry.name), rel: childRel, module, moduleRel, depth: item.depth + 1 });
          continue;
        }
        if (!entry.isFile() || !entry.name.endsWith('.py') || module === '') continue;
        if (entry.name === '__init__.py' || entry.name === '__manifest__.py') continue;
        const segments = childRel.split('/');
        const relevant = segments.some((segment) => PY_RELEVANT_DIRS.includes(segment));
        if (!relevant && childRel.includes('/')) continue;
        if (files.length >= MAX_PY_FILES) {
          truncated = true;
          continue;
        }
        files.push({ abs: join(item.abs, entry.name), rel: childRel, module });
      }
    });
    level = next;
  }
  await mapLimit([...modules.values()], 16, async (info) => {
    try {
      const text = await readFile(join(info.dir, '__manifest__.py'), 'utf8');
      info.depends = manifestDepends(text);
    } catch {
      info.depends = [];
    }
  });
  return { modules, files, truncated };
}

async function collectPythonForRoots(state, roots) {
  const excludes = new Map(roots.map((root) => [root.path, effectiveExcludes(state, root)]));
  const collected = [];
  let truncated = false;
  for (const root of roots) {
    let data;
    try {
      data = await collectPythonModules(root.path, excludes.get(root.path) ?? []);
    } catch {
      continue;
    }
    if (data.truncated) truncated = true;
    collected.push({ root, data });
  }
  const files = [];
  for (const entry of collected) {
    for (const file of entry.data.files) files.push({ rootPath: entry.root.path, ...file });
  }
  return { excludes, collected, files, truncated };
}

const PY_BUILD_CACHE_VERSION = 6;

const RESULT_CACHE_VERSION = 1;

async function fingerprintFiles(files) {
  const lines = new Array(files.length);
  await mapLimit(files.map((file, index) => ({ file, index })), 64, async ({ file, index }) => {
    try {
      const info = await stat(file.abs);
      lines[index] = `${file.rootPath}\u0000${file.rel}\u0000${info.size}\u0000${info.mtimeMs}\u0000${info.ctimeMs}`;
    } catch {
      lines[index] = `${file.rootPath}\u0000${file.rel}\u0000gone`;
    }
  });
  return createHash('sha1').update(lines.sort().join('\n')).digest('hex');
}

function resultCachePath(state, parts) {
  const key = createHash('sha1').update([RESULT_CACHE_VERSION, ...parts].join('\u0000')).digest('hex');
  return join(state.options.cacheDir, `rs-${key}.json`);
}

async function loadResultCache(state, parts, fingerprint) {
  if (!state.options.diskCache) return undefined;
  try {
    const parsed = JSON.parse(await readFile(resultCachePath(state, parts), 'utf8'));
    if (parsed.version !== RESULT_CACHE_VERSION || parsed.fingerprint !== fingerprint) return undefined;
    return parsed.result;
  } catch {
    return undefined;
  }
}

async function saveResultCache(state, parts, fingerprint, result) {
  if (!state.options.diskCache) return;
  const file = resultCachePath(state, parts);
  try {
    await mkdir(dirname(file), { recursive: true });
    const temp = `${file}.${process.pid}.tmp`;
    await writeFile(temp, JSON.stringify({ version: RESULT_CACHE_VERSION, fingerprint, result }));
    await rename(temp, file);
  } catch {
  }
}

function pythonCachePaths(state, roots, cacheKey, excludes, backend = 'js') {
  const key = createHash('sha1')
    .update([PY_BUILD_CACHE_VERSION, backend, cacheKey, ...roots.map((root) => `${root.path}:${[...(excludes.get(root.path) ?? [])].sort().join('|')}`)].join('\u0000'))
    .digest('hex');
  return {
    bin: join(state.options.cacheDir, `py-${key}.bin`),
    manifest: join(state.options.cacheDir, `py-${key}.files.json`),
  };
}

async function loadPythonBuild(state, roots, cacheKey, excludes, files, backend = 'js') {
  if (!state.options.diskCache) return undefined;
  const paths = pythonCachePaths(state, roots, cacheKey, excludes, backend);
  try {
    const manifest = JSON.parse(await readFile(paths.manifest, 'utf8'));
    if (manifest.version !== PY_BUILD_CACHE_VERSION || manifest.key !== cacheKey) return undefined;
    if ((manifest.backend ?? 'js') !== backend) return undefined;
    if (!Array.isArray(manifest.files) || manifest.files.length !== files.length) return undefined;
    const known = new Map(manifest.files.map((file) => [`${file.rootPath}\u0000${file.rel}`, file]));
    const checks = [];
    for (const file of files) {
      const meta = known.get(`${file.rootPath}\u0000${file.rel}`);
      if (meta === undefined) return undefined;
      checks.push(stat(file.abs)
        .then((info) => info.mtimeMs === meta.mtimeMs && info.size === meta.size && info.ctimeMs === meta.ctimeMs)
        .catch(() => false));
    }
    const results = await Promise.all(checks);
    if (results.some((ok) => !ok)) return undefined;
    return v8.deserialize(await readFile(paths.bin));
  } catch {
    return undefined;
  }
}

async function savePythonBuild(state, roots, cacheKey, excludes, data, files, backend = 'js') {
  if (!state.options.diskCache) return;
  const paths = pythonCachePaths(state, roots, cacheKey, excludes, backend);
  try {
    await mkdir(dirname(paths.bin), { recursive: true });
    const binTemp = `${paths.bin}.${process.pid}.tmp`;
    await writeFile(binTemp, v8.serialize(data));
    await rename(binTemp, paths.bin);
    const manifestTemp = `${paths.manifest}.${process.pid}.tmp`;
    await writeFile(manifestTemp, JSON.stringify({
      version: PY_BUILD_CACHE_VERSION,
      backend,
      key: cacheKey,
      files: files.map((file) => ({
        rootPath: file.rootPath,
        rel: file.file,
        mtimeMs: file.mtimeMs,
        ctimeMs: file.ctimeMs,
        size: file.size,
      })),
    }));
    await rename(manifestTemp, paths.manifest);
  } catch {
  }
}

function pythonScopeRoots(roots, root, scope) {
  if (scope === 'root') return [root];
  const workspace = root.workspace ?? '';
  return roots.filter((entry) => (entry.workspace ?? '') === workspace);
}

function workspaceRoots(roots, root) {
  const workspace = root.workspace ?? '';
  const scoped = roots.filter((entry) => (entry.workspace ?? '') === workspace);
  return scoped.length > 0 ? scoped : [root];
}

export function pythonScopeInfo(state, roots, root, mode) {
  const scoped = pythonScopeRoots(roots, root, mode);
  const key = `${mode}\u0000${root.workspace ?? root.path}\u0000${scoped.map((entry) => `${entry.path}:${[...disabledNamesForRoot(state, entry)].sort().join(',')}`).sort().join('|')}`;
  return {
    mode,
    scoped,
    key,
    workspace: root.workspaceLabel ?? '',
    labels: scoped.map((entry) => entry.label),
  };
}

async function pythonBackend(state) {
  if (state.options.pythonAst !== true) return { kind: 'js', reason: 'disabled' };
  if (state.pythonAstProbe === undefined) {
    state.pythonAstProbe = await probePythonAst(state.options);
  }
  const probe = state.pythonAstProbe;
  if (probe.ok !== true) return { kind: 'js', reason: probe.reason ?? 'unavailable' };
  return { kind: 'ast', python: probe.version ?? '', bin: probe.bin };
}

async function parsePythonJobs(state, jobs) {
  const backend = await pythonBackend(state);
  let failedFiles = 0;
  let note = '';
  if (backend.kind === 'ast') {
    const batch = jobs.map((job, index) => ({ id: index, abs: job.abs, rel: job.rel, module: job.module }));
    const result = await runPythonAst(state.options, batch);
    if (result.ok === true) {
      const entries = [];
      for (let index = 0; index < jobs.length; index += 1) {
        const parsed = result.parsed.get(index);
        if (parsed === undefined) {
          failedFiles += 1;
          continue;
        }
        const job = jobs[index];
        entries.push({
          rootPath: job.rootPath,
          module: job.module,
          file: job.rel,
          parsed,
          mtimeMs: job.mtimeMs,
          ctimeMs: job.ctimeMs,
          size: job.size,
        });
      }
      if (result.errors.length > 0) note = `${result.errors.length} file(s) failed to parse`;
      state.pythonAstStatus = {
        backend: 'ast',
        python: result.python,
        note,
        errors: result.errors.slice(0, 20),
        at: new Date().toISOString(),
      };
      return { entries, failedFiles, backend: 'ast', note, python: result.python };
    }
    state.pythonAstStatus = { backend: 'js', note: result.reason ?? 'sidecar-failed', at: new Date().toISOString() };
    note = `ast-unavailable:${result.reason ?? 'failed'}`;
  } else if (backend.reason !== undefined && backend.reason !== 'disabled') {
    state.pythonAstStatus = { backend: 'js', note: backend.reason, at: new Date().toISOString() };
    note = `ast-unavailable:${backend.reason}`;
  } else {
    state.pythonAstStatus = { backend: 'js', note: 'disabled', at: new Date().toISOString() };
  }
  const slots = new Array(jobs.length);
  let cursor = 0;
  const workers = Math.max(1, Math.min(state.options.indexConcurrency, jobs.length || 1));
  const worker = async () => {
    while (true) {
      const position = cursor;
      cursor += 1;
      if (position >= jobs.length) return;
      const job = jobs[position];
      let text;
      try {
        text = await readFile(job.abs, 'utf8');
      } catch {
        failedFiles += 1;
        continue;
      }
      let parsed;
      try {
        parsed = parsePythonFile(text, { moduleName: job.module, filePath: job.rel });
      } catch {
        failedFiles += 1;
        continue;
      }
      slots[position] = {
        rootPath: job.rootPath,
        module: job.module,
        file: job.rel,
        parsed,
        mtimeMs: job.mtimeMs,
        ctimeMs: job.ctimeMs,
        size: job.size,
      };
    }
  };
  await Promise.all(Array.from({ length: workers }, worker));
  return { entries: slots.filter((slot) => slot !== undefined), failedFiles, backend: 'js', note, python: '' };
}

export async function ensurePythonIndex(state, roots, cacheKey, refresh) {
  let cache = state.pyCache.get(cacheKey);
  if (cache === undefined) {
    cache = { at: 0, data: null, promise: null };
    state.pyCache.set(cacheKey, cache);
  }
  if (refresh !== true && cache.data !== null) return cache.data;
  if (cache.promise !== null) return cache.promise;
  const promise = (async () => {
    const { excludes, collected, files } = await collectPythonForRoots(state, roots);
    const backend = await pythonBackend(state);
    if (refresh !== true) {
      const cachedData = await loadPythonBuild(state, roots, cacheKey, excludes, files, backend.kind);
      if (cachedData !== undefined) {
        cache.at = Date.now();
        cache.data = cachedData;
        cache.promise = null;
        return cachedData;
      }
    }
    const manifests = new Map();
    const jobs = [];
    const manifestFiles = [];
    let truncated = false;
    let skippedLarge = 0;
    let statFailed = 0;
    for (const { root, data } of collected) {
      if (data.truncated) truncated = true;
      for (const [name, info] of data.modules) {
        if (!manifests.has(name)) manifests.set(name, { depends: info.depends ?? [], name, rel: info.rel });
      }
      const slots = new Array(data.files.length);
      let cursor = 0;
      const workers = Math.max(1, Math.min(state.options.indexConcurrency, data.files.length || 1));
      const worker = async () => {
        while (true) {
          const position = cursor;
          cursor += 1;
          if (position >= data.files.length) return;
          const item = data.files[position];
          let info;
          try {
            info = await stat(item.abs);
          } catch {
            statFailed += 1;
            continue;
          }
          manifestFiles.push({
            rootPath: root.path,
            file: item.rel,
            mtimeMs: info.mtimeMs,
            ctimeMs: info.ctimeMs,
            size: info.size,
          });
          if (!info.isFile() || info.size > MAX_PY_FILE_BYTES) {
            skippedLarge += 1;
            continue;
          }
          slots[position] = {
            rootPath: root.path,
            abs: item.abs,
            rel: item.rel,
            module: item.module,
            mtimeMs: info.mtimeMs,
            ctimeMs: info.ctimeMs,
            size: info.size,
          };
        }
      };
      await Promise.all(Array.from({ length: workers }, worker));
      for (const slot of slots) if (slot !== undefined) jobs.push(slot);
    }
    const parsed = await parsePythonJobs(state, jobs);
    const built = buildPythonIndex(parsed.entries, manifests);
    built.stats = {
      ...built.stats,
      truncated,
      failedFiles: parsed.failedFiles + statFailed,
      skippedLarge,
      builtAt: new Date().toISOString(),
      backend: parsed.backend,
      backendNote: parsed.note ?? '',
      ...(parsed.backend === 'ast' && parsed.python.length > 0 ? { python: parsed.python } : {}),
    };
    await savePythonBuild(state, roots, cacheKey, excludes, built, manifestFiles, parsed.backend);
    cache.at = Date.now();
    cache.data = built;
    cache.promise = null;
    return built;
  })();
  cache.promise = promise;
  promise.catch(() => {
    cache.promise = null;
  });
  return promise;
}

const SEC_SKIP_DIRECTORIES = new Set([...SKIP_DIRECTORIES, 'static', 'i18n', 'tests', 'migrations', 'upgrade', 'doc', 'docs', 'node_modules', '.git', 'vendors', 'vendor']);

const MAX_SEC_FILES = 30_000;

async function collectSecurityFiles(rootPath, excludes = []) {
  const files = [];
  let truncated = false;
  let level = [{ abs: rootPath, rel: '', module: '', depth: 0 }];
  while (level.length > 0) {
    const next = [];
    await mapLimit(level, 12, async (item) => {
      if (item.rel !== '' && excludes.some((exclude) => isPathInside(item.abs, exclude))) return;
      let entries;
      try {
        entries = await readdir(item.abs, { withFileTypes: true });
      } catch {
        return;
      }
      entries.sort((left, right) => left.name.localeCompare(right.name));
      const module = entries.some((entry) => entry.name === '__manifest__.py' && entry.isFile()) ? basename(item.abs) : item.module;
      for (const entry of entries) {
        const childRel = item.rel === '' ? entry.name : `${item.rel}/${entry.name}`;
        if (entry.isDirectory()) {
          if (item.depth < 10 && !SEC_SKIP_DIRECTORIES.has(entry.name)) next.push({ abs: join(item.abs, entry.name), rel: childRel, module, depth: item.depth + 1 });
          continue;
        }
        if (!entry.isFile() || module === '') continue;
        const isXml = entry.name.endsWith('.xml');
        const isCsv = entry.name.endsWith('.csv') && item.abs.endsWith(`${sep}security`);
        if (!isXml && !isCsv) continue;
        if (files.length >= MAX_SEC_FILES) {
          truncated = true;
          continue;
        }
        files.push({ abs: join(item.abs, entry.name), rel: childRel, module, csv: isCsv });
      }
    });
    level = next;
  }
  return { files, truncated };
}

const SEC_BUILD_CACHE_VERSION = 1;

function securityCachePaths(state, roots, cacheKey, excludes) {
  const key = createHash('sha1')
    .update([SEC_BUILD_CACHE_VERSION, cacheKey, ...roots.map((root) => `${root.path}:${[...(excludes.get(root.path) ?? [])].sort().join('|')}`)].join('\u0000'))
    .digest('hex');
  return {
    bin: join(state.options.cacheDir, `sec-${key}.bin`),
    manifest: join(state.options.cacheDir, `sec-${key}.files.json`),
  };
}

async function loadSecurityBuild(state, roots, cacheKey, excludes, files) {
  if (!state.options.diskCache) return undefined;
  const paths = securityCachePaths(state, roots, cacheKey, excludes);
  try {
    const manifest = JSON.parse(await readFile(paths.manifest, 'utf8'));
    if (manifest.version !== SEC_BUILD_CACHE_VERSION || manifest.key !== cacheKey) return undefined;
    if (!Array.isArray(manifest.files) || manifest.files.length !== files.length) return undefined;
    const known = new Map(manifest.files.map((file) => [`${file.rootPath}\u0000${file.rel}`, file]));
    const checks = [];
    for (const file of files) {
      const meta = known.get(`${file.rootPath}\u0000${file.rel}`);
      if (meta === undefined) return undefined;
      checks.push(stat(file.abs)
        .then((info) => info.mtimeMs === meta.mtimeMs && info.size === meta.size && info.ctimeMs === meta.ctimeMs)
        .catch(() => false));
    }
    const results = await Promise.all(checks);
    if (results.some((ok) => !ok)) return undefined;
    return v8.deserialize(await readFile(paths.bin));
  } catch {
    return undefined;
  }
}

async function saveSecurityBuild(state, roots, cacheKey, excludes, data, fileMetas) {
  if (!state.options.diskCache) return;
  const paths = securityCachePaths(state, roots, cacheKey, excludes);
  try {
    await mkdir(dirname(paths.bin), { recursive: true });
    const binTemp = `${paths.bin}.${process.pid}.tmp`;
    await writeFile(binTemp, v8.serialize(data));
    await rename(binTemp, paths.bin);
    const manifestTemp = `${paths.manifest}.${process.pid}.tmp`;
    await writeFile(manifestTemp, JSON.stringify({
      version: SEC_BUILD_CACHE_VERSION,
      key: cacheKey,
      files: fileMetas,
    }));
    await rename(manifestTemp, paths.manifest);
  } catch {
  }
}

async function ensureSecurityIndex(state, roots, cacheKey, refresh) {
  let cache = state.secCache.get(cacheKey);
  if (cache === undefined) {
    cache = { data: null, promise: null };
    state.secCache.set(cacheKey, cache);
  }
  if (refresh !== true && cache.data !== null) return cache.data;
  if (cache.promise !== null) return cache.promise;
  const promise = (async () => {
    const excludes = new Map(roots.map((root) => [root.path, effectiveExcludes(state, root)]));
    const allFiles = [];
    let truncated = false;
    for (const root of roots) {
      const collected = await collectSecurityFiles(root.path, excludes.get(root.path));
      if (collected.truncated) truncated = true;
      for (const item of collected.files) allFiles.push({ ...item, rootPath: root.path, rootId: root.id });
    }
    if (refresh !== true) {
      const cached = await loadSecurityBuild(state, roots, cacheKey, excludes, allFiles);
      if (cached !== undefined) {
        cache.data = cached;
        cache.promise = null;
        return cached;
      }
    }
    const parsed = [];
    const problems = [];
    const fileMetas = [];
    let skippedLarge = 0;
    await mapLimit(allFiles, state.options.indexConcurrency, async (item) => {
      let text;
      try {
        const info = await stat(item.abs);
        fileMetas.push({ rootPath: item.rootPath, rel: item.rel, mtimeMs: info.mtimeMs, ctimeMs: info.ctimeMs, size: info.size });
        if (info.size > state.options.maxFileBytes) {
          skippedLarge += 1;
          return;
        }
        text = await readFile(item.abs, 'utf8');
      } catch (error) {
        problems.push({ file: item.rel, line: 0, code: 'read-failed', message: error instanceof Error ? error.message : String(error) });
        return;
      }
      const source = { module: item.module, file: item.rel };
      if (item.csv) {
        if (item.abs.endsWith('ir.model.access.csv')) {
          const csv = parseAccessCsv(text, source);
          csv.rows.forEach((row) => { row.root = item.rootId; });
          parsed.push({ csv });
        }
        return;
      }
      if (!text.includes('<record') && !text.includes('<menuitem') && !text.includes('<template')) return;
      const xml = parseSecurityXml(text, source);
      for (const list of [xml.groups, xml.rules, xml.access, xml.owners]) list.forEach((entry) => { entry.root = item.rootId; });
      parsed.push({ xml });
    });
    parsed.sort((left, right) => {
      const a = (left.csv?.rows[0] ?? left.xml?.owners[0] ?? left.xml?.groups[0] ?? left.xml?.rules[0] ?? {}).file ?? '';
      const b = (right.csv?.rows[0] ?? right.xml?.owners[0] ?? right.xml?.groups[0] ?? right.xml?.rules[0] ?? {}).file ?? '';
      return a.localeCompare(b);
    });
    const data = buildSecurityIndex(parsed);
    data.errors.push(...problems);
    data.stats = { ...data.stats, errors: data.errors.length, truncated, skippedLarge, builtAt: new Date().toISOString() };
    cache.data = data;
    cache.promise = null;
    if (fileMetas.length === allFiles.length) {
      await saveSecurityBuild(state, roots, cacheKey, excludes, data, fileMetas);
    }
    return data;
  })();
  cache.promise = promise;
  promise.catch(() => {
    cache.promise = null;
  });
  return promise;
}

async function readPythonFile(state, rootPath, file, pending) {
  const key = `${rootPath}\u0000${file}`;
  const requestHit = pending !== undefined ? pending.get(key) : undefined;
  if (requestHit !== undefined) return requestHit;
  const cached = state.pyFileCache.get(key);
  if (cached !== undefined) {
    state.pyFileCache.delete(key);
    state.pyFileCache.set(key, cached);
    return cached;
  }
  let text = '';
  try {
    text = await readFile(join(rootPath, ...file.split('/')), 'utf8');
  } catch {
    text = '';
  }
  state.pyFileCache.set(key, text);
  while (state.pyFileCache.size > PY_FILE_CACHE_LIMIT) {
    const oldest = state.pyFileCache.keys().next().value;
    if (oldest === undefined) break;
    state.pyFileCache.delete(oldest);
  }
  return text;
}

async function functionPayload(state, data, fn) {
  const text = await readPythonFile(state, fn.rootPath, fn.file, new Map());
  const lines = text.split(/\r?\n/);
  const slice = lines.slice(Math.max(fn.line - 1, 0), Math.min(fn.endLine, lines.length));
  const limited = slice.slice(0, 120);
  const superLines = new Set((fn.superCalls ?? []).map((call) => call.line));
  const step = {
    step: 1, total: 1, module: fn.module, moduleRank: fn.moduleRank, className: '', model: '',
    file: fn.file, line: fn.line, endLine: fn.endLine, decorators: fn.decorators ?? [], args: fn.args ?? '',
    superCalls: fn.superCalls ?? [], raises: Array.isArray(fn.raises) ? fn.raises : [],
    hasSuper: false, brokenChain: false, isBase: true, isLast: true, next: null, kind: 'function',
    sourceLines: limited.map((line, index) => ({ line: fn.line + index, text: line, isDef: index === 0, isSuper: superLines.has(fn.line + index) })),
    sourceTruncated: slice.length > limited.length,
  };
  return {
    model: '',
    name: fn.name,
    kind: 'function',
    selectedStep: 1,
    chain: [step],
    callers: findCallers(data, fn.name, 80),
    callees: findCallees(data, fn.calls ?? [], 60),
    related: [],
    flow: null,
    modelInfo: null,
    warnings: ['Module-level function: it belongs to no model, so there is no override chain.'],
    totalLines: limited.length,
    approxOrder: true,
    stats: data.stats,
  };
}

async function methodPayload(state, data, request) {
  const chain = resolveMethodChain(data, request.model, request.name, { file: request.file, line: request.line });
  if (chain.length === 0) return null;
  const steps = chain.slice(0, 40);
  if (request.chainOnly === true) {
    const formatted = steps.map((step) => ({
      step: step.step,
      total: step.total,
      module: step.module,
      moduleRank: step.moduleRank,
      className: step.className,
      model: step.model,
      file: step.file,
      line: step.line,
      endLine: step.endLine,
      decorators: step.decorators,
      args: step.args,
      superCalls: step.superCalls,
      raises: Array.isArray(step.raises) ? step.raises : [],
      hasSuper: step.hasSuper,
      brokenChain: step.brokenChain,
      isBase: step.isBase,
      isLast: step.isLast,
      next: step.next,
    }));
    const selectedIndex = Math.min(Math.max(request.step ?? 0, 0), formatted.length - 1);
    const warnings = [];
    for (const step of formatted) {
      if (step.brokenChain) {
        warnings.push(`${step.module}.${step.className}.${request.name}() does not call super().${request.name}(); the chain stops there in this approximation.`);
      }
    }
    if (formatted.length === 1) warnings.push('Only one definition is indexed for this model.method.');
    return {
      model: request.model,
      name: request.name,
      chainOnly: true,
      selectedStep: selectedIndex + 1,
      chain: formatted,
      warnings,
      approxOrder: true,
      stats: data.stats,
    };
  }
  const files = new Map();
  const pending = new Map();
  for (const step of steps) {
    const key = `${step.rootPath}\u0000${step.file}`;
    if (!files.has(key)) {
      const text = await readPythonFile(state, step.rootPath, step.file, pending);
      files.set(key, text.split(/\r?\n/));
    }
  }
  let totalLines = 0;
  const formatted = steps.map((step) => {
    const source = files.get(`${step.rootPath}\u0000${step.file}`) ?? [];
    const start = Math.max(step.line - 1, 0);
    const end = Math.min(step.endLine, source.length);
    const slice = source.slice(start, end);
    const limited = slice.slice(0, 120);
    totalLines += limited.length;
    const superLines = new Set(step.superCalls.map((call) => call.line));
    const definition = {
      step: step.step,
      total: step.total,
      module: step.module,
      moduleRank: step.moduleRank,
      className: step.className,
      model: step.model,
      file: step.file,
      line: step.line,
      endLine: step.endLine,
      decorators: step.decorators,
      args: step.args,
      superCalls: step.superCalls,
      raises: Array.isArray(step.raises) ? step.raises : [],
      hasSuper: step.hasSuper,
      brokenChain: step.brokenChain,
      isBase: step.isBase,
      isLast: step.isLast,
      next: step.next,
      sourceLines: limited.map((text, index) => ({
        line: step.line + index,
        text,
        isDef: step.line + index === step.line,
        isSuper: superLines.has(step.line + index),
      })),
      sourceTruncated: slice.length > limited.length,
    };
    return definition;
  });
  const selectedIndex = Math.min(Math.max(request.step ?? 0, 0), formatted.length - 1);
  const selected = chain[selectedIndex] ?? chain[0];
  const callees = findCallees(data, selected.calls ?? [], 60);
  const callers = findCallers(data, request.name, 80);
  const related = findRelatedDefinitions(data, request.model, request.name);
  const modelInfo = data.models.find((entry) => entry.name === request.model) ?? null;
  const modelFieldMap = data.modelFields.get(request.model) ?? new Map();
  const fieldAttribute = (name) => {
    const field = modelFieldMap.get(name);
    if (field === undefined) return null;
    return {
      fieldType: field.fieldType,
      comodel: field.comodel,
      string: field.string,
      attrs: field.attrs,
      module: field.module,
      definitions: field.definitions,
    };
  };
  const flowFile = files.get(`${selected.rootPath}\u0000${selected.file}`) ?? [];
  const flowSource = flowFile.slice(selected.line - 1, Math.min(selected.endLine, selected.line - 1 + 400));
  let flow = null;
  try {
    flow = buildMethodFlow(flowSource, {
      line: selected.line,
      args: selected.args,
      decorators: selected.decorators,
      model: selected.model,
      name: selected.name,
      superCalls: selected.superCalls,
    });
  } catch {
    flow = null;
  }
  if (flow !== null) {
    flow.fields = flow.fields.map((entry) => ({ ...entry, attribute: fieldAttribute(entry.name) }));
    flow.decoratorInputs = flow.decoratorInputs.map((entry) => ({ ...entry, attribute: fieldAttribute(entry.name) }));
    flow.outputs.writes = flow.outputs.writes.map((entry) => ({ ...entry, attribute: fieldAttribute(entry.name) }));
  }
  const warnings = [];
  for (const step of formatted) {
    if (step.brokenChain) {
      warnings.push(`${step.module}.${step.className}.${request.name}() does not call super().${request.name}(); the chain stops there in this approximation.`);
    }
  }
  if (formatted.length === 1) warnings.push('Only one definition is indexed for this model.method.');
  return {
    model: request.model,
    name: request.name,
    selectedStep: selectedIndex + 1,
    chain: formatted,
    callers,
    callees,
    related,
    flow,
    modelInfo: modelInfo === null ? null : {
      description: modelInfo.description ?? '',
      table: modelInfo.table ?? '',
      order: modelInfo.order ?? '',
      recName: modelInfo.recName ?? '',
      parentName: modelInfo.parentName ?? '',
      mixins: modelInfo.mixins ?? [],
      fieldCount: modelInfo.fieldCount ?? 0,
    },
    warnings,
    totalLines,
    approxOrder: true,
    stats: data.stats,
  };
}

function cachedComputation(state, cacheMap, inflightMap, key, ttl, run) {
  const cached = cacheMap.get(key);
  if (cached !== undefined) {
    if (Date.now() - cached.at < ttl) return Promise.resolve(cached.data);
    cacheMap.delete(key);
  }
  const running = inflightMap.get(key);
  if (running !== undefined) return running;
  const promise = (async () => {
    const data = await run();
    cacheMap.set(key, { at: Date.now(), data });
    while (cacheMap.size > 24) {
      const oldest = cacheMap.keys().next().value;
      if (oldest === undefined) break;
      cacheMap.delete(oldest);
    }
    return data;
  })();
  inflightMap.set(key, promise);
  return promise.finally(() => {
    inflightMap.delete(key);
  });
}

function installedOf(state, module) {
  if (state.installedModules === null) return null;
  if (typeof module !== 'string' || module.length === 0) return null;
  return state.installedModules.has(module);
}

function onlyInstalledRequested(params) {
  return params.get('onlyInstalled') === '1';
}

function annotateInstalled(state, rows) {
  return rows.map((row) => ({ ...row, installed: installedOf(state, row.module) }));
}

function dropUninstalled(rows, onlyInstalled) {
  if (!onlyInstalled) return { rows, filtered: 0 };
  const kept = rows.filter((row) => row.installed !== false);
  return { rows: kept, filtered: rows.length - kept.length };
}

function installStateWarnings(state, onlyInstalled) {
  if (!onlyInstalled || state.installedModules !== null) return [];
  return ['install state unknown; --db/--installed not given'];
}

function installAwareRows(state, rows, onlyInstalled) {
  const dropped = dropUninstalled(annotateInstalled(state, rows), onlyInstalled);
  return { rows: dropped.rows, filtered: dropped.filtered, warnings: installStateWarnings(state, onlyInstalled) };
}

function relationReport(data, model, field, definition) {
  const fieldType = typeof definition.fieldType === 'string' ? definition.fieldType : '';
  const comodelName = typeof definition.comodel === 'string' ? definition.comodel.trim() : '';
  const rawInverse = typeof definition.inverse === 'string' ? definition.inverse.trim() : '';
  const inverseName = rawInverse === 'None' || rawInverse === 'False' ? '' : rawInverse;
  const issues = [];
  let comodel = null;
  let inverse = null;

  if (RELATIONAL_FIELD_TYPES.has(fieldType) && comodelName.length === 0) {
    issues.push({ code: 'missing-comodel', message: `${model}.${field} is ${fieldType} without a comodel` });
  }
  const comodelFields = comodelName.length === 0 ? undefined : data.modelFields.get(comodelName);
  if (comodelName.length > 0) {
    comodel = {
      model: comodelName,
      defined: comodelFields !== undefined,
      modules: comodelFields === undefined
        ? []
        : [...new Set([...comodelFields.values()].flatMap((entry) => (Array.isArray(entry.modules) && entry.modules.length > 0 ? entry.modules : [entry.module])))].sort().slice(0, MAX_RELATION_MODULES),
    };
    if (comodelFields === undefined) {
      issues.push({ code: 'unknown-comodel', message: `comodel ${comodelName} is not defined in the scanned Python files` });
    }
  }

  if (fieldType === 'One2many') {
    if (inverseName.length === 0) {
      issues.push({ code: 'missing-inverse', message: `${model}.${field} is One2many without an inverse field` });
    } else if (comodelFields !== undefined) {
      const inverseField = comodelFields.get(inverseName);
      if (inverseField === undefined) {
        issues.push({ code: 'inverse-field-missing', message: `inverse field ${comodelName}.${inverseName} is not defined` });
      } else {
        inverse = {
          name: inverseName,
          found: true,
          fieldType: inverseField.fieldType ?? '',
          comodel: inverseField.comodel ?? '',
          module: inverseField.module ?? '',
          file: inverseField.file ?? '',
          line: inverseField.line ?? 0,
        };
        if (!O2M_INVERSE_TYPES.has(inverse.fieldType)) {
          issues.push({ code: 'inverse-not-many2one', message: `inverse field ${comodelName}.${inverseName} is ${inverse.fieldType}, not Many2one` });
        } else if (inverse.comodel !== model) {
          issues.push({ code: 'inverse-target-mismatch', message: `inverse field ${comodelName}.${inverseName} targets ${inverse.comodel}, expected ${model}` });
        }
      }
    }
  }
  return { ok: issues.length === 0, comodel, inverse, issues };
}

function receiverOf(text, name) {
  const escaped = name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const match = new RegExp(`\\.\\s*${escaped}\\s*\\(`).exec(text);
  if (match === null) return '';
  const before = text.slice(0, match.index);
  const atom = /([A-Za-z_][\w.]*(?:\[[^\]\n]*\])?(?:\.[A-Za-z_]\w*)*)\s*$/.exec(before);
  return atom === null ? '' : atom[1].slice(-60);
}

function textMentionsModel(text, model) {
  if (model.length === 0) return false;
  return text.includes(`'${model}'`) || text.includes(`"${model}"`) || text.includes(`${model}.`);
}

function pythonCallerRows(data, name, model) {
  const found = findCallers(data, name, MAX_CALLER_SCAN);
  const rows = [];
  for (const row of found) {
    const text = typeof row.text === 'string' ? row.text : '';
    const receiver = receiverOf(text, name);
    const selfCall = receiver === '' || receiver === 'self' || receiver.startsWith('super');
    if (model.length > 0 && selfCall && row.model !== model) continue;
    rows.push({
      kind: 'python',
      model: row.model,
      method: row.method,
      className: row.className,
      module: row.module,
      file: row.file,
      line: row.line,
      text,
      callerModel: row.model,
      receiver,
      certain: model.length === 0 || row.model === model || textMentionsModel(text, model),
    });
  }
  rows.sort((left, right) => Number(right.certain) - Number(left.certain)
    || String(left.module).localeCompare(String(right.module))
    || String(left.file).localeCompare(String(right.file))
    || left.line - right.line);
  return { rows, capped: found.length >= MAX_CALLER_SCAN };
}

function viewCallerRows(indexes, name, model) {
  const rows = [];
  let skippedData = 0;
  let truncated = false;
  for (const entry of indexes) {
    skippedData += entry.index.stats.skippedData ?? 0;
    if (entry.index.stats.truncated === true) truncated = true;
    for (const [rel, fileEntry] of entry.index.entries) {
      for (const view of fileEntry.views) {
        const call = Array.isArray(view.calls) ? view.calls.find((site) => site.name === name) : undefined;
        if (call === undefined) continue;
        if (model.length > 0 && view.model !== model) continue;
        rows.push({
          kind: 'view',
          xmlId: view.xmlId,
          module: fileEntry.module,
          file: rel,
          line: call.line,
          tag: call.tag,
          model: view.model,
          viewType: view.type,
        });
      }
    }
  }
  return { rows, skippedData, truncated };
}

function serverActionCallerRows(indexes, name, model) {
  const rows = [];
  for (const entry of indexes) {
    for (const [rel, fileEntry] of entry.index.entries) {
      for (const record of fileEntry.serverActions ?? []) {
        if (!Array.isArray(record.calls) || !record.calls.includes(name)) continue;
        const target = typeof record.resModel === 'string' ? record.resModel : '';
        if (model.length > 0 && target.length > 0 && target !== model) continue;
        rows.push({
          kind: 'server-action',
          xmlId: record.xmlId,
          module: fileEntry.module,
          file: rel,
          line: record.line,
          model: target,
          certain: model.length === 0 || target === model,
        });
      }
    }
  }
  return rows;
}

function interleaveRows(queues, limit) {
  const rows = [];
  const cursors = queues.map(() => 0);
  let pick = 0;
  while (rows.length < limit && queues.some((queue, index) => cursors[index] < queue.length)) {
    const index = pick % queues.length;
    pick += 1;
    const row = queues[index][cursors[index]];
    if (row === undefined) continue;
    cursors[index] += 1;
    rows.push(row);
  }
  return rows;
}

function moduleGlobMatchers(text) {
  const patterns = String(text ?? '')
    .split(',')
    .map((entry) => entry.trim())
    .filter((entry) => entry.length > 0)
    .slice(0, MAX_DUPE_PATTERNS);
  return patterns.map((pattern) => new RegExp(`^${pattern.replace(/[.+?^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '.*')}$`));
}

function similarityCandidates(data, options) {
  const rows = [];
  for (const method of data.methods) {
    if (method.kind !== 'method' || typeof method.model !== 'string' || method.model.length === 0) continue;
    const shingleList = Array.isArray(method.shingles) ? method.shingles : [];
    if (shingleList.length === 0) continue;
    const tokens = Number.isFinite(method.tokens) ? method.tokens : 0;
    if (tokens < options.minTokens) continue;
    const lines = Math.max(0, (method.endLine ?? method.line) - method.line + 1);
    if (lines < options.minLines) continue;
    if (options.model.length > 0 && method.model !== options.model) continue;
    if (options.patterns.length > 0 && !options.patterns.some((pattern) => pattern.test(method.module))) continue;
    rows.push({ method, lines, tokens, shingleList, shingleSet: new Set(shingleList) });
  }
  return rows;
}

function shingleScore(left, right) {
  if (left.size === 0 || right.size === 0) return 0;
  const [small, large] = left.size <= right.size ? [left, right] : [right, left];
  let common = 0;
  for (const value of small) if (large.has(value)) common += 1;
  const union = small.size + large.size - common;
  return union === 0 ? 0 : common / union;
}

function clusterSimilarMethods(candidates, threshold, warnings) {
  const postings = new Map();
  for (let index = 0; index < candidates.length; index += 1) {
    for (const shingle of candidates[index].shingleList) {
      const bucket = postings.get(shingle);
      if (bucket === undefined) postings.set(shingle, [index]);
      else bucket.push(index);
    }
  }
  const pairs = [];
  let evaluated = 0;
  let skippedCommon = 0;
  let capped = false;
  for (let left = 0; left < candidates.length && !capped; left += 1) {
    const seen = new Set();
    for (const shingle of candidates[left].shingleList) {
      const bucket = postings.get(shingle) ?? [];
      if (bucket.length > MAX_SHINGLE_POSTING) {
        skippedCommon += 1;
        continue;
      }
      for (const right of bucket) {
        if (right <= left || seen.has(right)) continue;
        seen.add(right);
        if (evaluated >= MAX_DUPE_PAIRS) {
          capped = true;
          break;
        }
        evaluated += 1;
        const score = shingleScore(candidates[left].shingleSet, candidates[right].shingleSet);
        if (score >= threshold) pairs.push({ left, right, score });
      }
      if (capped) break;
    }
  }
  if (skippedCommon > 0) {
    warnings.push(`${skippedCommon} shingle(s) shared by more than ${MAX_SHINGLE_POSTING} methods were skipped; only distinctive shingles were compared`);
  }
  if (capped) {
    warnings.push(`the pair scan stopped at ${MAX_DUPE_PAIRS} candidate pairs; raise --threshold or narrow the filter`);
  }

  const parent = candidates.map((_, index) => index);
  const find = (index) => {
    let root = index;
    while (parent[root] !== root) root = parent[root];
    let node = index;
    while (parent[node] !== root) {
      const next = parent[node];
      parent[node] = root;
      node = next;
    }
    return root;
  };
  for (const pair of pairs) {
    const left = find(pair.left);
    const right = find(pair.right);
    if (left !== right) parent[right] = left;
  }
  const membersByRoot = new Map();
  for (let index = 0; index < candidates.length; index += 1) {
    const root = find(index);
    const bucket = membersByRoot.get(root);
    if (bucket === undefined) membersByRoot.set(root, [index]);
    else bucket.push(index);
  }
  const scoresByRoot = new Map();
  for (const pair of pairs) {
    const root = find(pair.left);
    const bucket = scoresByRoot.get(root) ?? { sum: 0, count: 0 };
    bucket.sum += pair.score;
    bucket.count += 1;
    scoresByRoot.set(root, bucket);
  }
  const clusters = [];
  for (const [root, members] of membersByRoot) {
    if (members.length < 2) continue;
    const scores = scoresByRoot.get(root) ?? { sum: 0, count: 0 };
    clusters.push({
      score: scores.count === 0 ? 0 : scores.sum / scores.count,
      members: members.map((index) => candidates[index]),
    });
  }
  return { clusters, evaluated };
}

function extractDecoratorPaths(decorators) {
  const out = [];
  for (const raw of decorators ?? []) {
    const text = String(raw).trim();
    const match = /^@(?:api\.)?(depends|onchange|constrains)\s*\(([\s\S]*)\)$/.exec(text);
    if (match === null) continue;
    const kind = match[1];
    const body = match[2];
    const strRe = /'([^'\\]*(?:\\.[^'\\]*)*)'|"([^"\\]*(?:\\.[^"\\]*)*)"/g;
    let hit;
    while ((hit = strRe.exec(body)) !== null) {
      const path = (hit[1] ?? hit[2] ?? '').trim();
      if (path.length > 0) out.push({ kind, path });
    }
  }
  return out;
}

function inheritedModelsOf(data, modelName, cache = null) {
  if (cache !== null && cache.has(modelName)) return cache.get(modelName);
  const out = new Set();
  const queue = [modelName];
  while (queue.length > 0) {
    const cur = queue.shift();
    for (const cls of data.byModel.get(cur) ?? []) {
      for (const inh of cls.inherits ?? []) {
        if (inh && inh !== modelName && !out.has(inh)) {
          out.add(inh);
          queue.push(inh);
        }
      }
      for (const inhModel of Object.keys(cls.inheritedMap ?? {})) {
        if (inhModel && inhModel !== modelName && !out.has(inhModel)) {
          out.add(inhModel);
          queue.push(inhModel);
        }
      }
    }
  }
  if (cache !== null) cache.set(modelName, out);
  return out;
}

function fieldDefWithMixins(data, modelName, fieldName, inheritCache = null) {
  const direct = data.modelFields.get(modelName)?.get(fieldName);
  if (direct !== undefined) return direct;
  for (const mixin of inheritedModelsOf(data, modelName, inheritCache)) {
    const hit = data.modelFields.get(mixin)?.get(fieldName);
    if (hit !== undefined) return hit;
  }
  return undefined;
}

function pathTouchesTarget(data, ownerModel, dottedPath, targetModel, targetField, inheritCache = null) {
  if (!dottedPath || !dottedPath.includes(targetField)) return false;
  const parts = dottedPath.split('.').map((p) => p.trim()).filter(Boolean);
  if (parts.length === 0) return false;
  let current = ownerModel;
  for (let i = 0; i < parts.length; i += 1) {
    const seg = parts[i];
    if (seg === targetField && (current === targetModel || inheritedModelsOf(data, current, inheritCache).has(targetModel))) return true;
    const def = fieldDefWithMixins(data, current, seg, inheritCache);
    if (def === undefined || typeof def.comodel !== 'string' || def.comodel.length === 0) return false;
    current = def.comodel;
  }
  return false;
}

function traceFieldTriggers(state, data, targetModel, targetField, maxDepth, onlyInstalled) {
  const computesByMethod = new Map();
  const relatedFields = [];
  for (const [mName, fields] of data.modelFields ?? []) {
    for (const [fName, def] of fields ?? []) {
      const compute = def.attrs?.compute;
      if (typeof compute === 'string' && compute.length > 0) {
        const key = `${mName}\u0000${compute}`;
        let list = computesByMethod.get(key);
        if (list === undefined) {
          list = [];
          computesByMethod.set(key, list);
        }
        list.push(fName);
      }
      const related = def.attrs?.related;
      if (typeof related === 'string' && related.length > 0) {
        relatedFields.push({ model: mName, field: fName, related, def });
      }
    }
  }
  const decoratedMethods = [];
  for (const method of data.methods ?? []) {
    if (method.kind !== 'method' || !method.model) continue;
    const paths = extractDecoratorPaths(method.decorators);
    if (paths.length > 0) decoratedMethods.push({ method, paths });
  }

  const inheritCache = new Map();
  const queue = [{ model: targetModel, field: targetField, depth: 1, via: null }];
  const visitedFields = new Set([`${targetModel}\u0000${targetField}`]);
  const seenTriggers = new Set();
  const rows = [];

  while (queue.length > 0) {
    const item = queue.shift();
    const { model: curModel, field: curField, depth, via } = item;
    const curDef = fieldDefWithMixins(data, curModel, curField, inheritCache);
    if (curDef !== undefined) {
      for (const hook of ['inverse', 'search']) {
        const fn = curDef.attrs?.[hook];
        if (typeof fn === 'string' && fn.length > 0) {
          const id = `${hook}\u0000${curModel}\u0000${fn}\u0000${curField}`;
          if (!seenTriggers.has(id)) {
            seenTriggers.add(id);
            const mDef = (data.byMethod.get(fn) ?? []).find((m) => m.model === curModel);
            rows.push({
              depth,
              kind: hook,
              model: curModel,
              method: fn,
              field: curField,
              path: curField,
              via,
              computes: [],
              module: mDef?.module ?? curDef.module ?? '',
              file: mDef?.file ?? curDef.file ?? '',
              line: mDef?.line ?? curDef.line ?? 0,
            });
          }
        }
      }
    }
    for (const entry of decoratedMethods) {
      const m = entry.method;
      for (const dp of entry.paths) {
        if (!pathTouchesTarget(data, m.model, dp.path, curModel, curField, inheritCache)) continue;
        const id = `${dp.kind}\u0000${m.model}\u0000${m.name}\u0000${dp.path}\u0000${m.file}\u0000${m.line}`;
        if (seenTriggers.has(id)) continue;
        seenTriggers.add(id);
        const computes = dp.kind === 'depends' ? (computesByMethod.get(`${m.model}\u0000${m.name}`) ?? []) : [];
        rows.push({
          depth,
          kind: dp.kind,
          model: m.model,
          method: m.name,
          field: computes.length === 1 ? computes[0] : '',
          path: dp.path,
          via,
          computes,
          module: m.module,
          file: m.file,
          line: m.line,
        });
        if (depth < maxDepth && computes.length > 0) {
          for (const cf of computes) {
            const vk = `${m.model}\u0000${cf}`;
            if (visitedFields.has(vk)) continue;
            visitedFields.add(vk);
            queue.push({ model: m.model, field: cf, depth: depth + 1, via: `${m.model}.${m.name} -> ${cf}` });
          }
        }
      }
    }
    for (const rel of relatedFields) {
      if (!pathTouchesTarget(data, rel.model, rel.related, curModel, curField, inheritCache)) continue;
      const id = `related\u0000${rel.model}\u0000${rel.field}\u0000${rel.related}`;
      if (seenTriggers.has(id)) continue;
      seenTriggers.add(id);
      rows.push({
        depth,
        kind: 'related',
        model: rel.model,
        method: '',
        field: rel.field,
        path: rel.related,
        via,
        computes: [rel.field],
        module: rel.def.module ?? '',
        file: rel.def.file ?? '',
        line: rel.def.line ?? 0,
      });
      if (depth < maxDepth) {
        const vk = `${rel.model}\u0000${rel.field}`;
        if (!visitedFields.has(vk)) {
          visitedFields.add(vk);
          queue.push({ model: rel.model, field: rel.field, depth: depth + 1, via: `${rel.model}.${rel.field} (related)` });
        }
      }
    }
  }

  rows.sort((a, b) => a.depth - b.depth || a.kind.localeCompare(b.kind) || a.model.localeCompare(b.model) || (a.method || a.field).localeCompare(b.method || b.field));
  const installed = installAwareRows(state, rows, onlyInstalled);
  const counts = { depends: 0, onchange: 0, constrains: 0, related: 0, inverse: 0, search: 0, transitive: 0 };
  for (const row of installed.rows) {
    if (row.kind in counts) counts[row.kind] += 1;
    if (row.depth > 1) counts.transitive += 1;
  }
  return {
    rows: installed.rows,
    counts,
    filtered: installed.filtered,
    warnings: installed.warnings,
  };
}

const GREP_SKIP_EXTS = new Set([
  '.png', '.jpg', '.jpeg', '.gif', '.ico', '.webp', '.bmp', '.pdf', '.svg',
  '.woff', '.woff2', '.ttf', '.eot', '.otf', '.zip', '.gz', '.tar', '.bz2',
  '.xz', '.7z', '.pyc', '.pyo', '.mo', '.so', '.dll', '.exe', '.bin',
  '.xlsx', '.xls', '.docx', '.doc', '.pptx', '.odt', '.ods', '.odp', '.mp4', '.mp3',
]);

const GREP_SKIP_DIRS = new Set([
  'node_modules', '.git', '.hg', '.svn', '__pycache__', 'venv', '.venv',
  '.tox', 'site-packages', '.mypy_cache', '.pytest_cache', '.odoo-data', '.testdata', 'htmlcov',
]);

function classifyGrepCategory(moduleRel) {
  const lower = moduleRel.toLowerCase().replaceAll('\\', '/');
  const base = lower.slice(lower.lastIndexOf('/') + 1);
  if (base === '__manifest__.py' || base === '__openerp__.py') return 'manifest';
  if (lower.startsWith('tests/') || lower.includes('/tests/')) return 'tests';
  if (lower.startsWith('static/') || lower.includes('/static/')) return 'static';
  if (lower.startsWith('security/') || lower.includes('/security/')) return 'security';
  if (lower.startsWith('data/') || lower.includes('/data/') || lower.startsWith('demo/') || lower.includes('/demo/')) return 'data';
  if (lower.startsWith('views/') || lower.includes('/views/') || lower.startsWith('view/') || lower.includes('/view/')
    || lower.startsWith('report/') || lower.includes('/report/') || lower.startsWith('reports/') || lower.includes('/reports/')
    || lower.startsWith('templates/') || lower.includes('/templates/') || base.endsWith('.xml')) return 'views';
  if (base.endsWith('.py')) return 'models';
  return 'other';
}

function grepLineContext(lines, index, ext, module) {
  if (ext === '.py') {
    let methodName = '';
    const targetLine = lines[index] ?? '';
    const targetIndent = targetLine.length - targetLine.trimStart().length;
    let methodIndent = targetIndent;
    let className = '';
    let modelName = '';
    const start = Math.max(0, index - 250);
    for (let i = index; i >= start; i -= 1) {
      const line = lines[i];
      if (!methodName) {
        const defMatch = /^(\s*)(?:async\s+)?def\s+([A-Za-z_]\w*)\s*\(/.exec(line);
        if (defMatch !== null && (i === index || defMatch[1].length < targetIndent)) {
          methodName = defMatch[2];
          methodIndent = defMatch[1].length;
          if (methodIndent === 0) return methodName;
        }
      }
      const clsMatch = /^(\s*)class\s+([A-Za-z_]\w*)\b/.exec(line);
      if (clsMatch !== null && (i === index || clsMatch[1].length < methodIndent)) {
        className = clsMatch[2];
        const scanEnd = Math.min(lines.length, i + 25);
        for (let j = i + 1; j < scanEnd; j += 1) {
          const attr = /^\s*_(name|inherit)\s*=\s*['"]([\w.]+)['"]/.exec(lines[j]);
          if (attr !== null) {
            modelName = attr[2];
            if (attr[1] === 'name') break;
          }
          if (/^\s*def\s+/.test(lines[j])) break;
        }
        break;
      }
    }
    const owner = modelName || className;
    if (owner && methodName) return `${owner}.${methodName}`;
    return owner || methodName || '';
  }
  if (ext === '.xml') {
    const start = Math.max(0, index - 160);
    for (let i = index; i >= start; i -= 1) {
      const line = lines[i];
      const tag = /<(record|template|menuitem|act_window|report)\b[^>]*\bid\s*=\s*['"]([^'"]+)['"]/.exec(line);
      if (tag !== null) {
        const rawId = tag[2];
        return rawId.includes('.') ? rawId : (module ? `${module}.${rawId}` : rawId);
      }
    }
  }
  return '';
}

function compileModuleGlobs(raw) {
  if (typeof raw !== 'string' || raw.trim().length === 0) return [];
  return raw.split(',')
    .map((s) => s.trim())
    .filter(Boolean)
    .map((glob) => new RegExp(`^${glob.split('*').map((p) => p.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('.*')}$`, 'i'));
}

async function collectModulesAndFiles(state, roots, opts) {
  const { moduleGlobs, categories, onlyInstalled, maxFiles = 25_000 } = opts;
  const allCats = categories.size === 0 || categories.has('all');
  const files = [];
  let filteredModules = 0;
  let truncated = false;
  for (const root of roots) {
    const excludes = effectiveExcludes(state, root);
    let level = [{ abs: root.path, rel: '', module: '', moduleRoot: '', depth: 0 }];
    while (level.length > 0) {
      const next = [];
      await mapLimit(level, 12, async (item) => {
        if (item.rel !== '' && excludes.some((ex) => isPathInside(item.abs, ex))) return;
        let entries;
        try {
          entries = await readdir(item.abs, { withFileTypes: true });
        } catch {
          return;
        }
        entries.sort((a, b) => a.name.localeCompare(b.name));
        const hasManifest = entries.some((e) => (e.name === '__manifest__.py' || e.name === '__openerp__.py') && e.isFile());
        let module = item.module;
        let moduleRoot = item.moduleRoot;
        if (hasManifest) {
          module = basename(item.abs);
          moduleRoot = item.rel;
          if (moduleGlobs.length > 0 && !moduleGlobs.some((re) => re.test(module))) {
            filteredModules += 1;
            return;
          }
          if (onlyInstalled && installedOf(state, module) === false) {
            filteredModules += 1;
            return;
          }
        }
        for (const entry of entries) {
          const childRel = item.rel === '' ? entry.name : `${item.rel}/${entry.name}`;
          if (entry.isDirectory()) {
            if (item.depth >= WALK_DEPTH || GREP_SKIP_DIRS.has(entry.name)) continue;
            next.push({ abs: join(item.abs, entry.name), rel: childRel, module, moduleRoot, depth: item.depth + 1 });
            continue;
          }
          if (!entry.isFile() || module === '') continue;
          const dot = entry.name.lastIndexOf('.');
          const ext = dot >= 0 ? entry.name.slice(dot).toLowerCase() : '';
          if (GREP_SKIP_EXTS.has(ext)) continue;
          const modRel = moduleRoot ? childRel.slice(moduleRoot.length + 1) : childRel;
          const cat = classifyGrepCategory(modRel);
          if (!allCats && !categories.has(cat)) continue;
          if (files.length >= maxFiles) {
            truncated = true;
            continue;
          }
          files.push({
            abs: join(item.abs, entry.name),
            rel: childRel,
            module,
            rootId: root.id,
            rootLabel: root.label,
            ext,
            category: cat,
          });
        }
      });
      level = next;
    }
  }
  files.sort((a, b) => a.rel.localeCompare(b.rel));
  return { files, filteredModules, truncated };
}

function parseManifestFull(text) {
  const strField = (key) => {
    const re = new RegExp(`['"]${key}['"]\\s*:\\s*(?:'''([\\s\\S]*?)'''|"""([\\s\\S]*?)"""|'([^'\\\\]*(?:\\\\.[^'\\\\]*)*)'|"([^"\\\\]*(?:\\\\.[^"\\\\]*)*)")`);
    const m = re.exec(text);
    if (m === null) return '';
    return (m[1] ?? m[2] ?? m[3] ?? m[4] ?? '').trim();
  };
  const boolField = (key, fallback = null) => {
    const re = new RegExp(`['"]${key}['"]\\s*:\\s*(True|False)\\b`);
    const m = re.exec(text);
    return m === null ? fallback : m[1] === 'True';
  };
  const listField = (key) => {
    const re = new RegExp(`['"]${key}['"]\\s*:\\s*\\[([\\s\\S]*?)\\]`);
    const m = re.exec(text);
    if (m === null) return [];
    const clean = m[1].replace(/#[^\n]*/g, '');
    return [...clean.matchAll(/'([^']+)'|"([^"]+)"/g)].map((hit) => hit[1] ?? hit[2]);
  };
  return {
    name: strField('name'),
    version: strField('version'),
    summary: strField('summary'),
    author: strField('author'),
    category: strField('category'),
    license: strField('license'),
    application: boolField('application', false),
    installable: boolField('installable', true),
    autoInstall: boolField('auto_install', false),
    depends: listField('depends'),
    data: listField('data'),
    demo: listField('demo'),
    qweb: listField('qweb'),
    preInitHook: strField('pre_init_hook'),
    postInitHook: strField('post_init_hook'),
    uninstallHook: strField('uninstall_hook'),
  };
}

async function collectWorkspaceManifests(state, roots, refresh = false) {
  const key = roots.map((r) => r.path).join('|');
  if (!refresh && state.manifestCache?.has(key)) return state.manifestCache.get(key);
  const modules = new Map();
  for (const root of roots) {
    const excludes = effectiveExcludes(state, root);
    let level = [{ abs: root.path, rel: '', depth: 0 }];
    while (level.length > 0) {
      const next = [];
      await mapLimit(level, 12, async (item) => {
        if (item.rel !== '' && excludes.some((ex) => isPathInside(item.abs, ex))) return;
        let entries;
        try {
          entries = await readdir(item.abs, { withFileTypes: true });
        } catch {
          return;
        }
        const manifestFile = entries.find((e) => (e.name === '__manifest__.py' || e.name === '__openerp__.py') && e.isFile());
        if (manifestFile !== undefined) {
          const name = basename(item.abs);
          try {
            const text = await readFile(join(item.abs, manifestFile.name), 'utf8');
            const manifest = parseManifestFull(text);
            const existing = modules.get(name);
            if (existing === undefined) {
              modules.set(name, { name, dir: item.abs, rel: item.rel, rootId: root.id, rootLabel: root.label, manifestFile: manifestFile.name, manifest, duplicates: [] });
            } else if (existing.dir !== item.abs) {
              existing.duplicates.push({ rel: item.rel, rootId: root.id, rootLabel: root.label });
            }
          } catch {
          }
          return;
        }
        if (item.depth >= 6) return;
        for (const entry of entries) {
          if (!entry.isDirectory() || SKIP_DIRECTORIES.has(entry.name) || entry.name.startsWith('.')) continue;
          next.push({ abs: join(item.abs, entry.name), rel: item.rel === '' ? entry.name : `${item.rel}/${entry.name}`, depth: item.depth + 1 });
        }
      });
      level = next;
    }
  }
  if (state.manifestCache !== undefined) state.manifestCache.set(key, modules);
  return modules;
}

const XMLID_BUILD_CACHE_VERSION = 2;

function xmlIdCachePaths(state, roots, cacheKey, excludes) {
  const key = createHash('sha1')
    .update([XMLID_BUILD_CACHE_VERSION, cacheKey, ...roots.map((r) => `${r.path}:${[...(excludes.get(r.path) ?? [])].sort().join('|')}`)].join('\u0000'))
    .digest('hex');
  return {
    bin: join(state.options.cacheDir, `xmlid-${key}.bin`),
    manifest: join(state.options.cacheDir, `xmlid-${key}.files.json`),
  };
}

async function loadXmlIdBuild(state, roots, cacheKey, excludes, files) {
  if (!state.options.diskCache) return undefined;
  const paths = xmlIdCachePaths(state, roots, cacheKey, excludes);
  try {
    const manifest = JSON.parse(await readFile(paths.manifest, 'utf8'));
    if (manifest.version !== XMLID_BUILD_CACHE_VERSION || manifest.key !== cacheKey) return undefined;
    if (!Array.isArray(manifest.files) || manifest.files.length !== files.length) return undefined;
    const known = new Map(manifest.files.map((f) => [`${f.rootPath}\u0000${f.rel}`, f]));
    const checks = [];
    for (const file of files) {
      const meta = known.get(`${file.rootPath}\u0000${file.rel}`);
      if (meta === undefined) return undefined;
      checks.push(stat(file.abs)
        .then((info) => info.mtimeMs === meta.mtimeMs && info.size === meta.size && info.ctimeMs === meta.ctimeMs)
        .catch(() => false));
    }
    const results = await Promise.all(checks);
    if (results.some((ok) => !ok)) return undefined;
    return v8.deserialize(await readFile(paths.bin));
  } catch {
    return undefined;
  }
}

async function saveXmlIdBuild(state, roots, cacheKey, excludes, data, fileMetas) {
  if (!state.options.diskCache) return;
  const paths = xmlIdCachePaths(state, roots, cacheKey, excludes);
  try {
    await mkdir(dirname(paths.bin), { recursive: true });
    const binTemp = `${paths.bin}.${process.pid}.tmp`;
    await writeFile(binTemp, v8.serialize(data));
    await rename(binTemp, paths.bin);
    const manifestTemp = `${paths.manifest}.${process.pid}.tmp`;
    await writeFile(manifestTemp, JSON.stringify({
      version: XMLID_BUILD_CACHE_VERSION,
      key: cacheKey,
      files: fileMetas,
    }));
    await rename(manifestTemp, paths.manifest);
  } catch {
  }
}

function lineNumberAt(text, offset) {
  let line = 1;
  for (let i = 0; i < offset && i < text.length; i += 1) {
    if (text.charCodeAt(i) === 10) line += 1;
  }
  return line;
}

function maskXmlComments(text) {
  return text.replace(/<!--[\s\S]*?-->/g, (m) => m.replace(/[^\n]/g, ' '));
}

function parseXmlIdsFromXml(text, meta) {
  const masked = maskXmlComments(text);
  const defs = [];
  const refs = [];
  const qualify = (raw) => {
    const clean = String(raw ?? '').trim();
    if (!clean) return '';
    return clean.includes('.') ? clean : (meta.module ? `${meta.module}.${clean}` : clean);
  };
  const tagRe = /<(record|template|menuitem|act_window|report)\b([^>]*)>/gi;
  let m;
  while ((m = tagRe.exec(masked)) !== null) {
    const tag = m[1].toLowerCase();
    const attrs = m[2];
    const idMatch = /\bid\s*=\s*(['"])([^'"]+)\1/.exec(attrs);
    if (idMatch === null) continue;
    const rawId = idMatch[2].trim();
    if (!rawId) continue;
    const xmlId = qualify(rawId);
    const shortId = rawId.includes('.') ? rawId.slice(rawId.indexOf('.') + 1) : rawId;
    const modelMatch = /\bmodel\s*=\s*(['"])([^'"]+)\1/.exec(attrs);
    let model = modelMatch ? modelMatch[2].trim() : '';
    if (!model) {
      if (tag === 'template') model = 'ir.ui.view';
      else if (tag === 'menuitem') model = 'ir.ui.menu';
      else if (tag === 'act_window') model = 'ir.actions.act_window';
      else if (tag === 'report') model = 'ir.actions.report';
    }
    const line = lineNumberAt(masked, m.index);
    defs.push({
      xmlId,
      shortId,
      model,
      tag,
      module: meta.module,
      file: meta.rel,
      line,
      rootId: meta.rootId,
      rootLabel: meta.rootLabel,
    });
    for (const attrName of ['inherit_id', 'action', 'parent']) {
      const aRe = new RegExp(`\\b${attrName}\\s*=\\s*(['"])([^'"]+)\\1`);
      const am = aRe.exec(attrs);
      if (am !== null) {
        const target = qualify(am[2]);
        if (target && target !== xmlId) {
          refs.push({ target, kind: attrName, owner: xmlId, module: meta.module, file: meta.rel, line });
        }
      }
    }
  }
  const refAttrRe = /\bref\s*=\s*(['"])([A-Za-z0-9_.]+)\1/g;
  while ((m = refAttrRe.exec(masked)) !== null) {
    const target = qualify(m[2]);
    if (target) refs.push({ target, kind: 'ref', owner: '', module: meta.module, file: meta.rel, line: lineNumberAt(masked, m.index) });
  }
  const refCallRe = /\bref\s*\(\s*(['"])([A-Za-z0-9_.]+)\1\s*\)/g;
  while ((m = refCallRe.exec(masked)) !== null) {
    const target = qualify(m[2]);
    if (target) refs.push({ target, kind: 'eval-ref', owner: '', module: meta.module, file: meta.rel, line: lineNumberAt(masked, m.index) });
  }
  const groupsAttrRe = /\bgroups\s*=\s*(['"])([^'"]+)\1/g;
  while ((m = groupsAttrRe.exec(masked)) !== null) {
    const line = lineNumberAt(masked, m.index);
    for (const part of m[2].split(',')) {
      const cleaned = part.trim().replace(/^!/, '');
      const target = qualify(cleaned);
      if (target) refs.push({ target, kind: 'groups', owner: '', module: meta.module, file: meta.rel, line });
    }
  }
  const pctRe = /%\(([A-Za-z0-9_.]+)\)[ds]/g;
  while ((m = pctRe.exec(masked)) !== null) {
    const target = qualify(m[1]);
    if (target) refs.push({ target, kind: 'percent-ref', owner: '', module: meta.module, file: meta.rel, line: lineNumberAt(masked, m.index) });
  }
  return { defs, refs };
}

function parseXmlIdsFromCsv(text, meta) {
  const defs = [];
  const lines = text.split(/\r?\n/);
  if (lines.length < 2) return defs;
  const header = lines[0].replace(/^\uFEFF/, '').split(',').map((h) => h.trim().replace(/^"|"$/g, ''));
  const idIdx = header.indexOf('id');
  if (idIdx < 0) return defs;
  const base = basename(meta.rel).replace(/\.csv$/i, '');
  const model = base.includes('.') ? base : '';
  for (let i = 1; i < lines.length; i += 1) {
    const line = lines[i].trim();
    if (!line) continue;
    const cols = line.split(',');
    const rawId = (cols[idIdx] ?? '').trim().replace(/^"|"$/g, '');
    if (!rawId) continue;
    const xmlId = rawId.includes('.') ? rawId : `${meta.module}.${rawId}`;
    const shortId = rawId.includes('.') ? rawId.slice(rawId.indexOf('.') + 1) : rawId;
    defs.push({
      xmlId,
      shortId,
      model,
      tag: 'csv',
      module: meta.module,
      file: meta.rel,
      line: i + 1,
      rootId: meta.rootId,
      rootLabel: meta.rootLabel,
    });
  }
  return defs;
}

async function ensureXmlIdIndex(state, roots, cacheKey, refresh) {
  let cache = state.xmlIdCache.get(cacheKey);
  if (cache === undefined) {
    cache = { data: null, promise: null };
    state.xmlIdCache.set(cacheKey, cache);
  }
  if (refresh !== true && cache.data !== null) return cache.data;
  if (cache.promise !== null) return cache.promise;
  const promise = (async () => {
    const excludes = new Map(roots.map((r) => [r.path, effectiveExcludes(state, r)]));
    const allFiles = [];
    let truncated = false;
    for (const root of roots) {
      const collected = await collectSecurityFiles(root.path, excludes.get(root.path));
      if (collected.truncated) truncated = true;
      for (const item of collected.files) {
        allFiles.push({ ...item, rootPath: root.path, rootId: root.id, rootLabel: root.label });
      }
    }
    if (refresh !== true) {
      const cached = await loadXmlIdBuild(state, roots, cacheKey, excludes, allFiles);
      if (cached !== undefined) {
        cache.data = cached;
        cache.promise = null;
        return cached;
      }
    }
    const byXmlId = new Map();
    const byShortId = new Map();
    const refsByTarget = new Map();
    const fileMetas = [];
    let defCount = 0;
    let refCount = 0;
    await mapLimit(allFiles, state.options.indexConcurrency, async (item) => {
      let text;
      try {
        const info = await stat(item.abs);
        fileMetas.push({ rootPath: item.rootPath, rel: item.rel, mtimeMs: info.mtimeMs, ctimeMs: info.ctimeMs, size: info.size });
        if (info.size > state.options.maxFileBytes) return;
        text = await readFile(item.abs, 'utf8');
      } catch {
        return;
      }
      if (item.csv) {
        for (const def of parseXmlIdsFromCsv(text, item)) {
          defCount += 1;
          let list = byXmlId.get(def.xmlId);
          if (list === undefined) { list = []; byXmlId.set(def.xmlId, list); }
          list.push(def);
          let sl = byShortId.get(def.shortId);
          if (sl === undefined) { sl = []; byShortId.set(def.shortId, sl); }
          sl.push(def);
        }
        return;
      }
      if (!text.includes('id=') && !text.includes('ref=') && !text.includes('%(')) return;
      const { defs, refs } = parseXmlIdsFromXml(text, item);
      for (const def of defs) {
        defCount += 1;
        let list = byXmlId.get(def.xmlId);
        if (list === undefined) { list = []; byXmlId.set(def.xmlId, list); }
        list.push(def);
        let sl = byShortId.get(def.shortId);
        if (sl === undefined) { sl = []; byShortId.set(def.shortId, sl); }
        sl.push(def);
      }
      for (const ref of refs) {
        refCount += 1;
        let rl = refsByTarget.get(ref.target);
        if (rl === undefined) { rl = []; refsByTarget.set(ref.target, rl); }
        if (rl.length < 200) rl.push(ref);
      }
    });
    const data = {
      byXmlId,
      byShortId,
      refsByTarget,
      stats: { files: allFiles.length, definitions: defCount, references: refCount, truncated, builtAt: new Date().toISOString() },
    };
    cache.data = data;
    cache.promise = null;
    if (fileMetas.length === allFiles.length) {
      await saveXmlIdBuild(state, roots, cacheKey, excludes, data, fileMetas);
    }
    return data;
  })();
  cache.promise = promise;
  promise.catch(() => { cache.promise = null; });
  return promise;
}

function extractHttpRoutes(data) {
  const routes = [];
  for (const method of data.methods ?? []) {
    for (const dec of method.decorators ?? []) {
      const m = /^@(?:[A-Za-z_]\w*\.)?route\s*\(([\s\S]*)\)$/.exec(String(dec).trim());
      if (m === null) continue;
      const body = m[1];
      const paths = [];
      const firstPart = body.split(/,\s*(?=[A-Za-z_]\w*\s*=)/)[0] ?? '';
      for (const hit of firstPart.matchAll(/'([^']+)'|"([^"]+)"/g)) {
        const p = hit[1] ?? hit[2];
        if (p && (p.startsWith('/') || paths.length === 0)) paths.push(p);
      }
      const kwStr = (k) => {
        const km = new RegExp(`\\b${k}\\s*=\\s*(?:'([^']+)'|"([^"]+)")`).exec(body);
        return km ? (km[1] ?? km[2]) : '';
      };
      const kwBool = (k) => {
        const km = new RegExp(`\\b${k}\\s*=\\s*(True|False)\\b`).exec(body);
        return km ? km[1] === 'True' : null;
      };
      const methodsMatch = /\bmethods\s*=\s*\[([^\]]+)\]/.exec(body);
      const httpMethods = methodsMatch ? [...methodsMatch[1].matchAll(/'([^']+)'|"([^"]+)"/g)].map((x) => x[1] ?? x[2]) : [];
      routes.push({
        kind: 'http',
        paths: paths.length > 0 ? paths : ['(dynamic)'],
        type: kwStr('type') || 'http',
        auth: kwStr('auth') || 'user',
        methods: httpMethods,
        csrf: kwBool('csrf'),
        website: kwBool('website'),
        className: method.className,
        method: method.name,
        module: method.module,
        file: method.file,
        line: method.line,
      });
    }
  }
  return routes;
}

async function scanOwlRoutes(state, roots, opts) {
  const { moduleGlobs, onlyInstalled } = opts;
  const collected = await collectModulesAndFiles(state, roots, {
    moduleGlobs,
    categories: new Set(['static']),
    onlyInstalled,
    maxFiles: 12_000,
  });
  const items = [];
  await mapLimit(collected.files, 16, async (file) => {
    if (file.ext !== '.js' && file.ext !== '.xml') return;
    let text;
    try {
      const info = await stat(file.abs);
      if (info.size > MAX_PY_FILE_BYTES) return;
      text = await readFile(file.abs, 'utf8');
    } catch {
      return;
    }
    if (file.ext === '.xml') {
      const re = /\bt-name\s*=\s*(['"])([^'"]+)\1/g;
      let m;
      while ((m = re.exec(text)) !== null) {
        const line = lineNumberAt(text, m.index);
        const tagEnd = text.indexOf('>', m.index);
        const snippet = text.slice(Math.max(0, m.index - 40), tagEnd > m.index ? tagEnd : m.index + 80);
        const inh = /\bt-inherit\s*=\s*(['"])([^'"]+)\1/.exec(snippet);
        items.push({
          kind: 'owl-template',
          name: m[2],
          inherit: inh ? inh[2] : '',
          module: file.module,
          file: file.rel,
          line,
        });
      }
      return;
    }
    const lines = text.split(/\r?\n/);
    for (let i = 0; i < lines.length; i += 1) {
      const line = lines[i];
      const cls = /\bclass\s+([A-Za-z_]\w*)\s+extends\s+([A-Za-z_.]*Component\w*)/.exec(line);
      if (cls !== null) {
        let template = '';
        for (let j = i + 1; j < Math.min(lines.length, i + 15); j += 1) {
          const tm = /\bstatic\s+template\s*=\s*['"]([^'"]+)['"]/.exec(lines[j]);
          if (tm !== null) { template = tm[1]; break; }
        }
        items.push({ kind: 'owl-component', name: cls[1], base: cls[2], template, module: file.module, file: file.rel, line: i + 1 });
        continue;
      }
      const reg = /registry\.category\s*\(\s*['"]([^'"]+)['"]\s*\)\.add\s*\(\s*['"]([^'"]+)['"]/.exec(line);
      if (reg !== null) {
        items.push({ kind: 'owl-registry', category: reg[1], name: reg[2], module: file.module, file: file.rel, line: i + 1 });
        continue;
      }
      const def = /\bodoo\.define\s*\(\s*['"]([^'"]+)['"]/.exec(line);
      if (def !== null) {
        items.push({ kind: 'js-module', name: def[1], module: file.module, file: file.rel, line: i + 1 });
      }
    }
  });
  return items;
}

const ODOO_MAGIC_FIELDS = new Set([
  'id', 'display_name', 'create_uid', 'create_date', 'write_uid', 'write_date', '__last_update',
  'active', 'name', 'company_id', 'currency_id', 'message_ids', 'activity_ids',
]);

async function runStaticLint(host, state, roots, root, opts) {
  const { check, scopeMode, moduleGlobs, modelFilter, onlyInstalled, odooVersion, limit = 200 } = opts;
  const scope = pythonScopeInfo(state, roots, root, scopeMode);
  const findings = [];
  let checked = 0;
  const warnings = [];
  const modOk = (mod) => {
    if (moduleGlobs.length > 0 && !moduleGlobs.some((re) => re.test(mod ?? ''))) return false;
    if (onlyInstalled && installedOf(state, mod) === false) return false;
    return true;
  };

  if (check === 'super') {
    const data = await ensurePythonIndex(state, scope.scoped, scope.key, false);
    const pairs = new Map();
    for (const m of data.methods ?? []) {
      if (m.kind !== 'method' || !m.model) continue;
      if (modelFilter && m.model !== modelFilter) continue;
      const key = `${m.model}\u0000${m.name}`;
      if (!pairs.has(key)) pairs.set(key, { model: m.model, name: m.name, count: 0 });
      pairs.get(key).count += 1;
    }
    for (const pair of pairs.values()) {
      if (pair.count < 2) continue;
      const chain = resolveMethodChain(data, pair.model, pair.name);
      for (const step of chain) {
        if (step.isBase || !modOk(step.module)) continue;
        checked += 1;
        if (step.brokenChain) {
          findings.push({
            code: 'missing-super',
            check: 'super',
            module: step.module,
            model: pair.model,
            method: pair.name,
            xmlId: '',
            file: step.file,
            line: step.line,
            installed: installedOf(state, step.module),
            message: `${step.module}.${step.className}.${pair.name}() overrides ${pair.model}.${pair.name} without calling super()`,
          });
        }
      }
    }
  } else if (check === 'depends') {
    const data = await ensurePythonIndex(state, scope.scoped, scope.key, false);
    const hasFieldOrMixin = (modelName, fieldName) => {
      if (ODOO_MAGIC_FIELDS.has(fieldName)) return true;
      const fields = data.modelFields.get(modelName);
      if (fields?.has(fieldName)) return true;
      const classes = data.byModel.get(modelName) ?? [];
      for (const cls of classes) {
        for (const inh of cls.inherits ?? []) {
          if (inh !== modelName && data.modelFields.get(inh)?.has(fieldName)) return true;
        }
        for (const inhModel of Object.keys(cls.inheritedMap ?? {})) {
          if (data.modelFields.get(inhModel)?.has(fieldName)) return true;
        }
      }
      return false;
    };
    const validatePath = (ownerModel, rawPath) => {
      const parts = rawPath.split('.').map((p) => p.trim()).filter(Boolean);
      let current = ownerModel;
      for (let i = 0; i < parts.length; i += 1) {
        const seg = parts[i];
        if (!data.modelFields.has(current)) return null;
        if (!hasFieldOrMixin(current, seg)) return { model: current, field: seg, path: rawPath };
        if (i < parts.length - 1) {
          const def = data.modelFields.get(current)?.get(seg);
          if (!def?.comodel) return null;
          current = def.comodel;
        }
      }
      return null;
    };
    for (const m of data.methods ?? []) {
      if (m.kind !== 'method' || !m.model || !modOk(m.module)) continue;
      if (modelFilter && m.model !== modelFilter) continue;
      for (const dp of extractDecoratorPaths(m.decorators)) {
        checked += 1;
        const bad = validatePath(m.model, dp.path);
        if (bad !== null) {
          findings.push({
            code: `bad-${dp.kind}-field`,
            check: 'depends',
            module: m.module,
            model: m.model,
            method: m.name,
            xmlId: '',
            file: m.file,
            line: m.line,
            installed: installedOf(state, m.module),
            message: `@api.${dp.kind}('${dp.path}') on ${m.model}.${m.name} references unknown field '${bad.field}' on ${bad.model}`,
          });
        }
      }
    }
    for (const [mName, fields] of data.modelFields ?? []) {
      if (modelFilter && mName !== modelFilter) continue;
      for (const [fName, def] of fields ?? []) {
        if (!modOk(def.module)) continue;
        if (typeof def.attrs?.related === 'string' && def.attrs.related.length > 0) {
          checked += 1;
          const bad = validatePath(mName, def.attrs.related);
          if (bad !== null) {
            findings.push({
              code: 'bad-related-field',
              check: 'depends',
              module: def.module,
              model: mName,
              method: '',
              xmlId: '',
              file: def.file,
              line: def.line,
              installed: installedOf(state, def.module),
              message: `${mName}.${fName} related='${def.attrs.related}' references unknown field '${bad.field}' on ${bad.model}`,
            });
          }
        }
      }
    }
  } else if (check === 'acl') {
    const data = await ensurePythonIndex(state, scope.scoped, scope.key, false);
    const secRoots = scope.scoped;
    const secData = await ensureSecurityIndex(state, secRoots, scope.key, false);
    const modelsWithAcl = new Set();
    for (const row of secData.acl ?? []) modelsWithAcl.add(row.modelKey);
    const seen = new Set();
    for (const cls of data.classes ?? []) {
      if (!cls.nameModel || seen.has(cls.nameModel)) continue;
      if (modelFilter && cls.nameModel !== modelFilter) continue;
      if (!modOk(cls.module)) continue;
      const bases = (cls.bases ?? []).join(' ');
      if (/TransientModel|AbstractModel/.test(bases)) continue;
      if (cls.isAbstract === true || cls.isTransient === true || cls.noRegister === true) continue;
      if (!modelFilter && /^(ir|base|bus|report)\./.test(cls.nameModel)) continue;
      seen.add(cls.nameModel);
      checked += 1;
      const key = cls.nameModel.replaceAll('.', '_').toLowerCase();
      if (!modelsWithAcl.has(key)) {
        findings.push({
          code: 'missing-acl',
          check: 'acl',
          module: cls.module,
          model: cls.nameModel,
          method: '',
          xmlId: '',
          file: cls.file,
          line: cls.line,
          installed: installedOf(state, cls.module),
          message: `concrete model ${cls.nameModel} (class ${cls.name}) has no ir.model.access row`,
        });
      }
    }
  } else if (check === 'xpaths') {
    const targetRoots = scope.scoped;
    const maxViews = Math.min(limit * 2, 300);
    for (const targetRoot of targetRoots) {
      const idx = await ensureIndex(state, targetRoot, false);
      for (const [rel, fileEntry] of idx.entries) {
        if (!modOk(fileEntry.module)) continue;
        for (const view of fileEntry.views ?? []) {
          if (view.mode !== 'extension') continue;
          if (modelFilter && view.model !== modelFilter) continue;
          if (checked >= maxViews) break;
          checked += 1;
          try {
            const comp = await composeView(host, state, roots, targetRoot, view.xmlId, 'chain');
            if (comp !== null && comp.skippedTotal > 0) {
              let resolvedInAll = null;
              const baseStep = (comp.chain ?? [])[0];
              if (baseStep?.xmlId && baseStep.xmlId !== view.xmlId && (comp.skipped ?? []).some((s) => s.reason === 'no-match')) {
                const baseRoot = roots.find((rt) => rt.id === baseStep.rootId) ?? targetRoot;
                try {
                  const allComp = await cachedComputation(
                    state,
                    state.composeCache,
                    state.composeInflight,
                    `${baseRoot.path}\u0000all\u0000${baseStep.xmlId}`,
                    COMPOSE_CACHE_TTL_MS,
                    () => composeView(host, state, roots, baseRoot, baseStep.xmlId, 'all'),
                  );
                  if (allComp !== null) {
                    resolvedInAll = new Set(
                      (allComp.skipped ?? [])
                        .filter((s) => s.xmlId === view.xmlId)
                        .map((s) => `${s.reason}\u0000${s.expr ?? ''}`),
                    );
                  }
                } catch {
                }
              }
              for (const sk of (comp.skipped ?? []).slice(0, 5)) {
                if (resolvedInAll !== null && sk.reason === 'no-match' && !resolvedInAll.has(`${sk.reason}\u0000${sk.expr ?? ''}`)) {
                  continue;
                }
                findings.push({
                  code: 'broken-xpath',
                  check: 'xpaths',
                  module: fileEntry.module,
                  model: view.model ?? '',
                  method: '',
                  xmlId: view.xmlId,
                  file: rel,
                  line: view.line ?? 0,
                  installed: installedOf(state, fileEntry.module),
                  message: `${view.xmlId}: ${sk.reason} on ${sk.expr || '(shorthand)'}`,
                });
              }
            }
          } catch {
          }
        }
        if (checked >= maxViews) break;
      }
    }
  } else if (check === 'version') {
    const targetRoots = scope.scoped;
    const ver = Number(odooVersion);
    if (!Number.isFinite(ver) || ver <= 0) {
      warnings.push('could not detect Odoo version; pass --odoo-version <12|17|18> to run version lint');
    } else {
      const cats = ver <= 12 ? new Set(['models']) : ver >= 17 ? new Set(['views']) : new Set(['models', 'views']);
      const collected = await collectModulesAndFiles(state, targetRoots, { moduleGlobs, categories: cats, onlyInstalled, maxFiles: 4_000 });
      await mapLimit(collected.files, 16, async (file) => {
        let text;
        try {
          const info = await stat(file.abs);
          if (info.size > MAX_PY_FILE_BYTES) return;
          text = await readFile(file.abs, 'utf8');
        } catch {
          return;
        }
        checked += 1;
        const lines = text.split(/\r?\n/);
        if (ver <= 12 && file.ext === '.py') {
          for (let i = 0; i < lines.length; i += 1) {
            const code = lines[i].replace(/#.*$/, '');
            if (/\bapi\.depends_context\b/.test(code)) {
              findings.push({
                code: 'odoo12-depends-context',
                check: 'version',
                module: file.module,
                model: '',
                method: '',
                xmlId: '',
                file: file.rel,
                line: i + 1,
                installed: installedOf(state, file.module),
                message: 'api.depends_context does not exist in Odoo 12',
              });
            }
            if (/\bself(?:\.[A-Za-z_]\w*)*\.count\s*\(\s*\)/.test(code)) {
              findings.push({
                code: 'odoo12-recordset-count',
                check: 'version',
                module: file.module,
                model: '',
                method: '',
                xmlId: '',
                file: file.rel,
                line: i + 1,
                installed: installedOf(state, file.module),
                message: 'recordset.count() does not exist in Odoo 12; use len(rs) or search_count(domain)',
              });
            }
          }
        } else if (ver >= 17 && file.ext === '.xml') {
          const masked = maskXmlComments(text).split(/\r?\n/);
          for (let i = 0; i < masked.length; i += 1) {
            const line = masked[i];
            if (/<tree\b/.test(line)) {
              findings.push({
                code: 'odoo17-tree-tag',
                check: 'version',
                module: file.module,
                model: '',
                method: '',
                xmlId: '',
                file: file.rel,
                line: i + 1,
                installed: installedOf(state, file.module),
                message: '<tree> view tag is deprecated in Odoo 17+/18; use <list>',
              });
            }
            if (/\b(?:attrs|states)\s*=\s*['"]/.test(line)) {
              findings.push({
                code: 'odoo17-attrs-states',
                check: 'version',
                module: file.module,
                model: '',
                method: '',
                xmlId: '',
                file: file.rel,
                line: i + 1,
                installed: installedOf(state, file.module),
                message: 'attrs=/states= view attributes were removed in Odoo 17+; use direct invisible=/readonly=/required= expressions',
              });
            }
          }
        }
      });
    }
  } else {
    throw new EngineError('unknown-lint', 400, `Unknown lint check "${check}". Supported: super, depends, acl, xpaths, version`);
  }

  findings.sort((a, b) => a.file.localeCompare(b.file) || a.line - b.line || a.code.localeCompare(b.code));
  const truncated = findings.length > limit;
  warnings.push(...installStateWarnings(state, onlyInstalled));
  return {
    check,
    checked,
    total: findings.length,
    truncated,
    findings: findings.slice(0, limit),
    warnings,
  };
}

export async function readAction(host, state, action, params) {
  const roots = rootsFor(host, state);
  if (action === 'roots') {
    const payload = {
      roots: roots.map((root) => serializeRoot(state, root)),
      defaultRootId: roots[0]?.id ?? null,
      consoleVersion: CONSOLE_VERSION,
      config: {
        cacheTtlMs: state.options.cacheTtlMs,
        maxFiles: state.options.maxFiles,
        allowEdits: state.options.allowEdits,
        builder: state.options.allowEdits,
        backupOnSave: state.options.backupOnSave,
        builderMeta: state.options.allowEdits ? builderMeta() : null,
        explicitRoots: state.options.roots.map((root) => root.path),
      },
    };
    return payload;
  }

  if (action === 'pybackend') {
    const backend = await pythonBackend(state);
    return {
      configured: state.options.pythonAst !== false,
      bin: state.options.pythonBin,
      workers: state.options.pythonAstWorkers,
      available: backend.kind === 'ast',
      reason: backend.reason ?? '',
      python: backend.python ?? '',
      lastBuild: state.pythonAstStatus,
    };
  }

  const resolved = resolveRoot(roots, params.get('root'));
  if (resolved.error !== undefined) {
    throw new EngineError(resolved.error, resolved.error === 'no-roots' ? 409 : 404, resolved.error === 'no-roots' ? 'No Odoo addons root was detected. Set `roots` in the plugin config.' : 'The requested root is not available.');
  }
  const root = resolved.root;

  if (action === 'index') {
    const refresh = params.get('refresh') === '1';
    const index = await ensureIndex(state, root, refresh);
    const payload = {
      root: { id: root.id, path: root.path, label: root.label, kind: root.kind },
      files: index.files,
      stats: index.stats,
    };
    return payload;
  }

  if (action === 'file') {
    const file = resolveFileUnderRoot(root, params.get('file') ?? '');
    if (file === undefined) {
      throw new EngineError('invalid-file', 400, 'The file path is not a relative XML path inside this root.');
    }
    const index = await ensureIndex(state, root, false);
    const entry = index.entries.get(file.rel);
    if (entry === undefined) {
      throw new EngineError('unknown-file', 404, 'This file is not part of the current view index.');
    }
    try {
      const payload = await readFileDetail(state, root, file, entry);
      return payload;
    } catch (error) {
      const code = typeof error?.code === 'string' ? error.code : 'read-failed';
      throw new EngineError(code, code === 'file-too-large' ? 413 : 404, error instanceof Error ? error.message : 'The file could not be read.');
    }
  }

  if (action === 'module') {
    const moduleName = (params.get('module') ?? '').trim().slice(0, 200);
    if (moduleName.length === 0) {
      throw new EngineError('missing-module', 400, 'A module name is required.');
    }
    const index = await ensureIndex(state, root, false);
    const views = [];
    const fileSet = new Set();
    for (const [rel, entry] of index.entries) {
      if (entry.module !== moduleName) continue;
      fileSet.add(rel);
      for (const view of entry.views) {
        views.push({ file: rel, module: entry.module, group: entry.group, ...viewSummary(view) });
      }
    }
    views.sort((left, right) => left.file.localeCompare(right.file) || left.line - right.line);
    return {
      root: { id: root.id, path: root.path },
      module: moduleName,
      files: fileSet.size,
      total: views.length,
      truncated: views.length > MAX_MODULE_VIEWS,
      views: views.slice(0, MAX_MODULE_VIEWS),
    };
  }

  if (action === 'report') {
    const xmlId = (params.get('xmlId') ?? '').trim().slice(0, 300);
    if (xmlId.length === 0) {
      throw new EngineError('missing-xml-id', 400, 'A template xml id is required.');
    }
    const result = await cachedComputation(
      state,
      state.reportCache,
      state.reportInflight,
      `${root.path}\u0000report\u0000${xmlId}`,
      COMPOSE_CACHE_TTL_MS,
      () => collectReportGraph(host, state, roots, root, xmlId),
    );
    if (result === null) {
      throw new EngineError('unknown-view', 404, 'That template id is not defined in this addons root.');
    }
    return { root: { id: root.id, path: root.path }, ...result };
  }

  if (action === 'pyindex') {
    try {
      const scopeMode = params.get('scope') === 'root' ? 'root' : 'workspace';
      const scope = pythonScopeInfo(state, roots, root, scopeMode);
      const data = await ensurePythonIndex(state, scope.scoped, scope.key, params.get('refresh') === '1');
      const query = (params.get('q') ?? '').trim().slice(0, 200);
      const requestedType = params.get('type') ?? 'all';
      const type = ['all', 'method', 'function', 'model'].includes(requestedType) ? requestedType : 'all';
      const limitValue = Number.parseInt(params.get('limit') ?? '200', 10);
      const limit = Number.isFinite(limitValue) ? Math.min(Math.max(limitValue, 1), 2_000) : 200;
      let result;
      if (query.length === 0 && (type === 'all' || type === 'model')) {
        const items = data.models.slice(0, limit).map((model) => ({
          kind: 'model',
          name: model.name,
          model: model.name,
          module: model.modules[0] ?? '',
          classes: model.classes,
          methodCount: model.methods.length,
          modules: model.modules,
          file: '',
          line: 0,
        }));
        result = { items, total: data.models.length, truncated: data.models.length > limit };
      } else {
        result = searchPython(data, query, type, limit);
      }
      return {
        query,
        type,
        items: result.items,
        total: result.total,
        truncated: result.truncated,
        stats: data.stats,
        approxOrder: true,
        scope: { mode: scope.mode, workspace: scope.workspace, roots: scope.labels },
      };
    } catch (error) {
      if (error instanceof EngineError) throw error;
      throw new EngineError('python-index-failed', 500, error instanceof Error ? error.message : String(error));
    }
  }

  if (action === 'secindex' || action === 'sectrace' || action === 'secrules') {
    try {
      const scopeMode = params.get('scope') === 'root' ? 'root' : 'workspace';
      const scope = pythonScopeInfo(state, roots, root, scopeMode);
      const data = await ensureSecurityIndex(state, scope.scoped, `sec\u0000${scope.key}`, params.get('refresh') === '1');
      const scopeInfo = { mode: scope.mode, workspace: scope.workspace, roots: scope.labels };
      if (action === 'secindex') {
        const query = (params.get('q') ?? '').trim().slice(0, 200);
        const requestedType = params.get('type') ?? 'all';
        const type = ['all', 'group', 'model', 'artifact'].includes(requestedType) ? requestedType : 'all';
        const limitValue = Number.parseInt(params.get('limit') ?? '300', 10);
        const limit = Number.isFinite(limitValue) ? Math.min(Math.max(limitValue, 1), 2_000) : 300;
        const result = searchSecurity(data, query, type, limit);
        return { query, type, ...result, stats: data.stats, errors: data.errors.slice(0, 20), scope: scopeInfo };
      }
      if (action === 'secrules') {
        return {
          rules: data.rules.map((rule) => ({
            xmlId: rule.xmlId, module: rule.module, file: rule.file, line: rule.line, name: rule.name,
            model: modelDisplay(data, rule.modelKey), modelKey: rule.modelKey, domain: rule.domain,
            groups: rule.groups, global: rule.global, active: rule.active, perms: rule.perms,
          })),
          stats: data.stats, scope: scopeInfo,
        };
      }
      const kind = params.get('kind') ?? '';
      const id = (params.get('id') ?? '').trim().slice(0, 300);
      if (id.length === 0 || !['group', 'model', 'artifact'].includes(kind)) {
        throw new EngineError('bad-trace-request', 400, 'kind (group|model|artifact) and id are required.');
      }
      let trace;
      if (kind === 'group') trace = traceGroup(data, id);
      else if (kind === 'artifact') trace = traceArtifact(data, id);
      else {
        trace = traceModel(data, id);
        try {
          const pyScope = pythonScopeInfo(state, roots, root, scopeMode);
          const py = await ensurePythonIndex(state, pyScope.scoped, pyScope.key, false);
          const model = resolveModel(py, trace.model);
          trace.fieldGroups = (model?.fields ?? [])
            .filter((field) => typeof field.attrs?.groups === 'string' && field.attrs.groups.length > 0)
            .map((field) => ({ name: field.name, fieldType: field.fieldType, groups: field.attrs.groups, module: field.module, file: field.file, line: field.line }));
        } catch (error) {
          trace.fieldGroups = [];
          trace.warnings.push({ code: 'python-index-failed', message: `Field-level groups unavailable: ${error instanceof Error ? error.message : String(error)}` });
        }
      }
      if (trace.error !== undefined) {
        throw new EngineError(trace.error, 404, `No ${kind} matches "${id}".`, { error: trace.error, code: trace.error, message: `No ${kind} matches "${id}".`, candidates: trace.candidates ?? [] });
      }
      return { ...trace, stats: data.stats, errors: data.errors.slice(0, 20), scope: scopeInfo };
    } catch (error) {
      if (error instanceof EngineError) throw error;
      throw new EngineError('security-index-failed', 500, error instanceof Error ? error.message : String(error));
    }
  }

  if (action === 'flows') {
    const model = (params.get('model') ?? '').trim().slice(0, 200);
    const field = (params.get('field') ?? '').trim().slice(0, 200);
    if (model.length === 0 || field.length === 0) {
      throw new EngineError('missing-field', 400, 'A model and a field name are required.');
    }
    const requested = Number.parseInt(params.get('maxMethods') ?? '', 10);
    const maxMethods = Number.isFinite(requested) && requested > 0 ? Math.min(requested, 5_000) : 5_000;
    try {
      const scopeMode = params.get('scope') === 'root' ? 'root' : 'workspace';
      const scope = pythonScopeInfo(state, roots, root, scopeMode);
      const data = await ensurePythonIndex(state, scope.scoped, scope.key, false);
      const names = [...new Set(data.methods
        .filter((method) => method.model === model && method.kind === 'method')
        .map((method) => method.name))].sort();
      const flows = await flowRowsForField(state, data, model, field, maxMethods);
      return {
        model,
        field,
        methods: flows.rows,
        analysed: flows.analysed,
        total: flows.total,
        truncated: flows.truncated,
        scope: { mode: scope.mode, workspace: scope.workspace, roots: scope.labels },
        stats: data.stats,
      };
    } catch (error) {
      if (error instanceof EngineError) throw error;
      throw new EngineError('python-flows-failed', 500, error instanceof Error ? error.message : String(error));
    }
  }

  if (action === 'modelflows') {
    const model = (params.get('model') ?? '').trim().slice(0, 200);
    const field = (params.get('field') ?? '').trim().slice(0, 200);
    if (model.length === 0 || field.length === 0) {
      throw new EngineError('missing-field', 400, 'A model and a field name are required.');
    }
    const requested = Number.parseInt(params.get('maxMethods') ?? '', 10);
    const maxMethods = Number.isFinite(requested) && requested > 0 ? Math.min(requested, 5_000) : 5_000;
    try {
      const scopeMode = params.get('scope') === 'root' ? 'root' : 'workspace';
      const scope = pythonScopeInfo(state, roots, root, scopeMode);
      const walked = await collectPythonForRoots(state, scope.scoped);
      const installedSig = state.installedModules === null ? '-' : createHash('sha1').update([...state.installedModules].sort().join(',')).digest('hex');
      const resultParts = ['modelflows', scope.key, model, field, String(maxMethods), params.get('scanWriters') === '1' ? 'w' : '-', onlyInstalledRequested(params) ? 'i' : '-', installedSig, (await pythonBackend(state)).kind];
      const fingerprint = state.options.diskCache ? await fingerprintFiles(walked.files) : '';
      if (state.options.diskCache && params.get('refresh') !== '1') {
        const hit = await loadResultCache(state, resultParts, fingerprint);
        if (hit !== undefined) return { ...hit, indexMode: 'result-cache' };
      }
      let loaded = await loadModelFlowIndex(state, scope, walked, [model]);
      let data = loaded.data;
      let indexMode = loaded.indexMode;
      if (indexMode === 'full-cache') data.stats = { ...data.stats, model, full: true };
      const fields = data.modelFields.get(model);
      if (fields === undefined) {
        throw new EngineError('unknown-model', 404, `model ${model} is not defined in the scanned Python files.`);
      }
      let definition = fields.get(field);
      if (definition === undefined) {
        const near = [...fields.keys()].filter((name) => name.includes(field) || field.includes(name)).slice(0, 8);
        throw new EngineError('unknown-field', 404, `field ${field} is not defined on ${model}${near.length > 0 ? ` (similar: ${near.join(', ')})` : ''}`);
      }
      const comodelName = typeof definition.comodel === 'string' ? definition.comodel : '';
      if (data.stats?.scoped === true && comodelName.length > 0 && data.modelFields.get(comodelName) === undefined) {
        loaded = await loadModelFlowIndex(state, scope, walked, [model, comodelName]);
        data = loaded.data;
        indexMode = loaded.indexMode;
        const widened = data.modelFields.get(model)?.get(field);
        if (widened !== undefined) definition = widened;
      }
      const flows = await flowRowsForField(state, data, model, field, maxMethods);
      let externalWriters = [];
      let externalWriterScan = null;
      if (params.get('scanWriters') === '1') {
        try {
          const scanData = indexMode === 'full-cache' ? data : await ensurePythonIndex(state, scope.scoped, scope.key, false);
          const scan = await externalWritersForField(state, scanData, model, field);
          externalWriters = scan.rows;
          externalWriterScan = { candidates: scan.candidates, scanned: scan.scanned, envMatches: scan.envMatches ?? 0, sqlMatches: scan.sqlMatches ?? 0, truncated: scan.truncated };
        } catch {
          externalWriterScan = { candidates: 0, scanned: 0, envMatches: 0, sqlMatches: 0, truncated: false, failed: true };
        }
      }
      const onlyInstalled = onlyInstalledRequested(params);
      const modelflowWarnings = ['method roles come from static flow analysis (no dynamic access, no helper following)'];
      if (externalWriters.length > 0) {
        modelflowWarnings.push('external writers include relation-field flows, static env[model].write/create/assign, and static cr.execute SQL; dynamic writes remain unscanned');
      }
      if (externalWriterScan?.truncated) modelflowWarnings.push('external writer scan stopped at its candidate cap');
      const definers = (Array.isArray(definition.definers) && definition.definers.length > 0 ? definition.definers : [definition])
        .map((row) => ({
          module: row.module,
          className: row.className ?? '',
          file: row.file,
          line: row.line,
          fieldType: row.fieldType,
          comodel: row.comodel ?? '',
          string: row.string ?? '',
          attrs: row.attrs ?? {},
          inverse: row.inverse ?? '',
          effective: row.file === definition.file && row.line === definition.line,
          installed: installedOf(state, row.module),
        }));
      const keptDefiners = dropUninstalled(definers, onlyInstalled);
      const installedMethods = installAwareRows(state, flows.rows, onlyInstalled);
      const installedWriters = installAwareRows(state, externalWriters, onlyInstalled);
      const relation = relationReport(data, model, field, definition);
      for (const issue of relation.issues) modelflowWarnings.push(`${issue.code}: ${issue.message}`);
      modelflowWarnings.push(...installStateWarnings(state, onlyInstalled));
      const flowResult = {
        model,
        field,
        definition: {
          fieldType: definition.fieldType,
          comodel: definition.comodel,
          string: definition.string,
          attrs: definition.attrs,
          module: definition.module,
          file: definition.file,
          line: definition.line,
          definitions: definition.definitions,
          inverse: definition.inverse ?? '',
          definers: keptDefiners.rows,
        },
        relation,
        computeMethod: definition.attrs?.compute ?? null,
        methods: installedMethods.rows,
        externalWriters: installedWriters.rows,
        externalWriterScan,
        analysed: flows.analysed,
        total: flows.total,
        truncated: flows.truncated,
        filtered: keptDefiners.filtered + installedMethods.filtered + installedWriters.filtered,
        scope: { mode: scope.mode, workspace: scope.workspace, roots: scope.labels },
        stats: data.stats,
        indexMode,
        warnings: modelflowWarnings,
      };
      await saveResultCache(state, resultParts, fingerprint, flowResult);
      return flowResult;
    } catch (error) {
      if (error instanceof EngineError) throw error;
      throw new EngineError('python-flows-failed', 500, error instanceof Error ? error.message : String(error));
    }
  }

  if (action === 'callers') {
    const name = (params.get('name') ?? '').trim().slice(0, 200);
    const model = (params.get('model') ?? '').trim().slice(0, 200);
    if (name.length === 0) {
      throw new EngineError('missing-method', 400, 'A method name is required.');
    }
    const requested = Number.parseInt(params.get('limit') ?? '', 10);
    const limit = Number.isFinite(requested) ? Math.min(Math.max(requested, 1), MAX_CALLER_LIMIT) : DEFAULT_CALLER_LIMIT;
    const onlyInstalled = onlyInstalledRequested(params);
    try {
      const scopeMode = params.get('scope') === 'root' ? 'root' : 'workspace';
      const scope = pythonScopeInfo(state, roots, root, scopeMode);
      const data = await ensurePythonIndex(state, scope.scoped, scope.key, false);
      const indexes = await crossRootIndexes(state, roots, root, scopeMode === 'root');
      const python = pythonCallerRows(data, name, model);
      const views = viewCallerRows(indexes, name, model);
      const serverActions = serverActionCallerRows(indexes, name, model);
      const warnings = [];
      if (python.capped) warnings.push(`the Python scan stopped at ${MAX_CALLER_SCAN} call sites for this name; give a model to narrow it`);
      if (views.truncated) warnings.push('the view index stopped at its file cap; some view buttons are not scanned');
      if (data.stats?.truncated === true) warnings.push('the Python index stopped at its file cap; some python call sites are not scanned');
      if ((data.stats?.failedFiles ?? 0) > 0) warnings.push(`${data.stats.failedFiles} Python file(s) could not be parsed; their call sites are not scanned`);
      if (views.skippedData > 0) warnings.push(`${views.skippedData} data/demo XML file(s) are outside the view index; server actions and buttons declared there are not visible`);
      warnings.push('dynamic dispatch (getattr/eval/env[...]) is not seen');
      warnings.push('XML call sites come from indexed view files only; <function model="..."> declarations in security/menu XML are not scanned');
      const total = python.rows.length + views.rows.length + serverActions.length;
      const items = interleaveRows([python.rows, views.rows, serverActions], limit);
      const installed = installAwareRows(state, items, onlyInstalled);
      warnings.push(...installed.warnings);
      const counts = { python: 0, views: 0, serverActions: 0, uncertain: 0 };
      let uncertainPython = 0;
      let uncertainActions = 0;
      for (const row of installed.rows) {
        if (row.certain === false) counts.uncertain += 1;
        if (row.kind === 'python') {
          counts.python += 1;
          if (row.certain === false) uncertainPython += 1;
        } else if (row.kind === 'view') counts.views += 1;
        else {
          counts.serverActions += 1;
          if (row.certain === false) uncertainActions += 1;
        }
      }
      if (uncertainPython > 0) {
        warnings.push(`${uncertainPython} python caller(s) use an unresolved receiver (a local variable or a service lookup); they are listed with certain=false`);
      }
      if (uncertainActions > 0) {
        warnings.push(`${uncertainActions} server action(s) do not resolve the model they run on; they are listed with certain=false`);
      }
      return {
        model,
        method: name,
        counts,
        items: installed.rows,
        total,
        truncated: total > limit,
        filtered: installed.filtered,
        warnings,
        scope: { mode: scope.mode, workspace: scope.workspace, roots: scope.labels },
        stats: data.stats,
      };
    } catch (error) {
      if (error instanceof EngineError) throw error;
      throw new EngineError('callers-failed', 500, error instanceof Error ? error.message : String(error));
    }
  }

  if (action === 'pymethod') {
    const model = (params.get('model') ?? '').trim().slice(0, 200);
    const name = (params.get('name') ?? '').trim().slice(0, 200);
    const file = (params.get('file') ?? '').trim().slice(0, 500);
    const lineValue = Number.parseInt(params.get('line') ?? '', 10);
    const stepValue = Number.parseInt(params.get('step') ?? '0', 10);
    if (name.length === 0) {
      throw new EngineError('missing-method', 400, 'A method name is required.');
    }
    if (model.length === 0 && file.length === 0) {
      throw new EngineError('missing-model', 400, 'A model (or a file hint) is required.');
    }
    try {
      const scopeMode = params.get('scope') === 'root' ? 'root' : 'workspace';
      const scope = pythonScopeInfo(state, roots, root, scopeMode);
      const data = await ensurePythonIndex(state, scope.scoped, scope.key, false);
      let payload;
      if (model.length > 0) {
        payload = await methodPayload(state, data, {
          model,
          name,
          file,
          line: Number.isFinite(lineValue) ? lineValue : undefined,
          step: Number.isFinite(stepValue) ? stepValue : 0,
          chainOnly: params.get('chainOnly') === '1',
        });
      } else {
        const hint = data.methods.find((method) => method.name === name && method.file === file && (!Number.isFinite(lineValue) || method.line === lineValue));
        payload = hint === undefined ? null : hint.kind === 'function' ? await functionPayload(state, data, hint) : await (async () => {
          const single = { ...data, methods: [hint], byMethod: new Map([[name, [hint]]]) };
          const chain = [{ ...hint }];
          return methodPayload(state, single, { model: hint.model, name, file, line: hint.line, step: 0, single: true }).catch(() => null);
        })();
      }
      if (payload === null) {
        const availableModels = [...new Set((data.byMethod.get(name) ?? []).map((method) => method.model).filter(Boolean))];
        throw new EngineError('unknown-method', 404, 'That method is not defined for the requested model.', { error: 'unknown-method', message: 'That method is not defined for the requested model.', availableModels });
      }
      const onlyInstalled = onlyInstalledRequested(params);
      const installed = installAwareRows(state, payload.chain, onlyInstalled);
      const selected = payload.chain[payload.selectedStep - 1];
      const chain = installed.rows.map((step, index) => ({
        ...step,
        step: index + 1,
        total: installed.rows.length,
        isBase: index === 0,
        isLast: index === installed.rows.length - 1,
      }));
      const selectedAt = selected === undefined ? -1 : chain.findIndex((step) => step.file === selected.file && step.line === selected.line);
      return {
        ...payload,
        chain,
        selectedStep: selectedAt >= 0 ? selectedAt + 1 : 1,
        filtered: installed.filtered,
        warnings: [...payload.warnings, ...installed.warnings],
        scope: { mode: scope.mode, workspace: scope.workspace, roots: scope.labels },
      };
    } catch (error) {
      if (error instanceof EngineError) throw error;
      throw new EngineError('python-method-failed', 500, error instanceof Error ? error.message : String(error));
    }
  }

  if (action === 'pymodel') {
    const model = (params.get('model') ?? '').trim().slice(0, 200);
    if (model.length === 0) {
      throw new EngineError('missing-model', 400, 'A model name is required.');
    }
    try {
      const scopeMode = params.get('scope') === 'root' ? 'root' : 'workspace';
      const scope = pythonScopeInfo(state, roots, root, scopeMode);
      const data = await ensurePythonIndex(state, scope.scoped, scope.key, false);
      const payload = resolveModel(data, model);
      if (payload === null) {
        throw new EngineError('unknown-model', 404, 'That model is not defined in the indexed Python files.', { error: 'unknown-model', message: 'That model is not defined in the indexed Python files.' });
      }
      const onlyInstalled = onlyInstalledRequested(params);
      const fields = annotateInstalled(state, payload.fields.map((field) => (Array.isArray(field.definers)
        ? {
          ...field,
          definers: annotateInstalled(state, field.definers.map((row) => ({
            ...row,
            effective: row.file === field.file && row.line === field.line,
          }))),
        }
        : field)));
      const keptFields = dropUninstalled(fields, onlyInstalled);
      let filtered = keptFields.filtered;
      const methods = [];
      for (const row of payload.methods) {
        const definitions = annotateInstalled(state, row.definitions ?? []);
        const kept = dropUninstalled(definitions, onlyInstalled);
        filtered += kept.filtered;
        if (kept.rows.length === 0) {
          filtered += 1;
          continue;
        }
        methods.push({ ...row, definitions: kept.rows, count: kept.rows.length });
      }
      const keptSources = dropUninstalled(
        annotateInstalled(state, (payload.sources ?? []).map((src) => {
          const owner = scope.scoped.find((candidate) => candidate.path === src.rootPath)
            ?? roots.find((candidate) => candidate.path === src.rootPath)
            ?? root;
          return {
            module: src.module,
            className: src.className,
            file: src.file,
            line: src.line,
            isPrimary: src.isPrimary === true,
            fieldCount: src.fieldCount ?? 0,
            methodCount: src.methodCount ?? 0,
            rootId: owner.id,
            rootLabel: owner.label,
          };
        })),
        onlyInstalled,
      );
      return {
        ...payload,
        fields: keptFields.rows,
        sources: keptSources.rows,
        methods,
        filtered,
        warnings: installStateWarnings(state, onlyInstalled),
        stats: data.stats,
        approxOrder: true,
        scope: { mode: scope.mode, workspace: scope.workspace, roots: scope.labels },
      };
    } catch (error) {
      if (error instanceof EngineError) throw error;
      throw new EngineError('python-model-failed', 500, error instanceof Error ? error.message : String(error));
    }
  }

  if (action === 'pysource') {
    const rel = (params.get('file') ?? '').trim();
    const file = resolvePythonFileUnderRoot(root, rel);
    if (file === undefined) {
      throw new EngineError('invalid-file', 400, 'A valid relative Python file path is required.');
    }
    let info;
    try {
      info = await stat(file.abs);
    } catch {
      throw new EngineError('missing-file', 404, 'This Python file is no longer available.');
    }
    if (!info.isFile()) {
      throw new EngineError('missing-file', 404, 'This path is not a file.');
    }
    if (info.size > MAX_EDIT_SOURCE) {
      throw new EngineError('source-too-large', 413, `This Python file exceeds the ${MAX_EDIT_SOURCE}-byte editor limit.`);
    }
    let rawText;
    try {
      rawText = await readFile(file.abs, 'utf8');
    } catch (error) {
      throw new EngineError('read-failed', 500, error instanceof Error ? error.message : 'The Python file could not be read.');
    }
    const text = rawText.charCodeAt(0) === 0xfeff ? rawText.slice(1) : rawText;
    const lineParam = Number.parseInt(params.get('line') ?? '', 10);
    const eol = text.includes('\r\n') ? '\r\n' : '\n';
    const allLines = text.split(/\r?\n/);
    let section = null;
    if (Number.isFinite(lineParam) && lineParam > 0) {
      const range = pythonSectionRange(allLines, lineParam);
      if (range === null) throw new EngineError('bad-section', 404, 'No code block starts at that line.');
      section = { start: range.start, end: range.end };
    }
    return {
      root: { id: root.id, path: root.path, label: root.label },
      file: file.rel,
      mtimeMs: info.mtimeMs,
      size: info.size,
      lineCount: text.length === 0 ? 0 : allLines.length,
      section,
      source: section === null ? text : allLines.slice(section.start - 1, section.end).join(eol),
    };
  }

  if (action === 'errsearch') {
    const query = (params.get('q') ?? '').trim().slice(0, 200);
    const type = (params.get('type') ?? '').trim().slice(0, 80);
    const model = (params.get('model') ?? '').trim().slice(0, 200);
    const requested = Number.parseInt(params.get('limit') ?? '', 10);
    const limit = Number.isFinite(requested) ? Math.min(Math.max(requested, 1), 500) : 60;
    const onlyInstalled = onlyInstalledRequested(params);
    const scopeMode = params.get('scope') === 'root' ? 'root' : 'workspace';
    const scope = pythonScopeInfo(state, roots, root, scopeMode);
    const data = await ensurePythonIndex(state, scope.scoped, scope.key, false);
    const needle = query.toLowerCase();
    const wantedType = type.toLowerCase();
    const rows = [];
    let total = 0;
    for (const method of data.methods) {
      const raises = Array.isArray(method.raises) ? method.raises : [];
      if (raises.length === 0) continue;
      if (model.length > 0 && method.model !== model) continue;
      for (const raised of raises) {
        const exception = String(raised.exception ?? '');
        if (wantedType.length > 0 && exception.toLowerCase() !== wantedType) continue;
        const message = String(raised.message ?? '');
        if (needle.length > 0 && !`${exception} ${message}`.toLowerCase().includes(needle)) continue;
        total += 1;
        if (rows.length >= limit) continue;
        rows.push({
          model: method.model,
          method: method.name,
          className: method.className,
          exception,
          message,
          translated: raised.translated === true,
          line: raised.line,
          file: method.file,
          module: method.module,
          kind: method.kind,
        });
      }
    }
    const installed = installAwareRows(state, rows, onlyInstalled);
    const warnings = [...installed.warnings];
    if (data.stats?.truncated === true) warnings.push('the Python index stopped at its file cap; some raise statements are not indexed');
    if ((data.stats?.failedFiles ?? 0) > 0) warnings.push(`${data.stats.failedFiles} Python file(s) could not be parsed; their raise statements are not indexed`);
    warnings.push('messages are static: `%` formatting is dropped, computed strings appear as source text');
    return {
      root: { id: root.id, path: root.path },
      items: installed.rows,
      total,
      truncated: total > installed.rows.length,
      backend: data.stats?.backend ?? 'js',
      warnings,
    };
  }

  if (action === 'dupes') {
    const modulesParam = (params.get('modules') ?? '').trim().slice(0, 400);
    const model = (params.get('model') ?? '').trim().slice(0, 200);
    const thresholdValue = Number.parseFloat(params.get('threshold') ?? '');
    const threshold = Number.isFinite(thresholdValue) ? Math.min(1, Math.max(0.2, thresholdValue)) : 0.75;
    const minLinesValue = Number.parseInt(params.get('minLines') ?? '', 10);
    const minLines = Number.isFinite(minLinesValue) ? Math.min(Math.max(minLinesValue, 1), 10_000) : 8;
    const minTokensValue = Number.parseInt(params.get('minTokens') ?? '', 10);
    const minTokens = Number.isFinite(minTokensValue) ? Math.min(Math.max(minTokensValue, 1), 10_000) : 12;
    const requested = Number.parseInt(params.get('limit') ?? '', 10);
    const limit = Number.isFinite(requested) ? Math.min(Math.max(requested, 1), 500) : 40;
    const onlyInstalled = onlyInstalledRequested(params);
    try {
      const scopeMode = params.get('scope') === 'root' ? 'root' : 'workspace';
      const scope = pythonScopeInfo(state, roots, root, scopeMode);
      const data = await ensurePythonIndex(state, scope.scoped, scope.key, false);
      const warnings = [];
      const patterns = moduleGlobMatchers(modulesParam);
      if (modulesParam.length > 0 && patterns.length === 0) warnings.push('no usable module pattern in `modules`; every module was compared');
      const candidates = similarityCandidates(data, { patterns, model: '', minLines, minTokens });
      const clustered = clusterSimilarMethods(candidates, threshold, warnings);
      const rows = [];
      let hiddenByModel = 0;
      for (const cluster of clustered.clusters) {
        if (model.length > 0 && !cluster.members.some((candidate) => candidate.method.model === model)) {
          hiddenByModel += 1;
          continue;
        }
        if (cluster.members.length > MAX_DUPE_CLUSTER_METHODS) {
          warnings.push(`a cluster of ${cluster.members.length} methods was cut to ${MAX_DUPE_CLUSTER_METHODS} rows; narrow the filter to see it whole`);
        }
        rows.push({
          score: cluster.score,
          size: cluster.members.length,
          models: [...new Set(cluster.members.map((candidate) => candidate.method.model))].sort(),
          modules: [...new Set(cluster.members.map((candidate) => candidate.method.module))].sort(),
          methods: cluster.members.slice(0, MAX_DUPE_CLUSTER_METHODS).map((candidate) => ({
            model: candidate.method.model,
            name: candidate.method.name,
            module: candidate.method.module,
            file: candidate.method.file,
            line: candidate.method.line,
            lines: candidate.lines,
            tokens: candidate.tokens,
          })),
        });
      }
      if (hiddenByModel > 0) warnings.push(`${hiddenByModel} cluster(s) without a ${model} method were hidden; --model filters the report, not the comparison`);
      rows.sort((left, right) => right.score - left.score
        || right.size - left.size
        || String(left.methods[0]?.file).localeCompare(String(right.methods[0]?.file))
        || String(left.methods[0]?.line).localeCompare(String(right.methods[0]?.line)));
      const total = rows.length;
      const clusters = [];
      let filtered = 0;
      for (const row of rows.slice(0, limit)) {
        const installed = installAwareRows(state, row.methods, onlyInstalled);
        filtered += installed.filtered;
        if (onlyInstalled && installed.rows.length < 2) {
          filtered += installed.rows.length;
          continue;
        }
        clusters.push({
          ...row,
          size: installed.rows.length,
          models: [...new Set(installed.rows.map((method) => method.model))].sort(),
          modules: [...new Set(installed.rows.map((method) => method.module))].sort(),
          methods: installed.rows,
        });
      }
      warnings.push(...installStateWarnings(state, onlyInstalled));
      return {
        threshold,
        minLines,
        minTokens,
        compared: candidates.length,
        candidates: clustered.evaluated,
        clusters,
        total,
        truncated: total > limit,
        filtered,
        warnings,
        scope: { mode: scope.mode, workspace: scope.workspace, roots: scope.labels },
        stats: data.stats,
      };
    } catch (error) {
      if (error instanceof EngineError) throw error;
      throw new EngineError('dupes-failed', 500, error instanceof Error ? error.message : String(error));
    }
  }

  if (action === 'similar') {
    const model = (params.get('model') ?? '').trim().slice(0, 200);
    const name = (params.get('name') ?? '').trim().slice(0, 200);
    if (model.length === 0) {
      throw new EngineError('missing-model', 400, 'A model name is required.');
    }
    if (name.length === 0) {
      throw new EngineError('missing-method', 400, 'A method name is required.');
    }
    const thresholdValue = Number.parseFloat(params.get('threshold') ?? '');
    const threshold = Number.isFinite(thresholdValue) ? Math.min(1, Math.max(0.2, thresholdValue)) : 0.5;
    const requested = Number.parseInt(params.get('limit') ?? '', 10);
    const limit = Number.isFinite(requested) ? Math.min(Math.max(requested, 1), 200) : 10;
    const onlyInstalled = onlyInstalledRequested(params);
    try {
      const scopeMode = params.get('scope') === 'root' ? 'root' : 'workspace';
      const scope = pythonScopeInfo(state, roots, root, scopeMode);
      const data = await ensurePythonIndex(state, scope.scoped, scope.key, false);
      const chain = resolveMethodChain(data, model, name);
      if (chain.length === 0) {
        throw new EngineError('unknown-method', 404, 'That method is not defined for the requested model.', { error: 'unknown-method', message: 'That method is not defined for the requested model.' });
      }
      const warnings = [];
      const signatures = chain
        .filter((step) => Array.isArray(step.shingles) && step.shingles.length > 0)
        .map((step) => new Set(step.shingles));
      if (signatures.length < chain.length) {
        warnings.push(`${chain.length - signatures.length} definition(s) of ${model}.${name} are too short to compare`);
      }
      const candidates = similarityCandidates(data, { patterns: [], model: '', minLines: 0, minTokens: 1 })
        .filter((candidate) => !(candidate.method.model === model && candidate.method.name === name));
      const scored = [];
      for (const candidate of candidates) {
        let score = 0;
        for (const signature of signatures) score = Math.max(score, shingleScore(signature, candidate.shingleSet));
        if (score < threshold) continue;
        scored.push({
          model: candidate.method.model,
          name: candidate.method.name,
          module: candidate.method.module,
          file: candidate.method.file,
          line: candidate.method.line,
          score,
          lines: candidate.lines,
          tokens: candidate.tokens,
        });
      }
      scored.sort((left, right) => right.score - left.score
        || left.model.localeCompare(right.model)
        || left.name.localeCompare(right.name));
      const total = scored.length;
      const installed = installAwareRows(state, scored.slice(0, limit), onlyInstalled);
      if (installed.rows.length === 0) warnings.push(`no other method reaches the ${threshold.toFixed(2)} threshold; lower --threshold to widen the search`);
      warnings.push(...installed.warnings);
      return {
        model,
        method: name,
        matches: installed.rows,
        compared: candidates.length,
        total,
        truncated: total > limit,
        filtered: installed.filtered,
        warnings,
        scope: { mode: scope.mode, workspace: scope.workspace, roots: scope.labels },
        stats: data.stats,
      };
    } catch (error) {
      if (error instanceof EngineError) throw error;
      throw new EngineError('similar-failed', 500, error instanceof Error ? error.message : String(error));
    }
  }

  if (action === 'fields') {
    const model = (params.get('model') ?? '').trim().slice(0, 200);
    if (model.length === 0) {
      throw new EngineError('missing-model', 400, 'A model name is required.');
    }
    const builderModule = (params.get('module') ?? '').trim().slice(0, 200);
    let closure;
    if (builderModule.length > 0) {
      try {
        const into = params.get('into') ?? '';
        let addonsDir = root.path;
        if (into.trim().length > 0) {
          addonsDir = resolveRelativeDir(root, into.trim()) ?? root.path;
        } else if (/^[a-z][a-z0-9_]{0,63}$/.test(builderModule)) {
          const found = await locateModule([root], builderModule);
          if (found.length === 1) addonsDir = found[0];
        }
        const dependsParam = (params.get('depends') ?? '')
          .split(',')
          .map((entry) => entry.trim())
          .filter((entry) => entry.length > 0)
          .slice(0, 40);
        const spec = { module: builderModule, ...(dependsParam.length > 0 ? { createModule: { depends: dependsParam } } : {}) };
        const existing = await readPlanContext(addonsDir, spec);
        closure = await dependsClosure(roots, spec, existing);
      } catch (error) {
        if (error instanceof ApplyError) {
          throw new EngineError(error.code, applyErrorStatus(error.code), error.message);
        }
        throw error;
      }
    }
    try {
      const scopeMode = params.get('scope') === 'root' ? 'root' : 'workspace';
      const scope = pythonScopeInfo(state, roots, root, scopeMode);
      const data = await ensurePythonIndex(state, scope.scoped, scope.key, false);
      const payload = resolveModel(data, model);
      if (payload === null) {
        throw new EngineError('unknown-model', 404, 'That model is not defined in the indexed Python files.');
      }
      const requested = (params.get('names') ?? '')
        .split(',')
        .map((entry) => entry.trim())
        .filter((entry) => /^[A-Za-z_]\w*$/.test(entry))
        .slice(0, 240);
      const wanted = new Set(requested);
      const rows = [];
      for (const field of payload.fields) {
        if (wanted.size > 0 && !wanted.has(field.name)) continue;
        rows.push({
          name: field.name,
          fieldType: field.fieldType,
          comodel: field.comodel,
          string: field.string,
          selection: parseSelectionLiteral(field.attrs?.selection),
          ...(builderModule.length > 0 ? { module: field.module ?? '', modules: field.modules ?? [], definitions: field.definitions ?? 1 } : {}),
        });
      }
      const seen = new Set(rows.map((row) => row.name));
      const classified = closure === undefined
        ? rows
        : classifyFields(rows.map((row) => ({ ...row, type: row.fieldType })), closure);
      return {
        root: { id: root.id, path: root.path },
        model,
        fieldCount: classified.length,
        fields: classified,
        missing: requested.filter((name) => !seen.has(name)),
        mixins: payload.mixins ?? [],
        builderModule: builderModule.length > 0 ? builderModule : null,
        scope: { mode: scope.mode, workspace: scope.workspace, roots: scope.labels },
      };
    } catch (error) {
      if (error instanceof EngineError) throw error;
      throw new EngineError('python-model-failed', 500, error instanceof Error ? error.message : String(error));
    }
  }

  if (action === 'search') {
    const query = (params.get('q') ?? '').slice(0, MAX_QUERY_LENGTH).trim();
    if (query.length === 0) {
      throw new EngineError('missing-query', 400, 'A search query is required.');
    }
    const type = (params.get('type') ?? '').trim().toLowerCase();
    const onlyInstalled = onlyInstalledRequested(params);
    if (params.get('scope') === 'workspace') {
      const parts = [];
      const errors = [];
      for (const candidate of workspaceRoots(roots, root)) {
        try {
          const index = await ensureIndex(state, candidate, false);
          parts.push({ root: candidate, index, ...searchIndex(index, query, type, MAX_SEARCH_RESULTS, state.globalTypes) });
        } catch (error) {
          errors.push({ root: candidate.label, message: error instanceof Error ? error.message : String(error) });
        }
      }
      const merged = [];
      for (const part of parts) {
        for (const item of part.items) merged.push({ ...item, rootId: part.root.id, rootLabel: part.root.label });
      }
      merged.sort((left, right) => right.score - left.score || String(left.xmlId).localeCompare(String(right.xmlId)));
      const total = parts.reduce((sum, part) => sum + part.total, 0);
      const installed = installAwareRows(state, merged.slice(0, MAX_SEARCH_RESULTS), onlyInstalled);
      const warnings = [...installed.warnings];
      if (errors.length > 0) warnings.push(`${errors.length} addons root(s) could not be indexed for this search; see errors`);
      return {
        root: { id: root.id, path: root.path },
        scope: { mode: 'workspace', workspace: root.workspaceLabel ?? '', roots: parts.map((part) => part.root.label) },
        items: installed.rows,
        total,
        truncated: merged.length > MAX_SEARCH_RESULTS || parts.some((part) => part.truncated),
        filtered: installed.filtered,
        warnings,
        errors,
        indexHealth: {
          truncated: parts.some((part) => part.index.stats.truncated === true),
          failed: parts.reduce((sum, part) => sum + (part.index.stats.failed ?? 0), 0),
        },
      };
    }
    const index = await ensureIndex(state, root, false);
    const result = searchIndex(index, query, type, MAX_SEARCH_RESULTS, state.globalTypes);
    const installed = installAwareRows(state, result.items, onlyInstalled);
    return {
      root: { id: root.id, path: root.path },
      items: installed.rows,
      total: result.total,
      truncated: result.truncated,
      filtered: installed.filtered,
      warnings: installed.warnings,
      indexHealth: { truncated: index.stats.truncated === true, failed: index.stats.failed ?? 0 },
    };
  }

  if (action === 'compose') {
    const xmlId = (params.get('xmlId') ?? '').trim().slice(0, 300);
    if (xmlId.length === 0) {
      throw new EngineError('missing-xml-id', 400, 'A view xml id is required.');
    }
    const mode = (params.get('mode') ?? 'chain').toLowerCase() === 'all' ? 'all' : 'chain';
    const composition = await cachedComputation(
      state,
      state.composeCache,
      state.composeInflight,
      `${root.path}\u0000${mode}\u0000${xmlId}`,
      COMPOSE_CACHE_TTL_MS,
      () => composeView(host, state, roots, root, xmlId, mode),
    );
    if (composition === null) {
      throw new EngineError('unknown-view', 404, 'That view id is not defined in this addons root.');
    }
    const xpathExpr = (params.get('xpath') ?? '').trim().slice(0, MAX_XPATH_EXPR);
    if (xpathExpr.length > 0) {
      if (parseLocator(xpathExpr) === null && !/^\(\s*[\s\S]+?\s*\)\s*\[\s*(\d+|last\(\))\s*\]$/.test(xpathExpr)) {
        throw new EngineError('bad-xpath', 400, `Unsupported or invalid xpath expression: ${xpathExpr}`);
      }
      const matches = composition.composed ? evaluateLocator(composition.composed, xpathExpr) : [];
      const sliced = matches.length === 1
        ? matches[0].node
        : matches.length > 1
          ? { tag: 'xpath-matches', attrs: { expr: xpathExpr, count: String(matches.length) }, children: matches.map((m) => m.node), text: '' }
          : null;
      const warnings = [...(composition.warnings ?? [])];
      if (matches.length === 0) warnings.push(`xpath "${xpathExpr}" matched 0 nodes in the composed arch`);
      return {
        root: { id: root.id, path: root.path },
        ...composition,
        composed: sliced,
        xpathFilter: { expr: xpathExpr, matches: matches.length },
        warnings,
      };
    }
    return { root: { id: root.id, path: root.path }, ...composition };
  }

  if (action === 'related') {
    const xmlId = (params.get('xmlId') ?? '').trim().slice(0, 300);
    if (xmlId.length === 0) {
      throw new EngineError('missing-xml-id', 400, 'A view xml id is required.');
    }
    const indexes = await crossRootIndexes(state, roots, root, params.get('scope') === 'root');
    const payload = relatedIndex(indexes, xmlId, state.globalTypes);
    if (payload.target === null) {
      const skippedData = indexes.reduce((total, entry) => total + (entry.index.stats.skippedData ?? 0), 0);
      throw new EngineError('unknown-view', 404, skippedData > 0
        ? `That view id is not in the view index; ${skippedData} data/demo XML file(s) are outside it.`
        : 'That view id is not defined in the indexed addons roots.');
    }
    const onlyInstalled = onlyInstalledRequested(params);
    const installed = installAwareRows(state, payload.children, onlyInstalled);
    return {
      root: { id: root.id, path: root.path },
      ...payload,
      target: annotateInstalled(state, [payload.target])[0],
      children: installed.rows,
      filtered: installed.filtered,
      warnings: installed.warnings,
    };
  }

  if (action === 'inheritors') {
    const xmlId = (params.get('xmlId') ?? '').trim().slice(0, 300);
    if (xmlId.length === 0) {
      throw new EngineError('missing-xml-id', 400, 'A view xml id is required.');
    }
    const indexes = await crossRootIndexes(state, roots, root, params.get('scope') === 'root');
    let target = null;
    for (const entry of indexes) {
      const found = findView(entry.index, xmlId);
      if (found !== null) {
        target = { ...found, rootPath: entry.rootPath };
        break;
      }
    }
    if (target === null) {
      const skippedData = indexes.reduce((total, entry) => total + (entry.index.stats.skippedData ?? 0), 0);
      throw new EngineError('unknown-view', 404, skippedData > 0
        ? `That view id is not in the view index; ${skippedData} data/demo XML file(s) are outside it.`
        : 'That view id is not defined in the indexed addons roots.');
    }
    const { entries, capped } = collectDescendants(state, target.view.xmlId);
    let skippedDataFiles = 0;
    for (const entry of indexes) skippedDataFiles += entry.index.stats.skippedData ?? 0;
    const onlyInstalled = onlyInstalledRequested(params);
    const installed = installAwareRows(state, entries.map((location) => ({
      ...viewSummary(location.view),
      file: location.file,
      module: location.module,
      group: location.group,
      rootId: encodeRootId(location.rootPath),
    })), onlyInstalled);
    return {
      root: { id: root.id, path: root.path },
      targetRootId: encodeRootId(target.rootPath),
      target: { file: target.file, module: target.module, group: target.group, ...viewSummary(target.view) },
      inheritors: installed.rows,
      total: entries.length,
      capped,
      skippedDataFiles,
      filtered: installed.filtered,
      warnings: installed.warnings,
    };
  }

  if (action === 'actions') {
    const query = (params.get('q') ?? '').slice(0, MAX_QUERY_LENGTH).trim();
    const modelFilter = (params.get('model') ?? '').trim().slice(0, 200);
    const kind = params.get('kind') === 'windowView' ? 'windowView' : '';
    const limitValue = Number.parseInt(params.get('limit') ?? String(MAX_ACTIONS_RESULTS), 10);
    const limit = Number.isFinite(limitValue) ? Math.min(Math.max(limitValue, 1), 1_000) : MAX_ACTIONS_RESULTS;
    const onlyInstalled = onlyInstalledRequested(params);
    if (params.get('scope') === 'workspace') {
      const parts = [];
      const errors = [];
      for (const candidate of workspaceRoots(roots, root)) {
        try {
          const index = await ensureIndex(state, candidate, false);
          const joined = collectIndexActions(index);
          const lookup = buildViewRefLookup(index);
          const rows = joined.actions.map((row) => actionSummary(row, state, lookup, candidate.id));
          parts.push({ root: candidate, index, joined, result: searchActions(rows, query, modelFilter, kind) });
        } catch (error) {
          errors.push({ root: candidate.label, message: error instanceof Error ? error.message : String(error) });
        }
      }
      const merged = [];
      for (const part of parts) {
        for (const item of part.result.items) merged.push({ ...item, rootId: part.root.id, rootLabel: part.root.label });
      }
      merged.sort((left, right) => right.score - left.score
        || String(left.module).localeCompare(String(right.module))
        || String(left.xmlId).localeCompare(String(right.xmlId)));
      const total = parts.reduce((sum, part) => sum + part.result.total, 0);
      const installed = installAwareRows(state, merged.slice(0, limit), onlyInstalled);
      const warnings = [...installed.warnings];
      if (errors.length > 0) warnings.push(`${errors.length} addons root(s) could not be indexed for this search; see errors`);
      return {
        root: { id: root.id, path: root.path },
        scope: { mode: 'workspace', workspace: root.workspaceLabel ?? '', roots: parts.map((part) => part.root.label) },
        query,
        model: modelFilter,
        kind,
        items: installed.rows,
        total,
        truncated: merged.length > limit || parts.some((part) => part.result.truncated),
        filtered: installed.filtered,
        warnings,
        errors,
        actionCount: parts.reduce((sum, part) => sum + part.joined.total, 0),
        linkCount: parts.reduce((sum, part) => sum + part.joined.links.length, 0),
      };
    }
    const index = await ensureIndex(state, root, false);
    const joined = collectIndexActions(index);
    const lookup = buildViewRefLookup(index);
    const rows = joined.actions.map((row) => actionSummary(row, state, lookup, root.id));
    const result = searchActions(rows, query, modelFilter, kind);
    const installed = installAwareRows(state, result.items.slice(0, limit), onlyInstalled);
    return {
      root: { id: root.id, path: root.path },
      query,
      model: modelFilter,
      kind,
      items: installed.rows,
      total: result.total,
      truncated: result.total > limit,
      filtered: installed.filtered,
      warnings: installed.warnings,
      actionCount: joined.total,
      linkCount: joined.links.length,
    };
  }

  if (action === 'action') {
    const xmlId = (params.get('xmlId') ?? '').trim().slice(0, 300);
    if (xmlId.length === 0) {
      throw new EngineError('missing-xml-id', 400, 'An action xml id is required.');
    }
    const index = await ensureIndex(state, root, false);
    const joined = collectIndexActions(index);
    const exact = joined.actions.find((row) => row.xmlId === xmlId)
      ?? joined.actions.find((row) => row.id === xmlId)
      ?? joined.actions.find((row) => shortIdOf(row.xmlId) === xmlId);
    if (exact === undefined) {
      throw new EngineError('unknown-action-record', 404, 'That window action is not defined in this addons root.');
    }
    let summary = actionSummary(exact, state, buildViewRefLookup(index), root.id);
    if (summary.views.some((view) => view.viewRef.length > 0 && view.found !== true)) {
      for (const candidate of roots) {
        if (candidate.path === root.path) continue;
        if (state.indexCache.get(candidate.path)?.data !== undefined) continue;
        try {
          await ensureIndex(state, candidate, false);
        } catch {
        }
      }
      summary = actionSummary(exact, state, buildViewRefLookup(index), root.id);
    }
    let fields = {};
    let recordSource = '';
    let recordFields = null;
    const fieldOrigins = {};
    const sources = [];
    const definitions = Array.isArray(exact.definitions) && exact.definitions.length > 0
      ? exact.definitions
      : [{ module: exact.module, file: exact.file }];
    const ordered = definitions.filter((definition) => definition.file !== exact.file)
      .concat(definitions.filter((definition) => definition.file === exact.file));
    const seenFiles = new Set();
    for (const definition of ordered.slice(0, 12)) {
      if (seenFiles.has(definition.file)) continue;
      seenFiles.add(definition.file);
      const file = resolveFileUnderRoot(root, definition.file);
      const entry = index.entries.get(definition.file);
      if (file === undefined || entry === undefined) continue;
      try {
        const detail = await readFileDetail(state, root, file, entry);
        const raw = (detail.actions ?? []).find((action) => action.xmlId === exact.xmlId || action.id === exact.id);
        if (raw !== undefined && raw.fields !== null && typeof raw.fields === 'object') {
          fields = { ...fields, ...raw.fields };
          for (const name of Object.keys(raw.fields)) fieldOrigins[name] = `${definition.module}/${definition.file}`;
        }
        if (raw !== undefined && typeof raw.sourceRaw === 'string' && raw.sourceRaw.length > 0) {
          const source = {
            module: definition.module,
            file: definition.file,
            line: definition.line,
            patch: definition.file !== exact.file,
            mtimeMs: typeof detail.mtimeMs === 'number' ? detail.mtimeMs : null,
            size: typeof detail.size === 'number' ? detail.size : null,
            source: raw.sourceRaw,
          };
          sources.push(source);
          if (definition.file === exact.file) {
            recordSource = raw.sourceRaw;
            recordFields = scanRecordFields(raw.sourceRaw);
          }
        }
      } catch {
      }
    }
    sources.sort((left, right) => Number(left.patch) - Number(right.patch) || left.file.localeCompare(right.file));
    const primaryEntry = index.entries.get(exact.file);
    return {
      root: { id: root.id, path: root.path },
      action: {
        ...summary,
        fields,
        fieldOrigins,
        sources,
        source: recordSource,
        recordFields: recordFields === null
          ? null
          : {
            ok: recordFields.ok,
            selfClosing: recordFields.selfClosing,
            openEnd: recordFields.openEnd,
            closeStart: recordFields.closeStart,
            fields: recordFields.fields.map((field) => ({
              name: field.name,
              attrs: field.attrs,
              start: field.start,
              end: field.end,
              innerStart: field.innerStart,
              innerEnd: field.innerEnd,
              selfClosing: field.selfClosing,
              hasChildElements: field.hasChildElements,
            })),
          },
        version: {
          file: exact.file,
          mtimeMs: typeof primaryEntry?.mtimeMs === 'number' ? primaryEntry.mtimeMs : null,
          size: typeof primaryEntry?.size === 'number' ? primaryEntry.size : null,
        },
      },
    };
  }

  if (action === 'xpath') {
    try {
      const payload = await computeXPathPayload(host, state, roots, root, {
        xmlId: params.get('xmlId') ?? '',
        expr: params.get('expr') ?? '',
        mode: params.get('mode') ?? 'base',
        payload: params.get('payload') ?? '',
      });
      return { root: { id: root.id, path: root.path }, ...payload };
    } catch (error) {
      if (error instanceof RequestError) {
        throw new EngineError(error.code, error.status, error.message);
      }
      throw new EngineError('xpath-failed', 500, error instanceof Error ? error.message : 'The locator could not be evaluated.');
    }
  }

  if (action === 'xpathbase') {
    const xmlId = (params.get('xmlId') ?? '').trim().slice(0, 300);
    if (xmlId.length === 0) {
      throw new EngineError('missing-xml-id', 400, 'A view xml id is required.');
    }
    const mode = params.get('mode') === 'own' ? 'own' : 'base';
    const index = await ensureIndex(state, root, false);
    const target = findView(index, xmlId);
    if (target === null) {
      throw new EngineError('unknown-view', 404, 'That view id is not defined in this addons root.');
    }
    const location = { rootPath: root.path, module: target.module, file: target.file, view: target.view };
    const resolved = await resolveXPathTree(state, roots, location, mode);
    return {
      root: { id: root.id, path: root.path },
      target: { ...viewSummary(target.view), file: target.file, module: target.module, rootId: root.id },
      mode,
      scope: resolved.scope,
      baseXmlId: resolved.baseXmlId,
      missingBase: resolved.missingBase,
      complete: resolved.complete,
      tree: resolved.tree,
    };
  }

  if (action === 'triggers') {
    const model = (params.get('model') ?? '').trim().slice(0, 200);
    const field = (params.get('field') ?? '').trim().slice(0, 200);
    if (model.length === 0 || field.length === 0) {
      throw new EngineError('missing-field', 400, 'A model and a field name are required.');
    }
    const rawDepthStr = params.get('depth');
    let maxDepth = 3;
    if (rawDepthStr !== null && rawDepthStr !== '') {
      const parsed = Number.parseInt(rawDepthStr, 10);
      if (!/^\d+$/.test(rawDepthStr.trim()) || !Number.isFinite(parsed) || parsed < 1 || parsed > 6) {
        throw new EngineError('bad-depth', 400, `depth must be an integer between 1 and 6 (got "${rawDepthStr}")`);
      }
      maxDepth = parsed;
    }
    const scopeMode = params.get('scope') === 'root' ? 'root' : 'workspace';
    const scope = pythonScopeInfo(state, roots, root, scopeMode);
    const data = await ensurePythonIndex(state, scope.scoped, scope.key, params.get('refresh') === '1');
    const fields = data.modelFields.get(model);
    if (fields === undefined) {
      throw new EngineError('unknown-model', 404, `model ${model} is not defined in the scanned Python files.`);
    }
    if (fieldDefWithMixins(data, model, field) === undefined) {
      const near = [...fields.keys()].filter((name) => name.includes(field) || field.includes(name)).slice(0, 8);
      throw new EngineError('unknown-field', 404, `field ${field} is not defined on ${model}${near.length > 0 ? ` (similar: ${near.join(', ')})` : ''}`);
    }
    const onlyInstalled = onlyInstalledRequested(params);
    const globs = compileModuleGlobs(params.get('module') ?? '');
    const traced = traceFieldTriggers(state, data, model, field, maxDepth, onlyInstalled);
    const items = globs.length > 0 ? traced.rows.filter((row) => globs.some((re) => re.test(row.module ?? ''))) : traced.rows;
    const rawLimit = Number.parseInt(params.get('limit') ?? '200', 10);
    const limit = Number.isFinite(rawLimit) && rawLimit > 0 ? Math.min(rawLimit, 1_000) : 200;
    return {
      model,
      field,
      maxDepth,
      total: items.length,
      truncated: items.length > limit,
      counts: traced.counts,
      items: items.slice(0, limit),
      filtered: traced.filtered,
      scope: { mode: scope.mode, workspace: scope.workspace, roots: scope.labels },
      warnings: traced.warnings,
    };
  }

  if (action === 'grep') {
    const rawPattern = (params.get('q') ?? '').slice(0, 300);
    if (rawPattern.length === 0) {
      throw new EngineError('missing-pattern', 400, 'A search pattern is required.');
    }
    const fixed = params.get('fixed') === '1';
    const ignoreCase = params.get('ignoreCase') === '1';
    const source = fixed ? rawPattern.replace(/[.*+?^${}()|[\]\\]/g, '\\$&') : rawPattern;
    let re;
    try {
      re = new RegExp(source, ignoreCase ? 'i' : '');
    } catch (error) {
      throw new EngineError('bad-regex', 400, `Invalid regex "${rawPattern}": ${error instanceof Error ? error.message : String(error)}`);
    }
    const rawLimit = Number.parseInt(params.get('limit') ?? '80', 10);
    const limit = Number.isFinite(rawLimit) && rawLimit > 0 ? Math.min(rawLimit, 500) : 80;
    const scopeMode = params.get('scope') === 'root' ? 'root' : 'workspace';
    const scopeRoots = pythonScopeInfo(state, roots, root, scopeMode).scoped;
    const onlyInstalled = onlyInstalledRequested(params);
    const moduleGlobs = compileModuleGlobs(params.get('module') ?? '');
    const rawIn = (params.get('in') ?? 'all').trim();
    const categories = new Set(rawIn.split(',').map((s) => s.trim().toLowerCase()).filter(Boolean));
    const modelFilter = (params.get('model') ?? '').trim();
    const collected = await collectModulesAndFiles(state, scopeRoots, { moduleGlobs, categories, onlyInstalled });
    const hits = [];
    let filesScanned = 0;
    let filesMatched = 0;
    let truncated = collected.truncated;
    const perFile = new Array(collected.files.length);
    await mapLimit(collected.files, 16, async (file, idx) => {
      if (hits.length >= limit) return;
      let text;
      try {
        const info = await stat(file.abs);
        if (info.size > MAX_PY_FILE_BYTES) return;
        text = await readFile(file.abs, 'utf8');
      } catch {
        return;
      }
      if (text.includes('\u0000')) return;
      if (modelFilter.length > 0 && !text.includes(modelFilter)) return;
      filesScanned += 1;
      if (!re.test(text)) return;
      const lines = text.split(/\r?\n/);
      const matched = [];
      for (let i = 0; i < lines.length; i += 1) {
        if (!re.test(lines[i])) continue;
        const context = grepLineContext(lines, i, file.ext, file.module);
        if (modelFilter.length > 0 && file.ext === '.py' && context.includes('.')) {
          const ctxOwner = context.replace(/\.[A-Za-z_]\w*$/, '');
          const isDottedModel = /^[a-z][a-z0-9_]*(\.[a-z0-9_]+)+$/.test(ctxOwner) || /^[a-z][a-z0-9_]*(\.[a-z0-9_]+)+$/.test(context);
          if (isDottedModel && context !== modelFilter && !context.startsWith(`${modelFilter}.`)) continue;
        }
        matched.push({
          module: file.module,
          installed: installedOf(state, file.module),
          rootId: file.rootId,
          rootLabel: file.rootLabel,
          category: file.category,
          file: file.rel,
          line: i + 1,
          context,
          text: lines[i].trim().slice(0, 240),
        });
        if (matched.length >= limit) break;
      }
      if (matched.length > 0) perFile[idx] = matched;
    });
    for (const chunk of perFile) {
      if (chunk === undefined) continue;
      filesMatched += 1;
      for (const hit of chunk) {
        if (hits.length >= limit) {
          truncated = true;
          break;
        }
        hits.push(hit);
      }
      if (hits.length >= limit) break;
    }
    const warnings = [...installStateWarnings(state, onlyInstalled)];
    if (collected.truncated) warnings.push('file walk stopped at its cap; narrow with --module or --in');
    return {
      pattern: rawPattern,
      fixed,
      ignoreCase,
      categories: [...categories],
      model: modelFilter || null,
      total: hits.length,
      truncated,
      filesScanned,
      filesMatched,
      filteredModules: collected.filteredModules,
      items: hits,
      scope: { mode: scopeMode, roots: scopeRoots.map((r) => r.label) },
      warnings,
    };
  }

  if (action === 'modinfo') {
    const modName = (params.get('module') ?? '').trim().slice(0, 200);
    if (modName.length === 0) {
      throw new EngineError('missing-module', 400, 'A module name is required.');
    }
    const scopeMode = params.get('scope') === 'root' ? 'root' : 'workspace';
    const scopeRoots = pythonScopeInfo(state, roots, root, scopeMode).scoped;
    const refresh = params.get('refresh') === '1';
    const manifests = await collectWorkspaceManifests(state, scopeRoots, refresh);
    const info = manifests.get(modName);
    if (info === undefined) {
      const near = [...manifests.keys()].filter((k) => k.includes(modName) || modName.includes(k)).slice(0, 8);
      throw new EngineError('unknown-module', 404, `module ${modName} was not found in the workspace roots${near.length > 0 ? ` (similar: ${near.join(', ')})` : ''}`);
    }
    const onlyInstalled = onlyInstalledRequested(params);
    const depClosure = [];
    const depMissing = [];
    const seenDep = new Set([modName]);
    const depQueue = [...info.manifest.depends];
    while (depQueue.length > 0) {
      const dep = depQueue.shift();
      if (seenDep.has(dep)) continue;
      seenDep.add(dep);
      const depInfo = manifests.get(dep);
      if (depInfo === undefined) depMissing.push(dep);
      else {
        depClosure.push({ module: dep, installed: installedOf(state, dep), rootLabel: depInfo.rootLabel });
        for (const sub of depInfo.manifest.depends) if (!seenDep.has(sub)) depQueue.push(sub);
      }
    }
    const revMap = new Map();
    for (const [m, entry] of manifests) {
      for (const dep of entry.manifest.depends) {
        let list = revMap.get(dep);
        if (list === undefined) {
          list = [];
          revMap.set(dep, list);
        }
        list.push(m);
      }
    }
    const directRevNames = (revMap.get(modName) ?? []).slice().sort();
    const seenRev = new Set([modName]);
    const transRevNames = [];
    const revQueue = [...directRevNames];
    while (revQueue.length > 0) {
      const rMod = revQueue.shift();
      if (seenRev.has(rMod)) continue;
      seenRev.add(rMod);
      transRevNames.push(rMod);
      for (const next of revMap.get(rMod) ?? []) if (!seenRev.has(next)) revQueue.push(next);
    }
    transRevNames.sort();
    const mapModRow = (m) => ({ module: m, installed: installedOf(state, m), rootLabel: manifests.get(m)?.rootLabel ?? '' });
    const directRev = installAwareRows(state, directRevNames.map(mapModRow), onlyInstalled);
    const transRev = installAwareRows(state, transRevNames.map(mapModRow), onlyInstalled);

    const pyFiles = [];
    const walkModPy = async (dir, relBase, depth = 0) => {
      if (depth > 6) return;
      let entries;
      try {
        entries = await readdir(dir, { withFileTypes: true });
      } catch {
        return;
      }
      for (const entry of entries) {
        const rel = relBase ? `${relBase}/${entry.name}` : entry.name;
        if (entry.isDirectory()) {
          if (PY_SKIP_DIRECTORIES.has(entry.name)) continue;
          await walkModPy(join(dir, entry.name), rel, depth + 1);
        } else if (entry.isFile() && entry.name.endsWith('.py') && entry.name !== '__init__.py' && entry.name !== '__manifest__.py' && entry.name !== '__openerp__.py') {
          pyFiles.push({ abs: join(dir, entry.name), rel });
        }
      }
    };
    await walkModPy(info.dir, info.rel);
    const modelsDefined = new Set();
    const modelsExtended = new Set();
    let fieldCount = 0;
    let methodCount = 0;
    await mapLimit(pyFiles, 12, async (file) => {
      try {
        const text = await readFile(file.abs, 'utf8');
        const parsed = parsePythonFile(text, file.rel);
        for (const cls of parsed.classes ?? []) {
          if (cls.nameModel) modelsDefined.add(cls.nameModel);
          for (const inh of cls.inherits ?? []) {
            if (inh && inh !== cls.nameModel) modelsExtended.add(inh);
          }
          fieldCount += (cls.fields ?? []).length;
          methodCount += (cls.methods ?? []).length;
        }
      } catch {
      }
    });
    const modRoot = roots.find((r) => r.id === info.rootId) ?? root;
    let viewCount = 0;
    let actionCount = 0;
    try {
      const idx = await ensureIndex(state, modRoot, false);
      for (const entry of idx.entries.values()) {
        if (entry.module !== modName) continue;
        viewCount += (entry.views ?? []).length;
        actionCount += (entry.actions ?? []).length;
      }
    } catch {
    }
    const modWarnings = [...installStateWarnings(state, onlyInstalled)];
    const duplicates = info.duplicates ?? [];
    if (duplicates.length > 0) {
      modWarnings.push(`duplicate copies of module ${modName} also exist at: ${duplicates.map((d) => `${d.rel} (${d.rootLabel})`).join(', ')}`);
    }
    return {
      module: modName,
      installed: installedOf(state, modName),
      root: { id: info.rootId, label: info.rootLabel },
      path: info.rel,
      duplicates,
      manifest: info.manifest,
      depends: info.manifest.depends.map((d) => ({ module: d, installed: installedOf(state, d), found: manifests.has(d) })),
      dependsClosure: depClosure.sort((a, b) => a.module.localeCompare(b.module)),
      missingDepends: depMissing.sort(),
      dependedBy: directRev.rows,
      dependedByTransitive: transRev.rows,
      modelsDefined: [...modelsDefined].sort(),
      modelsExtended: [...modelsExtended].sort(),
      counts: {
        pyFiles: pyFiles.length,
        modelsDefined: modelsDefined.size,
        modelsExtended: modelsExtended.size,
        fields: fieldCount,
        methods: methodCount,
        views: viewCount,
        actions: actionCount,
        dataFiles: info.manifest.data.length,
        demoFiles: info.manifest.demo.length,
      },
      filtered: directRev.filtered,
      warnings: modWarnings,
    };
  }

  if (action === 'xmlid') {
    const query = (params.get('q') ?? params.get('xmlId') ?? '').trim().slice(0, 300);
    if (query.length === 0) {
      throw new EngineError('missing-xml-id', 400, 'An xmlId or search query is required.');
    }
    const scopeMode = params.get('scope') === 'root' ? 'root' : 'workspace';
    const scopeRoots = pythonScopeInfo(state, roots, root, scopeMode).scoped;
    const cacheKey = scopeMode === 'root' ? `root:${root.path}` : `ws:${scopeRoots.map((r) => r.path).join('|')}`;
    const refresh = params.get('refresh') === '1';
    const onlyInstalled = onlyInstalledRequested(params);
    const includeRefs = params.get('refs') !== '0';
    const rawLimit = Number.parseInt(params.get('limit') ?? '80', 10);
    const limit = Number.isFinite(rawLimit) && rawLimit > 0 ? Math.min(rawLimit, 500) : 80;
    const data = await ensureXmlIdIndex(state, scopeRoots, cacheKey, refresh);
    const exactDefs = data.byXmlId.get(query) ?? (query.includes('.') ? null : data.byShortId.get(query));
    if (exactDefs !== undefined && exactDefs !== null && exactDefs.length > 0) {
      const defs = installAwareRows(state, exactDefs, onlyInstalled);
      const targetIds = [...new Set(defs.rows.map((d) => d.xmlId))];
      let rawRefs = [];
      if (includeRefs) {
        for (const tid of targetIds) {
          for (const ref of data.refsByTarget.get(tid) ?? []) rawRefs.push(ref);
        }
        if (params.get('pyRefs') === '1' && targetIds.length > 0) {
          const collected = await collectModulesAndFiles(state, scopeRoots, {
            moduleGlobs: [],
            categories: new Set(['models']),
            onlyInstalled,
            maxFiles: 12_000,
          });
          await mapLimit(collected.files, 16, async (file) => {
            let text;
            try {
              const info = await stat(file.abs);
              if (info.size > MAX_PY_FILE_BYTES) return;
              text = await readFile(file.abs, 'utf8');
            } catch {
              return;
            }
            for (const tid of targetIds) {
              if (!text.includes(tid)) continue;
              const lines = text.split(/\r?\n/);
              for (let i = 0; i < lines.length; i += 1) {
                if (lines[i].includes(tid)) {
                  rawRefs.push({ target: tid, kind: 'python-ref', owner: grepLineContext(lines, i, '.py', file.module), module: file.module, file: file.rel, line: i + 1 });
                }
              }
            }
          });
        }
      }
      const refs = installAwareRows(state, rawRefs, onlyInstalled);
      return {
        mode: 'exact',
        query,
        definitions: defs.rows.slice(0, limit),
        totalDefinitions: defs.rows.length,
        references: refs.rows.slice(0, limit),
        totalReferences: refs.rows.length,
        truncated: defs.rows.length > limit || refs.rows.length > limit,
        filtered: defs.filtered + refs.filtered,
        stats: data.stats,
        warnings: [...installStateWarnings(state, onlyInstalled)],
      };
    }
    const terms = query.toLowerCase().split(/\s+/).filter(Boolean);
    const modelFilter = (params.get('model') ?? '').trim().toLowerCase();
    const globs = compileModuleGlobs(params.get('module') ?? '');
    const matched = [];
    for (const [id, defs] of data.byXmlId) {
      for (const def of defs) {
        if (modelFilter && def.model.toLowerCase() !== modelFilter) continue;
        if (globs.length > 0 && !globs.some((re) => re.test(def.module))) continue;
        const hay = `${id} ${def.model} ${def.file}`.toLowerCase();
        if (terms.every((t) => hay.includes(t))) matched.push(def);
      }
    }
    matched.sort((a, b) => a.xmlId.localeCompare(b.xmlId));
    const installed = installAwareRows(state, matched, onlyInstalled);
    return {
      mode: 'search',
      query,
      items: installed.rows.slice(0, limit),
      total: installed.rows.length,
      truncated: installed.rows.length > limit,
      filtered: installed.filtered,
      stats: data.stats,
      warnings: [...installStateWarnings(state, onlyInstalled)],
    };
  }

  if (action === 'routes') {
    const query = (params.get('q') ?? '').trim().toLowerCase();
    const kindFilter = (params.get('type') ?? 'all').trim().toLowerCase();
    const scopeMode = params.get('scope') === 'root' ? 'root' : 'workspace';
    const scope = pythonScopeInfo(state, roots, root, scopeMode);
    const onlyInstalled = onlyInstalledRequested(params);
    const moduleGlobs = compileModuleGlobs(params.get('module') ?? '');
    const rawLimit = Number.parseInt(params.get('limit') ?? '100', 10);
    const limit = Number.isFinite(rawLimit) && rawLimit > 0 ? Math.min(rawLimit, 500) : 100;
    let httpItems = [];
    let owlItems = [];
    if (kindFilter === 'all' || kindFilter === 'http') {
      const pyData = await ensurePythonIndex(state, scope.scoped, scope.key, params.get('refresh') === '1');
      httpItems = extractHttpRoutes(pyData);
    }
    if (kindFilter === 'all' || kindFilter === 'owl') {
      owlItems = await scanOwlRoutes(state, scope.scoped, { moduleGlobs, onlyInstalled });
    }
    let all = [...httpItems, ...owlItems];
    if (moduleGlobs.length > 0) all = all.filter((item) => moduleGlobs.some((re) => re.test(item.module ?? '')));
    if (query.length > 0) {
      const terms = query.split(/\s+/).filter(Boolean);
      all = all.filter((item) => {
        const hay = `${(item.paths ?? []).join(' ')} ${item.name ?? ''} ${item.method ?? ''} ${item.className ?? ''} ${item.module ?? ''} ${item.file ?? ''} ${item.auth ?? ''} ${item.category ?? ''} ${item.template ?? ''}`.toLowerCase();
        return terms.every((t) => hay.includes(t));
      });
    }
    const installed = installAwareRows(state, all, onlyInstalled);
    const counts = {
      http: installed.rows.filter((x) => x.kind === 'http').length,
      owl: installed.rows.filter((x) => x.kind !== 'http').length,
    };
    return {
      query,
      type: kindFilter,
      counts,
      total: installed.rows.length,
      truncated: installed.rows.length > limit,
      items: installed.rows.slice(0, limit),
      filtered: installed.filtered,
      scope: { mode: scope.mode, workspace: scope.workspace, roots: scope.labels },
      warnings: [...installStateWarnings(state, onlyInstalled)],
    };
  }

  if (action === 'lint') {
    const check = (params.get('check') ?? '').trim().toLowerCase();
    const scopeMode = params.get('scope') === 'root' ? 'root' : 'workspace';
    const moduleGlobs = compileModuleGlobs(params.get('module') ?? '');
    const modelFilter = (params.get('model') ?? '').trim();
    const onlyInstalled = onlyInstalledRequested(params);
    const odooVersion = params.get('odooVersion') ?? '';
    const rawLimit = Number.parseInt(params.get('limit') ?? '200', 10);
    const limit = Number.isFinite(rawLimit) && rawLimit > 0 ? Math.min(rawLimit, 1_000) : 200;
    return runStaticLint(host, state, roots, root, { check, scopeMode, moduleGlobs, modelFilter, onlyInstalled, odooVersion, limit });
  }

  throw new EngineError('unknown-action', 404, `Unknown action "${action}".`);
}

export function createState(options) {
  return {
    options,
    installedModules: Array.isArray(options?.installedModules) ? new Set(options.installedModules) : null,
    rootsCache: { at: 0, roots: null },
    disabledFolders: new Map(),
    indexCache: new Map(),
    fileCache: new Map(),
    globalTypes: { byXmlId: new Map(), byShortId: new Map() },
    viewLocator: new Map(),
    viewShortLocator: new Map(),
    modelLocator: new Map(),
    childrenByParent: new Map(),
    parseCache: new Map(),
    walkCache: new Map(),
    composeCache: new Map(),
    reportCache: new Map(),
    composeInflight: new Map(),
    reportInflight: new Map(),
    moduleDirCache: new Map(),
    moduleDepsCache: new Map(),
    pyCache: new Map(),
    flowCache: new Map(),
    manifestCache: new Map(),
    pythonAstProbe: undefined,
    pythonAstStatus: null,
    secCache: new Map(),
    xmlIdCache: new Map(),
    pyFileCache: new Map(),
    saveLocks: new Map(),
  };
}

export function createEngine(options = {}) {
  const roots = Array.isArray(options.roots) ? options.roots : [];
  let host = options.host;
  if (host === undefined) {
    if (typeof options.base === 'string' && options.base.length > 0) host = hostFromBase(resolve(options.base));
    else if (roots.length > 0) host = { workspaces: () => [], defaultDirectory: () => undefined };
    else throw new EngineError('missing-base', 400, 'createEngine needs `roots`, `base` or `host` to find addons roots.');
  }
  const state = createState(resolveConfig({ ...options, roots }));
  return {
    state,
    host,
    read: (action, params = '') => readAction(host, state, action, params instanceof URLSearchParams ? params : new URLSearchParams(params)),
    roots: () => rootsFor(host, state),
  };
}
