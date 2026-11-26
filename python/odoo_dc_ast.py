#!/usr/bin/env python3
import ast
import json
import re
import os
import sys
import time

SCHEMA_VERSION = 1
MAX_FILE_BYTES = 1_048_576
MAX_METHODS_PER_CLASS = 1000
MAX_CALLS_PER_METHOD = 200
MAX_SUPER_CALLS = 200
SHINGLE_SIZE = 5
SHINGLE_LIMIT = 48
SHINGLE_MIN_TOKENS = 12

RELATION_TYPES = {"Many2one", "One2many", "Many2many", "Many2oneReference"}
KEEP_ATTRS = {
    "string", "help", "compute", "related", "default", "selection", "domain",
    "groups", "ondelete", "inverse", "search", "tracking", "index", "required",
    "readonly", "store", "company_dependent", "delegate", "precompute",
}
STOP_WORDS = {
    "if", "elif", "else", "for", "while", "return", "yield", "assert", "with",
    "lambda", "and", "or", "not", "in", "is", "None", "True", "False", "del",
    "raise", "try", "except", "finally", "pass", "break", "continue", "class",
    "def", "import", "from", "global", "nonlocal", "await", "async", "match",
    "case", "print", "len", "str", "int", "float", "bool", "list", "dict",
    "set", "tuple", "range", "enumerate", "zip", "map", "filter", "sorted",
    "isinstance", "issubclass", "getattr", "setattr", "hasattr", "super", "type",
    "any", "all", "min", "max", "sum", "abs", "round", "open", "repr", "format",
    "next", "iter", "vars", "dir", "id", "hash", "callable", "property",
}
OPERATOR_CHARS = set("=+-*/%<>!&|^~@.,:;()[]{}")


def literal(node):
    if isinstance(node, ast.Constant):
        if isinstance(node.value, str):
            return node.value
        return ast.unparse(node) if hasattr(ast, "unparse") else str(node.value)
    try:
        return ast.unparse(node)
    except Exception:
        return ""


FNV_OFFSET = 0x811C9DC5
FNV_PRIME = 0x01000193

TOKEN_PATTERN = re.compile(r"""
    (?P<string>\"\"\"(?:[^"\\]|\\.|"(?!""))*\"\"\"
             |'''(?:[^'\\]|\\.|'(?!''))*'''
             |"(?:[^"\\\n]|\\.)*"
             |'(?:[^'\\\n]|\\.)*')
  | (?P<comment>\#[^\n]*)
  | (?P<number>\d[\w.]*)
  | (?P<name>[^\W\d]\w*)
  | (?P<op>[=+\-*/%<>!&|^~@.,:;()\[\]{}])
""", re.VERBOSE)


def gram_hash(values):
    value = FNV_OFFSET
    for item in values:
        value = ((value ^ item) * FNV_PRIME) & 0xFFFFFFFF
    return value


def body_tokens(source):
    tokens = []
    for match in TOKEN_PATTERN.finditer(source):
        kind = match.lastgroup
        if kind == "string":
            tokens.append("S")
        elif kind == "number":
            tokens.append("N")
        elif kind == "name":
            tokens.append(match.group().lower())
        elif kind == "op":
            tokens.append(match.group())
    return tokens


def shingle_signature(source):
    tokens = body_tokens(source)
    if len(tokens) < SHINGLE_MIN_TOKENS:
        return len(tokens), []
    ids = {}
    values = []
    for token in tokens:
        known = ids.get(token)
        if known is None:
            known = len(ids) + 1
            ids[token] = known
        values.append(known)
    hashes = set()
    span = SHINGLE_SIZE
    for start in range(0, len(values) - span + 1):
        hashes.add(gram_hash(values[start:start + span]))
        if len(hashes) > 4096:
            hashes = set(sorted(hashes)[:SHINGLE_LIMIT])
    return len(tokens), sorted(hashes)[:SHINGLE_LIMIT]


def class_attrs(cls):
    out = {}
    for stmt in cls.body:
        if isinstance(stmt, ast.Assign):
            for target in stmt.targets:
                if isinstance(target, ast.Name):
                    out[target.id] = stmt.value
        elif isinstance(stmt, ast.AnnAssign) and isinstance(stmt.target, ast.Name) and stmt.value is not None:
            out[stmt.target.id] = stmt.value
    return out


def strings_of(node):
    if node is None:
        return []
    if isinstance(node, ast.Constant) and isinstance(node.value, str):
        return [node.value]
    if isinstance(node, (ast.List, ast.Tuple, ast.Set)):
        out = []
        for item in node.elts:
            if isinstance(item, ast.Constant) and isinstance(item.value, str):
                out.append(item.value)
        return out
    return []


def first_string(node):
    values = strings_of(node)
    return values[0] if values else ""


def fields_of(cls):
    out = []
    for node in cls.body:
        if not isinstance(node, (ast.Assign, ast.AnnAssign)):
            continue
        value = node.value
        if not isinstance(value, ast.Call):
            continue
        func = value.func
        if not (isinstance(func, ast.Attribute) and isinstance(func.value, ast.Name) and func.value.id == "fields"):
            continue
        targets = node.targets if isinstance(node, ast.Assign) else [node.target]
        if len(targets) != 1 or not isinstance(targets[0], ast.Name):
            continue
        field_type = func.attr
        kwargs = {kw.arg: kw.value for kw in value.keywords if kw.arg is not None}
        positional = list(value.args)
        comodel = ""
        if "comodel_name" in kwargs:
            named = literal(kwargs["comodel_name"])
            comodel = named if isinstance(named, str) else ""
        elif field_type in RELATION_TYPES and positional:
            first = literal(positional[0])
            comodel = first if isinstance(first, str) else ""
        inverse = ""
        if "inverse_name" in kwargs:
            named = literal(kwargs["inverse_name"])
            inverse = named if isinstance(named, str) else ""
        elif field_type == "One2many" and len(positional) > 1:
            named = literal(positional[1])
            inverse = named if isinstance(named, str) else ""
        attrs = {}
        for key, node_value in kwargs.items():
            if key in KEEP_ATTRS:
                attrs[key] = literal(node_value)
        if field_type == "Selection" and "selection" not in attrs and positional:
            first = literal(positional[0])
            if isinstance(first, str) and first.lstrip().startswith("["):
                attrs["selection"] = first
        out.append({
            "name": targets[0].id,
            "fieldType": field_type,
            "line": node.lineno,
            "comodel": comodel,
            "inverse": inverse,
            "attrs": attrs,
            "string": attrs.get("string", "") if isinstance(attrs.get("string", ""), str) else "",
        })
    return out


def analyze_body(body, source_lines):
    calls = []
    supers = []
    seen = set()
    for node in ast.walk(ast.Module(body=body, type_ignores=[])):
        if not isinstance(node, ast.Call):
            continue
        func = node.func
        if isinstance(func, ast.Attribute):
            base = func.value
            if isinstance(base, ast.Call) and isinstance(base.func, ast.Name) and base.func.id == "super":
                cls = ""
                if base.args:
                    try:
                        cls = ast.unparse(base.args[0])
                    except Exception:
                        cls = ""
                if len(supers) < MAX_SUPER_CALLS:
                    supers.append({"name": func.attr, "cls": cls, "line": node.lineno})
            name = func.attr
        elif isinstance(func, ast.Name):
            name = func.id
        else:
            continue
        if name is None or name in seen or name in STOP_WORDS:
            continue
        seen.add(name)
        line = getattr(node, "lineno", 0)
        text = source_lines[line - 1].strip()[:160] if 0 < line <= len(source_lines) else ""
        calls.append({"name": name, "line": line, "text": text})
        if len(calls) >= MAX_CALLS_PER_METHOD:
            break
    calls.sort(key=lambda item: item["line"])
    return calls, supers


MAX_RAISES_PER_METHOD = 50

ODOO_ERRORS = {
    "UserError", "ValidationError", "AccessError", "AccessDenied", "MissingError",
    "RedirectWarning", "ConcurrencyError", "Warning", "except_orm", "CacheMiss",
}


def unwrap_message(node):
    translated = False
    current = node
    for _ in range(4):
        if isinstance(current, ast.Call) and isinstance(current.func, ast.Name) and current.func.id == "_" and current.args:
            current = current.args[0]
            translated = True
            continue
        if isinstance(current, ast.Call) and isinstance(current.func, ast.Attribute) and current.func.attr == "_" and current.args:
            current = current.args[0]
            translated = True
            continue
        if isinstance(current, ast.BinOp) and isinstance(current.left, ast.Call):
            current = current.left
            continue
        if isinstance(current, ast.Call) and isinstance(current.func, ast.Attribute) and current.func.attr == "format" and isinstance(current.func.value, ast.Call):
            current = current.func.value
            continue
        break
    return current, translated


def message_of_call(call):
    if not call.args:
        return "", False
    original = call.args[0]
    inner, translated = unwrap_message(original)
    if isinstance(inner, ast.Constant) and isinstance(inner.value, str):
        return inner.value, translated
    try:
        return ast.unparse(original), translated
    except Exception:
        return "", translated


def collect_raises(node, out):
    if isinstance(node, (ast.FunctionDef, ast.AsyncFunctionDef, ast.ClassDef, ast.Lambda)):
        return
    if isinstance(node, ast.Raise):
        if len(out) >= MAX_RAISES_PER_METHOD:
            return
        exc = node.exc
        name = ""
        message = ""
        translated = False
        if isinstance(exc, ast.Call):
            func = exc.func
            if isinstance(func, ast.Name):
                name = func.id
            elif isinstance(func, ast.Attribute):
                name = func.attr
            else:
                try:
                    name = ast.unparse(func)
                except Exception:
                    name = ""
            message, translated = message_of_call(exc)
        elif isinstance(exc, ast.Name):
            name = exc.id
        elif isinstance(exc, ast.Attribute):
            name = exc.attr
        elif exc is not None:
            try:
                name = ast.unparse(exc)
            except Exception:
                name = ""
        out.append({
            "exception": name,
            "message": str(message).strip()[:300],
            "translated": translated,
            "line": node.lineno,
        })
    for child in ast.iter_child_nodes(node):
        collect_raises(child, out)


def raises_of(body):
    out = []
    for stmt in body:
        collect_raises(stmt, out)
        if len(out) >= MAX_RAISES_PER_METHOD:
            break
    out.sort(key=lambda item: item["line"])
    return out


MAX_ENV_WRITES_PER_METHOD = 40
MAX_SQL_TOUCHES_PER_METHOD = 20

SQL_UPDATE_RE = re.compile(r"\bUPDATE\s+(?:ONLY\s+)?\"?([A-Za-z_][A-Za-z0-9_]*)\"?\s+SET\s+([\s\S]+?)(?:\bWHERE\b|\bFROM\b|\bRETURNING\b|;|$)", re.IGNORECASE)
SQL_INSERT_RE = re.compile(r"\bINSERT\s+INTO\s+\"?([A-Za-z_][A-Za-z0-9_]*)\"?\s*\(([^)]+)\)", re.IGNORECASE)
SQL_DELETE_RE = re.compile(r"\bDELETE\s+FROM\s+(?:ONLY\s+)?\"?([A-Za-z_][A-Za-z0-9_]*)\"?", re.IGNORECASE)
SQL_ASSIGN_COL_RE = re.compile(r"\"?([A-Za-z_][A-Za-z0-9_]*)\"?\s*=")


def _env_model_from_expr(expr, aliases):
    if isinstance(expr, ast.Name):
        return aliases.get(expr.id, "")
    if isinstance(expr, ast.Subscript):
        val = expr.value
        is_env = (isinstance(val, ast.Attribute) and val.attr == "env") or (isinstance(val, ast.Name) and val.id == "env")
        if is_env:
            sl = expr.slice
            if isinstance(sl, ast.Constant) and isinstance(sl.value, str):
                return sl.value.strip()
        return _env_model_from_expr(val, aliases)
    if isinstance(expr, ast.Call) and isinstance(expr.func, ast.Attribute):
        if expr.func.attr in ("sudo", "with_context", "with_user", "with_company", "with_env", "search", "browse", "filtered", "sorted", "mapped", "exists", "ensure_one"):
            return _env_model_from_expr(expr.func.value, aliases)
    return ""


def _dict_keys_of(expr, dict_aliases):
    keys = []
    if isinstance(expr, ast.Dict):
        for k in expr.keys:
            if isinstance(k, ast.Constant) and isinstance(k.value, str):
                keys.append(k.value)
    elif isinstance(expr, (ast.List, ast.Tuple)):
        for elt in expr.elts:
            keys.extend(_dict_keys_of(elt, dict_aliases))
    elif isinstance(expr, ast.Name) and expr.id in dict_aliases:
        keys.extend(dict_aliases[expr.id])
    return sorted(set(keys))


def _sql_string_of(expr, str_aliases=None):
    if isinstance(expr, ast.Name) and str_aliases is not None:
        return str_aliases.get(expr.id, "")
    if isinstance(expr, ast.Constant) and isinstance(expr.value, str):
        return expr.value
    if isinstance(expr, ast.JoinedStr):
        return "".join(v.value for v in expr.values if isinstance(v, ast.Constant) and isinstance(v.value, str))
    if isinstance(expr, ast.BinOp) and isinstance(expr.op, (ast.Mod, ast.Add)):
        left = _sql_string_of(expr.left, str_aliases)
        right = _sql_string_of(expr.right, str_aliases) if isinstance(expr.op, ast.Add) else ""
        return left + right
    if isinstance(expr, ast.Call) and isinstance(expr.func, ast.Attribute) and expr.func.attr == "format":
        return _sql_string_of(expr.func.value, str_aliases)
    return ""


def _parse_sql_touches(sql_text, lineno, out):
    if not sql_text:
        return
    for m in SQL_UPDATE_RE.finditer(sql_text):
        if len(out) >= MAX_SQL_TOUCHES_PER_METHOD:
            return
        table = m.group(1).lower()
        cols = sorted(set(SQL_ASSIGN_COL_RE.findall(m.group(2))))
        out.append({"table": table, "op": "UPDATE", "fields": cols[:40], "line": lineno})
    for m in SQL_INSERT_RE.finditer(sql_text):
        if len(out) >= MAX_SQL_TOUCHES_PER_METHOD:
            return
        table = m.group(1).lower()
        cols = sorted(set(c.strip().strip('"').strip() for c in m.group(2).split(",") if c.strip()))
        out.append({"table": table, "op": "INSERT", "fields": cols[:40], "line": lineno})
    for m in SQL_DELETE_RE.finditer(sql_text):
        if len(out) >= MAX_SQL_TOUCHES_PER_METHOD:
            return
        out.append({"table": m.group(1).lower(), "op": "DELETE", "fields": [], "line": lineno})


def env_writes_and_sql(body):
    aliases = {}
    dict_aliases = {}
    str_aliases = {}
    env_writes = []
    sql_touches = []

    def walk(node):
        if isinstance(node, (ast.FunctionDef, ast.AsyncFunctionDef, ast.ClassDef, ast.Lambda)):
            return
        if isinstance(node, ast.Assign):
            model = _env_model_from_expr(node.value, aliases)
            if model:
                for tgt in node.targets:
                    if isinstance(tgt, ast.Name):
                        aliases[tgt.id] = model
            dkeys = _dict_keys_of(node.value, dict_aliases)
            if dkeys:
                for tgt in node.targets:
                    if isinstance(tgt, ast.Name):
                        dict_aliases[tgt.id] = sorted(set(dict_aliases.get(tgt.id, []) + dkeys))
            sql_str = _sql_string_of(node.value, str_aliases)
            if sql_str:
                for tgt in node.targets:
                    if isinstance(tgt, ast.Name):
                        str_aliases[tgt.id] = sql_str
            for tgt in node.targets:
                if isinstance(tgt, ast.Attribute) and not tgt.attr.startswith("_"):
                    tmodel = _env_model_from_expr(tgt.value, aliases)
                    if tmodel and len(env_writes) < MAX_ENV_WRITES_PER_METHOD:
                        env_writes.append({"model": tmodel, "op": "assign", "fields": [tgt.attr], "line": node.lineno})
                elif isinstance(tgt, ast.Subscript) and isinstance(tgt.value, ast.Name) and isinstance(tgt.slice, ast.Constant) and isinstance(tgt.slice.value, str):
                    dict_aliases[tgt.value.id] = sorted(set(dict_aliases.get(tgt.value.id, []) + [tgt.slice.value]))
        elif isinstance(node, ast.AugAssign) and isinstance(node.target, ast.Name) and isinstance(node.op, ast.Add):
            extra = _sql_string_of(node.value, str_aliases)
            if extra:
                str_aliases[node.target.id] = str_aliases.get(node.target.id, "") + extra
        elif isinstance(node, ast.For):
            model = _env_model_from_expr(node.iter, aliases)
            if model and isinstance(node.target, ast.Name):
                aliases[node.target.id] = model
        elif isinstance(node, ast.Call) and isinstance(node.func, ast.Attribute):
            attr = node.func.attr
            if attr in ("write", "create") and node.args and len(env_writes) < MAX_ENV_WRITES_PER_METHOD:
                tmodel = _env_model_from_expr(node.func.value, aliases)
                if tmodel:
                    fields = _dict_keys_of(node.args[0], dict_aliases)
                    if fields:
                        env_writes.append({"model": tmodel, "op": attr, "fields": fields[:40], "line": node.lineno})
            elif attr == "update" and isinstance(node.func.value, ast.Name) and node.args:
                dkeys = _dict_keys_of(node.args[0], dict_aliases)
                if dkeys:
                    dict_aliases[node.func.value.id] = sorted(set(dict_aliases.get(node.func.value.id, []) + dkeys))
            elif attr == "execute" and node.args and len(sql_touches) < MAX_SQL_TOUCHES_PER_METHOD:
                recv = node.func.value
                is_cr = (isinstance(recv, ast.Attribute) and recv.attr in ("cr", "_cr")) or (isinstance(recv, ast.Name) and recv.id in ("cr", "_cr", "cursor"))
                if is_cr:
                    _parse_sql_touches(_sql_string_of(node.args[0], str_aliases), node.lineno, sql_touches)
        for child in ast.iter_child_nodes(node):
            walk(child)

    for stmt in body:
        walk(stmt)
    return env_writes, sql_touches


def decorators_of(node):
    out = []
    for dec in node.decorator_list:
        try:
            text = ast.unparse(dec).strip()
        except Exception:
            continue
        out.append(text if text.startswith("@") else "@" + text)
    return out


def methods_of(cls, source_lines):
    out = []
    for node in cls.body:
        if not isinstance(node, (ast.FunctionDef, ast.AsyncFunctionDef)):
            continue
        if len(out) >= MAX_METHODS_PER_CLASS:
            break
        start = node.lineno
        end = getattr(node, "end_lineno", start)
        body_source = "\n".join(source_lines[start - 1:end])
        tokens, shingles = shingle_signature(body_source)
        try:
            args = ast.unparse(node.args)
        except Exception:
            args = ""
        calls, supers = analyze_body(node.body, source_lines)
        env_writes, sql_touches = env_writes_and_sql(node.body)
        out.append({
            "name": node.name,
            "line": start,
            "endLine": end,
            "args": args,
            "decorators": decorators_of(node),
            "superCalls": supers,
            "calls": calls,
            "raises": raises_of(node.body),
            "envWrites": env_writes,
            "sqlTouches": sql_touches,
            "tokens": tokens,
            "shingles": shingles,
        })
    return out


def functions_of(tree, source_lines):
    out = []
    for node in tree.body:
        if not isinstance(node, (ast.FunctionDef, ast.AsyncFunctionDef)):
            continue
        start = node.lineno
        end = getattr(node, "end_lineno", start)
        tokens, shingles = shingle_signature("\n".join(source_lines[start - 1:end]))
        calls, _supers = analyze_body(node.body, source_lines)
        env_writes, sql_touches = env_writes_and_sql(node.body)
        out.append({
            "name": node.name,
            "line": start,
            "endLine": end,
            "decorators": decorators_of(node),
            "calls": calls,
            "raises": raises_of(node.body),
            "envWrites": env_writes,
            "sqlTouches": sql_touches,
            "tokens": tokens,
            "shingles": shingles,
        })
    return out


def parse_file(path, rel, module):
    size = os.path.getsize(path)
    if size > MAX_FILE_BYTES:
        raise ValueError("file-too-large")
    with open(path, "rb") as handle:
        data = handle.read()
    tree = ast.parse(data, filename=rel or path)
    text = data.decode("utf-8", "replace")
    source_lines = text.splitlines()
    classes = []
    for node in tree.body:
        if not isinstance(node, ast.ClassDef):
            continue
        attrs = class_attrs(node)
        name_model = ""
        if "_name" in attrs:
            names = strings_of(attrs["_name"])
            name_model = names[0] if names else ""
        inherits = strings_of(attrs["_inherit"]) if "_inherit" in attrs else []
        inherited_map = {}
        if "_inherits" in attrs and isinstance(attrs["_inherits"], ast.Dict):
            for key, value in zip(attrs["_inherits"].keys, attrs["_inherits"].values):
                left = literal(key)
                right = literal(value)
                if isinstance(left, str) and isinstance(right, str):
                    inherited_map[left] = right
        model = name_model or (inherits[0] if inherits else "")
        description = first_string(attrs["_description"]) if "_description" in attrs else ""
        order = first_string(attrs["_order"]) if "_order" in attrs else ""
        rec_name = first_string(attrs["_rec_name"]) if "_rec_name" in attrs else ""
        table = first_string(attrs["_table"]) if "_table" in attrs else ""
        parent_name = first_string(attrs["_parent_name"]) if "_parent_name" in attrs else ""
        bool_attr = lambda k: isinstance(attrs.get(k), ast.Constant) and isinstance(attrs.get(k).value, bool) and attrs.get(k).value
        is_abstract = bool_attr("_abstract")
        is_transient = bool_attr("_transient")
        no_register = isinstance(attrs.get("_register"), ast.Constant) and attrs.get("_register").value is False
        try:
            bases = [ast.unparse(base) for base in node.bases]
        except Exception:
            bases = []
        classes.append({
            "name": node.name,
            "bases": bases,
            "line": node.lineno,
            "model": model,
            "nameModel": name_model,
            "inherits": inherits,
            "inheritedMap": inherited_map,
            "decorators": decorators_of(node),
            "description": description,
            "order": order,
            "recName": rec_name,
            "table": table,
            "parentName": parent_name,
            "isAbstract": is_abstract,
            "isTransient": is_transient,
            "noRegister": no_register,
            "fields": fields_of(node),
            "methods": methods_of(node, source_lines),
        })
    return {"classes": classes, "functions": functions_of(tree, source_lines), "warnings": []}


def probe():
    json.dump({
        "schemaVersion": SCHEMA_VERSION,
        "ok": True,
        "python": "%d.%d.%d" % sys.version_info[:3],
        "hasUnparse": hasattr(ast, "unparse"),
    }, sys.stdout)
    sys.stdout.flush()


def main(argv):
    if "--probe" in argv:
        probe()
        return 0
    started = time.perf_counter()
    try:
        request = json.load(sys.stdin)
    except ValueError as error:
        sys.stderr.write(f"odoo-dc ast: invalid request JSON: {error}\n")
        return 2
    if not isinstance(request, dict) or request.get("schemaVersion") != SCHEMA_VERSION:
        sys.stderr.write("odoo-dc ast: unsupported schemaVersion\n")
        return 2
    files = request.get("files")
    if not isinstance(files, list):
        sys.stderr.write("odoo-dc ast: `files` must be a list\n")
        return 2
    if not hasattr(ast, "unparse"):
        sys.stderr.write("odoo-dc ast: python 3.9 or newer is required\n")
        return 3
    results = []
    errors = []
    for item in files:
        if not isinstance(item, dict):
            continue
        file_id = item.get("id")
        path = item.get("path")
        rel = item.get("rel") or path or ""
        module = item.get("module") or ""
        if not isinstance(file_id, int) or not isinstance(path, str):
            continue
        try:
            parsed = parse_file(path, rel, module)
            results.append({"id": file_id, "parsed": parsed})
        except (SyntaxError, ValueError, RecursionError, MemoryError, OSError) as error:
            errors.append({"id": file_id, "rel": rel, "message": f"{type(error).__name__}: {error}"})
    json.dump({
        "schemaVersion": SCHEMA_VERSION,
        "python": "%d.%d.%d" % sys.version_info[:3],
        "files": results,
        "errors": errors,
        "stats": {
            "files": len(files),
            "parsed": len(results),
            "errors": len(errors),
            "ms": round((time.perf_counter() - started) * 1000),
        },
    }, sys.stdout)
    sys.stdout.flush()
    return 0


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))
