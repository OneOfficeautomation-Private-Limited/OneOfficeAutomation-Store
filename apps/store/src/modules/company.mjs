// Company store (store phase 2): a customer company's store admin decides what its people may download. With the
// company's mode "Approved items only", its people download only the items the admin approved, plus the company's own
// private items; the item page says so. Mode "Open" (the default) changes nothing. Staff accounts (no company) are
// never limited. The rule itself is lib-free: companyRule() below, used by the items module.
import { html, select } from '@ooa-portals/portal-core/html.mjs';
import { render, need, str, int, notFound, forbidden } from '@ooa-portals/portal-core/app.mjs';
import { now, table as tbl } from '@ooa-portals/portal-core/db.mjs';
import { has } from '@ooa-portals/portal-core/rbac.mjs';
import { form, input, button, table, badge } from '@ooa-portals/portal-core/ui.mjs';
import { visibleWhere } from '../lib/visibility.mjs';

export const MODES = { open: 'Open: people download any item', approved: 'Approved items only' };

/**
 * What the company's rule says about one item for this person: { limited, approved, admin }.
 * limited: the person may not download it (the company allows approved items only and this is not one).
 */
export async function companyRule(db, user, item) {
  const none = { limited: false, approved: false, admin: false };
  if (!user?.org_id) return none;
  const admin = has(user, 'company.store');
  const rule = await db.get('SELECT mode FROM org_store WHERE org_id = ?', [user.org_id]).catch(() => null);
  const approved = Boolean(await db.get('SELECT id FROM org_item_approvals WHERE org_id = ? AND item_id = ?', [user.org_id, item.id]).catch(() => null));
  const own = Boolean(await db.get('SELECT id FROM publishers WHERE id = ? AND org_id = ?', [item.publisher_id, user.org_id]));
  return { limited: rule?.mode === 'approved' && !approved && !own, approved, admin };
}

export const companyModule = {
  id: 'company',
  name: 'Company store',
  depends: ['items'],
  migrations: [{
    id: '001',
    tables: [
      tbl('org_store', { id: 'id', org_id: 'ref!', mode: "str:20!='open'", updated_by: 'ref', updated_at: 'time!' }, { unique: [['org_id']] }),
      tbl('org_item_approvals', { id: 'id', org_id: 'ref!', item_id: 'ref!', approved_by: 'ref!', at: 'time!' }, { unique: [['org_id', 'item_id']] }),
    ],
  }],
  permissions: [{ key: 'company.store', label: "Decide which store items the company's people may download", group: 'Store' }],
  roles: [
    { code: 'company_store_admin', name: 'Company store admin', audience: 'member', description: "Decides which store items the people of their company may download.", grants: { 'company.store': 'all' } },
  ],
  menu: (ctx) => (ctx.user?.org_id && has(ctx.user, 'company.store') ? [{ href: '/company/store', label: "My company's items", group: 'My items', order: 21, icon: 'check' }] : []),
  routes(r, S) {
    const db = S.db;
    const mine = (ctx) => (ctx.user.org_id && has(ctx.user, 'company.store') ? ctx.user.org_id : null);

    r.get('/company/store', need('company.store'), async (req, res) => {
      const ctx = req.ctx;
      const org = mine(ctx);
      if (!org) return forbidden(ctx);
      const company = await db.get('SELECT name FROM organisations WHERE id = ?', [org]);
      const mode = (await db.get('SELECT mode FROM org_store WHERE org_id = ?', [org]))?.mode ?? 'open';
      const q = str(req.query.q, 100).toLowerCase();
      const vis = visibleWhere(ctx.user);
      const items = await db.all(`SELECT i.id, i.slug, i.name, i.kind, p.name AS publisher_name, p.org_id AS publisher_org, a.at AS approved_at
        FROM items i JOIN publishers p ON p.id = i.publisher_id LEFT JOIN org_item_approvals a ON a.item_id = i.id AND a.org_id = ?
        WHERE i.status = 'live' AND ${vis.sql}${q ? ' AND (LOWER(i.name) LIKE ? OR LOWER(i.slug) LIKE ?)' : ''} ORDER BY (a.at IS NULL), i.name`,
      [org, ...vis.args, ...(q ? [`%${q.replace(/[%_\\]/g, '')}%`, `%${q.replace(/[%_\\]/g, '')}%`] : [])]);
      const approvedCount = items.filter((i) => i.approved_at).length;
      render(ctx, {
        title: "My company's items", wide: true,
        body: html`<h1>My company's items</h1><p class="muted">${company?.name ?? ''}: ${approvedCount} item${approvedCount === 1 ? '' : 's'} approved.</p>
<section class="card"><h2>Who may download what</h2>${form(ctx, '/company/store/mode', html`<p>${select('mode', Object.entries(MODES).map(([value, label]) => ({ value, label })), mode)} ${button('Save')}</p>
<p class="muted small">With "Approved items only", your company's people download only the items approved below and your company's own private items. Items they downloaded before stay with them.</p>`)}</section>
<section class="card"><h2>Items</h2><form method="get" action="/company/store" class="filters">${input('q', q, { placeholder: 'Name' })} <button class="btn">Show</button></form>
${table(items, [
  { label: 'Item', cell: (i) => html`<a href="/items/${i.slug}">${i.name}</a> <span class="muted small">${i.kind} · ${i.publisher_name}</span>` },
  { label: 'State', cell: (i) => (i.publisher_org ? badge('Your company only', 'ok') : i.approved_at ? badge('Approved', 'ok') : badge('Not approved', 'warn')) },
  { label: '', cell: (i) => (i.publisher_org ? '' : form(ctx, `/company/store/items/${i.id}`, button(i.approved_at ? 'Remove approval' : 'Approve', { kind: i.approved_at ? 'secondary' : '', name: 'approve', value: i.approved_at ? 'no' : 'yes' }), { cls: 'inline' })) },
], { empty: 'No item found.' })}</section>`,
      });
    });

    r.post('/company/store/mode', need('company.store'), async (req, res) => {
      const ctx = req.ctx;
      const org = mine(ctx);
      if (!org) return forbidden(ctx);
      const mode = MODES[req.body.mode] ? req.body.mode : 'open';
      const row = await db.get('SELECT id FROM org_store WHERE org_id = ?', [org]);
      if (row) await db.update('org_store', row.id, { mode, updated_by: ctx.user.id, updated_at: now() });
      else await db.insert('org_store', { org_id: org, mode, updated_by: ctx.user.id, updated_at: now() });
      await ctx.audit('company.store_mode', 'organisation', org, { mode });
      return ctx.redirect('/company/store', mode === 'approved' ? 'Your people now download approved items only.' : 'Your people download any item.');
    });

    r.post('/company/store/items/:id', need('company.store'), async (req, res) => {
      const ctx = req.ctx;
      const org = mine(ctx);
      if (!org) return forbidden(ctx);
      const vis = visibleWhere(ctx.user);
      const item = await db.get(`SELECT i.* FROM items i WHERE i.id = ? AND i.status = 'live' AND ${vis.sql}`, [int(req.params.id), ...vis.args]);
      if (!item) return notFound(ctx);
      const back = str(req.body.back, 200).startsWith('/items/') ? str(req.body.back, 200) : '/company/store';
      await db.run('DELETE FROM org_item_approvals WHERE org_id = ? AND item_id = ?', [org, item.id]);
      if (req.body.approve === 'yes') await db.insert('org_item_approvals', { org_id: org, item_id: item.id, approved_by: ctx.user.id, at: now() });
      await ctx.audit(req.body.approve === 'yes' ? 'company.item_approve' : 'company.item_unapprove', 'item', item.id, { org });
      return ctx.redirect(back, req.body.approve === 'yes' ? `${item.name} approved for your company.` : `${item.name} is no longer approved.`);
    });
  },
};
