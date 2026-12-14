// Collections (store phase 2): sets of items that go together, such as month-end close, put together by the store's
// staff (catalogue.manage). Anyone sees a published collection; each person sees only the items they may see (private
// items stay with their company). "Download all" gives one zip with the current version of each item the person may
// download, plus a list of what is in it; each file counts as a download of its item.
import path from 'node:path';
import { readFile } from 'node:fs/promises';
import { html, field, select, textBlock } from '@ooa-portals/portal-core/html.mjs';
import { render, need, str, int, notFound } from '@ooa-portals/portal-core/app.mjs';
import { now, table as tbl } from '@ooa-portals/portal-core/db.mjs';
import { form, input, button, textarea, table, badge, heroSlim, emptyState } from '@ooa-portals/portal-core/ui.mjs';
import { cardGrid } from '../lib/cards.mjs';
import { visibleWhere } from '../lib/visibility.mjs';
import { writeZip } from '../lib/zip.mjs';
import { ITEM_SELECT } from './items.mjs';
import { companyRule } from './company.mjs';
import { SLUG_RE } from './publishers.mjs';

export const collectionsModule = {
  id: 'collections',
  name: 'Collections',
  depends: ['items', 'company'],
  migrations: [{
    id: '001',
    tables: [
      tbl('collections', {
        id: 'id', slug: 'str:60!', name: 'str:120!', summary: 'str:300!', description: 'text', status: "str:20!='draft'", sort: 'int!=0',
        created_by: 'ref', created_at: 'time!', updated_at: 'time!',
      }, { unique: [['slug']], indexes: [['status']] }),
      tbl('collection_items', { id: 'id', collection_id: 'ref!', item_id: 'ref!', sort: 'int!=0' }, { unique: [['collection_id', 'item_id']] }),
    ],
  }],
  menu: () => [{ href: '/collections', label: 'Collections', group: 'Browse', public: true, order: 13, icon: 'layers' }],
  setupLinks: () => [{ group: 'Store', href: '/review/collections', label: 'Collections', perm: 'catalogue.manage' }],
  routes(r, S) {
    const db = S.db;
    /** The live items of a collection that this person may see, in the collection's order. */
    const itemsOf = async (ctx, collectionId) => {
      const vis = visibleWhere(ctx.user);
      return db.all(`${ITEM_SELECT} JOIN collection_items ci ON ci.item_id = i.id WHERE ci.collection_id = ? AND i.status = 'live' AND ${vis.sql} ORDER BY ci.sort, i.name`, [collectionId, ...vis.args]);
    };
    const published = (slug) => db.get("SELECT * FROM collections WHERE slug = ? AND status = 'published'", [str(slug, 60)]);

    r.get('/collections', async (req, res) => {
      const ctx = req.ctx;
      const vis = visibleWhere(ctx.user);
      const rows = await db.all(`SELECT c.*, (SELECT COUNT(*) FROM collection_items ci JOIN items i ON i.id = ci.item_id WHERE ci.collection_id = c.id AND i.status = 'live' AND ${vis.sql}) AS n
        FROM collections c WHERE c.status = 'published' ORDER BY c.sort, c.name`, vis.args);
      const shown = rows.filter((c) => Number(c.n));
      render(ctx, {
        title: 'Collections', wide: true,
        hero: heroSlim({ crumbs: [['/', 'Store'], 'Collections'], title: 'Collections', lead: 'Items that work together, ready to download in one go.' }),
        body: shown.length ? html`<div class="cols-3 cards">${shown.map((c) => html`<article class="item-card"><div class="body"><div class="row tags"><span class="badge">Collection</span><span class="muted small">${c.n} item${Number(c.n) === 1 ? '' : 's'}</span></div>
<h3><a href="/collections/${c.slug}">${c.name}</a></h3><p class="summary">${c.summary}</p></div></article>`)}</div>` : emptyState('No collection yet.', { ic: 'layers' }),
      });
    });

    r.get('/collections/:slug', async (req, res) => {
      const ctx = req.ctx;
      const c = await published(req.params.slug);
      if (!c) return notFound(ctx);
      const items = await itemsOf(ctx, c.id);
      render(ctx, {
        title: c.name, wide: true,
        hero: heroSlim({
          crumbs: [['/', 'Store'], ['/collections', 'Collections'], c.name], title: c.name, lead: c.summary,
          meta: html`<span class="badge outline">${items.length} item${items.length === 1 ? '' : 's'}</span>`,
          actions: items.length ? html`<a class="btn on-navy big" href="/collections/${c.slug}/download">Download all</a>` : '',
        }),
        body: html`${c.description ? html`<div class="prose">${textBlock(c.description)}</div>` : ''}
<section class="${c.description ? 'section' : ''}"><h2>Items</h2>${items.length ? cardGrid(items) : emptyState('Nothing in it for you yet.', { ic: 'layers' })}
<p class="muted small">Download all gives one zip with the current version of each item and a list of what is in it. Install each file as its item page says. Downloading needs a free account.</p></section>`,
      });
    });

    r.get('/collections/:slug/download', need('items.download'), async (req, res) => {
      const ctx = req.ctx;
      const c = await published(req.params.slug);
      if (!c) return notFound(ctx);
      const files = [];
      const lines = [`${c.name}`, `${S.config.baseUrl}/collections/${c.slug}`, ''];
      const got = [];
      for (const i of await itemsOf(ctx, c.id)) {
        if ((await companyRule(db, ctx.user, i)).limited) { lines.push(`- ${i.name}: not included (your company allows approved items only)`); continue; }
        const v = await db.get('SELECT v.*, f.path FROM item_versions v JOIN files f ON f.id = v.file_id WHERE v.id = ?', [i.live_version_id]);
        const buf = v && await readFile(path.join(S.config.dataDir, 'files', v.path)).catch(() => null);
        if (!buf) { lines.push(`- ${i.name}: not included (the file is missing; report it on the item page)`); continue; }
        const name = `${i.slug}-${v.version}.${i.kind === 'toolkit' ? 'jar' : 'json'}`;
        files.push({ name, data: buf });
        lines.push(`- ${i.name} ${v.version} (${i.kind}): ${name}, SHA-256 ${v.sha256}. How to install: ${S.config.baseUrl}/items/${i.slug}`);
        got.push({ i, v });
      }
      if (!files.length) return ctx.redirect(`/collections/${c.slug}`, 'There is nothing in this collection you may download.', 'error');
      files.push({ name: 'CONTENTS.txt', data: `${lines.join('\r\n')}\r\n` });
      for (const { i, v } of got) {
        await db.insert('downloads', { item_id: i.id, version_id: v.id, user_id: ctx.user.id, at: now(), ip: ctx.ip ?? null });
        await db.run('UPDATE items SET downloads = downloads + 1 WHERE id = ?', [i.id]);
      }
      const zip = writeZip(files);
      res.set({ 'Content-Type': 'application/zip', 'Content-Length': String(zip.length), 'Content-Disposition': `attachment; filename="${c.slug}.zip"`, 'X-Content-Type-Options': 'nosniff', 'Cache-Control': 'private, no-store' });
      res.end(zip);
    });

    // ---- staff: make and keep collections ----
    r.get('/review/collections', need('catalogue.manage'), async (req, res) => {
      const ctx = req.ctx;
      const rows = await db.all('SELECT c.*, (SELECT COUNT(*) FROM collection_items ci WHERE ci.collection_id = c.id) AS n FROM collections c ORDER BY c.sort, c.name');
      render(ctx, {
        title: 'Collections', wide: true,
        body: html`<p class="muted"><a href="/review">Review</a></p><h1>Collections</h1>
${table(rows, [
  { label: 'Collection', cell: (c) => html`<a href="/review/collections/${c.id}">${c.name}</a> <span class="muted small">${c.slug}</span>` },
  { label: 'Items', cell: (c) => String(c.n) },
  { label: 'State', cell: (c) => badge(c.status, c.status === 'published' ? 'ok' : 'warn') },
], { empty: 'No collection yet.' })}
<section class="card"><h2>New collection</h2>${form(ctx, '/review/collections', html`<div class="row">${field('Name', input('name', '', { required: true, max: 120 }))} ${field('Address name', input('slug', '', { required: true, max: 60, placeholder: 'month-end-close' }))}</div>
${field('Summary', input('summary', '', { required: true, max: 300 }))}<p>${button('Create')}</p>`)}</section>`,
      });
    });
    r.post('/review/collections', need('catalogue.manage'), async (req, res) => {
      const ctx = req.ctx;
      const name = str(req.body.name, 120);
      const slug = str(req.body.slug, 60).toLowerCase();
      const summary = str(req.body.summary, 300);
      if (!name || !summary || !SLUG_RE.test(slug)) return ctx.redirect('/review/collections', 'Give a name, a summary and an address name of small letters, digits and dashes.', 'error');
      if (await db.get('SELECT id FROM collections WHERE slug = ?', [slug])) return ctx.redirect('/review/collections', `${slug} is taken.`, 'error');
      const id = await db.insert('collections', { slug, name, summary, status: 'draft', sort: 0, created_by: ctx.user.id, created_at: now(), updated_at: now() });
      await ctx.audit('collection.create', 'collection', id, { slug });
      return ctx.redirect(`/review/collections/${id}`, 'Created. Add items, then publish it.');
    });
    r.get('/review/collections/:id', need('catalogue.manage'), async (req, res) => {
      const ctx = req.ctx;
      const c = await db.get('SELECT * FROM collections WHERE id = ?', [int(req.params.id)]);
      if (!c) return notFound(ctx);
      const items = await db.all(`SELECT i.id, i.slug, i.name, i.status, ci.sort, p.org_id FROM collection_items ci JOIN items i ON i.id = ci.item_id JOIN publishers p ON p.id = i.publisher_id
        WHERE ci.collection_id = ? ORDER BY ci.sort, i.name`, [c.id]);
      render(ctx, {
        title: c.name, wide: true,
        body: html`<p class="muted"><a href="/review/collections">Collections</a></p><h1>${c.name}</h1><p>${badge(c.status, c.status === 'published' ? 'ok' : 'warn')} ${c.status === 'published' ? html`<a href="/collections/${c.slug}">Open the page</a>` : ''}</p>
<section class="card"><h2>Items</h2>${table(items, [
  { label: 'Order', cell: (i) => String(i.sort) },
  { label: 'Item', cell: (i) => html`<a href="/items/${i.slug}">${i.name}</a> ${i.status !== 'live' ? badge(i.status, 'warn') : ''} ${i.org_id ? badge('Private: its company only', 'warn') : ''}` },
  { label: '', cell: (i) => form(ctx, `/review/collections/${c.id}/items/${i.id}/remove`, button('Remove', { kind: 'secondary' }), { cls: 'inline' }) },
], { empty: 'No item yet.' })}
${form(ctx, `/review/collections/${c.id}/items`, html`<div class="row">${field('Item (address name, as in /items/…)', input('item', '', { required: true, max: 60 }))} ${field('Order', input('sort', String(items.length + 1), { type: 'number', max: 4 }))}</div><p>${button('Add', { kind: 'secondary' })}</p>`)}
<p class="muted small">Only live items show on the page; a withdrawn item drops out by itself.</p></section>
<section class="card"><h2>Page</h2>${form(ctx, `/review/collections/${c.id}`, html`${field('Name', input('name', c.name, { required: true, max: 120 }))}
${field('Summary', input('summary', c.summary, { required: true, max: 300 }))}${field('Description', textarea('description', c.description ?? '', { rows: 5, max: 5000 }))}
<div class="row">${field('State', select('status', [{ value: 'draft', label: 'Draft (staff only)' }, { value: 'published', label: 'Published' }], c.status))} ${field('Place in the list', input('sort', String(c.sort), { type: 'number', max: 4 }))}</div>
<p>${button('Save')}</p>`)}</section>`,
      });
    });
    r.post('/review/collections/:id', need('catalogue.manage'), async (req, res) => {
      const ctx = req.ctx;
      const c = await db.get('SELECT * FROM collections WHERE id = ?', [int(req.params.id)]);
      if (!c) return notFound(ctx);
      const name = str(req.body.name, 120);
      const summary = str(req.body.summary, 300);
      if (!name || !summary) return ctx.redirect(`/review/collections/${c.id}`, 'Give a name and a summary.', 'error');
      const status = req.body.status === 'published' ? 'published' : 'draft';
      await db.update('collections', c.id, { name, summary, description: str(req.body.description, 5000) || null, status, sort: int(req.body.sort) || 0, updated_at: now() });
      await ctx.audit('collection.update', 'collection', c.id, { status });
      return ctx.redirect(`/review/collections/${c.id}`, 'Saved.');
    });
    r.post('/review/collections/:id/items', need('catalogue.manage'), async (req, res) => {
      const ctx = req.ctx;
      const c = await db.get('SELECT * FROM collections WHERE id = ?', [int(req.params.id)]);
      if (!c) return notFound(ctx);
      const item = await db.get('SELECT id, name FROM items WHERE slug = ?', [str(req.body.item, 60)]);
      if (!item) return ctx.redirect(`/review/collections/${c.id}`, 'No item has that address name.', 'error');
      if (await db.get('SELECT id FROM collection_items WHERE collection_id = ? AND item_id = ?', [c.id, item.id])) return ctx.redirect(`/review/collections/${c.id}`, `${item.name} is in it already.`, 'error');
      await db.insert('collection_items', { collection_id: c.id, item_id: item.id, sort: int(req.body.sort) || 0 });
      await ctx.audit('collection.add', 'collection', c.id, { item: item.id });
      return ctx.redirect(`/review/collections/${c.id}`, `${item.name} added.`);
    });
    r.post('/review/collections/:id/items/:item/remove', need('catalogue.manage'), async (req, res) => {
      const ctx = req.ctx;
      await db.run('DELETE FROM collection_items WHERE collection_id = ? AND item_id = ?', [int(req.params.id), int(req.params.item)]);
      await ctx.audit('collection.remove', 'collection', int(req.params.id), { item: int(req.params.item) });
      return ctx.redirect(`/review/collections/${int(req.params.id)}`, 'Removed.');
    });
  },
};
