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
let installedFile;

function run(args, extraEnv = {}, stdin = undefined) {
  const result = spawnSync('node', [CLI, ...args, '--addons', addons, '--base', base], {
    encoding: 'utf8',
    input: stdin,
    env: { ...process.env, ODOO_DC_CACHE_DIR: cacheDir, HOME: base, ...extraEnv },
  });
  return { out: result.stdout, err: result.stderr, code: result.status };
}

before(() => {
  base = mkdtempSync(join(tmpdir(), 'odoo-dc-tiers-'));
  cacheDir = join(base, 'cache');
  addons = join(base, 'addons');

  mkdirSync(join(addons, 'mod_core', 'models'), { recursive: true });
  mkdirSync(join(addons, 'mod_core', 'views'), { recursive: true });
  mkdirSync(join(addons, 'mod_core', 'data'), { recursive: true });
  mkdirSync(join(addons, 'mod_core', 'security'), { recursive: true });
  mkdirSync(join(addons, 'mod_core', 'controllers'), { recursive: true });
  mkdirSync(join(addons, 'mod_core', 'static', 'src', 'js'), { recursive: true });
  mkdirSync(join(addons, 'mod_core', 'static', 'src', 'xml'), { recursive: true });

  writeFileSync(join(addons, 'mod_core', '__manifest__.py'), `{
    'name': 'Core Module',
    'version': '12.0.1.0.0',
    'summary': 'Core test models',
    'author': 'Test',
    'depends': [],
    'data': [
        'security/ir.model.access.csv',
        'data/cron.xml',
        'views/order_views.xml',
    ],
}\n`);

  writeFileSync(join(addons, 'mod_core', 'models', 'order.py'), `from odoo import models, fields, api
from odoo.exceptions import UserError

class Order(models.Model):
    _name = 'shop.order'
    _description = 'Shop Order'

    name = fields.Char(required=True)
    partner_label = fields.Char(inverse='_inverse_partner_label')
    line_ids = fields.One2many('shop.order.line', 'order_id')
    total = fields.Float(compute='_compute_total', store=True)
    grand_total = fields.Float(compute='_compute_grand_total', store=True)
    state = fields.Selection([('draft', 'Draft'), ('done', 'Done')], default='draft')

    def _inverse_partner_label(self):
        pass

    @api.depends('line_ids.subtotal')
    def _compute_total(self):
        for rec in self:
            rec.total = sum(rec.line_ids.mapped('subtotal'))

    @api.depends('total')
    def _compute_grand_total(self):
        for rec in self:
            rec.grand_total = rec.total * 1.1

    @api.constrains('total')
    def _check_total(self):
        for rec in self:
            if rec.total < 0:
                raise UserError('Negative total')

    @api.onchange('name')
    def _onchange_name(self):
        pass

    def action_confirm(self):
        self.state = 'done'
        return True

class OrderLine(models.Model):
    _name = 'shop.order.line'
    _description = 'Shop Order Line'

    order_id = fields.Many2one('shop.order', required=True)
    qty = fields.Float(default=1.0)
    price = fields.Float(default=0.0)
    subtotal = fields.Float(compute='_compute_subtotal', store=True)
    order_state = fields.Selection(related='order_id.state')

    @api.depends('qty', 'price')
    def _compute_subtotal(self):
        for line in self:
            line.subtotal = line.qty * line.price

class UnprotectedModel(models.Model):
    _name = 'shop.unprotected'
    _description = 'Model without ACL'

    code = fields.Char()
`);

  writeFileSync(join(addons, 'mod_core', 'views', 'order_views.xml'), `<odoo>
  <record id="view_shop_order_form" model="ir.ui.view">
    <field name="name">shop.order.form</field>
    <field name="model">shop.order</field>
    <field name="arch" type="xml">
      <form string="Order">
        <sheet>
          <group name="main_group">
            <field name="name"/>
            <field name="state"/>
          </group>
          <notebook>
            <page name="lines_page" string="Lines">
              <field name="line_ids"/>
            </page>
            <page name="totals_page" string="Totals">
              <field name="total"/>
              <field name="grand_total"/>
            </page>
          </notebook>
        </sheet>
      </form>
    </field>
  </record>
</odoo>\n`);

  writeFileSync(join(addons, 'mod_core', 'data', 'cron.xml'), `<odoo>
  <record id="ir_cron_shop_sync" model="ir.cron">
    <field name="name">Shop Sync</field>
    <field name="model_id" ref="mod_core.view_shop_order_form"/>
  </record>
</odoo>\n`);

  writeFileSync(join(addons, 'mod_core', 'security', 'ir.model.access.csv'), [
    'id,name,model_id:id,group_id:id,perm_read,perm_write,perm_create,perm_unlink',
    'access_shop_order,shop.order,model_shop_order,,1,1,1,1',
    'access_shop_order_line,shop.order.line,model_shop_order_line,,1,1,1,1',
  ].join('\n') + '\n');

  writeFileSync(join(addons, 'mod_core', 'controllers', 'main.py'), `from odoo import http

class ShopController(http.Controller):
    @http.route(['/shop/api/orders', '/shop/api/v2/orders'], type='json', auth='user', methods=['POST'], csrf=False)
    def list_orders(self, **kw):
        return []
`);

  writeFileSync(join(addons, 'mod_core', 'static', 'src', 'js', 'widget.js'), `/** @odoo-module **/
import { Component } from "@odoo/owl";
import { registry } from "@web/core/registry";

export class OrderBadge extends Component {
    static template = "mod_core.OrderBadge";
}
registry.category("fields").add("order_badge", OrderBadge);
`);

  writeFileSync(join(addons, 'mod_core', 'static', 'src', 'xml', 'widget.xml'), `<templates>
  <t t-name="mod_core.OrderBadge">
    <span class="badge">Order</span>
  </t>
</templates>\n`);

  mkdirSync(join(addons, 'mod_ext', 'models'), { recursive: true });
  mkdirSync(join(addons, 'mod_ext', 'views'), { recursive: true });
  writeFileSync(join(addons, 'mod_ext', '__manifest__.py'), `{
    'name': 'Extension Module',
    'version': '12.0.1.0.0',
    'depends': ['mod_core'],
    'data': ['views/order_ext_views.xml'],
}\n`);

  writeFileSync(join(addons, 'mod_ext', 'models', 'ext.py'), `from odoo import models, fields, api

class OrderExt(models.Model):
    _inherit = 'shop.order'

    note = fields.Char()

    # Deliberate broken override (missing super)
    def action_confirm(self):
        self.note = 'confirmed'
        return False

    # Deliberate bad @api.depends field
    @api.depends('nonexistent_xyz_field')
    def _compute_broken(self):
        pass

    # Deliberate Odoo 12 footguns
    @api.depends_context('lang')
    def _bad_odoo12_ctx(self):
        c = self.line_ids.count()
        return c

class ExternalHelper(models.Model):
    _name = 'shop.helper'
    _description = 'External Helper'

    def touch_order_via_env_and_sql(self):
        cron = self.env.ref('mod_core.ir_cron_shop_sync')
        Order = self.env['shop.order'].sudo()
        Order.write({'state': 'done', 'note': 'from-env'})
        self.env.cr.execute("UPDATE shop_order SET state = %s WHERE id = %s", ('done', 1))
        return cron
`);

  writeFileSync(join(addons, 'mod_ext', 'views', 'order_ext_views.xml'), `<odoo>
  <record id="view_shop_order_form_ext" model="ir.ui.view">
    <field name="name">shop.order.form.ext</field>
    <field name="model">shop.order</field>
    <field name="inherit_id" ref="mod_core.view_shop_order_form"/>
    <field name="arch" type="xml">
      <xpath expr="//field[@name='name']" position="after">
        <field name="note" attrs="{'readonly': [('state', '=', 'done')]}"/>
      </xpath>
      <xpath expr="//field[@name='does_not_exist_anywhere']" position="after">
        <field name="state"/>
      </xpath>
    </field>
  </record>
  <record id="view_shop_order_tree_legacy" model="ir.ui.view">
    <field name="name">shop.order.tree</field>
    <field name="model">shop.order</field>
    <field name="arch" type="xml">
      <tree string="Orders">
        <field name="name"/>
      </tree>
    </field>
  </record>
</odoo>\n`);

  mkdirSync(join(addons, 'mod_uninstalled', 'models'), { recursive: true });
  writeFileSync(join(addons, 'mod_uninstalled', '__manifest__.py'), `{'name': 'Uninstalled', 'depends': ['mod_ext']}\n`);
  writeFileSync(join(addons, 'mod_uninstalled', 'models', 'extra.py'), `from odoo import models

class Extra(models.Model):
    _inherit = 'shop.order'

    def touch_secret(self):
        return 'UNINSTALLED_NEEDLE_TOKEN'
`);

  installedFile = join(base, 'installed.txt');
  writeFileSync(installedFile, 'mod_core\nmod_ext\n');
});

after(() => {
  rmSync(base, { recursive: true, force: true });
});

test('Tier 1: ODOO_DC_FORMAT=brief, -b shorthand, and ODOO_DC_NO_META=1', () => {
  const envBrief = run(['search', 'shop.order'], { ODOO_DC_FORMAT: 'brief' });
  assert.equal(envBrief.code, 0, envBrief.err);
  assert.match(envBrief.out, /mod_core\.view_shop_order_form/);
  assert.ok(!envBrief.out.trim().startsWith('{'), 'ODOO_DC_FORMAT=brief must emit brief text');

  const shortB = run(['search', 'shop.order', '-b']);
  assert.equal(shortB.code, 0, shortB.err);
  assert.equal(shortB.out, envBrief.out);

  const noMeta = run(['pymodel', 'shop.order'], { ODOO_DC_NO_META: '1' });
  assert.equal(noMeta.code, 0, noMeta.err);
  const parsed = JSON.parse(noMeta.out);
  assert.equal(parsed.stats, undefined, 'ODOO_DC_NO_META=1 must strip global stats');
});

test('Tier 1: pymethod --chain-only omits sourceLines and flow', () => {
  const res = run(['pymethod', 'shop.order', 'action_confirm', '--chain-only']);
  assert.equal(res.code, 0, res.err);
  const data = JSON.parse(res.out);
  assert.equal(data.chainOnly, true);
  assert.equal(data.chain.length, 2);
  assert.equal(data.chain[0].sourceLines, undefined);
  assert.equal(data.flow, undefined);
  assert.equal(data.chain[1].brokenChain, true);
});

test('Tier 1: compose --xpath slices composed arch and supports brief mode', () => {
  const res = run(['compose', 'mod_core.view_shop_order_form', '--xpath', "//page[@name='totals_page']"]);
  assert.equal(res.code, 0, res.err);
  const data = JSON.parse(res.out);
  assert.equal(data.xpathFilter.matches, 1);
  assert.match(data.composedXml, /totals_page/);
  assert.match(data.composedXml, /grand_total/);
  assert.doesNotMatch(data.composedXml, /lines_page/);

  const brief = run(['compose', 'mod_core.view_shop_order_form', '--xpath', "//page[@name='totals_page']", '-b']);
  assert.equal(brief.code, 0, brief.err);
  assert.match(brief.out, /xpath=\/\/page\[@name='totals_page'\] \(1 match\)/);
  assert.match(brief.out, /<field name="grand_total"\/>/);
});

test('Tier 1: security disk cache persists sec-*.bin and doctor reports it', () => {
  const first = run(['acl', 'shop.order']);
  assert.equal(first.code, 0, first.err);
  const files = readdirSync(cacheDir);
  assert.ok(files.some((f) => f.startsWith('sec-') && f.endsWith('.bin')), `expected sec-*.bin in ${files.join(', ')}`);

  const doc = run(['doctor']);
  assert.equal(doc.code, 0, doc.err);
  const parsed = JSON.parse(doc.out);
  assert.ok(parsed.cache.secFiles >= 1, 'doctor must report secFiles >= 1');
});

test('Tier 1: batch supports errors, explain-access, lint, triggers, grep, module, xmlid, routes', () => {
  const payload = JSON.stringify([
    { id: 'err', action: 'errors', q: 'Negative' },
    { id: 'exp', action: 'explain-access', model: 'shop.order', op: 'write' },
    { id: 'lnt', action: 'lint', check: 'super', module: 'mod_ext' },
    { id: 'trg', action: 'triggers', model: 'shop.order.line', field: 'qty' },
    { id: 'grp', action: 'grep', q: 'Shop Sync', in: 'data' },
    { id: 'mod', action: 'module', name: 'mod_core' },
    { id: 'xml', action: 'xmlid', xmlId: 'mod_core.ir_cron_shop_sync' },
    { id: 'rts', action: 'routes', q: 'orders' },
  ]);
  const res = run(['batch', '--format', 'brief'], {}, payload);
  assert.equal(res.code, 0, res.err);
  const lines = res.out.trim().split('\n').map((l) => JSON.parse(l));
  assert.equal(lines.length, 8);
  for (const row of lines) assert.equal(row.ok, true, `batch item ${row.id} failed: ${JSON.stringify(row)}`);
});

test('Tier 2: triggers walks same-model, cross-model, transitive depends, constrains, onchange, related, inverse', () => {
  const res = run(['triggers', 'shop.order.line', 'qty', '--depth', '4']);
  assert.equal(res.code, 0, res.err);
  const data = JSON.parse(res.out);
  const kinds = new Set(data.items.map((i) => `${i.depth}:${i.kind}:${i.model}.${i.method || i.field}`));
  assert.ok(kinds.has('1:depends:shop.order.line._compute_subtotal'), 'direct depends');
  assert.ok(kinds.has('2:depends:shop.order._compute_total'), 'cross-model depends via line_ids.subtotal');
  assert.ok(kinds.has('3:depends:shop.order._compute_grand_total'), 'transitive depends via total');
  assert.ok(kinds.has('3:constrains:shop.order._check_total'), 'transitive constrains on total');

  const inv = run(['triggers', 'shop.order', 'partner_label', '-b']);
  assert.equal(inv.code, 0, inv.err);
  assert.match(inv.out, /inverse\tshop\.order\._inverse_partner_label/);

  const rel = run(['triggers', 'shop.order', 'state']);
  assert.equal(rel.code, 0, rel.err);
  const relData = JSON.parse(rel.out);
  assert.ok(relData.items.some((i) => i.kind === 'related' && i.model === 'shop.order.line' && i.field === 'order_state'));
});

test('Tier 2: grep respects --installed-only, --module, --in, --fixed, -i and annotates Odoo context', () => {
  const all = run(['grep', 'UNINSTALLED_NEEDLE_TOKEN']);
  assert.equal(all.code, 0, all.err);
  assert.equal(JSON.parse(all.out).items.length, 1);

  const installedOnly = run(['grep', 'UNINSTALLED_NEEDLE_TOKEN', '--installed', installedFile, '--installed-only']);
  assert.equal(installedOnly.code, 0, installedOnly.err);
  assert.equal(JSON.parse(installedOnly.out).items.length, 0);

  const ctx = run(['grep', 'negative total', '-i', '--module', 'mod_core', '--in', 'models']);
  assert.equal(ctx.code, 0, ctx.err);
  const ctxData = JSON.parse(ctx.out);
  assert.equal(ctxData.items.length, 1);
  assert.equal(ctxData.items[0].context, 'shop.order._check_total');

  const xmlCtx = run(['grep', 'Shop Sync', '--fixed', '--in', 'data', '-b']);
  assert.equal(xmlCtx.code, 0, xmlCtx.err);
  assert.match(xmlCtx.out, /\[mod_core\.ir_cron_shop_sync\]/);
});

test('Tier 2: module reports manifest, depends closure, reverse-depends (direct + transitive) and counts', () => {
  const res = run(['module', 'mod_core', '--installed', installedFile]);
  assert.equal(res.code, 0, res.err);
  const data = JSON.parse(res.out);
  assert.equal(data.module, 'mod_core');
  assert.equal(data.manifest.version, '12.0.1.0.0');
  assert.deepEqual(data.dependedBy.map((d) => d.module), ['mod_ext']);
  assert.deepEqual(data.dependedByTransitive.map((d) => d.module), ['mod_ext', 'mod_uninstalled']);
  assert.ok(data.modelsDefined.includes('shop.order'));
  assert.equal(data.counts.views, 1);

  const filtered = run(['module', 'mod_core', '--installed', installedFile, '--installed-only', '-b']);
  assert.equal(filtered.code, 0, filtered.err);
  assert.match(filtered.out, /depended by \(1 direct, 1 transitive\): mod_ext/);
});

test('Tier 3: xmlid finds data/ XML & CSV records, cross-references, --py-refs, and persists xmlid-*.bin', () => {
  const res = run(['xmlid', 'mod_core.ir_cron_shop_sync', '--py-refs']);
  assert.equal(res.code, 0, res.err);
  const data = JSON.parse(res.out);
  assert.equal(data.mode, 'exact');
  assert.equal(data.definitions.length, 1);
  assert.equal(data.definitions[0].model, 'ir.cron');
  assert.ok(data.references.some((r) => r.kind === 'python-ref' && r.file.endsWith('ext.py')));

  const viewRefs = run(['xmlid', 'mod_core.view_shop_order_form', '-b']);
  assert.equal(viewRefs.code, 0, viewRefs.err);
  assert.match(viewRefs.out, /definitions=1/);
  assert.match(viewRefs.out, /cron\.xml/);

  const csvId = run(['xmlid', 'mod_core.access_shop_order']);
  assert.equal(csvId.code, 0, csvId.err);
  assert.equal(JSON.parse(csvId.out).definitions[0].tag, 'csv');

  const files = readdirSync(cacheDir);
  assert.ok(files.some((f) => f.startsWith('xmlid-') && f.endsWith('.bin')));
});

test('Tier 3: field surfaces AST & JS fallback env[model].write and cr.execute SQL writers', () => {
  for (const extraArgs of [[], ['--no-python-ast']]) {
    const res = run(['field', 'shop.order', 'state', '--refresh', ...extraArgs]);
    assert.equal(res.code, 0, res.err);
    const data = JSON.parse(res.out);
    const kinds = new Set((data.externalWriters ?? []).map((w) => w.kind));
    assert.ok(kinds.has('env-write'), `expected env-write in externalWriters (args=${extraArgs.join(' ')})`);
    assert.ok(kinds.has('sql-update'), `expected sql-update in externalWriters (args=${extraArgs.join(' ')})`);
  }
});

test('Tier 3: routes finds @http.route endpoints and OWL components/templates/registry', () => {
  const all = run(['routes', '-b']);
  assert.equal(all.code, 0, all.err);
  assert.match(all.out, /\/shop\/api\/orders/);
  assert.match(all.out, /owl-component\tOrderBadge/);
  assert.match(all.out, /owl-template\tmod_core\.OrderBadge/);
  assert.match(all.out, /owl-registry\torder_badge/);

  const httpOnly = run(['routes', '--type', 'http']);
  assert.equal(httpOnly.code, 0, httpOnly.err);
  const parsed = JSON.parse(httpOnly.out);
  assert.equal(parsed.counts.http, 1);
  assert.equal(parsed.counts.owl, 0);
  assert.equal(parsed.items[0].auth, 'user');
  assert.equal(parsed.items[0].csrf, false);
});

test('Tier 3: expanded lint suite catches super, depends, acl, xpaths, version (12 & 18), and all', () => {
  const lSuper = JSON.parse(run(['lint', 'super', '--module', 'mod_ext']).out);
  assert.ok(lSuper.findings.some((f) => f.code === 'missing-super' && f.method === 'action_confirm'));

  const lDep = JSON.parse(run(['lint', 'depends', '--module', 'mod_ext']).out);
  assert.ok(lDep.findings.some((f) => f.code === 'bad-depends-field' && f.message.includes('nonexistent_xyz_field')));

  const lAcl = JSON.parse(run(['lint', 'acl', '--module', 'mod_core']).out);
  assert.ok(lAcl.findings.some((f) => f.code === 'missing-acl' && f.model === 'shop.unprotected'));
  assert.ok(!lAcl.findings.some((f) => f.model === 'shop.order'), 'shop.order has an ACL and must not be flagged');

  const lXpath = JSON.parse(run(['lint', 'xpaths', '--module', 'mod_ext']).out);
  assert.ok(lXpath.findings.some((f) => f.code === 'broken-xpath' && f.message.includes('does_not_exist_anywhere')));

  const lVer12 = JSON.parse(run(['lint', 'version', '--module', 'mod_ext', '--odoo-version', '12']).out);
  assert.ok(lVer12.findings.some((f) => f.code === 'odoo12-depends-context'));
  assert.ok(lVer12.findings.some((f) => f.code === 'odoo12-recordset-count'));

  const lVer18 = JSON.parse(run(['lint', 'version', '--module', 'mod_ext', '--odoo-version', '18']).out);
  assert.ok(lVer18.findings.some((f) => f.code === 'odoo17-tree-tag'));
  assert.ok(lVer18.findings.some((f) => f.code === 'odoo17-attrs-states'));

  const lAll = run(['lint', 'all', '--module', 'mod_ext', '--odoo-version', '12', '-b']);
  assert.equal(lAll.code, 0, lAll.err);
  assert.match(lAll.out, /lint all:/);
  assert.match(lAll.out, /by check:/);
});

test('Edge cases 1-3, 12: unknown --flag fails fast, -- separator works, roots -b is brief, triggers --depth validates', () => {
  const badFlag = run(['roots', '--nonexistent-flag-xyz']);
  assert.equal(badFlag.code, 2);
  assert.match(badFlag.err, /unknown flag --nonexistent-flag-xyz/);

  const dashRes = spawnSync('node', [CLI, 'grep', '--module', 'mod_core', '--addons', addons, '--base', base, '--', '--nonexistent-literal'], {
    encoding: 'utf8',
    env: { ...process.env, ODOO_DC_CACHE_DIR: cacheDir, HOME: base },
  });
  assert.equal(dashRes.status, 0, dashRes.stderr);
  assert.equal(JSON.parse(dashRes.stdout).pattern, '--nonexistent-literal');

  const rootsBrief = run(['roots', '-b']);
  assert.equal(rootsBrief.code, 0, rootsBrief.err);
  assert.match(rootsBrief.out, /^roots \(1\):/);
  assert.ok(!rootsBrief.out.includes('builderMeta'));

  const badDepth = run(['triggers', 'shop.order.line', 'qty', '--depth', '0']);
  assert.equal(badDepth.code, 2);
  assert.match(badDepth.err, /--depth must be an integer between 1 and 6/);
});

test('Edge cases 4-11: variable SQL, request.env, mixin triggers, _abstract ACL skip, duplicate module warning, multi-class grep, sibling xpath', () => {
  const edgeBase = mkdtempSync(join(tmpdir(), 'odoo-dc-edge12-'));
  try {
    const edgeAddons = join(edgeBase, 'addons');
    const modA = join(edgeAddons, 'sub1', 'edge_mod');
    const modADup = join(edgeAddons, 'sub2', 'edge_mod');
    const modSib = join(edgeAddons, 'sub1', 'edge_sib');
    mkdirSync(join(modA, 'models'), { recursive: true });
    mkdirSync(join(modA, 'views'), { recursive: true });
    mkdirSync(join(modA, 'security'), { recursive: true });
    mkdirSync(modADup, { recursive: true });
    mkdirSync(join(modSib, 'views'), { recursive: true });

    writeFileSync(join(modA, '__manifest__.py'), "{'name': 'Edge Mod', 'depends': []}\n");
    writeFileSync(join(modADup, '__manifest__.py'), "{'name': 'Edge Mod Copy', 'depends': []}\n");
    writeFileSync(join(modSib, '__manifest__.py'), "{'name': 'Edge Sib', 'depends': ['edge_mod']}\n");

    writeFileSync(join(modA, 'models', 'edge.py'), `from odoo import models, fields, api

class EdgeMixin(models.AbstractModel):
    _name = 'edge.mixin'
    _description = 'Mixin'

    mixin_flag = fields.Boolean()

class EdgeAbstractFlag(models.Model):
    _name = 'edge.abs'
    _abstract = True
    _description = 'Abstract via flag'

class EdgeNoRegister(models.Model):
    _name = 'edge.noreg'
    _register = False
    _description = 'Not registered'

class EdgeItem(models.Model):
    _name = 'edge.item'
    _inherit = ['edge.mixin']
    _description = 'Edge Item'

    code = fields.Char()
    out_val = fields.Char(compute='_compute_out')

    @api.depends('mixin_flag')
    def _compute_out(self):
        for r in self:
            r.out_val = str(r.mixin_flag)

    def do_sql_and_request_env(self, request):
        q = """
            UPDATE "edge_item"
            SET code = %s
            WHERE id = 1
        """
        self.env.cr.execute(q, ('x',))
        request.env['edge.item'].write({'code': 'y'})

class EdgeOther(models.Model):
    _name = 'edge.other'
    _description = 'Sibling model in same file'

    def sibling_fn(self):
        return 'SHARED_MARKER_STR'
`);

    writeFileSync(join(modA, 'security', 'ir.model.access.csv'), [
      'id,name,model_id:id,group_id:id,perm_read,perm_write,perm_create,perm_unlink',
      'access_edge_item,edge.item,model_edge_item,,1,1,1,1',
      'access_edge_other,edge.other,model_edge_other,,1,1,1,1',
    ].join('\n') + '\n');

    writeFileSync(join(modA, 'views', 'item_views.xml'), `<odoo>
  <record id="view_edge_item_form" model="ir.ui.view">
    <field name="name">edge.item.form</field>
    <field name="model">edge.item</field>
    <field name="arch" type="xml">
      <form><sheet><field name="code"/></sheet></form>
    </field>
  </record>
  <record id="view_edge_item_form_sib1" model="ir.ui.view">
    <field name="name">edge.item.form.sib1</field>
    <field name="model">edge.item</field>
    <field name="inherit_id" ref="edge_mod.view_edge_item_form"/>
    <field name="priority">10</field>
    <field name="arch" type="xml">
      <xpath expr="//field[@name='code']" position="after">
        <group name="sib_grp"/>
      </xpath>
    </field>
  </record>
</odoo>\n`);

    writeFileSync(join(modSib, 'views', 'sib_views.xml'), `<odoo>
  <record id="view_edge_item_form_sib2" model="ir.ui.view">
    <field name="name">edge.item.form.sib2</field>
    <field name="model">edge.item</field>
    <field name="inherit_id" ref="edge_mod.view_edge_item_form"/>
    <field name="priority">20</field>
    <field name="arch" type="xml">
      <xpath expr="//group[@name='sib_grp']" position="inside">
        <field name="out_val"/>
      </xpath>
    </field>
  </record>
</odoo>\n`);

    const runEdge = (args) => {
      const r = spawnSync('node', [CLI, ...args, '--addons', edgeAddons, '--base', edgeBase, '--no-cache'], { encoding: 'utf8' });
      return { out: r.stdout, err: r.stderr, code: r.status };
    };

    for (const extra of [[], ['--no-python-ast']]) {
      const f = runEdge(['field', 'edge.item', 'code', ...extra]);
      assert.equal(f.code, 0, f.err);
      const fd = JSON.parse(f.out);
      const kinds = new Set((fd.externalWriters ?? []).map((w) => w.kind));
      assert.ok(kinds.has('sql-update'), `variable SQL must be detected (${extra.join(' ')})`);
      assert.ok(kinds.has('env-write'), `request.env write must be detected (${extra.join(' ')})`);
      assert.ok(!fd.warnings.some((w) => w.includes('relation fields pointing at')), 'warning must not claim relation fields when only env/sql writers exist');
    }

    const tMixin = JSON.parse(runEdge(['triggers', 'edge.mixin', 'mixin_flag']).out);
    assert.ok(tMixin.items.some((i) => i.model === 'edge.item' && i.method === '_compute_out'));
    const tConcrete = JSON.parse(runEdge(['triggers', 'edge.item', 'mixin_flag']).out);
    assert.ok(tConcrete.items.some((i) => i.model === 'edge.item' && i.method === '_compute_out'));

    const lAcl = JSON.parse(runEdge(['lint', 'acl']).out);
    assert.equal(lAcl.findings.length, 0, `expected 0 missing-acl findings, got: ${JSON.stringify(lAcl.findings)}`);

    const modInfo = JSON.parse(runEdge(['module', 'edge_mod']).out);
    assert.equal(modInfo.duplicates.length, 1);
    assert.ok(modInfo.warnings.some((w) => w.includes('duplicate copies')));

    const gItem = JSON.parse(runEdge(['grep', 'SHARED_MARKER_STR', '--model', 'edge.item']).out);
    assert.equal(gItem.items.length, 0, 'SHARED_MARKER_STR is in edge.other, not edge.item');
    const gOther = JSON.parse(runEdge(['grep', 'SHARED_MARKER_STR', '--model', 'edge.other']).out);
    assert.equal(gOther.items.length, 1);

    const lXpath = JSON.parse(runEdge(['lint', 'xpaths', '--module', 'edge_sib']).out);
    assert.equal(lXpath.findings.length, 0, `sibling patch should resolve in mode=all: ${JSON.stringify(lXpath.findings)}`);
  } finally {
    rmSync(edgeBase, { recursive: true, force: true });
  }
});
