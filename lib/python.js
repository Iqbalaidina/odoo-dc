const KEYWORDS = new Set([
  'if', 'elif', 'else', 'for', 'while', 'return', 'yield', 'assert', 'with', 'lambda',
  'and', 'or', 'not', 'in', 'is', 'None', 'True', 'False', 'del', 'raise', 'try',
  'except', 'finally', 'pass', 'break', 'continue', 'class', 'def', 'import', 'from',
  'global', 'nonlocal', 'await', 'async', 'match', 'case', 'print', 'len', 'str', 'int',
  'float', 'bool', 'list', 'dict', 'set', 'tuple', 'range', 'enumerate', 'zip', 'map',
  'filter', 'sorted', 'isinstance', 'issubclass', 'getattr', 'setattr', 'hasattr',
  'super', 'type', 'any', 'all', 'min', 'max', 'sum', 'abs', 'round', 'open', 'repr',
  'format', 'next', 'iter', 'vars', 'dir', 'id', 'hash', 'callable', 'property',
]);

const METHOD_CAP_PER_CLASS = 1_000;
const CALL_CAP_PER_METHOD = 200;
const LINE_CAP = 60_000;

const SHINGLE_SIZE = 5;
const SHINGLE_LIMIT = 48;
const SHINGLE_MIN_TOKENS = 12;

function indentOf(line) {
  let indent = 0;
  for (let index = 0; index < line.length; index += 1) {
    const char = line[index];
    if (char === ' ') indent += 1;
    else if (char === '\t') indent += 4;
    else break;
  }
  return indent;
}

function stripComment(line) {
  let quote = '';
  for (let index = 0; index < line.length; index += 1) {
    const char = line[index];
    if (quote !== '') {
      if (char === '\\') {
        index += 1;
      } else if (char === quote) {
        quote = '';
      }
    } else if (char === "'" || char === '"') {
      quote = char;
    } else if (char === '#') {
      return line.slice(0, index);
    }
  }
  return line;
}

export function maskPythonSource(lines) {
  const masked = [];
  const continuation = [];
  let depth = 0;
  let triple = null;
  let pendingBackslash = false;
  for (let index = 0; index < lines.length; index += 1) {
    const raw = String(lines[index] ?? '');
    continuation.push(triple !== null || depth > 0 || pendingBackslash);
    let out = '';
    let quote = '';
    let currentTriple = triple;
    for (let cursor = 0; cursor < raw.length; cursor += 1) {
      const char = raw[cursor];
      if (currentTriple !== null) {
        if (raw.startsWith(currentTriple, cursor)) {
          out += '   ';
          cursor += 2;
          currentTriple = null;
        } else {
          out += ' ';
        }
        continue;
      }
      if (quote !== '') {
        out += ' ';
        if (char === '\\') {
          out += ' ';
          cursor += 1;
        } else if (char === quote) {
          quote = '';
        }
        continue;
      }
      if (char === '#') {
        out += ' '.repeat(raw.length - cursor);
        break;
      }
      if (char === "'" || char === '"') {
        const candidate = raw.slice(cursor, cursor + 3);
        if (candidate === '\"\"\"' || candidate === "'''") {
          currentTriple = candidate;
          out += '   ';
          cursor += 2;
          continue;
        }
        quote = char;
        out += char;
        continue;
      }
      if (char === '(' || char === '[' || char === '{') depth += 1;
      else if (char === ')' || char === ']' || char === '}') depth = Math.max(0, depth - 1);
      out += char;
    }
    triple = currentTriple;
    pendingBackslash = triple === null && depth === 0 && /\\\s*$/.test(out);
    masked.push(out);
  }
  return { masked, continuation };
}

function fnv1a32(text) {
  let hash = 0x811c9dc5;
  for (let index = 0; index < text.length; index += 1) {
    hash ^= text.charCodeAt(index);
    hash = Math.imul(hash, 0x01000193) >>> 0;
  }
  return hash;
}

const IDENTIFIER_RE = /[A-Za-z_]\w*/y;
const NUMBER_RE = /(?:0[xX][0-9a-fA-F]+|0[bB][01]+|0[oO][0-7]+|\d+(?:\.\d*)?(?:[eE][+-]?\d+)?)/y;
const OPERATOR_CHARS = new Set('=+-*/%<>!&|^~@.,:;()[]{}');

function bodyTokens(source) {
  const text = typeof source === 'string' ? source : String(source ?? '');
  const tokens = [];
  let index = 0;
  while (index < text.length) {
    const char = text[index];
    if (char === ' ' || char === '\t' || char === '\r' || char === '\n' || char === '\\') {
      index += 1;
      continue;
    }
    if (char === '#') {
      const newline = text.indexOf('\n', index);
      index = newline === -1 ? text.length : newline + 1;
      continue;
    }
    if (char === '"' || char === "'") {
      const triple = text.startsWith(char + char + char, index);
      const quote = triple ? char + char + char : char;
      let cursor = index + quote.length;
      while (cursor < text.length) {
        if (text[cursor] === '\\') cursor += 2;
        else if (text.startsWith(quote, cursor)) {
          cursor += quote.length;
          break;
        } else cursor += 1;
      }
      let before = index - 1;
      while (before >= 0 && (text[before] === ' ' || text[before] === '\t')) before -= 1;
      const newline = text.indexOf('\n', cursor);
      const tail = text.slice(cursor, newline === -1 ? text.length : newline).trim();
      const opensStatement = before < 0 || text[before] === '\n';
      if (opensStatement && (tail.length === 0 || tail.startsWith('#'))) {
        index = cursor;
        continue;
      }
      tokens.push('S');
      index = cursor;
      continue;
    }
    NUMBER_RE.lastIndex = index;
    const number = NUMBER_RE.exec(text);
    if (number !== null) {
      tokens.push('N');
      index = NUMBER_RE.lastIndex;
      continue;
    }
    IDENTIFIER_RE.lastIndex = index;
    const identifier = IDENTIFIER_RE.exec(text);
    if (identifier !== null) {
      tokens.push(identifier[0].toLowerCase());
      index = IDENTIFIER_RE.lastIndex;
      continue;
    }
    if (OPERATOR_CHARS.has(char)) tokens.push(char);
    index += 1;
  }
  return tokens;
}

export function shingleSignature(text) {
  const tokens = bodyTokens(text);
  if (tokens.length < SHINGLE_MIN_TOKENS) return { tokens: tokens.length, shingles: [] };
  const hashes = new Set();
  for (let index = 0; index + SHINGLE_SIZE <= tokens.length; index += 1) {
    let key = tokens[index];
    for (let offset = 1; offset < SHINGLE_SIZE; offset += 1) key += `\u0001${tokens[index + offset]}`;
    hashes.add(fnv1a32(key));
  }
  const shingles = [...hashes].sort((left, right) => left - right).slice(0, SHINGLE_LIMIT);
  return { tokens: tokens.length, shingles };
}

function stringsOf(text) {
  const out = [];
  const pattern = /['"]([^'"]+)['"]/g;
  let match;
  while ((match = pattern.exec(text)) !== null) out.push(match[1]);
  return out;
}

function assignmentValue(bodyLines, attribute) {
  const start = bodyLines.findIndex((line) => new RegExp(`^\\s*${attribute}\\s*=`).test(line));
  if (start === -1) return '';
  const collected = [];
  let depth = 0;
  for (let index = start; index < bodyLines.length && index < start + 40; index += 1) {
    const line = stripComment(bodyLines[index]);
    collected.push(line);
    for (const char of line) {
      if (char === '[' || char === '{' || char === '(') depth += 1;
      else if (char === ']' || char === '}' || char === ')') depth -= 1;
    }
    if (depth <= 0 && index > start) break;
    if (depth <= 0 && index === start) break;
  }
  return collected.join('\n');
}

function splitBases(text) {
  const bases = [];
  let depth = 0;
  let current = '';
  for (const char of text) {
    if (char === '[' || char === '(' || char === '{') depth += 1;
    else if (char === ']' || char === ')' || char === '}') depth -= 1;
    if (char === ',' && depth === 0) {
      bases.push(current.trim());
      current = '';
    } else {
      current += char;
    }
  }
  if (current.trim().length > 0) bases.push(current.trim());
  return bases.filter((base) => base.length > 0);
}

function signatureOf(lines) {
  let full = '';
  for (const raw of lines) {
    full += `${full.length > 0 ? ' ' : ''}${stripComment(raw)}`;
    const open = full.indexOf('(');
    if (open === -1) continue;
    let depth = 0;
    let closed = -1;
    for (let index = open; index < full.length; index += 1) {
      const char = full[index];
      if (char === '(') depth += 1;
      else if (char === ')') {
        depth -= 1;
        if (depth === 0) {
          closed = index;
          break;
        }
      }
    }
    if (closed !== -1) return full.slice(open + 1, closed).replace(/\s+/g, ' ').trim();
    if (!full.includes('def') || full.length > 2_000) break;
  }
  return '';
}

function envWritesAndSqlOf(lines, startLine) {
  const aliases = new Map();
  const dictAliases = new Map();
  const strAliases = new Map();
  const envWrites = [];
  const sqlTouches = [];
  const dictKeys = (text) => {
    const keys = [];
    const re = /(['"])([A-Za-z_]\w*)\1\s*:/g;
    let m;
    while ((m = re.exec(text)) !== null) keys.push(m[2]);
    return [...new Set(keys)].sort();
  };
  const parseSql = (sqlText, line) => {
    if (!sqlText || sqlTouches.length >= 20) return;
    const upd = /\bUPDATE\s+(?:ONLY\s+)?"?([A-Za-z_][A-Za-z0-9_]*)"?\s+SET\s+([\s\S]+?)(?:\bWHERE\b|\bFROM\b|\bRETURNING\b|;|$)/i.exec(sqlText);
    if (upd !== null) {
      const cols = [...new Set([...upd[2].matchAll(/"?([A-Za-z_][A-Za-z0-9_]*)"?\s*=/g)].map((m) => m[1]))].sort();
      sqlTouches.push({ table: upd[1].toLowerCase(), op: 'UPDATE', fields: cols.slice(0, 40), line });
    }
    const ins = /\bINSERT\s+INTO\s+"?([A-Za-z_][A-Za-z0-9_]*)"?\s*\(([^)]+)\)/i.exec(sqlText);
    if (ins !== null) {
      const cols = [...new Set(ins[2].split(',').map((c) => c.trim().replace(/^"|"$/g, '')).filter(Boolean))].sort();
      sqlTouches.push({ table: ins[1].toLowerCase(), op: 'INSERT', fields: cols.slice(0, 40), line });
    }
    const del = /\bDELETE\s+FROM\s+(?:ONLY\s+)?"?([A-Za-z_][A-Za-z0-9_]*)"?/i.exec(sqlText);
    if (del !== null) sqlTouches.push({ table: del[1].toLowerCase(), op: 'DELETE', fields: [], line });
  };
  for (let i = 0; i < lines.length; i += 1) {
    const code = stripComment(lines[i]);
    const line = startLine + i;
    const aliasMatch = /^\s*([A-Za-z_]\w*)\s*=\s*(?:[A-Za-z_][\w.]*\.)?env\s*\[\s*['"]([\w.]+)['"]\s*\]/.exec(code);
    if (aliasMatch !== null) aliases.set(aliasMatch[1], aliasMatch[2]);
    const forMatch = /^\s*for\s+([A-Za-z_]\w*)\s+in\s+(?:[A-Za-z_][\w.]*\.)?env\s*\[\s*['"]([\w.]+)['"]\s*\]/.exec(code);
    if (forMatch !== null) aliases.set(forMatch[1], forMatch[2]);
    const strAssign = /^\s*([A-Za-z_]\w*)\s*(\+?=)\s*[rRfFbBuU]*("""|'''|"|')([\s\S]*)$/.exec(lines[i]);
    if (strAssign !== null) {
      const vName = strAssign[1];
      const op = strAssign[2];
      const q = strAssign[3];
      let val = strAssign[4];
      if (q.length === 3) {
        const endIdx = val.indexOf(q);
        if (endIdx >= 0) {
          val = val.slice(0, endIdx);
        } else {
          const chunks = [val];
          for (let j = i + 1; j < Math.min(lines.length, i + 40); j += 1) {
            const closeAt = lines[j].indexOf(q);
            if (closeAt >= 0) {
              chunks.push(lines[j].slice(0, closeAt));
              break;
            }
            chunks.push(lines[j]);
          }
          val = chunks.join('\n');
        }
      } else {
        const endIdx = val.indexOf(q);
        val = endIdx >= 0 ? val.slice(0, endIdx) : val;
      }
      strAliases.set(vName, op === '+=' ? `${strAliases.get(vName) ?? ''}${val}` : val);
    }
    const dictMatch = /^\s*([A-Za-z_]\w*)\s*=\s*\{([\s\S]*)/.exec(code);
    if (dictMatch !== null) {
      const ks = dictKeys(lines.slice(i, Math.min(lines.length, i + 12)).join('\n'));
      if (ks.length > 0) dictAliases.set(dictMatch[1], ks);
    }
    const subMatch = /^\s*([A-Za-z_]\w*)\s*\[\s*['"]([A-Za-z_]\w*)['"]\s*\]\s*=/.exec(code);
    if (subMatch !== null) {
      dictAliases.set(subMatch[1], [...new Set([...(dictAliases.get(subMatch[1]) ?? []), subMatch[2]])].sort());
    }
    const directCall = /(?:[A-Za-z_][\w.]*\.)?env\s*\[\s*['"]([\w.]+)['"]\s*\][^\n]*?\.(write|create)\s*\(([\s\S]*)/.exec(code);
    if (directCall !== null && envWrites.length < 40) {
      const windowText = lines.slice(i, Math.min(lines.length, i + 10)).join('\n');
      let fields = dictKeys(windowText);
      if (fields.length === 0) {
        const argVar = /^\s*([A-Za-z_]\w*)\s*\)/.exec(directCall[3]);
        if (argVar !== null && dictAliases.has(argVar[1])) fields = dictAliases.get(argVar[1]);
      }
      if (fields.length > 0) envWrites.push({ model: directCall[1], op: directCall[2], fields: fields.slice(0, 40), line });
    } else {
      const varCall = /\b([A-Za-z_]\w*)\s*\.\s*(write|create)\s*\(([\s\S]*)/.exec(code);
      if (varCall !== null && aliases.has(varCall[1]) && envWrites.length < 40) {
        const windowText = lines.slice(i, Math.min(lines.length, i + 10)).join('\n');
        let fields = dictKeys(windowText);
        if (fields.length === 0) {
          const argVar = /^\s*([A-Za-z_]\w*)\s*\)/.exec(varCall[3]);
          if (argVar !== null && dictAliases.has(argVar[1])) fields = dictAliases.get(argVar[1]);
        }
        if (fields.length > 0) envWrites.push({ model: aliases.get(varCall[1]), op: varCall[2], fields: fields.slice(0, 40), line });
      }
      const assign = /^\s*([A-Za-z_]\w*)\.([A-Za-z]\w*)\s*=(?!=)/.exec(code);
      if (assign !== null && aliases.has(assign[1]) && envWrites.length < 40) {
        envWrites.push({ model: aliases.get(assign[1]), op: 'assign', fields: [assign[2]], line });
      }
    }
    const execMatch = /\b(?:cr|_cr|cursor)\.execute\s*\(\s*([\s\S]*)/.exec(code);
    if (execMatch !== null && sqlTouches.length < 20) {
      const argVar = /^([A-Za-z_]\w*)\b/.exec(execMatch[1]);
      if (argVar !== null && strAliases.has(argVar[1])) {
        parseSql(strAliases.get(argVar[1]), line);
      } else {
        parseSql(lines.slice(i, Math.min(lines.length, i + 12)).join('\n'), line);
      }
    }
  }
  return { envWrites, sqlTouches };
}

function superCallsOf(lines, startLine) {
  const out = [];
  const pattern = /super\s*\(\s*(?:([A-Za-z_][\w.]*)\s*,\s*self\s*)?\)\s*\.\s*([A-Za-z_]\w*)\s*\(/g;
  for (let index = 0; index < lines.length; index += 1) {
    const code = stripComment(lines[index]);
    let match;
    pattern.lastIndex = 0;
    while ((match = pattern.exec(code)) !== null) {
      out.push({
        name: match[2],
        cls: match[1] ?? '',
        line: startLine + index,
      });
    }
  }
  return out;
}

function raisesOf(lines, startLine) {
  const out = [];
  const pattern = /^\s*raise\s+([A-Za-z_][\w.]*)\s*(?:\(\s*(?:(_)\()?\s*(['"])((?:\\.|(?!\3)[\s\S])*)\3)?/;
  const nestedDef = /^\s*(?:async\s+)?(?:def|class)\s/;
  let skipDeeperThan = -1;
  for (let index = 0; index < lines.length && out.length < 50; index += 1) {
    const code = stripComment(lines[index]);
    const indent = code.length - code.trimStart().length;
    if (skipDeeperThan >= 0) {
      if (code.trim().length === 0 || indent > skipDeeperThan) continue;
      skipDeeperThan = -1;
    }
    if (nestedDef.test(code)) {
      skipDeeperThan = indent;
      continue;
    }
    const match = pattern.exec(code);
    if (match === null) continue;
    const name = match[1].split('.').pop();
    if (name === undefined || name.length === 0) continue;
    const message = match[4] === undefined ? '' : String(match[4]);
    out.push({
      exception: name,
      message: message.slice(0, 300),
      translated: match[2] === '_',
      line: startLine + index,
    });
  }
  return out;
}

function callsOf(lines, startLine) {
  const out = [];
  const seen = new Set();
  const pattern = /(?:\.\s*|(?<![\w.]))([A-Za-z_]\w*)\s*\(/g;
  for (let index = 0; index < lines.length; index += 1) {
    const code = stripComment(lines[index]);
    let match;
    pattern.lastIndex = 0;
    while ((match = pattern.exec(code)) !== null) {
      const name = match[1];
      if (KEYWORDS.has(name) || seen.has(name)) continue;
      seen.add(name);
      out.push({ name, line: startLine + index, text: code.trim().slice(0, 160) });
      if (out.length >= CALL_CAP_PER_METHOD) return out;
    }
  }
  return out;
}

function splitTopLevel(text) {
  const parts = [];
  let depth = 0;
  let quote = '';
  let current = '';
  for (let index = 0; index < text.length; index += 1) {
    const char = text[index];
    if (quote !== '') {
      current += char;
      if (char === '\\') {
        index += 1;
        if (index < text.length) current += text[index];
      } else if (char === quote) {
        quote = '';
      }
      continue;
    }
    if (char === "'" || char === '"') {
      quote = char;
      current += char;
      continue;
    }
    if (char === '(' || char === '[' || char === '{') depth += 1;
    else if (char === ')' || char === ']' || char === '}') depth -= 1;
    if (char === ',' && depth === 0) {
      parts.push(current);
      current = '';
    } else {
      current += char;
    }
  }
  if (current.trim().length > 0) parts.push(current);
  return parts;
}

function literalValue(raw) {
  const value = String(raw ?? '').trim();
  if (value.length === 0) return '';
  if ((value.startsWith("'") && value.endsWith("'")) || (value.startsWith('"') && value.endsWith('"'))) {
    return value.slice(1, -1);
  }
  return value.length > 300 ? `${value.slice(0, 297)}...` : value;
}

function collectArguments(lines, startIndex) {
  let text = '';
  let depth = 0;
  let opened = false;
  for (let index = startIndex; index < lines.length && index < startIndex + 80; index += 1) {
    const line = stripComment(lines[index]);
    text += `${text.length > 0 ? '\n' : ''}${line}`;
    let quote = '';
    for (let cursor = 0; cursor < line.length; cursor += 1) {
      const char = line[cursor];
      if (quote !== '') {
        if (char === '\\') cursor += 1;
        else if (char === quote) quote = '';
        continue;
      }
      if (char === "'" || char === '"') quote = char;
      else if (char === '(' || char === '[' || char === '{') {
        depth += 1;
        opened = true;
      } else if (char === ')' || char === ']' || char === '}') depth -= 1;
    }
    if (opened && depth <= 0) return { text, endIndex: index };
  }
  return { text, endIndex: lines.length - 1 };
}

export function parseSelectionLiteral(raw) {
  const source = String(raw ?? '').trim();
  if (!source.startsWith('[') || !source.endsWith(']')) return null;
  const pairs = [];
  const pattern = /\(\s*(['"])([\s\S]*?)\1\s*,\s*(['"])([\s\S]*?)\3\s*\)/g;
  let match = pattern.exec(source);
  while (match !== null && pairs.length < 60) {
    pairs.push([match[2], match[4]]);
    match = pattern.exec(source);
  }
  return pairs.length > 0 ? pairs : null;
}

function parseFieldDeclaration(name, type, keywordText, line) {
  const attrs = Object.create(null);
  const positional = [];
  for (const part of splitTopLevel(keywordText)) {
    const trimmed = part.trim();
    if (trimmed.length === 0) continue;
    const equals = /^([A-Za-z_]\w*)\s*=\s*([\s\S]*)$/.exec(trimmed);
    if (equals !== null) attrs[equals[1]] = literalValue(equals[2]);
    else positional.push(literalValue(trimmed));
  }
  const comodel = attrs.comodel_name ?? (['Many2one', 'One2many', 'Many2many', 'Many2oneReference'].includes(type) ? positional[0] ?? '' : '');
  const selected = ['string', 'help', 'compute', 'related', 'default', 'selection', 'domain', 'groups', 'ondelete', 'inverse', 'search', 'tracking', 'index', 'required', 'readonly', 'store', 'company_dependent', 'delegate', 'precompute'];
  const clean = Object.create(null);
  for (const key of selected) {
    if (attrs[key] !== undefined) clean[key] = attrs[key];
  }
  if (type === 'Selection' && clean.selection === undefined) {
    const positionalSelection = positional.find((entry) => entry.trim().startsWith('['));
    if (positionalSelection !== undefined) clean.selection = positionalSelection;
  }
  return {
    name,
    fieldType: type,
    line,
    comodel,
    inverse: attrs.inverse_name ?? (type === 'One2many' ? positional[1] ?? '' : ''),
    attrs: clean,
    string: clean.string ?? '',
  };
}

export function parsePythonFile(text, options = {}) {
  const raw = typeof text === 'string' ? text : text == null ? '' : String(text);
  const src = raw.charCodeAt(0) === 0xfeff ? raw.slice(1) : raw;
  const lines = src.split(/\r?\n/);
  const bounded = lines.length > LINE_CAP ? lines.slice(0, LINE_CAP) : lines;
  const structural = maskPythonSource(bounded);
  const codeLines = structural.masked;
  const continuation = structural.continuation;
  const classes = [];
  const functions = [];
  const warnings = [];
  const moduleName = typeof options.moduleName === 'string' ? options.moduleName : '';
  const filePath = typeof options.filePath === 'string' ? options.filePath : '';

  const classMatches = (line) => /^class\s+([A-Za-z_]\w*)\s*(?:\(([^)]*)\))?\s*:/.exec(line);
  const defMatches = (line) => /^(?:async\s+)?def\s+([A-Za-z_]\w*)\s*\(/.exec(line);

  const finalizeClass = (entry) => {
    const baseLine = entry.line + 1;
    const body = entry.bodyLines;
    const nameValue = assignmentValue(body, '_name');
    const inheritValue = assignmentValue(body, '_inherit');
    const inheritsValue = assignmentValue(body, '_inherits');
    const nameModel = stringsOf(nameValue)[0] ?? '';
    const inherits = stringsOf(inheritValue);
    const inheritedMap = {};
    const pairPattern = /['"]([\w.]+)['"]\s*:\s*['"]([\w.]+)['"]/g;
    let pair;
    while ((pair = pairPattern.exec(inheritsValue)) !== null) inheritedMap[pair[1]] = pair[2];
    const model = nameModel || inherits[0] || '';
    const fields = [];
    const description = stringsOf(assignmentValue(body, '_description'))[0] ?? '';
    const order = stringsOf(assignmentValue(body, '_order'))[0] ?? '';
    const recName = stringsOf(assignmentValue(body, '_rec_name'))[0] ?? '';
    const table = stringsOf(assignmentValue(body, '_table'))[0] ?? '';
    const parentName = stringsOf(assignmentValue(body, '_parent_name'))[0] ?? '';
    const isAbstract = assignmentValue(body, '_abstract').trim() === 'True';
    const isTransient = assignmentValue(body, '_transient').trim() === 'True';
    const noRegister = assignmentValue(body, '_register').trim() === 'False';
    const methods = [];
    let methodIndent = -1;
    let current = null;
    let lastContentLine = entry.line;
    let pendingDecorators = [];

    const closeMethod = (endLine) => {
      if (current === null) return;
      current.endLine = endLine;
      current.args = signatureOf(current.rawAll);
      const bodyLines = current.rawBody.filter((line) => line.trim().length > 0);
      if (bodyLines.length === 0) {
        const emptySource = current.rawAll.filter((line) => line.trim().length > 0);
        current.sourceLines = emptySource;
      } else {
        current.sourceLines = current.rawAll;
      }
      current.superCalls = superCallsOf(current.rawAll.slice(1), current.line + 1);
      current.calls = callsOf(current.rawBody, current.bodyLine);
      current.raises = raisesOf(current.rawBody, current.bodyLine);
      const writesAndSql = envWritesAndSqlOf(current.rawBody, current.bodyLine);
      current.envWrites = writesAndSql.envWrites;
      current.sqlTouches = writesAndSql.sqlTouches;
      const bodySignature = shingleSignature(current.rawBody.join('\n'));
      current.tokens = bodySignature.tokens;
      current.shingles = bodySignature.shingles;
      current.decorators = current.decorators.filter((line) => line.trim().length > 0);
      delete current.rawBody;
      delete current.rawAll;
      delete current.bodyLine;
      methods.push(current);
      current = null;
    };

    for (let index = 0; index < body.length; index += 1) {
      const line = body[index];
      const absolute = baseLine + index;
      const code = codeLines[absolute - 1] ?? line;
      const trimmed = code.trim();
      if (trimmed.length === 0) {
        if (current !== null) {
          current.rawAll.push(line);
          current.rawBody.push(line);
        }
        continue;
      }
      const indent = indentOf(code);
      const isContinuation = continuation[absolute - 1] === true;
      if (current !== null && isContinuation) {
        current.rawAll.push(line);
        current.rawBody.push(line);
        lastContentLine = absolute;
        continue;
      }
      if (current === null && isContinuation) continue;
      if (current === null) {
        if (methodIndent >= 0 && indent < methodIndent) {
          pendingDecorators = [];
          continue;
        }
        const fieldMatch = /^([A-Za-z_]\w*)\s*=\s*fields\.([A-Za-z_]\w*)\s*\(/.exec(trimmed);
        if (fieldMatch !== null && indent > entry.indent && (methodIndent === -1 || indent === methodIndent)) {
          const collected = collectArguments(body, index);
          const openIndex = collected.text.indexOf('(');
          const keywordText = openIndex === -1 ? '' : collected.text.slice(openIndex + 1, Math.max(collected.text.lastIndexOf(')'), openIndex + 1));
          fields.push(parseFieldDeclaration(fieldMatch[1], fieldMatch[2], keywordText, absolute));
          index = collected.endIndex;
          continue;
        }
        const def = defMatches(trimmed);
        if (def !== null && indent > entry.indent) {
          if (methodIndent === -1) methodIndent = indent;
          if (indent !== methodIndent) continue;
          if (methods.length >= METHOD_CAP_PER_CLASS) {
            warnings.push(`${filePath}:${absolute}: method cap reached`);
            break;
          }
          current = {
            name: def[1],
            line: absolute,
            endLine: absolute,
            decorators: pendingDecorators,
            args: '',
            rawAll: [line],
            rawBody: [],
            bodyLine: absolute + 1,
            class: entry.name,
            model,
            module: moduleName,
            file: filePath,
          };
          pendingDecorators = [];
          lastContentLine = absolute;
          continue;
        }
        if (trimmed.startsWith('@')) {
          if (code.includes('(')) {
            const collected = collectArguments(body, index);
            pendingDecorators.push(collected.text.replace(/\s+/g, ' ').trim());
            index = collected.endIndex;
          } else {
            pendingDecorators.push(line.trim());
          }
          continue;
        }
        pendingDecorators = [];
        continue;
      }
      if (indent <= methodIndent) {
        const def = defMatches(trimmed);
        if (def !== null) {
          current.endLine = lastContentLine;
          closeMethod(lastContentLine);
          methodIndent = indent;
          current = {
            name: def[1],
            line: absolute,
            endLine: absolute,
            decorators: pendingDecorators,
            args: '',
            rawAll: [line],
            rawBody: [],
            bodyLine: absolute + 1,
            class: entry.name,
            model,
            module: moduleName,
            file: filePath,
          };
          pendingDecorators = [];
          lastContentLine = absolute;
          continue;
        }
        current.endLine = lastContentLine;
        closeMethod(lastContentLine);
        const lateField = /^([A-Za-z_]\w*)\s*=\s*fields\.([A-Za-z_]\w*)\s*\(/.exec(trimmed);
        if (lateField !== null && indent > entry.indent) {
          const collected = collectArguments(body, index);
          const openIndex = collected.text.indexOf('(');
          const keywordText = openIndex === -1 ? '' : collected.text.slice(openIndex + 1, Math.max(collected.text.lastIndexOf(')'), openIndex + 1));
          fields.push(parseFieldDeclaration(lateField[1], lateField[2], keywordText, absolute));
          index = collected.endIndex;
          continue;
        }
        if (trimmed.startsWith('@')) {
          if (code.includes('(')) {
            const collected = collectArguments(body, index);
            pendingDecorators.push(collected.text.replace(/\s+/g, ' ').trim());
            index = collected.endIndex;
          } else {
            pendingDecorators.push(line.trim());
          }
        }
        continue;
      }
      current.rawAll.push(line);
      current.rawBody.push(line);
      lastContentLine = absolute;
    }
    if (current !== null) closeMethod(lastContentLine);

    classes.push({
      name: entry.name,
      bases: entry.bases,
      line: entry.line,
      model,
      nameModel,
      inherits,
      inheritedMap,
      description,
      order,
      recName,
      table,
      parentName,
      isAbstract,
      isTransient,
      noRegister,
      module: moduleName,
      file: filePath,
      fields,
      methods,
      decorators: entry.decorators,
    });
  };

  let currentClass = null;
  let pendingDecorators = [];
  for (let index = 0; index < bounded.length; index += 1) {
    const line = bounded[index];
    const code = codeLines[index] ?? line;
    const trimmed = code.trim();
    const isContinuation = continuation[index] === true;
    if (trimmed.length === 0) {
      if (currentClass !== null) currentClass.bodyLines.push(line);
      continue;
    }
    if (currentClass !== null && isContinuation) {
      currentClass.bodyLines.push(line);
      continue;
    }
    const indent = indentOf(code);
    if (currentClass !== null && indent <= currentClass.indent) {
      finalizeClass(currentClass);
      currentClass = null;
    }
    const classMatch = classMatches(trimmed);
    if (classMatch !== null) {
      if (currentClass !== null) finalizeClass(currentClass);
      currentClass = {
        name: classMatch[1],
        bases: splitBases(classMatch[2] ?? ''),
        line: index + 1,
        indent,
        bodyLines: [],
        decorators: pendingDecorators,
      };
      pendingDecorators = [];
      continue;
    }
    if (currentClass !== null) {
      currentClass.bodyLines.push(line);
      continue;
    }
    if (trimmed.startsWith('@')) {
      pendingDecorators.push(line.trim());
      continue;
    }
    const def = defMatches(trimmed);
    if (def !== null) {
      let lastContent = index;
      for (let next = index + 1; next < bounded.length; next += 1) {
        const nextTrimmed = bounded[next].trim();
        if (nextTrimmed.length === 0 || nextTrimmed.startsWith('#')) continue;
        if (indentOf(bounded[next]) <= indent) break;
        lastContent = next;
      }
      const fnLines = bounded.slice(index, lastContent + 1);
      const fnSignature = shingleSignature(fnLines.slice(1).join('\n'));
      const fnWritesSql = envWritesAndSqlOf(fnLines.slice(1), index + 2);
      functions.push({
        name: def[1],
        line: index + 1,
        endLine: lastContent + 1,
        args: signatureOf(fnLines),
        decorators: pendingDecorators,
        class: '',
        model: '',
        module: moduleName,
        file: filePath,
        tokens: fnSignature.tokens,
        shingles: fnSignature.shingles,
        calls: callsOf(fnLines.slice(1), index + 2),
        raises: raisesOf(fnLines.slice(1), index + 2),
        envWrites: fnWritesSql.envWrites,
        sqlTouches: fnWritesSql.sqlTouches,
        superCalls: superCallsOf(fnLines.slice(1), index + 2),
      });
      pendingDecorators = [];
      index = lastContent;
      continue;
    }
    pendingDecorators = [];
  }
  if (currentClass !== null) finalizeClass(currentClass);
  if (src.length === 0) warnings.push(`${filePath}: empty file`);
  return { classes, functions, warnings };
}

export default { parsePythonFile, parseSelectionLiteral, shingleSignature };
