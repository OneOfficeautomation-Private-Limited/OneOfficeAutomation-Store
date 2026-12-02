// People of the store: find an account, give or take roles (store reviewer, administrator, ...), switch an account off
// or on, and invite staff. Members sign up themselves; publishers get their role when a reviewer approves them.
import { html, field, select } from '@ooa-portals/portal-core/html.mjs';
import { render, need, str, int, notFound } from '@ooa-portals/portal-core/app.mjs';
import { invite } from '@ooa-portals/portal-core/modules/accounts.mjs';
import { validEmail } from '@ooa-portals/portal-core/mail.mjs';
import { form, input, button, table, when, badge, checkbox, pager, pageOf } from '@ooa-portals/portal-core/ui.mjs';

const PAGE = 50;

export const peopleModule = {
  id: 'people',
  name: 'People',
  depends: ['accounts'],
  setupLinks: () => [{ group: 'People and access', href: '/admin/people', label: 'People and their roles', perm: 'users.manage' }],
  routes(r, S) {
    const db = S.db;
    r.get('/admin/people', need('users.manage'), async (req, res) => {
      const ctx = req.ctx;
      const q = str(req.query.q, 100).toLowerCase();
      const role = str(req.query.role, 60);
      const page = pageOf(ctx);
      const where = ['u.anonymised = 0'];
      const args = [];
      if (q) { where.push('(LOWER(u.email) LIKE ? OR LOWER(u.name) LIKE ?)'); const like = `%${q.replace(/[%_\\]/g, '')}%`; args.push(like, like); }
      if (role) { where.push('u.id IN (SELECT ur.user_id FROM user_roles ur JOIN roles ro ON ro.id = ur.role_id WHERE ro.code = ?)'); args.push(role); }
      const rows = await db.all(`SELECT u.* FROM users u WHERE ${where.join(' AND ')} ORDER BY u.created_at DESC LIMIT ? OFFSET ?`, [...args, PAGE + 1, (page - 1) * PAGE]);
      const roles = await db.all('SELECT * FROM roles ORDER BY name');
      const held = rows.length ? await db.all(`SELECT ur.user_id, ro.name FROM user_roles ur JOIN roles ro ON ro.id = ur.role_id WHERE ur.user_id IN (${rows.map(() => '?').join(', ')})`, rows.map((u) => u.id)) : [];
      const staffRoles = roles.filter((x) => x.audience === 'staff');
      render(ctx, {
        title: 'People', wide: true,
        body: html`<p class="muted"><a href="/admin">Setup</a></p><h1>People</h1>
<form method="get" action="/admin/people" class="filters">${input('q', q, { placeholder: 'Name or e-mail' })} ${select('role', [{ value: '', label: 'Any role' }, ...roles.map((x) => ({ value: x.code, label: x.name }))], role)} <button class="btn">Show</button></form>
${table(rows.slice(0, PAGE), [
  { label: 'Person', cell: (u) => html`<a href="/admin/people/${u.id}">${u.name}</a> <span class="muted small">${u.email}</span>` },
  { label: 'Roles', cell: (u) => held.filter((h) => h.user_id === u.id).map((h) => h.name).join(', ') },
  { label: 'State', cell: (u) => badge(u.status, u.status === 'active' ? 'ok' : 'warn') },
  { label: 'Last sign-in', cell: (u) => when(ctx, u.last_login_at) },
], { empty: 'Nobody found.' })}
${pager(ctx, { page, more: rows.length > PAGE })}
<section class="card narrow-card"><h2>Invite staff</h2>
${form(ctx, '/admin/people/invite', html`<div class="row">${field('E-mail', input('email', '', { type: 'email', required: true, max: 254 }))} ${field('Name', input('name', '', { required: true }))} ${field('Role', select('role', staffRoles.map((x) => ({ value: x.code, label: x.name })), 'store_reviewer'))}</div>
<p>${button('Send invitation')}</p>`)}<p class="muted small">Members make their own account; publishers get the publisher role when their application is approved.</p></section>`,
      });
    });

    r.post('/admin/people/invite', need('users.manage'), async (req, res) => {
      const ctx = req.ctx;
      const email = str(req.body.email, 254).toLowerCase();
      const name = str(req.body.name, 200);
      const role = await db.get("SELECT * FROM roles WHERE code = ? AND audience = 'staff'", [str(req.body.role, 60)]);
      if (!validEmail(email) || !name || !role) return ctx.redirect('/admin/people', 'Give an e-mail address, a name and a staff role.', 'error');
      try { await invite(S, ctx.user, { email, name, audience: 'staff', roles: [role.code] }); } catch (e) { return ctx.redirect('/admin/people', e.message, 'error'); }
      await ctx.redirect('/admin/people', `Invitation sent to ${email}.`);
    });

    r.get('/admin/people/:id', need('users.manage'), async (req, res) => {
      const ctx = req.ctx;
      const u = await db.get('SELECT * FROM users WHERE id = ?', [int(req.params.id)]);
      if (!u) return notFound(ctx);
      const roles = await db.all('SELECT * FROM roles ORDER BY audience, name');
      const mine = new Set((await db.all('SELECT role_id FROM user_roles WHERE user_id = ?', [u.id])).map((x) => x.role_id));
      const pubs = await db.all('SELECT p.slug, p.name, m.owner FROM publisher_members m JOIN publishers p ON p.id = m.publisher_id WHERE m.user_id = ?', [u.id]);
      const self = u.id === ctx.user.id;
      render(ctx, {
        title: u.name,
        body: html`<p class="muted"><a href="/admin/people">People</a></p><h1>${u.name}</h1>
<dl class="kv"><dt>E-mail</dt><dd>${u.email}</dd><dt>State</dt><dd>${badge(u.status, u.status === 'active' ? 'ok' : 'warn')}</dd><dt>Since</dt><dd>${when(ctx, u.created_at)}</dd><dt>Last sign-in</dt><dd>${when(ctx, u.last_login_at) || '—'}</dd>
<dt>Publishers</dt><dd>${pubs.length ? pubs.map((p, n) => html`${n ? ', ' : ''}<a href="/publishers/${p.slug}">${p.name}</a>${Number(p.owner) ? ' (owner)' : ''}`) : '—'}</dd></dl>
<section class="card"><h2>Roles</h2>${form(ctx, `/admin/people/${u.id}`, html`${roles.map((x) => html`<p>${checkbox(`role_${x.id}`, mine.has(x.id), html`<strong>${x.name}</strong> <span class="muted small">${x.description ?? ''}</span>`)}</p>`)}
${self ? html`<p class="muted small">You cannot take the administrator role from yourself.</p>` : ''}<p>${button('Save roles')}</p>`)}</section>
${self ? '' : html`<section class="card">${form(ctx, `/admin/people/${u.id}/status`, u.status === 'disabled'
  ? html`<p>Switched off: cannot sign in.</p><p>${button('Switch on', { name: 'status', value: 'active' })}</p>`
  : html`<p class="muted">Switching off ends the person's sessions at once; their items and records stay.</p><p>${button('Switch off', { kind: 'danger', name: 'status', value: 'disabled' })}</p>`)}</section>`}`,
      });
    });

    r.post('/admin/people/:id', need('users.manage'), async (req, res) => {
      const ctx = req.ctx;
      const u = await db.get('SELECT * FROM users WHERE id = ?', [int(req.params.id)]);
      if (!u) return notFound(ctx);
      const roles = await db.all('SELECT * FROM roles');
      const want = roles.filter((x) => req.body[`role_${x.id}`] === 'on');
      // keep the administrator role on yourself whatever the form says
      if (u.id === ctx.user.id) {
        const admin = roles.find((x) => x.code === 'admin');
        if (admin && await db.get('SELECT id FROM user_roles WHERE user_id = ? AND role_id = ?', [u.id, admin.id]) && !want.includes(admin)) want.push(admin);
      }
      await db.run('DELETE FROM user_roles WHERE user_id = ?', [u.id]);
      for (const x of want) await db.insert('user_roles', { user_id: u.id, role_id: x.id });
      await ctx.audit('user.roles', 'user', u.id, { roles: want.map((x) => x.code) });
      await ctx.redirect(`/admin/people/${u.id}`, 'Roles saved. They apply from the next page the person opens.');
    });

    r.post('/admin/people/:id/status', need('users.manage'), async (req, res) => {
      const ctx = req.ctx;
      const u = await db.get('SELECT * FROM users WHERE id = ?', [int(req.params.id)]);
      if (!u) return notFound(ctx);
      if (u.id === ctx.user.id) return ctx.redirect(`/admin/people/${u.id}`, 'You cannot switch yourself off.', 'error');
      const status = req.body.status === 'disabled' ? 'disabled' : 'active';
      await db.update('users', u.id, { status });
      if (status === 'disabled') await db.run('DELETE FROM sessions WHERE user_id = ?', [u.id]);
      await ctx.audit(`user.${status === 'disabled' ? 'disable' : 'enable'}`, 'user', u.id);
      await ctx.redirect(`/admin/people/${u.id}`, status === 'disabled' ? 'Switched off.' : 'Switched on.');
    });
  },
};
