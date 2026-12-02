// Items: templates (agent bundles) and toolkits (signed jars). Anyone browses; downloading needs an account (decided
// 3 Dec 2026), so each download is recorded. Publishers list an item, add screenshots, and upload versions; every upload
// is checked at once (lib/checks.mjs) and a version with errors cannot be sent for review.
import path from 'node:path';
import { readFile } from 'node:fs/promises';
import { createReadStream } from 'node:fs';
import { html, field, select, textBlock, raw } from '@ooa-portals/portal-core/html.mjs';
import { render, need, str, int, notFound, forbidden } from '@ooa-portals/portal-core/app.mjs';
import { now, table as tbl } from '@ooa-portals/portal-core/db.mjs';
import { has } from '@ooa-portals/portal-core/rbac.mjs';
import { parseMultipart, storeFiles, dropTemp, sendFile, showSize } from '@ooa-portals/portal-core/files.mjs';
import { form, input, button, textarea, table, when, badge, pager, pageOf, checkbox } from '@ooa-portals/portal-core/ui.mjs';
import { checkTemplate, checkToolkit, compareVersions, VERSION_RE } from '../lib/checks.mjs';
import { canPublishFor, publishersOf, reviewers, SLUG_RE, slugify } from './publishers.mjs';

export const KINDS = { template: 'Template', toolkit: 'Toolkit' };
const PAGE = 24;
const urlOk = (u) => !u || /^https:\/\/[^\s<>"]+$/.test(u);
const supportOk = (s) => /^https:\/\/[^\s<>"]+$/.test(s) || /^[^\s@<>()",;:]+@[^\s@<>()",;:]+\.[^\s@<>()",;:]+$/.test(s);
const IMAGE_TYPES = { png: 'image/png', jpg: 'image/jpeg', jpeg: 'image/jpeg', webp: 'image/webp' };
const LEVEL_KIND = { error: 'bad', warning: 'warn', info: '' };

/** The highest approved version becomes the live one; the item is live when it has one (unless withdrawn). */
export async function refreshLive(db, itemId) {
  const item = await db.get('SELECT * FROM items WHERE id = ?', [itemId]);
  const ok = (await db.all("SELECT id, version FROM item_versions WHERE item_id = ? AND status = 'approved'", [itemId])).sort((a, b) => compareVersions(b.version, a.version));
  const status = item.status === 'withdrawn' ? 'withdrawn' : ok.length ? 'live' : 'draft';
  await db.update('items', itemId, { live_version_id: ok[0]?.id ?? null, status, updated_at: now() });
}
export const checkResults = (checks) => (Array.isArray(checks) ? checks : JSON.parse(checks || '[]'));
export const showChecks = (checks) => {
  const list = checkResults(checks);
  return list.length ? html`<ul class="checks-list">${list.map((c) => html`<li>${badge(c.level === 'error' ? 'Error' : c.level === 'warning' ? 'Check' : 'Info', LEVEL_KIND[c.level])} ${c.text}</li>`)}</ul>` : html`<p class="muted">No findings.</p>`;
};
const errorsIn = (checks) => checkResults(checks).filter((c) => c.level === 'error').length;

/** What the person may do with an item: see it at all, manage it (publisher), review it. */
async function access(ctx, item) {
  const manage = await canPublishFor(ctx, item.publisher_id);
  const review = has(ctx.user, 'items.review');
  return { manage, review, see: item.status === 'live' || manage || review };
}

const itemCard = (i) => html`<a class="item-card" href="/items/${i.slug}"><span class="kind">${KINDS[i.kind]}${i.category_label ? html` · ${i.category_label}` : ''}</span><strong>${i.name}</strong><span>${i.summary}</span><span class="muted small">${i.publisher_name}${i.live_version ? ` · ${i.live_version}` : ''} · ${i.downloads} download${Number(i.downloads) === 1 ? '' : 's'}</span></a>`;
const ITEM_SELECT = `SELECT i.*, p.name AS publisher_name, p.slug AS publisher_slug, v.version AS live_version, v.min_product, li.label AS category_label
  FROM items i JOIN publishers p ON p.id = i.publisher_id LEFT JOIN item_versions v ON v.id = i.live_version_id
  LEFT JOIN list_items li ON li.list = 'store_categories' AND li.code = i.category`;

/** How to use a downloaded file in the product, offline included. */
function howTo(item, pub) {
  if (item.kind === 'toolkit') {
    return html`<ol><li>In One CommandCenter, open <strong>Manage &gt; Agent ToolKits</strong>. Once per publisher, under <strong>Trusted publishers</strong>, enter <span class="mono">${pub.slug}</span> as Publisher, paste the key from <a href="/publishers/${pub.slug}/key.pub">${pub.slug}.pub</a> and choose <strong>Trust publisher</strong>.</li>
<li>Under <strong>Upload toolkit</strong>, pick the downloaded <span class="mono">.jar</span>. The product checks the signature again and refuses a changed file.</li>
<li>Agents can then use its actions; servers without internet access work the same way, from the file.</li></ol>`;
  }
  return html`<ol><li>In One CommandCenter, open <strong>Build &gt; Agents</strong>, tab <strong>Public</strong>, and choose <strong>Import</strong> (needs the import permission).</li>
<li>Pick the downloaded <span class="mono">.json</span>. The product checks every agent and stores all or nothing.</li>
<li>Fill in the credentials and values the agents ask for, test them, then make them live. Servers without internet access work the same way, from the file.</li></ol>`;
}

export const itemsModule = {
  id: 'items',
  name: 'Templates and toolkits',
  depends: ['publishers'],
  migrations: [{
    id: '001',
    tables: [
      tbl('items', {
        id: 'id', slug: 'str:60!', kind: 'str:20!', publisher_id: 'ref!', name: 'str:120!', summary: 'str:300!', description: 'text', category: 'str:60!',
        tags: 'str:300', licence: 'str:60!', licence_text: 'text', support: 'str:300!', homepage: 'str:300', toolkit_id: 'str:120',
        status: "str:20!='draft'", downloads: 'int!=0', live_version_id: 'ref', withdrawn_reason: 'text', created_by: 'ref', created_at: 'time!', updated_at: 'time!',
      }, { unique: [['slug']], indexes: [['status', 'kind'], ['publisher_id'], ['toolkit_id']] }),
      tbl('item_versions', {
        id: 'id', item_id: 'ref!', version: 'str:40!', notes: 'text', min_product: 'str:40', file_id: 'ref!', sha256: 'str:64!', size: 'bigint!',
        file_name: 'str:255!', status: "str:20!='draft'", checks: 'json', manifest: 'json', created_by: 'ref', created_at: 'time!',
        submitted_at: 'time', decided_by: 'ref', decided_at: 'time', decision_note: 'text',
      }, { unique: [['item_id', 'version']], indexes: [['status']] }),
      tbl('item_images', { id: 'id', item_id: 'ref!', file_id: 'ref!', sort: 'int!=0', caption: 'str:200' }, { indexes: [['item_id']] }),
      tbl('downloads', { id: 'id', item_id: 'ref!', version_id: 'ref!', user_id: 'ref', at: 'time!', ip: 'str:64' }, { indexes: [['item_id'], ['user_id']] }),
    ],
  }],
  permissions: [
    { key: 'items.download', label: 'Download templates and toolkits', group: 'Store' },
  ],
  roles: [
    { code: 'admin', grants: { 'items.download': 'all' } },
    { code: 'member', grants: { 'items.download': 'all' } },
    { code: 'store_reviewer', grants: { 'items.download': 'all' } },
  ],
  settings: [
    { key: 'store.max_mb', value: 50, label: 'Largest template or toolkit file (MB)', group: 'Store', type: 'int' },
    { key: 'store.max_images', value: 6, label: 'Screenshots per item', group: 'Store', type: 'int' },
  ],
  lists: [
    {
      name: 'store_categories', label: 'Store categories', help: 'The first eight match the categories of templates in the product.',
      items: ['Finance', 'Human resources', 'Sales', 'Customer service', 'IT', 'Operations', 'Documents', 'Other'].map((l) => ({ code: slugify(l), label: l })),
    },
    {
      name: 'store_licences', label: 'Licences for items',
      items: [
        { code: 'free-change', label: 'Free to use and change' },
        { code: 'free-nochange', label: 'Free to use, not to change or pass on' },
        { code: 'other', label: 'Other (the terms are given)' },
      ],
    },
  ],
  templates: [
    { key: 'version.submitted', label: 'Version sent for review (to reviewers)', subject: 'To review: {{item}} {{version}}', body: '{{publisher}} sent {{item}} {{version}} ({{kind}}) for review.\n\nReview it: {{site}}/review/versions/{{id}}\n' },
  ],
  menu: (ctx) => [
    { href: '/items', label: 'Browse', order: 10 },
    ...(ctx.user && (has(ctx.user, 'publishers.apply') || has(ctx.user, 'items.publish')) ? [{ href: '/publish', label: 'Publish', order: 20 }] : []),
  ],
  setupLinks: () => [{ group: 'Store', href: '/admin/lists', label: 'Categories and licences (Lists)', perm: 'admin.lists' }],
  routes(r, S) {
    const db = S.db;
    const lists = async () => ({ categories: await S.lists.items('store_categories'), licences: await S.lists.items('store_licences') });

    // ---- home and browse ----
    r.get('/', async (req, res) => {
      const ctx = req.ctx;
      const { categories } = await lists();
      const counts = new Map((await db.all("SELECT category, COUNT(*) AS n FROM items WHERE status = 'live' GROUP BY category")).map((c) => [c.category, Number(c.n)]));
      const newest = await db.all(`${ITEM_SELECT} WHERE i.status = 'live' ORDER BY i.updated_at DESC LIMIT 8`);
      const popular = await db.all(`${ITEM_SELECT} WHERE i.status = 'live' ORDER BY i.downloads DESC, i.name LIMIT 8`);
      render(ctx, {
        title: 'Store', wide: true,
        body: html`<h1>Templates and toolkits</h1>
<p class="muted">Ready-made agents and toolkits for One CommandCenter, from ONEOFFICEAUTOMATION and approved partners. Every version is checked automatically and by a reviewer before it appears here. Review and test an item before you use it in production.</p>
<form method="get" action="/items" class="filters">${input('q', '', { placeholder: 'Search templates and toolkits' })} <button class="btn">Search</button> <a href="/items?kind=template">Templates</a> <a href="/items?kind=toolkit">Toolkits</a></form>
<nav class="tabs" aria-label="Categories">${categories.map((c) => html`<a href="/items?category=${c.code}">${c.label} <span class="muted">${counts.get(c.code) ?? 0}</span></a>`)}</nav>
<h2>Newest</h2>${newest.length ? html`<div class="cards">${newest.map(itemCard)}</div>` : html`<p class="muted">Nothing published yet.</p>`}
${popular.length ? html`<h2>Most downloaded</h2><div class="cards">${popular.map(itemCard)}</div>` : ''}`,
      });
    });

    r.get('/items', async (req, res) => {
      const ctx = req.ctx;
      const q = { q: str(req.query.q, 100), kind: str(req.query.kind, 20), category: str(req.query.category, 60), publisher: str(req.query.publisher, 60), product: str(req.query.product, 40), sort: str(req.query.sort, 10) };
      const where = ["i.status = 'live'"];
      const args = [];
      if (q.q) { where.push('(LOWER(i.name) LIKE ? OR LOWER(i.summary) LIKE ? OR LOWER(i.tags) LIKE ? OR LOWER(i.toolkit_id) LIKE ?)'); const like = `%${q.q.toLowerCase().replace(/[%_\\]/g, '')}%`; args.push(like, like, like, like); }
      if (KINDS[q.kind]) { where.push('i.kind = ?'); args.push(q.kind); }
      if (q.category) { where.push('i.category = ?'); args.push(q.category); }
      if (q.publisher) { where.push('p.slug = ?'); args.push(q.publisher); }
      const order = q.sort === 'popular' ? 'i.downloads DESC, i.name' : q.sort === 'name' ? 'i.name' : 'i.updated_at DESC';
      const page = pageOf(ctx);
      let rows = await db.all(`${ITEM_SELECT} WHERE ${where.join(' AND ')} ORDER BY ${order} LIMIT ? OFFSET ?`, [...args, 500, 0]);
      if (q.product && VERSION_RE.test(q.product)) rows = rows.filter((i) => !i.min_product || compareVersions(i.min_product, q.product) <= 0);
      const shown = rows.slice((page - 1) * PAGE, page * PAGE);
      const { categories } = await lists();
      render(ctx, {
        title: 'Browse', wide: true,
        body: html`<h1>Browse</h1>
<form method="get" action="/items" class="filters">${input('q', q.q, { placeholder: 'Words' })}
${select('kind', [{ value: '', label: 'Templates and toolkits' }, ...Object.entries(KINDS).map(([value, label]) => ({ value, label: `${label}s` }))], q.kind)}
${select('category', [{ value: '', label: 'Every category' }, ...categories.map((c) => ({ value: c.code, label: c.label }))], q.category)}
${input('product', q.product, { placeholder: 'Works with version', max: 40 })}
${select('sort', [{ value: 'new', label: 'Newest' }, { value: 'popular', label: 'Most downloaded' }, { value: 'name', label: 'Name' }], q.sort || 'new')}
<button class="btn">Show</button></form>
${shown.length ? html`<div class="cards">${shown.map(itemCard)}</div>` : html`<p class="muted">Nothing found. Try fewer words or another category.</p>`}
${pager(ctx, { page, more: rows.length > page * PAGE })}`,
      });
    });

    // ---- item page ----
    r.get('/items/:slug', async (req, res) => {
      const ctx = req.ctx;
      const item = await db.get(`${ITEM_SELECT} WHERE i.slug = ?`, [str(req.params.slug, 60)]);
      if (!item) return notFound(ctx);
      const can = await access(ctx, item);
      if (!can.see) return notFound(ctx);
      const pub = await db.get('SELECT * FROM publishers WHERE id = ?', [item.publisher_id]);
      const versions = await db.all(`SELECT * FROM item_versions WHERE item_id = ?${can.manage || can.review ? '' : " AND status = 'approved'"}`, [item.id]);
      versions.sort((a, b) => compareVersions(b.version, a.version));
      const live = versions.find((v) => v.id === item.live_version_id);
      const images = await db.all('SELECT * FROM item_images WHERE item_id = ? ORDER BY sort, id', [item.id]);
      const manifest = live?.manifest ? JSON.parse(live.manifest) : null;
      const licence = await S.lists.label('store_licences', item.licence);
      const support = /^https:/.test(item.support) ? html`<a href="${item.support}" rel="noopener nofollow">${item.support}</a>` : html`<a href="mailto:${item.support}">${item.support}</a>`;
      render(ctx, {
        title: item.name, wide: true,
        body: html`<p class="muted"><a href="/items?kind=${item.kind}">${KINDS[item.kind]}s</a> · <a href="/items?category=${item.category}">${item.category_label ?? item.category}</a></p>
<h1>${item.name}</h1>
<p>${item.summary}</p>
<p class="muted">By <a href="/publishers/${pub.slug}">${pub.name}</a>${live ? html` · version ${live.version}` : ''} · ${item.downloads} download${Number(item.downloads) === 1 ? '' : 's'}${item.status !== 'live' ? html` · ${badge(item.status, 'warn')}` : ''}${can.manage ? html` · <a href="/items/${item.slug}/edit">Manage</a>` : ''}</p>
${item.status === 'withdrawn' && item.withdrawn_reason ? html`<p class="flash warn">Withdrawn: ${item.withdrawn_reason}</p>` : ''}
<div class="item-layout"><div>
${images.length ? html`<div class="shots">${images.map((im) => html`<figure><img src="/items/${item.slug}/images/${im.id}" alt="${im.caption || item.name}" loading="lazy">${im.caption ? html`<figcaption class="muted">${im.caption}</figcaption>` : ''}</figure>`)}</div>` : ''}
${item.description ? html`<section>${textBlock(item.description)}</section>` : ''}
<section class="card"><h2>How to use it</h2>${howTo(item, pub)}<p class="muted small">Items come from their publishers. Check what an item does and test it before you use it in production.</p></section>
<section><h2>Versions</h2>${table(versions, [
  { label: 'Version', cell: (v) => html`${v.version}${v.id === item.live_version_id ? html` ${badge('Current', 'ok')}` : ''}${v.status !== 'approved' ? html` ${badge(v.status, 'warn')}` : ''}` },
  { label: 'Works with', cell: (v) => (v.min_product ? `${v.min_product} or later` : 'Any version') },
  { label: 'Approved', cell: (v) => when(ctx, v.decided_at) },
  { label: 'What changed', cell: (v) => html`<span class="muted">${v.notes ?? ''}</span>` },
  { label: '', cell: (v) => (v.status === 'approved' && item.status === 'live' ? html`<a href="/items/${item.slug}/versions/${v.version}/download">Download</a>` : '') },
], { empty: 'No approved version yet.' })}</section>
</div>
<aside class="side">
<section class="card">${live && item.status === 'live' ? html`<p><a class="btn" href="/items/${item.slug}/versions/${live.version}/download">Download ${live.version}</a></p>
<p class="muted small">${ctx.user ? '' : 'Downloading needs an account (free). '}${showSize(Number(live.size))} · SHA-256 <span class="mono">${live.sha256.slice(0, 16)}…</span></p>` : html`<p class="muted">No version to download.</p>`}
<dl class="kv"><dt>Publisher</dt><dd><a href="/publishers/${pub.slug}">${pub.name}</a></dd>
${item.kind === 'toolkit' && item.toolkit_id ? html`<dt>Toolkit id</dt><dd class="mono">${item.toolkit_id}</dd>` : ''}
<dt>Works with</dt><dd>${live?.min_product ? `${live.min_product} or later` : 'Any version'}</dd>
<dt>Licence</dt><dd>${licence}${item.licence_text ? html`<br><span class="muted small">${item.licence_text}</span>` : ''}</dd>
<dt>Support</dt><dd>${support}</dd>
${item.homepage ? html`<dt>More</dt><dd><a href="${item.homepage}" rel="noopener nofollow">${item.homepage}</a></dd>` : ''}
${manifest?.toolkits?.length ? html`<dt>Needs toolkits</dt><dd class="mono small">${manifest.toolkits.join(', ')}</dd>` : ''}
${manifest?.agents ? html`<dt>Agents</dt><dd>${manifest.agents.length}</dd>` : ''}
${item.tags ? html`<dt>Tags</dt><dd>${item.tags}</dd>` : ''}</dl>
${ctx.user && item.status === 'live' ? html`<p class="small"><a href="/items/${item.slug}/report">Report this item</a></p>` : ''}</section>
</aside></div>`,
      });
    });

    r.get('/items/:slug/images/:id', async (req, res) => {
      const ctx = req.ctx;
      const item = await db.get('SELECT * FROM items WHERE slug = ?', [str(req.params.slug, 60)]);
      if (!item || !(await access(ctx, item)).see) return notFound(ctx);
      const f = await db.get('SELECT f.* FROM item_images im JOIN files f ON f.id = im.file_id WHERE im.id = ? AND im.item_id = ?', [int(req.params.id), item.id]);
      if (!f || !Object.values(IMAGE_TYPES).includes(f.mime)) return notFound(ctx);
      res.set({ 'Content-Type': f.mime, 'Content-Length': String(f.size), 'X-Content-Type-Options': 'nosniff', 'Content-Security-Policy': "default-src 'none'; sandbox", 'Cache-Control': 'public, max-age=86400' });
      createReadStream(path.join(S.config.dataDir, 'files', f.path)).on('error', () => res.destroy()).pipe(res);
    });

    r.get('/items/:slug/versions/:version/download', need('items.download'), async (req, res) => {
      const ctx = req.ctx;
      const item = await db.get('SELECT * FROM items WHERE slug = ?', [str(req.params.slug, 60)]);
      if (!item) return notFound(ctx);
      const can = await access(ctx, item);
      const v = await db.get('SELECT * FROM item_versions WHERE item_id = ? AND version = ?', [item.id, str(req.params.version, 40)]);
      // others download approved versions of live items; the publisher and reviewers may fetch any version to check it
      if (!v || (!(item.status === 'live' && v.status === 'approved') && !can.manage && !can.review)) return notFound(ctx);
      const f = await db.get('SELECT * FROM files WHERE id = ?', [v.file_id]);
      if (item.status === 'live' && v.status === 'approved') {
        await db.insert('downloads', { item_id: item.id, version_id: v.id, user_id: ctx.user.id, at: now(), ip: ctx.ip ?? null });
        await db.run('UPDATE items SET downloads = downloads + 1 WHERE id = ?', [item.id]);
      }
      sendFile(res, S, { ...f, mime: 'application/octet-stream', name: `${item.slug}-${v.version}.${item.kind === 'toolkit' ? 'jar' : 'json'}` });
    });

    // ---- publisher's home ----
    r.get('/publish', need(), async (req, res) => {
      const ctx = req.ctx;
      if (!has(ctx.user, 'publishers.apply') && !has(ctx.user, 'items.publish')) return forbidden(ctx);
      const mine = await publishersOf(db, ctx.user.id);
      const all = ctx.user.access.grants.get('items.publish')?.has('all');
      const pubs = all ? await db.all("SELECT * FROM publishers WHERE status = 'approved' ORDER BY name") : mine.filter((p) => p.status === 'approved');
      const items = pubs.length ? await db.all(`${ITEM_SELECT} WHERE i.publisher_id IN (${pubs.map(() => '?').join(', ')}) ORDER BY i.updated_at DESC`, pubs.map((p) => p.id)) : [];
      const waiting = await db.all(`SELECT v.item_id, v.status FROM item_versions v WHERE v.item_id IN (${items.map(() => '?').join(', ') || 'NULL'}) AND v.status IN ('draft', 'in_review', 'refused')`, items.map((i) => i.id));
      render(ctx, {
        title: 'Publish', wide: true,
        body: html`<h1>Publish</h1>
${mine.length ? html`<p class="muted">Your publishers: ${mine.map((p, n) => html`${n ? ', ' : ''}<a href="/publishers/${p.slug}/manage">${p.name}</a> ${p.status !== 'approved' ? badge(p.status, 'warn') : ''}`)}</p>` : ''}
${pubs.length ? html`<p>${form(ctx, '/publish/new', html`${select('publisher_id', pubs.map((p) => ({ value: p.id, label: p.name })), pubs[0].id)} ${select('kind', Object.entries(KINDS).map(([value, label]) => ({ value, label })), 'template')} ${button('New item')}`, { cls: 'inline' })}</p>
<h2>Items</h2>${table(items, [
  { label: 'Item', cell: (i) => html`<a href="/items/${i.slug}/edit">${i.name}</a> <span class="muted">${KINDS[i.kind]}</span>` },
  { label: 'Publisher', cell: (i) => i.publisher_name },
  { label: 'State', cell: (i) => badge(i.status, i.status === 'live' ? 'ok' : 'warn') },
  { label: 'Current', cell: (i) => i.live_version ?? '—' },
  { label: 'Waiting', cell: (i) => waiting.filter((w) => w.item_id === i.id).map((w) => w.status).join(', ') },
  { label: 'Downloads', cell: (i) => i.downloads, num: true },
])}` : ''}
${!all && has(ctx.user, 'publishers.apply') ? html`<section class="card narrow-card"><h2>${mine.length ? 'Apply for another publisher' : 'Apply to publish'}</h2>
<p class="muted">ONEOFFICEAUTOMATION staff and partners publish here. A reviewer checks each application. The publisher id names your toolkits' signing key (<span class="mono">ooa toolkit keygen --publisher ID</span>) and cannot change later.</p>
${form(ctx, '/publish/apply', html`${field('Publisher name (your company)', input('name', '', { required: true }))}
${field('Publisher id', input('slug', '', { max: 60, placeholder: 'e.g. acme' }), 'Lower-case letters, digits and -. Empty: made from the name.')}
${field('Website', input('website', '', { max: 300, placeholder: 'https://' }))}
${field('What you will publish', textarea('about', '', { rows: 4, max: 4000 }))}
<p>${button('Apply')}</p>`)}</section>` : ''}`,
      });
    });

    r.post('/publish/new', need('items.publish'), async (req, res) => {
      const ctx = req.ctx;
      const p = await db.get("SELECT * FROM publishers WHERE id = ? AND status = 'approved'", [int(req.body.publisher_id)]);
      const kind = KINDS[req.body.kind] ? req.body.kind : 'template';
      if (!p || !(await canPublishFor(ctx, p.id))) return forbidden(ctx);
      res.redirect(303, `/publish/new/${p.slug}/${kind}`);
    });
    r.get('/publish/new/:pub/:kind', need('items.publish'), async (req, res) => {
      const ctx = req.ctx;
      const p = await db.get("SELECT * FROM publishers WHERE slug = ? AND status = 'approved'", [str(req.params.pub, 60)]);
      const kind = req.params.kind;
      if (!p || !KINDS[kind]) return notFound(ctx);
      if (!(await canPublishFor(ctx, p.id))) return forbidden(ctx);
      render(ctx, { title: `New ${KINDS[kind].toLowerCase()}`, body: html`<h1>New ${KINDS[kind].toLowerCase()} for ${p.name}</h1>${await listingForm(ctx, `/publish/new/${p.slug}/${kind}`, { kind }, p)}` });
    });
    r.post('/publish/new/:pub/:kind', need('items.publish'), async (req, res) => {
      const ctx = req.ctx;
      const p = await db.get("SELECT * FROM publishers WHERE slug = ? AND status = 'approved'", [str(req.params.pub, 60)]);
      const kind = req.params.kind;
      if (!p || !KINDS[kind]) return notFound(ctx);
      if (!(await canPublishFor(ctx, p.id))) return forbidden(ctx);
      const back = `/publish/new/${p.slug}/${kind}`;
      const { values, problem } = await readListing(req.body, kind, p);
      if (problem) return ctx.redirect(back, problem, 'error');
      const slug = str(req.body.slug, 60).toLowerCase() || slugify(values.name);
      if (!SLUG_RE.test(slug)) return ctx.redirect(back, 'The address name needs 2-60 lower-case letters, digits and -.', 'error');
      if (await db.get('SELECT id FROM items WHERE slug = ?', [slug])) return ctx.redirect(back, `The address name "${slug}" is taken. Choose another.`, 'error');
      if (kind === 'toolkit' && await db.get('SELECT id FROM items WHERE toolkit_id = ?', [values.toolkit_id])) return ctx.redirect(back, `Toolkit ${values.toolkit_id} already has an item; add a version to it instead.`, 'error');
      const id = await db.insert('items', { ...values, slug, kind, publisher_id: p.id, status: 'draft', downloads: 0, created_by: ctx.user.id, created_at: now(), updated_at: now() });
      await ctx.audit('item.create', 'item', id, { slug, kind });
      await ctx.redirect(`/items/${slug}/edit`, 'Item made. Next: upload the first version.');
    });

    async function listingForm(ctx, action, it, p) {
      const { categories, licences } = await lists();
      return form(ctx, action, html`<div class="cols"><div>
${field('Name', input('name', it.name, { required: true, max: 120 }))}
${it.id ? '' : field('Address name', input('slug', '', { max: 60, placeholder: 'empty: made from the name' }), 'Part of the address: /items/<name>. Cannot change later.')}
${field('In one sentence', input('summary', it.summary, { required: true, max: 300 }))}
${field('Description', textarea('description', it.description, { rows: 10, max: 20000 }), 'What it does, what it needs (toolkits, credentials, files), how to set it up. Plain text; https links work.')}
</div><div>
${it.kind === 'toolkit' ? field('Toolkit id', input('toolkit_id', it.toolkit_id, { required: true, max: 120, placeholder: `${p.slug}.something` }), 'As in the toolkit class (@OoaPackage id). The product checks it on install.') : ''}
${field('Category', select('category', categories.map((c) => ({ value: c.code, label: c.label })), it.category))}
${field('Tags', input('tags', it.tags, { max: 300, placeholder: 'invoices, excel, sap' }))}
${field('Licence', select('licence', licences.map((l) => ({ value: l.code, label: l.label })), it.licence))}
${field('Licence terms (when Other)', textarea('licence_text', it.licence_text, { rows: 3, max: 4000 }))}
${field('Support', input('support', it.support, { required: true, max: 300, placeholder: 'https:// or an e-mail address' }), 'Where users get help with this item.')}
${field('More information', input('homepage', it.homepage, { max: 300, placeholder: 'https://' }))}
</div></div><p>${button('Save')}</p>`);
    }
    async function readListing(body, kind, p) {
      const { categories, licences } = await lists();
      const v = {
        name: str(body.name, 120), summary: str(body.summary, 300), description: str(body.description, 20000) || null,
        category: categories.some((c) => c.code === body.category) ? body.category : 'other',
        tags: str(body.tags, 300).toLowerCase() || null, licence: licences.some((l) => l.code === body.licence) ? body.licence : 'free-change',
        licence_text: str(body.licence_text, 4000) || null, support: str(body.support, 300), homepage: str(body.homepage, 300) || null,
        toolkit_id: kind === 'toolkit' ? str(body.toolkit_id, 120) : null,
      };
      if (!v.name || !v.summary) return { problem: 'Give a name and a one-sentence summary.' };
      if (!supportOk(v.support)) return { problem: 'Support must be an https:// address or an e-mail address.' };
      if (!urlOk(v.homepage)) return { problem: 'More information must be an https:// address.' };
      if (v.licence === 'other' && !v.licence_text) return { problem: 'Give the licence terms, or choose a licence from the list.' };
      if (kind === 'toolkit' && !/^[a-z][a-z0-9_]*(\.[a-z][a-z0-9_]*)+$/.test(v.toolkit_id ?? '')) return { problem: `The toolkit id looks like ${p.slug}.name (lower-case, with a dot).` };
      return { values: v };
    }

    // ---- manage an item ----
    const managed = async (ctx, slug) => {
      const item = await db.get('SELECT * FROM items WHERE slug = ?', [str(slug, 60)]);
      if (!item) return { miss: true };
      if (!(await canPublishFor(ctx, item.publisher_id))) return { deny: true };
      return { item };
    };
    r.get('/items/:slug/edit', need('items.publish'), async (req, res) => {
      const ctx = req.ctx;
      const { item, miss, deny } = await managed(ctx, req.params.slug);
      if (miss) return notFound(ctx);
      if (deny) return forbidden(ctx);
      const p = await db.get('SELECT * FROM publishers WHERE id = ?', [item.publisher_id]);
      const versions = (await db.all('SELECT * FROM item_versions WHERE item_id = ?', [item.id])).sort((a, b) => compareVersions(b.version, a.version));
      const images = await db.all('SELECT * FROM item_images WHERE item_id = ? ORDER BY sort, id', [item.id]);
      const maxMb = Number(await S.settings.get('store.max_mb')) || 50;
      const keyMissing = item.kind === 'toolkit' && !p.public_key;
      render(ctx, {
        title: `Manage ${item.name}`, wide: true,
        body: html`<h1>${item.name}</h1><p class="muted">${KINDS[item.kind]} by ${p.name} · ${badge(item.status, item.status === 'live' ? 'ok' : 'warn')} · <a href="/items/${item.slug}">Item page</a></p>
${item.status === 'withdrawn' ? html`<p class="flash warn">Withdrawn${item.withdrawn_reason ? `: ${item.withdrawn_reason}` : ''}. A reviewer can put it back.</p>` : ''}
<section class="card"><h2>Versions</h2>
${table(versions, [
  { label: 'Version', cell: (v) => v.version },
  { label: 'State', cell: (v) => badge(v.status.replace('_', ' '), v.status === 'approved' ? 'ok' : v.status === 'refused' ? 'bad' : 'warn') },
  { label: 'Checks', cell: (v) => html`<details><summary>${errorsIn(v.checks) ? `${errorsIn(v.checks)} error(s)` : 'Passed'}</summary>${showChecks(v.checks)}</details>` },
  { label: 'File', cell: (v) => html`<a href="/items/${item.slug}/versions/${v.version}/download">${v.file_name}</a> <span class="muted">${showSize(Number(v.size))}</span>` },
  { label: 'Note', cell: (v) => html`<span class="muted">${v.decision_note ?? ''}</span>` },
  { label: '', cell: (v) => html`${v.status === 'draft' && !errorsIn(v.checks) ? form(ctx, `/items/${item.slug}/versions/${v.id}/submit`, button('Send for review'), { cls: 'inline' }) : ''}
${['draft', 'refused'].includes(v.status) ? form(ctx, `/items/${item.slug}/versions/${v.id}/delete`, button('Delete', { kind: 'secondary' }), { cls: 'inline' }) : ''}` },
], { empty: 'No version yet.' })}
${keyMissing ? html`<p class="flash warn">Add the publisher's signing key on <a href="/publishers/${p.slug}/manage">the publisher page</a> before uploading a toolkit.</p>` : ''}
${item.status !== 'withdrawn' ? form(ctx, `/items/${item.slug}/versions`, html`<h3>Upload a version</h3><div class="row">
${field('Version', input('version', '', { required: true, max: 40, placeholder: '1.0.0' }))}
${field('Works with product version (from)', input('min_product', '', { max: 40, placeholder: 'e.g. 0.2.0; empty: any' }))}</div>
${field('What changed', input('notes', '', { max: 1000 }))}
${field(item.kind === 'toolkit' ? 'Signed toolkit jar' : 'Agent bundle (.json from Export on Build > Agents, Public tab)', html`<input type="file" name="file" required accept="${item.kind === 'toolkit' ? '.jar' : '.json'}">`, `Up to ${maxMb} MB. Checked as soon as it arrives.`)}
<p>${button('Upload and check')}</p>`, { multipart: true }) : ''}</section>
<section class="card"><h2>Listing</h2>${await listingForm(ctx, `/items/${item.slug}/edit`, item, p)}</section>
<section class="card"><h2>Screenshots</h2>
${images.length ? html`<div class="shots small-shots">${images.map((im) => html`<figure><img src="/items/${item.slug}/images/${im.id}" alt="${im.caption || ''}">${im.caption ? html`<figcaption class="muted">${im.caption}</figcaption>` : ''}${form(ctx, `/items/${item.slug}/images/${im.id}/delete`, button('Remove', { kind: 'secondary' }))}</figure>`)}</div>` : html`<p class="muted">None yet.</p>`}
${form(ctx, `/items/${item.slug}/images`, html`<div class="row">${field('Picture (PNG, JPEG or WebP, up to 2 MB)', html`<input type="file" name="file" required accept=".png,.jpg,.jpeg,.webp">`)} ${field('Caption', input('caption', '', { max: 200 }))}</div><p>${button('Add', { kind: 'secondary' })}</p>`, { multipart: true })}
<p class="muted small">Pictures with sample data only: no customer names, addresses or credentials.</p></section>
${item.status !== 'withdrawn' ? html`<section class="card"><h2>Withdraw</h2>${form(ctx, `/items/${item.slug}/withdraw`, html`<p class="muted">Takes the item out of the store at once. Files already downloaded stay with their users.</p>${field('Reason (shown on the item page)', input('reason', '', { required: true, max: 500 }))}<p>${button('Withdraw', { kind: 'danger' })}</p>`)}</section>` : ''}`,
      });
    });
    r.post('/items/:slug/edit', need('items.publish'), async (req, res) => {
      const ctx = req.ctx;
      const { item, miss, deny } = await managed(ctx, req.params.slug);
      if (miss) return notFound(ctx);
      if (deny) return forbidden(ctx);
      const p = await db.get('SELECT * FROM publishers WHERE id = ?', [item.publisher_id]);
      const { values, problem } = await readListing(req.body, item.kind, p);
      if (problem) return ctx.redirect(`/items/${item.slug}/edit`, problem, 'error');
      if (item.kind === 'toolkit' && values.toolkit_id !== item.toolkit_id && await db.get('SELECT id FROM items WHERE toolkit_id = ? AND id <> ?', [values.toolkit_id, item.id])) {
        return ctx.redirect(`/items/${item.slug}/edit`, `Toolkit ${values.toolkit_id} already has an item.`, 'error');
      }
      await db.update('items', item.id, { ...values, updated_at: now() });
      await ctx.audit('item.update', 'item', item.id);
      await ctx.redirect(`/items/${item.slug}/edit`, 'Saved.');
    });

    r.post('/items/:slug/versions', need('items.publish'), async (req, res) => {
      const ctx = req.ctx;
      const { item, miss, deny } = await managed(ctx, req.params.slug);
      if (miss) return notFound(ctx);
      if (deny) return forbidden(ctx);
      const back = `/items/${item.slug}/edit`;
      const maxMb = Number(await S.settings.get('store.max_mb')) || 50;
      const parsed = await parseMultipart(req, { tmpDir: path.join(S.config.dataDir, 'tmp'), maxBytes: maxMb * 1048576, maxFiles: 1, allowed: new Set([item.kind === 'toolkit' ? 'jar' : 'json']) });
      const drop = () => dropTemp(parsed.files);
      if (!ctx.checkCsrf(parsed.fields._csrf)) { await drop(); return ctx.redirect(back, 'The form was too old. Open the page again.', 'error'); }
      const f = parsed.files[0];
      const version = str(parsed.fields.version, 40);
      const minProduct = str(parsed.fields.min_product, 40);
      if (!f) { await drop(); return ctx.redirect(back, parsed.problems.join(' ') || 'Choose the file.', 'error'); }
      if (!VERSION_RE.test(version)) { await drop(); return ctx.redirect(back, 'The version looks like 1.0.0 (numbers and dots).', 'error'); }
      if (minProduct && !VERSION_RE.test(minProduct)) { await drop(); return ctx.redirect(back, 'The product version looks like 0.2.0 (numbers and dots).', 'error'); }
      if (await db.get('SELECT id FROM item_versions WHERE item_id = ? AND version = ?', [item.id, version])) { await drop(); return ctx.redirect(back, `Version ${version} exists. Delete it first (if not approved) or use a new number.`, 'error'); }
      const buf = await readFile(f.tmp);
      const p = await db.get('SELECT * FROM publishers WHERE id = ?', [item.publisher_id]);
      const checked = item.kind === 'toolkit' ? checkToolkit(buf, p) : checkTemplate(buf);
      const approvedNewer = (await db.all("SELECT version FROM item_versions WHERE item_id = ? AND status = 'approved'", [item.id])).some((v) => compareVersions(v.version, version) >= 0);
      if (approvedNewer) checked.results.push({ level: 'warning', text: 'An approved version has the same or a higher number; this one will not become the current version.' });
      const { kept, problems } = await storeFiles(S, [f], ctx.user.id);
      if (!kept.length) return ctx.redirect(back, problems.join(' ') || 'The file was refused.', 'error');
      const id = await db.insert('item_versions', {
        item_id: item.id, version, notes: str(parsed.fields.notes, 1000) || null, min_product: minProduct || null, file_id: kept[0].id, sha256: f.sha256,
        size: f.size, file_name: f.name, status: 'draft', checks: checked.results, manifest: checked.manifest, created_by: ctx.user.id, created_at: now(),
      });
      await ctx.audit('version.upload', 'item', item.id, { version, errors: errorsIn(checked.results) });
      const errs = errorsIn(checked.results);
      await ctx.redirect(back, errs ? `Version ${version} has ${errs} error(s): open Checks, fix them and upload again.` : `Version ${version} passed the checks. Send it for review when ready.`, errs ? 'error' : 'ok');
      return id;
    });

    r.post('/items/:slug/versions/:id/submit', need('items.publish'), async (req, res) => {
      const ctx = req.ctx;
      const { item, miss, deny } = await managed(ctx, req.params.slug);
      if (miss) return notFound(ctx);
      if (deny) return forbidden(ctx);
      const v = await db.get("SELECT * FROM item_versions WHERE id = ? AND item_id = ? AND status = 'draft'", [int(req.params.id), item.id]);
      if (!v) return notFound(ctx);
      if (errorsIn(v.checks)) return ctx.redirect(`/items/${item.slug}/edit`, 'This version has errors and cannot be sent for review.', 'error');
      if (item.status === 'withdrawn') return ctx.redirect(`/items/${item.slug}/edit`, 'The item is withdrawn.', 'error');
      await db.update('item_versions', v.id, { status: 'in_review', submitted_at: now() });
      const p = await db.get('SELECT * FROM publishers WHERE id = ?', [item.publisher_id]);
      for (const rv of await reviewers(db, 'items.review')) {
        await S.mail.queue({ to: rv.email, template: 'version.submitted', locale: rv.locale, vars: { publisher: p.name, item: item.name, version: v.version, kind: KINDS[item.kind], id: v.id } });
      }
      await ctx.audit('version.submit', 'item', item.id, { version: v.version });
      await ctx.redirect(`/items/${item.slug}/edit`, `Version ${v.version} sent for review. You get an e-mail with the outcome.`);
    });
    r.post('/items/:slug/versions/:id/delete', need('items.publish'), async (req, res) => {
      const ctx = req.ctx;
      const { item, miss, deny } = await managed(ctx, req.params.slug);
      if (miss) return notFound(ctx);
      if (deny) return forbidden(ctx);
      const v = await db.get("SELECT * FROM item_versions WHERE id = ? AND item_id = ? AND status IN ('draft', 'refused')", [int(req.params.id), item.id]);
      if (!v) return notFound(ctx);
      await db.run('DELETE FROM item_versions WHERE id = ?', [v.id]);
      await ctx.audit('version.delete', 'item', item.id, { version: v.version });
      await ctx.redirect(`/items/${item.slug}/edit`, `Version ${v.version} deleted.`);
    });

    r.post('/items/:slug/images', need('items.publish'), async (req, res) => {
      const ctx = req.ctx;
      const { item, miss, deny } = await managed(ctx, req.params.slug);
      if (miss) return notFound(ctx);
      if (deny) return forbidden(ctx);
      const back = `/items/${item.slug}/edit`;
      const parsed = await parseMultipart(req, { tmpDir: path.join(S.config.dataDir, 'tmp'), maxBytes: 2 * 1048576, maxFiles: 1, allowed: new Set(Object.keys(IMAGE_TYPES)) });
      if (!ctx.checkCsrf(parsed.fields._csrf)) { await dropTemp(parsed.files); return ctx.redirect(back, 'The form was too old. Open the page again.', 'error'); }
      const f = parsed.files[0];
      if (!f) return ctx.redirect(back, parsed.problems.join(' ') || 'Choose a picture.', 'error');
      const have = await db.get('SELECT COUNT(*) AS n FROM item_images WHERE item_id = ?', [item.id]);
      if (Number(have.n) >= (Number(await S.settings.get('store.max_images')) || 6)) { await dropTemp(parsed.files); return ctx.redirect(back, 'This item has as many pictures as allowed. Remove one first.', 'error'); }
      // the type comes from the file's first bytes, not from its name
      const head = (await readFile(f.tmp)).subarray(0, 12);
      const type = head.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])) ? 'image/png'
        : head[0] === 0xff && head[1] === 0xd8 && head[2] === 0xff ? 'image/jpeg'
          : head.subarray(0, 4).toString('latin1') === 'RIFF' && head.subarray(8, 12).toString('latin1') === 'WEBP' ? 'image/webp' : null;
      if (!type) { await dropTemp(parsed.files); return ctx.redirect(back, 'That is not a PNG, JPEG or WebP picture.', 'error'); }
      const { kept, problems } = await storeFiles(S, [{ ...f, mime: type }], ctx.user.id);
      if (!kept.length) return ctx.redirect(back, problems.join(' '), 'error');
      await db.insert('item_images', { item_id: item.id, file_id: kept[0].id, sort: Number(have.n) * 10, caption: str(parsed.fields.caption, 200) || null });
      await ctx.redirect(back, 'Picture added.');
    });
    r.post('/items/:slug/images/:id/delete', need('items.publish'), async (req, res) => {
      const ctx = req.ctx;
      const { item, miss, deny } = await managed(ctx, req.params.slug);
      if (miss) return notFound(ctx);
      if (deny) return forbidden(ctx);
      await db.run('DELETE FROM item_images WHERE id = ? AND item_id = ?', [int(req.params.id), item.id]);
      await ctx.redirect(`/items/${item.slug}/edit`, 'Picture removed.');
    });

    r.post('/items/:slug/withdraw', need('items.publish'), async (req, res) => {
      const ctx = req.ctx;
      const { item, miss, deny } = await managed(ctx, req.params.slug);
      if (miss) return notFound(ctx);
      if (deny) return forbidden(ctx);
      const reason = str(req.body.reason, 500);
      if (!reason) return ctx.redirect(`/items/${item.slug}/edit`, 'Give a reason.', 'error');
      await db.update('items', item.id, { status: 'withdrawn', withdrawn_reason: reason, updated_at: now() });
      await db.run("UPDATE item_versions SET status = 'draft' WHERE item_id = ? AND status = 'in_review'", [item.id]);
      await ctx.audit('item.withdraw', 'item', item.id, { reason, by: 'publisher' });
      await ctx.redirect(`/items/${item.slug}/edit`, 'Withdrawn.');
    });
    // checkbox and raw are kept for pages that other modules render with these helpers
    void checkbox; void raw;
  },
};
