// Review: every version a publisher sends is looked at by a reviewer (checks, a checklist, the file itself), then
// approved or refused with a reason. Signed-in people report items; reviewers withdraw or restore them. The catalogue
// for the product: the store hands out the approved templates as a folder in the layout `ooa release templates` reads,
// the vendor signs it on their own PC (the key never comes to the server) and uploads the signed feed, which the store
// checks against the approved versions before serving it at /catalogue/templates.json.
import path from 'node:path';
import { readFile, writeFile, mkdir, rename } from 'node:fs/promises';
import { html, field, select, textBlock, esc, raw } from '@ooa-portals/portal-core/html.mjs';
import { listState, applyList, hrefWith, renderListPage } from '@ooa-portals/portal-frame/kit.mjs';
import { frameWords } from '@ooa-portals/portal-core/frame.mjs';
import { render, need, str, int, notFound, ids } from '@ooa-portals/portal-core/app.mjs';
import { now, table as tbl } from '@ooa-portals/portal-core/db.mjs';
import { has } from '@ooa-portals/portal-core/rbac.mjs';
import { parseMultipart, dropTemp, showSize } from '@ooa-portals/portal-core/files.mjs';
import { form, input, button, textarea, table, when, badge, checkbox } from '@ooa-portals/portal-core/ui.mjs';
import { checkCatalogue, compareVersions } from '../lib/checks.mjs';
import { writeZip } from '../lib/zip.mjs';
import { KINDS, refreshLive, showChecks, checkResults } from './items.mjs';
import { membersOf, reviewers } from './publishers.mjs';

const feedPath = (S) => path.join(S.config.dataDir, 'catalogue', 'templates.json');

/** Live templates with their current version and its agents: what the signed catalogue must hold. */
async function approvedTemplates(S) {
  const rows = await S.db.all(`SELECT i.slug, i.name, i.summary, i.category, v.version, v.min_product, v.manifest, v.file_id, p.name AS publisher_name
    FROM items i JOIN item_versions v ON v.id = i.live_version_id JOIN publishers p ON p.id = i.publisher_id
    WHERE i.kind = 'template' AND i.status = 'live' ORDER BY i.slug`);
  return rows.map((r) => ({ ...r, agents: JSON.parse(r.manifest || '{}').agents ?? [] }));
}

async function tellMembers(S, publisherId, template, vars) {
  for (const m of await membersOf(S.db, publisherId)) await S.mail.queue({ to: m.email, template, locale: m.locale, vars });
}

export const reviewModule = {
  id: 'review',
  name: 'Review and catalogue',
  depends: ['items'],
  migrations: [{
    id: '001',
    tables: [
      tbl('item_reports', {
        id: 'id', item_id: 'ref!', user_id: 'ref', reason: 'str:60!', details: 'text', status: "str:20!='open'", created_at: 'time!',
        handled_by: 'ref', handled_at: 'time', note: 'text',
      }, { indexes: [['status'], ['item_id']] }),
      tbl('catalogue_uploads', {
        id: 'id', sha256: 'str:64!', size: 'bigint!', templates: 'int!', created: 'str:40', checks: 'json', uploaded_by: 'ref', uploaded_at: 'time!',
      }),
    ],
  }],
  permissions: [
    { key: 'items.review', label: 'Review versions and reports', group: 'Review' },
    { key: 'catalogue.manage', label: 'Publish the signed template catalogue', group: 'Review' },
  ],
  roles: [
    { code: 'admin', grants: { 'items.review': 'all', 'catalogue.manage': 'all' } },
    { code: 'store_reviewer', grants: { 'items.review': 'all', 'catalogue.manage': 'all' } },
  ],
  lists: [
    {
      name: 'report_reasons', label: 'Reasons for reporting an item',
      items: [
        { code: 'broken', label: 'Does not work' },
        { code: 'harmful', label: 'Harmful or does something unexpected' },
        { code: 'secrets', label: 'Holds passwords or personal data' },
        { code: 'rights', label: 'Copied without permission' },
        { code: 'other', label: 'Other' },
      ],
    },
    {
      name: 'review_checklist', label: 'Review checklist', help: 'A reviewer ticks every item before approving a version.',
      items: [
        { code: 'listing', label: 'Name, summary and description say truthfully what it does' },
        { code: 'nodata', label: 'No customer data, personal data or credentials in the file or the pictures' },
        { code: 'scope', label: 'It only does what the description says (no hidden steps, no unexpected addresses)' },
        { code: 'tested', label: 'Tried on a test installation, or the steps read through' },
        { code: 'licence', label: 'Licence and support contact are filled in' },
      ],
    },
  ],
  templates: [
    { key: 'version.approved', label: 'Version approved (to the publisher)', subject: 'Approved: {{item}} {{version}}', body: '{{item}} {{version}} is approved{{current}}.\n\n{{note}}\n\n{{site}}/items/{{slug}}\n' },
    { key: 'version.refused', label: 'Version refused (to the publisher)', subject: 'Not approved: {{item}} {{version}}', body: '{{item}} {{version}} was not approved.\n\nReason: {{note}}\n\nFix it and upload a new version: {{site}}/items/{{slug}}/edit\n' },
    { key: 'item.withdrawn', label: 'Item withdrawn by a reviewer (to the publisher)', subject: 'Withdrawn: {{item}}', body: 'A reviewer took {{item}} out of the store.\n\nReason: {{note}}\n\n{{site}}/items/{{slug}}/edit\n' },
    { key: 'report.new', label: 'Item reported (to reviewers)', subject: 'Reported: {{item}}', body: 'Someone reported {{item}}: {{reason}}.\n\n{{details}}\n\n{{site}}/review/reports\n' },
  ],
  menu: (ctx) => (has(ctx.user, 'items.review') || has(ctx.user, 'publishers.review') ? [{ href: '/review', label: 'Review', group: 'Admin', order: 30, icon: 'check2' }] : []),
  setupLinks: () => [
    { group: 'Store', href: '/review/catalogue', label: 'Signed template catalogue', perm: 'catalogue.manage' },
    { group: 'Store', href: '/admin/lists', label: 'Review checklist and report reasons (Lists)', perm: 'admin.lists' },
  ],
  routes(r, S) {
    const db = S.db;

    // ---- reports (any signed-in person) ----
    const liveItem = (slug) => db.get("SELECT * FROM items WHERE slug = ? AND status = 'live'", [str(slug, 60)]);
    r.get('/items/:slug/report', need(), async (req, res) => {
      const ctx = req.ctx;
      const item = await liveItem(req.params.slug);
      if (!item) return notFound(ctx);
      const reasons = await S.lists.items('report_reasons');
      render(ctx, {
        title: `Report ${item.name}`,
        body: html`<h1>Report ${item.name}</h1><p class="muted">A reviewer reads every report. For help using the item, ask its publisher (see Support on the item page).</p>
${form(ctx, `/items/${item.slug}/report`, html`${field('What is wrong', select('reason', reasons.map((x) => ({ value: x.code, label: x.label })), reasons[0]?.code))}
${field('Details', textarea('details', '', { rows: 6, max: 4000 }), 'What you saw, and the version.')}
<p>${button('Send report')} <a href="/items/${item.slug}">Cancel</a></p>`)}`,
      });
    });
    r.post('/items/:slug/report', need(), async (req, res) => {
      const ctx = req.ctx;
      const item = await liveItem(req.params.slug);
      if (!item) return notFound(ctx);
      const reasons = await S.lists.items('report_reasons');
      const reason = reasons.some((x) => x.code === req.body.reason) ? req.body.reason : 'other';
      const recent = await db.get('SELECT COUNT(*) AS n FROM item_reports WHERE user_id = ? AND created_at > ?', [ctx.user.id, now(new Date(Date.now() - 86400000))]);
      if (Number(recent.n) >= 10) return ctx.redirect(`/items/${item.slug}`, 'You sent many reports today. Try again tomorrow.', 'error');
      const details = str(req.body.details, 4000);
      const id = await db.insert('item_reports', { item_id: item.id, user_id: ctx.user.id, reason, details: details || null, status: 'open', created_at: now() });
      const label = await S.lists.label('report_reasons', reason);
      for (const rv of await reviewers(db, 'items.review')) await S.mail.queue({ to: rv.email, template: 'report.new', locale: rv.locale, vars: { item: item.name, reason: label, details } });
      await ctx.audit('item.report', 'item', item.id, { report: id, reason });
      await ctx.redirect(`/items/${item.slug}`, 'Thank you. A reviewer will look at it.');
    });

    // ---- the queue (page kit, look A): versions and publishers waiting, in one list; the other review lists on the left ----
    r.get('/review', need(), async (req, res) => {
      const ctx = req.ctx;
      const canItems = has(ctx.user, 'items.review');
      const canPubs = has(ctx.user, 'publishers.review');
      if (!canItems && !canPubs) return render(ctx, { status: 403, title: 'Not allowed', body: html`<h1>Not allowed</h1>` });
      const query = new URLSearchParams(Object.entries(req.query ?? {}).map(([k, v]) => [k, String([].concat(v)[0] ?? '')]));
      const versions = canItems ? await db.all(`SELECT v.*, i.name AS item_name, i.slug, i.kind, p.name AS publisher_name FROM item_versions v
        JOIN items i ON i.id = v.item_id JOIN publishers p ON p.id = i.publisher_id WHERE v.status = 'in_review' ORDER BY v.submitted_at`) : [];
      const pubs = canPubs ? await db.all("SELECT * FROM publishers WHERE status = 'pending' ORDER BY created_at") : [];
      const reports = canItems ? Number((await db.get("SELECT COUNT(*) AS n FROM item_reports WHERE status = 'open'"))?.n ?? 0) : 0;
      const rows = [
        ...versions.map((v) => ({ id: v.id, what: 'version', label: `${v.item_name} ${v.version}`, href: `/review/versions/${v.id}`, kind: v.kind, publisher: v.publisher_name, checks: v.checks, at: v.submitted_at })),
        ...pubs.map((p) => ({ id: p.id, what: 'publisher', label: p.name, slug: p.slug, href: `/review/publishers/${p.id}`, kind: '', publisher: p.name, at: p.created_at })),
      ];
      const WHAT = { version: 'New version', publisher: 'Publisher application' };
      const filters = [
        { name: 'what', label: 'Waiting', options: [...(canItems ? [{ value: 'version', label: 'New versions' }] : []), ...(canPubs ? [{ value: 'publisher', label: 'Publisher applications' }] : [])] },
        ...(canItems ? [{ name: 'kind', label: 'Type', options: Object.entries(KINDS).map(([value, label]) => ({ value, label })) }] : []),
        { name: 'publisher', label: 'Publisher', options: [...new Set(rows.map((x) => x.publisher))].sort().map((v) => ({ value: v, label: v })) },
      ];
      const sorts = { oldest: (a, b) => String(a.at ?? '').localeCompare(String(b.at ?? '')), newest: (a, b) => String(b.at ?? '').localeCompare(String(a.at ?? '')) };
      const sort = { name: 'sort', label: 'Sort', options: [{ value: 'oldest', label: 'Waiting longest first' }, { value: 'newest', label: 'Newest first' }] };
      const state = listState(query, { filters, sort });
      const result = applyList(rows, state, { searchIn: ['label', 'publisher', 'slug'], filters, sorts });
      const groups = [
        { label: 'Waiting', open: true, items: [
          ...(canItems ? [{ label: 'New versions', count: versions.length, href: hrefWith('/review', query, { what: state.filters.what === 'version' ? null : 'version' }), current: state.filters.what === 'version' }] : []),
          ...(canPubs ? [{ label: 'Publisher applications', count: pubs.length, href: hrefWith('/review', query, { what: state.filters.what === 'publisher' ? null : 'publisher' }), current: state.filters.what === 'publisher' }] : []),
        ] },
        { label: 'Other lists', open: true, items: [
          ...(canItems ? [{ label: 'Reports', count: reports, href: '/review/reports' }, { label: 'All items', href: '/review/items' }] : []),
          ...(canItems && has(ctx.user, 'catalogue.manage') ? [{ label: 'Signed template catalogue', href: '/review/catalogue' }] : []),
          ...(canPubs ? [{ label: 'All publishers', href: '/review/publishers' }] : []),
        ] },
      ];
      const checksCell = (x) => {
        if (x.what !== 'version') return '<span class="muted">—</span>';
        const w = checkResults(x.checks).filter((c) => c.level === 'warning').length;
        return String(w ? badge(`${w} to look at`, 'warn') : badge('Passed', 'ok'));
      };
      const body = renderListPage({
        t: frameWords(ctx), base: '/review', query, eyebrow: 'Review', title: 'Review',
        intro: 'What waits for a reviewer: new versions of items and publishers who asked to publish. Oldest first.',
        badges: [...(canItems ? [`${versions.length} versions waiting`] : []), ...(canPubs ? [`${pubs.length} publishers waiting`] : []), ...(reports ? [`${reports} open reports`] : [])],
        search: { placeholder: 'Item, version or publisher' }, filters, sort, state, result, groups, groupsLabel: 'Review lists',
        columns: [
          { key: 'label', label: 'What', width: 32, cls: 'wrap', html: (x) => `<a href="${esc(x.href)}">${esc(x.label)}</a>${x.slug ? ` <span class="muted mono">${esc(x.slug)}</span>` : ''}` },
          { key: 'what', label: 'Waiting', width: 16, html: (x) => esc(WHAT[x.what]) },
          { key: 'kind', label: 'Type', width: 10, html: (x) => esc(KINDS[x.kind] ?? '—') },
          { key: 'publisher', label: 'Publisher', width: 16, cls: 'wrap' },
          { key: 'checks', label: 'Checks', width: 10, html: checksCell },
          { key: 'at', label: 'Sent', width: 10, html: (x) => String(when(ctx, x.at)) },
        ],
        empty: { title: 'Nothing waiting.', hint: 'New versions and publisher applications appear here.' },
      });
      render(ctx, { title: 'Review', wide: true, body: raw(body) });
    });

    // ---- one version ----
    r.get('/review/versions/:id', need('items.review'), async (req, res) => {
      const ctx = req.ctx;
      const v = await db.get('SELECT * FROM item_versions WHERE id = ?', [int(req.params.id)]);
      if (!v) return notFound(ctx);
      const item = await db.get('SELECT * FROM items WHERE id = ?', [v.item_id]);
      const p = await db.get('SELECT * FROM publishers WHERE id = ?', [item.publisher_id]);
      const manifest = v.manifest ? JSON.parse(v.manifest) : null;
      const checklist = await S.lists.items('review_checklist');
      const earlier = (await db.all("SELECT version, decided_at FROM item_versions WHERE item_id = ? AND status = 'approved'", [item.id])).sort((a, b) => compareVersions(b.version, a.version));
      const errors = checkResults(v.checks).filter((c) => c.level === 'error').length;
      render(ctx, {
        title: `Review ${item.name} ${v.version}`, wide: true,
        body: html`<p class="muted"><a href="/review">Review</a></p><h1>${item.name} ${v.version}</h1>
<p class="muted">${KINDS[item.kind]} by <a href="/publishers/${p.slug}">${p.name}</a> · ${badge(v.status.replace('_', ' '), v.status === 'approved' ? 'ok' : 'warn')} · <a href="/items/${item.slug}">Item page</a></p>
<div class="item-layout"><div>
<section class="card"><h2>Automatic checks</h2>${showChecks(v.checks)}</section>
<section class="card"><h2>What it holds</h2>
${item.kind === 'toolkit' && manifest ? html`<dl class="kv"><dt>Class</dt><dd class="mono">${manifest.class}</dd><dt>Publisher in the jar</dt><dd class="mono">${manifest.publisher}</dd><dt>Toolkit id (listing)</dt><dd class="mono">${item.toolkit_id}</dd><dt>Classes</dt><dd>${manifest.classes}</dd></dl>` : ''}
${item.kind === 'template' && manifest ? html`${table(manifest.agents, [{ label: 'Agent', cell: (a) => a.name }, { label: 'Path', cell: (a) => html`<span class="mono small">${a.path}</span>` }, { label: 'SHA-256', cell: (a) => html`<span class="mono small">${String(a.sha256).slice(0, 12)}…</span>` }])}
${manifest.toolkits.length ? html`<p>Toolkits used: <span class="mono">${manifest.toolkits.join(', ')}</span></p>` : ''}` : ''}
<p><a href="/items/${item.slug}/versions/${v.version}/download">Download the file</a> (${showSize(Number(v.size))}, SHA-256 <span class="mono small">${v.sha256}</span>) and open it on a test installation.</p></section>
<section class="card"><h2>Listing</h2><p><strong>${item.summary}</strong></p>${item.description ? textBlock(item.description) : ''}
<p class="muted small">Works with: ${v.min_product ? `${v.min_product} or later` : 'any version'} · What changed: ${v.notes ?? '—'} · Approved before: ${earlier.map((e) => e.version).join(', ') || 'none'}</p></section>
</div><aside class="side">
${v.status === 'in_review' ? html`<section class="card"><h2>Decision</h2>
${form(ctx, `/review/versions/${v.id}`, html`${checklist.map((c) => html`<p>${checkbox(`check_${c.code}`, false, c.label)}</p>`)}
${field('Note to the publisher (needed to refuse)', textarea('note', '', { rows: 4, max: 4000 }))}
<p>${errors ? html`<span class="muted small">The checks found errors, so it can only be refused.</span>` : button('Approve', { name: 'decision', value: 'approve' })} ${button('Refuse', { kind: 'danger', name: 'decision', value: 'refuse' })}</p>`)}</section>`
    : html`<section class="card"><p>Decided ${when(ctx, v.decided_at)}${v.decision_note ? html`: ${v.decision_note}` : ''}</p></section>`}
</aside></div>`,
      });
    });
    r.post('/review/versions/:id', need('items.review'), async (req, res) => {
      const ctx = req.ctx;
      const v = await db.get("SELECT * FROM item_versions WHERE id = ? AND status = 'in_review'", [int(req.params.id)]);
      if (!v) return notFound(ctx);
      const item = await db.get('SELECT * FROM items WHERE id = ?', [v.item_id]);
      const back = `/review/versions/${v.id}`;
      const note = str(req.body.note, 4000);
      const vars = { item: item.name, version: v.version, slug: item.slug, note };
      if (req.body.decision === 'refuse') {
        if (!note) return ctx.redirect(back, 'Say why, so the publisher can fix it.', 'error');
        await db.update('item_versions', v.id, { status: 'refused', decided_by: ctx.user.id, decided_at: now(), decision_note: note });
        await tellMembers(S, item.publisher_id, 'version.refused', vars);
        await ctx.audit('version.refuse', 'item', item.id, { version: v.version, note });
        return ctx.redirect('/review', `${item.name} ${v.version} refused; the publisher was told.`);
      }
      if (req.body.decision !== 'approve') return ctx.redirect(back, 'Choose Approve or Refuse.', 'error');
      if (checkResults(v.checks).some((c) => c.level === 'error')) return ctx.redirect(back, 'The checks found errors; this version can only be refused.', 'error');
      const missing = (await S.lists.items('review_checklist')).filter((c) => req.body[`check_${c.code}`] !== 'on');
      if (missing.length) return ctx.redirect(back, `Tick every line of the checklist first (${missing.length} left).`, 'error');
      await db.update('item_versions', v.id, { status: 'approved', decided_by: ctx.user.id, decided_at: now(), decision_note: note || null });
      await refreshLive(db, item.id);
      const after = await db.get('SELECT live_version_id FROM items WHERE id = ?', [item.id]);
      await tellMembers(S, item.publisher_id, 'version.approved', { ...vars, current: after.live_version_id === v.id ? ' and is now the current version in the store' : '' });
      await ctx.audit('version.approve', 'item', item.id, { version: v.version });
      const signAgain = item.kind === 'template' && after.live_version_id === v.id ? ' The template catalogue needs signing again to include it.' : '';
      await ctx.redirect('/review', `${item.name} ${v.version} approved.${signAgain}`);
    });

    // ---- all items: withdraw and restore ----
    r.get('/review/items', need('items.review'), async (req, res) => {
      const ctx = req.ctx;
      const query = new URLSearchParams(Object.entries(req.query ?? {}).map(([k, v]) => [k, String([].concat(v)[0] ?? '')]));
      const items = await db.all(`SELECT i.*, p.name AS publisher_name, p.slug AS publisher_slug, v.version AS live_version, li.label AS category_label FROM items i JOIN publishers p ON p.id = i.publisher_id
        LEFT JOIN item_versions v ON v.id = i.live_version_id LEFT JOIN list_items li ON li.list = 'store_categories' AND li.code = i.category ORDER BY i.status, i.name`);
      for (const i of items) { i.featured_on = Number(i.featured) ? 'yes' : 'no'; i.downloads = Number(i.downloads); i.category_label = i.category_label ?? i.category; }
      const distinct = (k) => [...new Set(items.map((i) => i[k]).filter(Boolean))].sort();
      const filters = [
        { name: 'status', label: 'State', options: distinct('status').map((v) => ({ value: v, label: v })) },
        { name: 'kind', label: 'Type', options: Object.entries(KINDS).map(([value, label]) => ({ value, label })) },
        { name: 'category', label: 'Area', key: 'category_label', options: distinct('category_label').map((v) => ({ value: v, label: v })) },
        { name: 'publisher', label: 'Publisher', key: 'publisher_name', options: distinct('publisher_name').map((v) => ({ value: v, label: v })) },
        { name: 'featured', label: 'Featured', key: 'featured_on', options: [{ value: 'yes', label: 'Featured' }, { value: 'no', label: 'Not featured' }] },
      ];
      const sorts = { name: (a, b) => a.name.localeCompare(b.name), downloads: (a, b) => b.downloads - a.downloads || a.name.localeCompare(b.name), updated: (a, b) => String(b.updated_at).localeCompare(String(a.updated_at)) };
      const sort = { name: 'sort', label: 'Sort', options: [{ value: 'name', label: 'Name' }, { value: 'downloads', label: 'Most downloaded' }, { value: 'updated', label: 'Latest change' }] };
      const state = listState(query, { filters, sort });
      const result = applyList(items, state, { searchIn: ['name', 'slug', 'summary', 'publisher_name', 'toolkit_id'], filters, sorts });
      const groups = [{ label: 'States', open: true, items: distinct('status').map((s) => ({ label: s, count: items.filter((i) => i.status === s).length, href: hrefWith('/review/items', query, { status: state.filters.status === s ? null : s }), current: state.filters.status === s })) }];
      const body = renderListPage({
        t: frameWords(ctx), base: '/review/items', query, eyebrow: 'Review', title: 'All items',
        intro: 'Every item in any state. Feature a live item on the home page, withdraw one with a reason that is shown, or put a withdrawn one back.',
        badges: [`${items.length} items`, `${items.filter((i) => i.status === 'live').length} live`],
        actions: '<a class="btn secondary" href="/review">Review</a>',
        search: { placeholder: 'Name, address, summary or publisher' }, filters, sort, state, result, groups, groupsLabel: 'States',
        columns: [
          { key: 'name', label: 'Item', width: 24, cls: 'wrap', html: (i) => `<a href="/items/${esc(i.slug)}">${esc(i.name)}</a> <span class="muted">${esc(KINDS[i.kind] ?? i.kind)}</span>` },
          { key: 'publisher_name', label: 'Publisher', width: 12, cls: 'wrap' },
          { key: 'status', label: 'State', width: 8, html: (i) => String(badge(i.status, i.status === 'live' ? 'ok' : 'warn')) },
          { key: 'live_version', label: 'Current', width: 8, cls: 'mono', html: (i) => esc(i.live_version ?? '—') },
          { key: 'downloads', label: 'Downloads', width: 8, cls: 'num' },
          { key: 'featured', label: 'Featured', width: 12, html: (i) => (i.status === 'live' ? String(form(ctx, `/review/items/${i.id}/feature`, button(Number(i.featured) ? 'Featured: take out' : 'Feature', { kind: 'secondary small', name: 'on', value: Number(i.featured) ? '0' : '1' }), { cls: 'inline' })) : '') },
          { key: 'act', label: 'Withdraw or put back', width: 22, html: (i) => String(i.status === 'withdrawn' ? form(ctx, `/review/items/${i.id}/restore`, button('Put back', { kind: 'secondary' }), { cls: 'inline' })
            : i.status === 'live' ? form(ctx, `/review/items/${i.id}/withdraw`, html`${input('reason', '', { required: true, max: 500, placeholder: 'Reason (shown)' })} ${button('Withdraw', { kind: 'danger' })}`, { cls: 'inline' }) : '') },
        ],
        empty: { title: 'No items match.' },
      });
      render(ctx, { title: 'All items', wide: true, body: raw(body) });
    });
    r.post('/review/items/:id/withdraw', need('items.review'), async (req, res) => {
      const ctx = req.ctx;
      const item = await db.get('SELECT * FROM items WHERE id = ?', [int(req.params.id)]);
      if (!item) return notFound(ctx);
      const reason = str(req.body.reason, 500);
      if (!reason) return ctx.redirect(req.get('referer')?.includes('/review/reports') ? '/review/reports' : '/review/items', 'Give a reason.', 'error');
      await db.update('items', item.id, { status: 'withdrawn', withdrawn_reason: reason, updated_at: now() });
      await db.run("UPDATE item_versions SET status = 'draft' WHERE item_id = ? AND status = 'in_review'", [item.id]);
      await tellMembers(S, item.publisher_id, 'item.withdrawn', { item: item.name, slug: item.slug, note: reason });
      await ctx.audit('item.withdraw', 'item', item.id, { reason, by: 'reviewer' });
      await ctx.redirect('/review/items', `${item.name} withdrawn.${item.kind === 'template' ? ' It stays in the signed template catalogue until it is signed again.' : ''}`);
    });
    // featured items: only live (approved) items; reviewers and administrators (items.review)
    r.post('/review/items/:id/feature', need('items.review'), async (req, res) => {
      const ctx = req.ctx;
      const item = await db.get('SELECT * FROM items WHERE id = ?', [int(req.params.id)]);
      if (!item) return notFound(ctx);
      const on = req.body.on === '1';
      const back = req.get('referer')?.includes(`/items/${item.slug}`) ? `/items/${item.slug}` : '/review/items';
      if (on && item.status !== 'live') return ctx.redirect(back, 'Only items in the store can be featured.', 'error');
      await db.update('items', item.id, { featured: on ? 1 : 0, featured_at: on ? now() : null });
      await ctx.audit(on ? 'item.feature' : 'item.unfeature', 'item', item.id);
      await ctx.redirect(back, on ? `${item.name} is featured on the home page.` : `${item.name} is no longer featured.`);
    });
    r.post('/review/items/:id/restore', need('items.review'), async (req, res) => {
      const ctx = req.ctx;
      const item = await db.get("SELECT * FROM items WHERE id = ? AND status = 'withdrawn'", [int(req.params.id)]);
      if (!item) return notFound(ctx);
      await db.update('items', item.id, { status: 'draft', withdrawn_reason: null });
      await refreshLive(db, item.id);
      await ctx.audit('item.restore', 'item', item.id);
      await ctx.redirect('/review/items', `${item.name} is back.`);
    });

    // ---- reports (page kit): open, closed or all on the left (?show=; the old ?all=1 still shows all) ----
    r.get('/review/reports', need('items.review'), async (req, res) => {
      const ctx = req.ctx;
      const query = new URLSearchParams(Object.entries(req.query ?? {}).map(([k, v]) => [k, String([].concat(v)[0] ?? '')]));
      const SHOW = { open: 'Open', closed: 'Closed', all: 'All' };
      const show = SHOW[query.get('show')] ? query.get('show') : query.get('all') ? 'all' : 'open';
      const rows = await db.all(`SELECT r.*, i.name AS item_name, i.slug, i.status AS item_status, u.email FROM item_reports r JOIN items i ON i.id = r.item_id
        LEFT JOIN users u ON u.id = r.user_id ORDER BY r.created_at DESC, r.id DESC`);
      const reasons = new Map((await S.lists.items('report_reasons', { all: true })).map((x) => [x.code, x.label]));
      for (const x of rows) x.reason_label = reasons.get(x.reason) ?? x.reason;
      const inShow = rows.filter((x) => show === 'all' || x.status === show);
      const filters = [
        { name: 'reason', label: 'Reason', options: [...reasons].map(([value, label]) => ({ value, label })) },
        { name: 'item', label: 'Item', key: 'item_name', options: [...new Set(rows.map((x) => x.item_name))].sort().map((v) => ({ value: v, label: v })) },
      ];
      const sorts = { newest: (a, b) => String(b.created_at).localeCompare(String(a.created_at)) || b.id - a.id, oldest: (a, b) => String(a.created_at).localeCompare(String(b.created_at)) || a.id - b.id };
      const sort = { name: 'sort', label: 'Sort', options: [{ value: 'newest', label: 'Newest first' }, { value: 'oldest', label: 'Oldest first' }] };
      const state = listState(query, { filters, sort });
      const result = applyList(inShow, state, { searchIn: ['item_name', 'details', 'email', 'reason_label'], filters, sorts });
      const groups = [{ label: 'Reports', open: true, items: Object.entries(SHOW).map(([k, label]) => ({ label, count: k === 'all' ? rows.length : rows.filter((x) => x.status === k).length, href: hrefWith('/review/reports', query, { show: k, all: null }), current: k === show })) }];
      const body = renderListPage({
        t: frameWords(ctx), base: '/review/reports', query, eyebrow: 'Review', title: 'Reports',
        intro: 'Problems people reported with an item. Close a report with what was done; to take an item out of the store, use All items.',
        badges: [`${rows.filter((x) => x.status === 'open').length} open`, `${rows.length} in all`],
        actions: '<a class="btn secondary" href="/review/items">All items</a>',
        search: { placeholder: 'Item, details or who reported' }, filters, sort, state, result, groups, groupsLabel: 'Reports',
        columns: [
          { key: 'item_name', label: 'Item', width: 18, cls: 'wrap', html: (x) => `<a href="/items/${esc(x.slug)}">${esc(x.item_name)}</a>${x.item_status !== 'live' ? ` ${badge(x.item_status, 'warn')}` : ''}` },
          { key: 'reason_label', label: 'Reason', width: 14, cls: 'wrap' },
          { key: 'details', label: 'Details', width: 20, cls: 'wrap', html: (x) => `<span class="small">${esc(x.details ?? '')}</span>` },
          { key: 'email', label: 'From', width: 12, cls: 'wrap', html: (x) => `<span class="small">${esc(x.email ?? '')}</span>` },
          { key: 'created_at', label: 'When', width: 10, html: (x) => String(when(ctx, x.created_at)) },
          { key: 'act', label: 'Close', width: 20, html: (x) => String(x.status === 'open' ? form(ctx, `/review/reports/${x.id}/close`, html`${input('note', '', { max: 1000, placeholder: 'What was done' })} ${button('Close', { kind: 'secondary' })}`, { cls: 'inline' }) : html`<span class="muted small">Closed: ${x.note ?? ''}</span>`) },
        ],
        empty: { title: 'No reports.', hint: show === 'open' ? 'Nothing open. Closed reports are under Closed.' : 'Try another choice on the left.' },
      });
      const keep = `<input type="hidden" name="show" value="${esc(show)}">`;
      render(ctx, { title: 'Reports', wide: true, body: raw(body.replace(/(<form class="ok-filters"[^>]*>)/, (m) => `${m}${keep}`)) });
    });
    r.post('/review/reports/:id/close', need('items.review'), async (req, res) => {
      const ctx = req.ctx;
      const x = await db.get("SELECT * FROM item_reports WHERE id = ? AND status = 'open'", [int(req.params.id)]);
      if (!x) return notFound(ctx);
      await db.update('item_reports', x.id, { status: 'closed', handled_by: ctx.user.id, handled_at: now(), note: str(req.body.note, 1000) || null });
      await ctx.audit('report.close', 'item', x.item_id, { report: x.id });
      await ctx.redirect('/review/reports', 'Closed.');
    });

    // ---- the signed template catalogue ----
    r.get('/review/catalogue', need('catalogue.manage'), async (req, res) => {
      const ctx = req.ctx;
      const approved = await approvedTemplates(S);
      const last = await db.get('SELECT * FROM catalogue_uploads ORDER BY id DESC LIMIT 1');
      let inFeed = [];
      if (last) {
        const feed = await readFile(feedPath(S), 'utf8').catch(() => null);
        if (feed) inFeed = checkCatalogue(feed, S.config.vendorPublicKey, approved).templates;
      }
      const missing = approved.filter((a) => !inFeed.includes(a.slug));
      const extra = inFeed.filter((s) => !approved.some((a) => a.slug === s));
      render(ctx, {
        title: 'Signed template catalogue', wide: true,
        body: html`<p class="muted"><a href="/review">Review</a></p><h1>Signed template catalogue</h1>
<p class="muted">One CommandCenter lists templates from <a href="/catalogue/templates.json">/catalogue/templates.json</a> (setting <span class="mono">template_catalog_url</span>) and checks its signature with the ONEOFFICEAUTOMATION key, so the file is signed on the vendor's PC and never on this server.</p>
${last ? html`<p>Current catalogue: ${last.templates} template(s), uploaded ${when(ctx, last.uploaded_at)}${last.created ? `, signed ${last.created}` : ''}.</p>` : html`<p class="flash warn">No signed catalogue yet: the product sees no templates from the store.</p>`}
${missing.length || extra.length ? html`<p class="flash warn">Needs signing again.${missing.length ? ` Not in it yet: ${missing.map((m) => `${m.slug} ${m.version}`).join(', ')}.` : ''}${extra.length ? ` In it but no longer approved: ${extra.join(', ')}.` : ''}</p>` : last ? html`<p>${badge('Up to date', 'ok')}</p>` : ''}
<section class="card"><h2>1. Download the approved templates</h2>
<p>${approved.length} approved template(s). <a class="btn secondary" href="/review/catalogue/folder.zip">Download folder (.zip)</a></p>
<p class="muted small">One folder per template, each with <span class="mono">template.json</span> and its agent files.</p></section>
<section class="card"><h2>2. Sign it on your PC</h2>
<p>Unzip it, then run:</p><pre>ooa release templates --dir FOLDER --key "%USERPROFILE%\\OOA License Keys\\private.key" --out templates.json</pre>
<p class="muted small">Use the folder from step 1 unchanged: the store refuses a catalogue whose agents differ from the approved versions.</p></section>
<section class="card"><h2>3. Upload the signed file</h2>
${form(ctx, '/review/catalogue', html`${field('templates.json', html`<input type="file" name="file" required accept=".json">`)}<p>${button('Check and publish')}</p>`, { multipart: true })}</section>`,
      });
    });
    r.get('/review/catalogue/folder.zip', need('catalogue.manage'), async (req, res) => {
      const approved = await approvedTemplates(S);
      const files = [];
      const cats = new Map((await S.lists.items('store_categories', { all: true })).map((c) => [c.code, c.label]));
      for (const t of approved) {
        const f = await db.get('SELECT * FROM files WHERE id = ?', [t.file_id]);
        const bundle = JSON.parse((await readFile(path.join(S.config.dataDir, 'files', f.path), 'utf8')).replace(/^﻿/, ''));
        const agents = {};
        bundle.agents.forEach((a, n) => {
          const name = `agents/${String(n + 1).padStart(3, '0')}.json`;
          agents[a.path] = name;
          files.push({ name: `${t.slug}/${name}`, data: a.content });
        });
        files.push({ name: `${t.slug}/template.json`, data: `${JSON.stringify({ name: t.name, description: t.summary, category: cats.get(t.category) ?? 'Other', version: t.version,
          // the product shows who published it, links to its page here and checks the version it needs
          publisher: t.publisher_name, page: `${S.config.baseUrl}/items/${t.slug}`, ...(t.min_product ? { min_product: t.min_product } : {}), agents }, null, 2)}\n` });
      }
      const zip = writeZip(files);
      res.set({ 'Content-Type': 'application/zip', 'Content-Length': String(zip.length), 'Content-Disposition': `attachment; filename="store-templates-${now().slice(0, 10)}.zip"`, 'Cache-Control': 'private, no-store' });
      res.end(zip);
      await req.ctx.audit('catalogue.folder', 'catalogue', null, { templates: approved.length });
    });
    r.post('/review/catalogue', need('catalogue.manage'), async (req, res) => {
      const ctx = req.ctx;
      const parsed = await parseMultipart(req, { tmpDir: path.join(S.config.dataDir, 'tmp'), maxBytes: 20 * 1048576, maxFiles: 1, allowed: new Set(['json']) });
      try {
        if (!ctx.checkCsrf(parsed.fields._csrf)) return await ctx.redirect('/review/catalogue', 'The form was too old. Open the page again.', 'error');
        const f = parsed.files[0];
        if (!f) return await ctx.redirect('/review/catalogue', parsed.problems.join(' ') || 'Choose the signed templates.json.', 'error');
        const text = await readFile(f.tmp, 'utf8');
        const checked = checkCatalogue(text, S.config.vendorPublicKey, await approvedTemplates(S));
        const errors = checked.results.filter((c) => c.level === 'error');
        if (errors.length) return await ctx.redirect('/review/catalogue', `Not published: ${errors.map((e) => e.text).join(' ')}`, 'error');
        const target = feedPath(S);
        await mkdir(path.dirname(target), { recursive: true });
        await writeFile(`${target}.new`, text);
        await rename(`${target}.new`, target);
        await db.insert('catalogue_uploads', { sha256: f.sha256, size: f.size, templates: checked.templates.length, created: checked.created, checks: checked.results, uploaded_by: ctx.user.id, uploaded_at: now() });
        await ctx.audit('catalogue.publish', 'catalogue', null, { templates: checked.templates.length, sha256: f.sha256 });
        const warn = checked.results.filter((c) => c.level === 'warning').map((c) => c.text).join(' ');
        return await ctx.redirect('/review/catalogue', `Published: ${checked.templates.length} template(s).${warn ? ` ${warn}` : ''}`);
      } finally { await dropTemp(parsed.files); }
    });

    // ---- what the product reads ----
    r.get('/catalogue/templates.json', async (req, res) => {
      const text = await readFile(feedPath(S), 'utf8').catch(() => null);
      if (!text) return res.status(404).type('application/json').send('{"error":"No signed catalogue is published yet."}');
      res.set({ 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'public, max-age=300', 'Access-Control-Allow-Origin': '*', 'X-Content-Type-Options': 'nosniff' });
      res.send(text);
    });
    r.get('/catalogue/toolkits.json', async (req, res) => {
      const rows = await db.all(`SELECT i.slug, i.name, i.summary, i.toolkit_id, p.slug AS publisher, p.public_key, v.version, v.min_product, v.sha256, v.size, v.decided_at
        FROM items i JOIN publishers p ON p.id = i.publisher_id JOIN item_versions v ON v.id = i.live_version_id
        WHERE i.kind = 'toolkit' AND i.status = 'live' ORDER BY i.toolkit_id`);
      const base = S.config.baseUrl.replace(/\/$/, '');
      const body = {
        format: 'ooa-toolkits-1', generated: `${now().replace(' ', 'T')}Z`,
        note: 'A list, not signed: each jar is signed by its publisher and the product checks that signature on install.',
        toolkits: rows.map((t) => ({
          id: t.toolkit_id, name: t.name, summary: t.summary, publisher: t.publisher, publisher_key: t.public_key, publisher_key_url: `${base}/publishers/${t.publisher}/key.pub`,
          version: t.version, min_product: t.min_product, sha256: t.sha256, size: Number(t.size), page: `${base}/items/${t.slug}`,
          download: `${base}/items/${t.slug}/versions/${t.version}/download`,
        })),
      };
      res.set({ 'Cache-Control': 'public, max-age=300', 'Access-Control-Allow-Origin': '*' }).json(body);
    });
    void ids;
  },
};
