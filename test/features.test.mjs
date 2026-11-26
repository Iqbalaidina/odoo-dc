import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { after, before, test } from 'node:test';
import { fileURLToPath } from 'node:url';

const CLI = join(dirname(fileURLToPath(import.meta.url)), '..', 'cli', 'odoo-dc.mjs');
let base;
let addons;
let cacheDir;

function run(args, extraEnv = {}) {
  const result = spawnSync('node', [CLI, ...args, '--addons', addons, '--base', base], {
    encoding: 'utf8',
    env: { ...process.env, ODOO_DC_CACHE_DIR: cacheDir, HOME: base, ...extraEnv },
  });
  return { out: result.stdout, err: result.stderr, code: result.status };
}

before(() => {
  base = mkdtempSync(join(tmpdir(), 'odoo-dc-feat-'));
  cacheDir = join(base, 'cache');
  addons = join(base, 'addons');
  mkdirSync(join(addons, 'acme', 'models'), { recursive: true });
  mkdirSync(join(addons, 'acme', 'security'), { recursive: true });
  writeFileSync(join(addons, 'acme', '__manifest__.py'), "{'name': 'Acme', 'depends': []}\n");
  writeFileSync(join(addons, 'acme', 'models', 'unit.py'), `from odoo import models, fields, api

def recency_weight(days):
    return 1.0 / (1 + days)

class Unit(models.Model):
    _name = 'acme.unit'
    _description = 'Unit'

    name = fields.Char()
    active = fields.Boolean(default=True)

class Users(models.Model):
    _inherit = 'res.users'

    unit_ids = fields.Many2many('acme.unit', string='Units')

class Line(models.Model):
    _name = 'acme.line'
    _description = 'Line'

    unit_id = fields.Many2one('acme.unit')
    move_id = fields.Integer()

    @api.model
    def create(self, vals):
        if vals.get('move_id'):
            vals['unit_id'] = 1
        return super(Line, self).create(vals)

    def write(self, vals):
        return super(Line, self).write(vals)
`);
  writeFileSync(join(addons, 'acme', 'security', 'ir.model.access.csv'),
    'id,name,model_id:id,group_id:id,perm_read,perm_write,perm_create,perm_unlink\n'
    + 'access_line_user,line user,model_acme_line,base.group_user,1,1,0,0\n');
  writeFileSync(join(addons, 'acme', 'security', 'rules.xml'), `<odoo noupdate="1">
  <record id="rule_line_unit" model="ir.rule">
    <field name="name">Lines of my units</field>
    <field name="model_id" ref="model_acme_line"/>
    <field name="domain_force">[('unit_id', 'in', [u.id for u in user.unit_ids])]</field>
    <field name="global" eval="True"/>
    <field name="perm_read" eval="True"/><field name="perm_write" eval="False"/>
    <field name="perm_create" eval="False"/><field name="perm_unlink" eval="False"/>
  </record>
</odoo>\n`);
});

after(() => rmSync(base, { recursive: true, force: true }));

test('acl --rules keeps only the record rules', () => {
  const { out, code } = run(['acl', 'acme.line', '--rules', '--no-cache']);
  assert.equal(code, 0);
  const trace = JSON.parse(out);
  assert.equal(trace.rulesOnly, true);
  assert.deepEqual(trace.groups, []);
  assert.deepEqual(trace.used, []);
  assert.equal(trace.rules.length, 1);
});

test('explain-access lists ACL rows and rules for one operation', () => {
  const read = JSON.parse(run(['explain-access', 'acme.line', 'read', '--no-cache']).out);
  assert.equal(read.operation, 'read');
  assert.equal(read.acl.length, 1);
  assert.equal(read.globalRules.length, 1);
  assert.deepEqual(read.globalRules[0].userX2many, ['unit_ids']);
  const create = JSON.parse(run(['explain-access', 'acme.line', 'c', '--no-cache']).out);
  assert.equal(create.operation, 'create');
  assert.equal(create.acl.length, 0);
  assert.equal(create.globalRules.length, 0);
  assert.ok(create.notes.some((note) => /No ir\.model\.access row grants create/.test(note)));
  assert.equal(run(['explain-access', 'acme.line', 'bogus', '--no-cache']).code, 2);
});

test('lint rules flags a rule that reads an archivable user x2many', () => {
  const result = JSON.parse(run(['lint', 'rules', '--no-cache']).out);
  assert.equal(result.checked, 1);
  assert.equal(result.findings.length, 1);
  assert.equal(result.findings[0].code, 'x2many-active-test');
  assert.equal(result.findings[0].xmlId, 'acme.rule_line_unit');
  assert.equal(run(['lint', 'nothing', '--no-cache']).code, 2);
});

test('test-cmd prints the command, never runs it, and warns on live-looking databases', () => {
  const dev = JSON.parse(run(['test-cmd', 'acme', '--db', 'acme_dev', '--no-cache']).out);
  assert.match(dev.command, /-d acme_dev -u acme --test-enable --test-tags \/acme --no-http --stop-after-init$/);
  const live = JSON.parse(run(['test-cmd', 'acme', '--db', 'acme_LIVE', '--no-cache']).out);
  assert.ok(live.warnings.some((warning) => /non-development/.test(warning)));
  assert.equal(run(['test-cmd', 'bad;module', '--no-cache']).code, 2);
});

test('field reports create/write overrides that copy the field through vals', () => {
  const field = JSON.parse(run(['field', 'acme.line', 'unit_id', '--no-cache']).out);
  const hits = field.createWriteOverrides;
  assert.equal(hits.length, 1);
  assert.equal(hits[0].method, 'create');
  assert.ok(hits[0].mentions.length >= 1);
});

test('--max-lines truncates a brief report and --timing appends the elapsed time', () => {
  const brief = run(['field', 'acme.line', 'unit_id', '--no-cache', '--format', 'brief', '--max-lines', '2', '--timing']).out;
  assert.match(brief, /more line\(s\); raise --max-lines/);
  assert.match(brief, /# elapsed \d+ ms\n$/);
  const json = run(['field', 'acme.line', 'unit_id', '--no-cache', '--timing']);
  assert.match(json.err, /# elapsed \d+ ms/);
  assert.doesNotThrow(() => JSON.parse(json.out));
});

test('pymethod detail opens a module-level function through its file hint', () => {
  const res = JSON.parse(run(['get', 'action=pymethod&name=recency_weight&file=acme/models/unit.py', '--no-cache']).out);
  assert.equal(res.result?.kind ?? res.kind, 'function');
  const payload = res.result ?? res;
  assert.equal(payload.chain.length, 1);
  assert.equal(payload.chain[0].isBase, true);
  assert.ok(payload.chain[0].sourceLines.some((l) => /def recency_weight/.test(l.text)));
  assert.ok(payload.warnings.some((w) => /no override chain/.test(w)));
});

test('a repeated field query is served from the persisted result cache and invalidated by edits', () => {
  const first = run(['field', 'acme.line', 'unit_id']);
  assert.equal(first.code, 0);
  assert.ok(readdirSync(cacheDir).some((name) => name.startsWith('rs-')), 'result file written');
  const second = run(['field', 'acme.line', 'unit_id']);
  assert.equal(second.out, first.out);
  writeFileSync(join(addons, 'acme', 'models', 'unit.py'), `${'# edit\n'}from odoo import models, fields\n\n\nclass Unit(models.Model):\n    _name = 'acme.unit'\n    _description = 'Unit'\n\n\nclass Line(models.Model):\n    _name = 'acme.line'\n    _description = 'Line'\n    other = fields.Integer()\n`);
  const third = run(['field', 'acme.line', 'unit_id']);
  assert.notEqual(third.code, 0, 'unit_id no longer exists, so the stale answer must not be served');
});
