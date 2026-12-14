// Items: templates (agent bundles) and toolkits (signed jars). Anyone browses; downloading needs an account (decided
// 3 Dec 2026), so each download is recorded. Publishers list an item, add screenshots, and upload versions; every upload
// is checked at once (lib/checks.mjs) and a version with errors cannot be sent for review.
import path from 'node:path';
import { readFile } from 'node:fs/promises';
import { createReadStream } from 'node:fs';
import { html, field, select, textBlock, raw, esc } from '@ooa-portals/portal-core/html.mjs';
import { listState, applyList, hrefWith, renderListPage } from '@ooa-portals/portal-frame/kit.mjs';
import { frameWords } from '@ooa-portals/portal-core/frame.mjs';
import { render, need, str, int, notFound, forbidden } from '@ooa-portals/portal-core/app.mjs';
import { now, table as tbl } from '@ooa-portals/portal-core/db.mjs';
import { has } from '@ooa-portals/portal-core/rbac.mjs';
import { parseMultipart, storeFiles, dropTemp, sendFile, showSize } from '@ooa-portals/portal-core/files.mjs';
import { form, input, button, textarea, table, when, badge, pager, pageOf, checkbox, heroFull, heroSlim, searchBox, tile, icon, shot, emptyState, glyph } from '@ooa-portals/portal-core/ui.mjs';
import { KINDS, AXES, areaIcon, areaDesc, worksWith, cardGrid, verified } from '../lib/cards.mjs';
import { checkTemplate, checkToolkit, compareVersions, VERSION_RE, parseBlocked } from '../lib/checks.mjs';
import { visibleWhere, seesPublisher } from '../lib/visibility.mjs';
import { fingerprints, matches, similarWarning, isSimilar } from '../lib/similar.mjs';
import { companyRule } from './company.mjs';
import { ratingsSection, ratingShort } from './ratings.mjs';
import { diffVersions } from '../lib/compare.mjs';
import { parseHosts, HOST_OK, undeclaredHosts, riskyActions, assessRisk, LANES, REVIEWS, tierLabel } from '../lib/trust.mjs';
import { canPublishFor, publishersOf, reviewers, SLUG_RE, slugify, reputationOf, reputationBadges } from './publishers.mjs';

export { KINDS };
const PAGE = 24;
const urlOk = (u) => !u || /^https:\/\/[^\s<>"]+$/.test(u);
const supportOk = (s) => /^https:\/\/[^\s<>"]+$/.test(s) || /^[^\s@<>()",;:]+@[^\s@<>()",;:]+\.[^\s@<>()",;:]+$/.test(s);
const IMAGE_TYPES = { png: 'image/png', jpg: 'image/jpeg', jpeg: 'image/jpeg', webp: 'image/webp' }; // webp: pictures added before 3 Dec 2026 still show
const UPLOAD_TYPES = new Set(['png', 'jpg', 'jpeg']);
export const MAX_IMAGES = 5;
export const IMAGE_MB = 2;
const LEVEL_KIND = { error: 'bad', warning: 'warn', info: '' };

/** Update channels (store phase 2): a version is Stable or Preview. */
export const CHANNELS = { stable: 'Stable', preview: 'Preview' };
/**
 * The highest approved Stable version becomes the live one (with none, the highest Preview); a Preview newer than it is
 * offered beside it. The item is live when it has an approved version (unless withdrawn).
 */
export async function refreshLive(db, itemId) {
  const item = await db.get('SELECT * FROM items WHERE id = ?', [itemId]);
  const ok = (await db.all("SELECT id, version, channel FROM item_versions WHERE item_id = ? AND status = 'approved'", [itemId])).sort((a, b) => compareVersions(b.version, a.version));
  const live = ok.find((v) => v.channel !== 'preview') ?? ok[0];
  const preview = live ? ok.find((v) => v.channel === 'preview' && compareVersions(v.version, live.version) > 0 && v.id !== live.id) : null;
  const status = item.status === 'withdrawn' ? 'withdrawn' : ok.length ? 'live' : 'draft';
  await db.update('items', itemId, { live_version_id: live?.id ?? null, preview_version_id: preview?.id ?? null, status, updated_at: now() });
}
export const checkResults = (checks) => (Array.isArray(checks) ? checks : JSON.parse(checks || '[]'));
export const showChecks = (checks) => {
  const list = checkResults(checks);
  return list.length ? html`<ul class="checks-list">${list.map((c) => html`<li>${badge(c.level === 'error' ? 'Error' : c.level === 'warning' ? 'Check' : 'Info', LEVEL_KIND[c.level])} ${c.text}</li>`)}</ul>` : html`<p class="muted">No findings.</p>`;
};
const errorsIn = (checks) => checkResults(checks).filter((c) => c.level === 'error').length;
/** Known-bad library versions (list store_blocked_libraries), for the toolkit checks. */
export const blockedLibraries = async (S) => parseBlocked((await S.lists.items('store_blocked_libraries')).map((x) => x.label));

/** What the person may do with an item: see it at all, manage it (publisher), review it. */
async function access(ctx, item) {
  const manage = await canPublishFor(ctx, item.publisher_id);
  const review = has(ctx.user, 'items.review');
  // an item of a private publisher is for its organisation's people only
  const pub = await ctx.S.db.get('SELECT org_id FROM publishers WHERE id = ?', [item.publisher_id]);
  const own = seesPublisher(ctx.user, pub);
  return { manage, review, own, private: Boolean(pub?.org_id), see: (item.status === 'live' && own) || manage || review };
}

export const ITEM_SELECT = `SELECT i.*, p.name AS publisher_name, p.slug AS publisher_slug, p.status AS publisher_status, p.org_id AS publisher_org, v.version AS live_version, v.min_product, li.label AS category_label,
  (SELECT im.id FROM item_images im WHERE im.item_id = i.id ORDER BY im.sort, im.id LIMIT 1) AS image_id
  FROM items i JOIN publishers p ON p.id = i.publisher_id LEFT JOIN item_versions v ON v.id = i.live_version_id
  LEFT JOIN list_items li ON li.list = 'store_categories' AND li.code = i.category`;
/** The most pictures an item may have: the setting, never more than MAX_IMAGES. */
const imageLimit = async (S) => Math.min(MAX_IMAGES, Number(await S.settings.get('store.max_images')) || MAX_IMAGES);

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
  }, {
    // featured items (3 Dec 2026): a reviewer marks a live item; the store home shows a Featured row. Existing rows: not featured.
    id: '002',
    sql: (d) => (d === 'mysql'
      ? ['ALTER TABLE items ADD COLUMN featured TINYINT(1) NOT NULL DEFAULT 0, ADD COLUMN featured_at DATETIME NULL', 'CREATE INDEX ix_items_featured_status ON items (featured, status)']
      : ['ALTER TABLE items ADD COLUMN featured INTEGER NOT NULL DEFAULT 0', 'ALTER TABLE items ADD COLUMN featured_at TEXT', 'CREATE INDEX IF NOT EXISTS ix_items_featured_status ON items (featured, status)']),
  }, {
    // category axes (store phase 1, 13 Dec 2026): core, apps, industry, region; an item may carry several codes of each
    id: '003',
    tables: [tbl('item_tags', { id: 'id', item_id: 'ref!', axis: 'str:20!', code: 'str:60!' }, { unique: [['item_id', 'axis', 'code']], indexes: [['axis', 'code']] })],
  }, {
    // declared needs (store phase 1): the hosts an item calls, the data it reads or changes, where its source is
    id: '004',
    sql: (d) => (d === 'mysql'
      ? ['ALTER TABLE items ADD COLUMN declared_hosts TEXT NULL, ADD COLUMN declared_data TEXT NULL, ADD COLUMN source_url VARCHAR(300) NULL']
      : ['ALTER TABLE items ADD COLUMN declared_hosts TEXT', 'ALTER TABLE items ADD COLUMN declared_data TEXT', 'ALTER TABLE items ADD COLUMN source_url TEXT']),
  }, {
    // risk score and review lane of a version, worked out when it is sent for review (store phase 1)
    id: '005',
    sql: (d) => (d === 'mysql'
      ? ['ALTER TABLE item_versions ADD COLUMN risk_score INTEGER NULL, ADD COLUMN lane VARCHAR(20) NULL, ADD COLUMN risk MEDIUMTEXT NULL']
      : ['ALTER TABLE item_versions ADD COLUMN risk_score INTEGER', 'ALTER TABLE item_versions ADD COLUMN lane TEXT', 'ALTER TABLE item_versions ADD COLUMN risk TEXT']),
  }, {
    // when the nightly check last read a version's file again (store phase 1)
    id: '006',
    sql: (d) => [d === 'mysql' ? 'ALTER TABLE item_versions ADD COLUMN scanned_at DATETIME NULL' : 'ALTER TABLE item_versions ADD COLUMN scanned_at TEXT'],
  }, {
    // similarity check (store phase 2): when the publisher confirmed they hold the rights to content found elsewhere
    id: '007',
    sql: (d) => [d === 'mysql' ? 'ALTER TABLE item_versions ADD COLUMN rights_confirmed_at DATETIME NULL' : 'ALTER TABLE item_versions ADD COLUMN rights_confirmed_at TEXT'],
  }, {
    // update channels (store phase 2): each version is Stable or Preview; the item offers its newest Preview beside the live one
    id: '008',
    sql: (d) => (d === 'mysql'
      ? ["ALTER TABLE item_versions ADD COLUMN channel VARCHAR(20) NOT NULL DEFAULT 'stable'", 'ALTER TABLE items ADD COLUMN preview_version_id BIGINT NULL']
      : ["ALTER TABLE item_versions ADD COLUMN channel TEXT NOT NULL DEFAULT 'stable'", 'ALTER TABLE items ADD COLUMN preview_version_id INTEGER']),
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
    { key: 'store.max_images', value: MAX_IMAGES, label: `Screenshots per item (at most ${MAX_IMAGES})`, group: 'Store', type: 'int' },
  ],
  lists: [
    {
      name: 'store_categories', label: 'Store categories', help: 'The first eight match the categories of templates in the product.',
      items: ['Finance', 'Human resources', 'Sales', 'Customer service', 'IT', 'Operations', 'Documents', 'Other'].map((l) => ({ code: slugify(l), label: l })),
    },
    {
      name: 'store_core', label: 'Store categories: core', help: 'What an item works with in every company. Items may have several.',
      items: ['Excel', 'E-mail', 'Files and folders', 'PDF', 'Data and databases', 'AI', 'Web browser', 'Desktop apps'].map((l) => ({ code: slugify(l), label: l })),
    },
    {
      name: 'store_apps', label: 'Store categories: apps', help: 'Business apps an item connects to. Items may have several.',
      items: ['ERP', 'CRM', 'Microsoft 365', 'Google Workspace', 'Tally', 'Zoho', 'ServiceNow'].map((l) => ({ code: slugify(l), label: l })),
    },
    {
      name: 'store_industries', label: 'Store categories: industry', help: 'Industries an item is made for. Items may have several or none.',
      items: ['Banking and insurance', 'Manufacturing', 'Healthcare', 'Retail', 'Logistics', 'Public sector'].map((l) => ({ code: slugify(l), label: l })),
    },
    {
      name: 'store_regions', label: 'Store categories: region and law', help: 'Rules of one country or region an item follows.',
      items: ['India: GST e-invoice', 'India: e-way bill', 'Gulf: VAT', 'Arabic documents'].map((l) => ({ code: slugify(l), label: l })),
    },
    {
      name: 'store_risky_actions', label: 'Risky steps (patterns)', help: 'Each label is a pattern of action names; * matches anything (ooa.file/delete*). A template with a matching step gets a higher risk score.',
      items: [
        ['delete', '*/delete*'], ['remove', '*/remove*'], ['run-code', 'ooa.coded/*'], ['javascript', '*/*javascript*'], ['execute', '*/execute*'],
        ['command', '*/*command'], ['send', '*/send*'], ['web-calls', 'ooa.rest/*'], ['credentials', 'ooa.credential_manager/*'],
      ].map(([code, label]) => ({ code, label })),
    },
    {
      name: 'store_blocked_libraries', label: 'Blocked library versions',
      help: 'Libraries with known security problems. Each label: group:artifact < first good version — reason (group may be *). A toolkit holding an older version fails its checks; the daily check takes a live one out.',
      items: [
        ['log4shell', 'org.apache.logging.log4j:log4j-core < 2.17.1 — Log4Shell, CVE-2021-44228'],
        ['text4shell', 'org.apache.commons:commons-text < 1.10.0 — CVE-2022-42889'],
        ['spring4shell', 'org.springframework:spring-beans < 5.3.18 — Spring4Shell, CVE-2022-22965'],
        ['snakeyaml', 'org.yaml:snakeyaml < 2.0 — CVE-2022-1471'],
        ['jackson-databind', 'com.fasterxml.jackson.core:jackson-databind < 2.13.4.2 — CVE-2022-42003'],
      ].map(([code, label]) => ({ code, label })),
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
    { href: '/items', label: 'All items', group: 'Browse', public: true, order: 10, icon: 'grid' },
    { href: '/items?kind=template', label: 'Templates', group: 'Browse', public: true, order: 11, icon: 'doc' },
    { href: '/items?kind=toolkit', label: 'Toolkits', group: 'Browse', public: true, order: 12, icon: 'box' },
    ...(ctx.user && (has(ctx.user, 'publishers.apply') || has(ctx.user, 'items.publish')) ? [{ href: '/publish', label: 'Publish', group: 'My items', order: 20, icon: 'upload' }] : []),
  ],
  setupLinks: () => [{ group: 'Store', href: '/admin/lists', label: 'Categories (area, core, apps, industry, region) and licences (Lists)', perm: 'admin.lists' }],
  routes(r, S) {
    const db = S.db;
    const lists = async () => ({ categories: await S.lists.items('store_categories'), licences: await S.lists.items('store_licences') });
    /** Every axis with its codes: [{ axis, label, help, items: [{ code, label }] }]. */
    const axes = async () => Promise.all(AXES.map(async (a) => ({ ...a, items: await S.lists.items(a.list) })));
    /** The codes an item carries, by axis: { core: Set, ... } */
    const tagsOf = async (itemId) => {
      const out = Object.fromEntries(AXES.map((a) => [a.axis, new Set()]));
      for (const t of await db.all('SELECT axis, code FROM item_tags WHERE item_id = ?', [itemId])) out[t.axis]?.add(t.code);
      return out;
    };
    /** The ticked codes of a listing form, only codes the lists hold. */
    const readTags = async (body) => (await axes()).flatMap((a) => a.items.filter((c) => body[`ax_${a.axis}_${c.code}`] === 'on').map((c) => ({ axis: a.axis, code: c.code })));
    const saveTags = async (itemId, tags) => {
      await db.run('DELETE FROM item_tags WHERE item_id = ?', [itemId]);
      for (const t of tags) await db.insert('item_tags', { item_id: itemId, ...t });
    };

    // ---- home and browse ----
    const areaCounts = async (user) => { const vis = visibleWhere(user); return new Map((await db.all(`SELECT i.category, COUNT(*) AS n FROM items i WHERE i.status = 'live' AND ${vis.sql} GROUP BY i.category`, vis.args)).map((c) => [c.category, Number(c.n)])); };
    r.get('/', async (req, res) => {
      const ctx = req.ctx;
      const { categories } = await lists();
      const counts = await areaCounts(ctx.user);
      const vis = visibleWhere(ctx.user);
      const featured = await db.all(`${ITEM_SELECT} WHERE i.status = 'live' AND i.featured = 1 AND ${vis.sql} ORDER BY i.featured_at DESC, i.name LIMIT 6`, vis.args);
      const newest = await db.all(`${ITEM_SELECT} WHERE i.status = 'live' AND ${vis.sql} ORDER BY i.updated_at DESC LIMIT 6`, vis.args);
      const total = [...counts.values()].reduce((a, b) => a + b, 0);
      render(ctx, {
        title: 'Store', wide: true,
        hero: heroFull({
          eyebrow: 'Templates and toolkits',
          title: 'Start from an agent that already works',
          lead: 'Ready-made agents and toolkits for One CommandCenter, from ONEOFFICEAUTOMATION and approved partners. Every version is checked automatically and by a reviewer before it appears here.',
          search: { action: '/items', placeholder: 'Search templates and toolkits', label: 'Search the store', id: 'store-q' },
          points: ['Checked by a reviewer', 'Templates in a signed catalogue', 'Installs from the file, offline too'],
          // the template store's own picture when it is there, else the Agents page
          media: shot(ctx, 'templates-store.png', 'The template store inside One CommandCenter, with sample data') || shot(ctx, 'agents.png', 'The Agents page of One CommandCenter, with sample data'),
        }),
        body: html`<section aria-labelledby="areas"><div class="section-head"><h2 id="areas">Browse by area</h2><a href="/items">All ${total} item${total === 1 ? '' : 's'} ${glyph('arrow')}</a></div>
<div class="cols-4">${categories.map((c) => tile({ href: `/items?category=${c.code}`, icon: areaIcon(c.code), title: c.label, desc: areaDesc(c.code), extra: html`<span class="count">${counts.get(c.code) ?? 0} item${counts.get(c.code) === 1 ? '' : 's'}</span>` }))}</div></section>
${featured.length ? html`<section class="section" aria-labelledby="featured"><div class="section-head"><h2 id="featured">Featured</h2></div>${cardGrid(featured)}</section>` : ''}
<section class="section" aria-labelledby="newest"><div class="section-head"><h2 id="newest">Newest</h2><a href="/items?sort=new">See all ${glyph('arrow')}</a></div>
${newest.length ? cardGrid(newest) : emptyState('Nothing published yet. The first templates arrive soon.', { ic: 'layers' })}</section>
<section class="section"><div class="card soft row"><span class="spacer"><strong>Publish your own.</strong> ONEOFFICEAUTOMATION partners publish templates and toolkits here after a reviewer approves them.</span><a class="btn secondary" href="${ctx.user ? '/publish' : '/signin?next=%2Fpublish'}">Apply to publish</a></div></section>`,
      });
    });

    // the browse list in the page kit (look A): areas and types on the left, search, filters, sort, numbered table with
    // name and summary, 25/50/100 a page. Counting and paging in SQL; "works with my version" compares versions in code.
    r.get('/items', async (req, res) => {
      const ctx = req.ctx;
      const query = new URLSearchParams(Object.entries(req.query ?? {}).map(([k, v]) => [k, String([].concat(v)[0] ?? '')]));
      const { categories } = await lists();
      const counts = await areaCounts(ctx.user);
      const vis = visibleWhere(ctx.user);
      const used = new Set((await db.all(`SELECT DISTINCT t.axis, t.code FROM item_tags t JOIN items i ON i.id = t.item_id WHERE i.status = 'live' AND ${vis.sql}`, vis.args)).map((t) => `${t.axis}:${t.code}`));
      const pubs = await db.all(`SELECT p.slug, p.name, COUNT(i.id) AS n FROM publishers p JOIN items i ON i.publisher_id = p.id AND i.status = 'live' WHERE p.status = 'approved' AND ${vis.sql} GROUP BY p.slug, p.name ORDER BY p.name`, vis.args);
      // product versions the live items ask for; an address with another valid version (?product=0.1.0) keeps working
      const mins = (await db.all(`SELECT DISTINCT v.min_product FROM items i JOIN item_versions v ON v.id = i.live_version_id WHERE i.status = 'live' AND v.min_product IS NOT NULL AND ${vis.sql}`, vis.args)).map((x) => x.min_product).filter((v) => VERSION_RE.test(v));
      const askedProduct = str(req.query.product, 40);
      if (askedProduct && VERSION_RE.test(askedProduct) && !mins.includes(askedProduct)) mins.push(askedProduct);
      mins.sort(compareVersions);
      const filters = [
        { name: 'kind', label: 'Type', options: Object.entries(KINDS).map(([value, label]) => ({ value, label: `${label}s` })) },
        { name: 'category', label: 'Area', options: categories.map((c) => ({ value: c.code, label: c.label })) },
        // an axis shows as a filter once a live item carries one of its codes
        ...(await axes()).map((a) => ({ name: a.axis, label: a.label, options: a.items.filter((c) => used.has(`${a.axis}:${c.code}`)).map((c) => ({ value: c.code, label: c.label })) })).filter((x) => x.options.length),
        ...(pubs.length ? [{ name: 'publisher', label: 'Publisher', options: pubs.map((p) => ({ value: p.slug, label: p.name })) }] : []),
        ...(mins.length ? [{ name: 'product', label: 'Works with version', options: mins.map((v) => ({ value: v, label: v })) }] : []),
      ];
      const sort = { name: 'sort', label: 'Sort', options: [{ value: 'new', label: 'Newest' }, { value: 'popular', label: 'Most downloaded' }, { value: 'name', label: 'Name' }] };
      const state = listState(query, { filters, sort });
      state.q = state.q.slice(0, 100);
      const f = state.filters;

      const whereFor = ({ skip } = {}) => {
        const where = ["i.status = 'live'", vis.sql];
        const args = [...vis.args];
        if (state.q) { where.push('(LOWER(i.name) LIKE ? OR LOWER(i.summary) LIKE ? OR LOWER(i.tags) LIKE ? OR LOWER(i.toolkit_id) LIKE ?)'); const like = `%${state.q.toLowerCase().replace(/[%_\\]/g, '')}%`; args.push(like, like, like, like); }
        if (f.kind && skip !== 'kind') { where.push('i.kind = ?'); args.push(f.kind); }
        if (f.category && skip !== 'category') { where.push('i.category = ?'); args.push(f.category); }
        if (f.publisher) { where.push('p.slug = ?'); args.push(f.publisher); }
        for (const a of AXES) if (f[a.axis]) { where.push('EXISTS (SELECT 1 FROM item_tags t WHERE t.item_id = i.id AND t.axis = ? AND t.code = ?)'); args.push(a.axis, f[a.axis]); }
        return { sql: where.join(' AND '), args };
      };
      const fits = (i) => !f.product || !i.min_product || compareVersions(i.min_product, f.product) <= 0;
      const order = { popular: 'i.downloads DESC, i.name', name: 'i.name', new: 'i.updated_at DESC, i.id DESC' }[state.sort];
      const w = whereFor();
      let result;
      if (f.product) {
        // the version check is in code: fetch the matches (a store holds hundreds, not millions), then cut the page
        const all = (await db.all(`${ITEM_SELECT} WHERE ${w.sql} ORDER BY ${order} LIMIT 5000`, w.args)).filter(fits);
        result = applyList(all, { ...state, q: '', filters: {} });
      } else {
        const total = Number((await db.get(`SELECT COUNT(*) AS n FROM items i JOIN publishers p ON p.id = i.publisher_id WHERE ${w.sql}`, w.args))?.n ?? 0);
        const pages = Math.max(1, Math.ceil(total / state.perPage));
        const page = Math.min(state.page, pages);
        const rows = total ? await db.all(`${ITEM_SELECT} WHERE ${w.sql} ORDER BY ${order} LIMIT ${state.perPage} OFFSET ${(page - 1) * state.perPage}`, w.args) : [];
        result = { rows, total, pages, page, from: total ? (page - 1) * state.perPage + 1 : 0, to: Math.min(page * state.perPage, total) };
      }

      // the grouped list on the left: areas and types, counted under the other choices
      const countBy = async (col, skip) => {
        const x = whereFor({ skip });
        if (f.product) {
          const all = (await db.all(`SELECT i.${col} AS k, v.min_product FROM items i JOIN publishers p ON p.id = i.publisher_id LEFT JOIN item_versions v ON v.id = i.live_version_id WHERE ${x.sql}`, x.args)).filter(fits);
          const m = new Map(); for (const r0 of all) m.set(r0.k, (m.get(r0.k) ?? 0) + 1); return m;
        }
        return new Map((await db.all(`SELECT i.${col} AS k, COUNT(*) AS n FROM items i JOIN publishers p ON p.id = i.publisher_id WHERE ${x.sql} GROUP BY i.${col}`, x.args)).map((r0) => [r0.k, Number(r0.n)]));
      };
      const byArea = await countBy('category', 'category');
      const byKind = await countBy('kind', 'kind');
      const groups = [
        { label: 'Areas', open: true, items: categories.map((c) => ({ label: c.label, count: byArea.get(c.code) ?? 0, href: hrefWith('/items', query, { category: f.category === c.code ? null : c.code }), current: f.category === c.code })) },
        { label: 'Types', open: true, items: Object.entries(KINDS).map(([v, l]) => ({ label: `${l}s`, count: byKind.get(v) ?? 0, href: hrefWith('/items', query, { kind: f.kind === v ? null : v }), current: f.kind === v })) },
      ];
      const heading = f.category ? categories.find((c) => c.code === f.category)?.label ?? 'Browse' : KINDS[f.kind] ? `${KINDS[f.kind]}s` : 'Browse';
      const total = [...counts.values()].reduce((a, b) => a + b, 0);
      const body = renderListPage({
        t: frameWords(ctx), base: '/items', query, eyebrow: 'Templates and toolkits', title: heading,
        intro: 'Every version is checked automatically and by a reviewer before it appears here. Downloading needs a free account.',
        badges: [`${total} item${total === 1 ? '' : 's'} in the store`, `${pubs.length} publisher${pubs.length === 1 ? '' : 's'}`],
        search: { placeholder: 'Search templates and toolkits' }, filters, sort, state, result, groups, groupsLabel: 'Areas and types',
        columns: [
          { key: 'name', label: 'Name', width: 36, cls: 'wrap', html: (i) => `<div class="item-row">${i.image_id ? `<img src="/items/${esc(i.slug)}/images/${esc(i.image_id)}" alt="" width="56" height="40" loading="lazy">` : ''}<div><a href="/items/${esc(i.slug)}"><strong>${esc(i.name)}</strong></a>${i.publisher_org ? ' <span class="badge navy">Your company only</span>' : ''}${Number(i.featured) ? ' <span class="badge navy">Featured</span>' : ''}${Number(i.rating_count) ? ` <span class="rating muted small">★ ${Number(i.rating_avg).toFixed(1)} (${Number(i.rating_count)})</span>` : ''}<br><span class="muted">${esc(i.summary)}</span></div></div>` },
          { key: 'kind', label: 'Type', width: 10, html: (i) => esc(KINDS[i.kind] ?? i.kind) },
          { key: 'category_label', label: 'Area', width: 12, html: (i) => esc(i.category_label ?? i.category) },
          { key: 'publisher_name', label: 'Publisher', width: 16, cls: 'wrap', html: (i) => `<a href="/publishers/${esc(i.publisher_slug)}">${esc(i.publisher_name)}</a>` },
          { key: 'live_version', label: 'Version', width: 10, cls: 'mono', html: (i) => `${esc(i.live_version ?? '')}${i.min_product ? `<br><span class="muted">${esc(worksWith(i.min_product))}</span>` : ''}` },
          { key: 'downloads', label: 'Downloads', width: 10, cls: 'num' },
        ],
        empty: { title: 'Nothing found.', hint: 'Try fewer words, another area or all types.' },
      });
      render(ctx, { title: heading, wide: true, body: raw(body) });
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
      const preview = versions.find((v) => v.id === item.preview_version_id);
      // the approved version just below one, for "Compare with"
      const prevOf = (v) => versions.find((x) => x.status === 'approved' && x.id !== v.id && compareVersions(x.version, v.version) < 0);
      const images = await db.all('SELECT * FROM item_images WHERE item_id = ? ORDER BY sort, id', [item.id]);
      const manifest = live?.manifest ? JSON.parse(live.manifest) : null;
      const licence = await S.lists.label('store_licences', item.licence);
      const support = /^https:/.test(item.support) ? html`<a href="${item.support}" rel="noopener nofollow">${item.support}</a>` : html`<a href="mailto:${item.support}">${item.support}</a>`;
      const area = item.category_label ?? item.category;
      const tags = await tagsOf(item.id);
      const tagRows = (await axes()).map((a) => ({ ...a, chosen: a.items.filter((c) => tags[a.axis].has(c.code)) })).filter((a) => a.chosen.length);
      const rule = await companyRule(db, ctx.user, item);
      const download = live && item.status === 'live' && !rule.limited ? `/items/${item.slug}/versions/${live.version}/download` : null;
      const checked = live ? await verified_(live.id) : {};
      const plain = checked.summary?.status === 'passed' && checked.summary.result.summary ? checked.summary.result : null;
      render(ctx, {
        title: item.name, wide: true,
        hero: heroSlim({
          crumbs: [['/', 'Store'], [`/items?kind=${item.kind}`, `${KINDS[item.kind]}s`], [`/items?category=${item.category}`, area], item.name],
          title: item.name, lead: item.summary,
          meta: html`<span>By <a href="/publishers/${pub.slug}">${pub.name}</a></span>${pub.status === 'approved' ? html`${verified(pub.tier)}${reputationBadges(await reputationOf(db, pub))}` : ''}
<span class="badge outline">${KINDS[item.kind]}</span><span class="badge outline">${area}</span>${live ? html`<span class="badge outline">Version ${live.version}</span>` : ''}<span class="badge outline">${worksWith(live?.min_product)}</span>${ratingShort(item)}
${Number(item.featured) ? html`<span class="badge navy">Featured</span>` : ''}${can.private ? html`<span class="badge navy">Your company only</span>` : ''}${item.status !== 'live' ? badge(item.status, 'warn') : ''}`,
          actions: html`${download ? html`<a class="btn on-navy big" href="${download}">${glyph('download')} Download ${live.version}</a>` : ''}${download && preview ? html`<a class="btn secondary" href="/items/${item.slug}/versions/${preview.version}/download">Try preview ${preview.version}</a>` : ''}${can.manage ? html`<a class="btn secondary" href="/items/${item.slug}/edit">Manage</a>` : ''}`,
        }),
        body: html`${item.status === 'withdrawn' && item.withdrawn_reason ? html`<div class="notice warn">Withdrawn: ${item.withdrawn_reason}</div>` : ''}
${rule.limited ? html`<div class="notice warn"><span>Your company allows only the items its store admin approved. ${rule.admin ? 'Approve it below to download it.' : 'Ask your company\'s store admin to approve this one.'}</span></div>` : ''}
${rule.admin && item.status === 'live' && !can.private ? form(ctx, `/company/store/items/${item.id}`, html`<input type="hidden" name="back" value="/items/${item.slug}"><p>${rule.approved ? html`${badge('Approved for your company', 'ok')} ${button('Remove approval', { kind: 'secondary', name: 'approve', value: 'no' })}` : button('Approve for my company', { kind: 'secondary', name: 'approve', value: 'yes' })}</p>`) : ''}
<div class="split"><div class="main">
${images.length ? html`<div class="gallery">${images.map((im) => html`<figure><a href="/items/${item.slug}/images/${im.id}"><img src="/items/${item.slug}/images/${im.id}" alt="${im.caption || `${item.name}, picture`}" loading="lazy"></a>${im.caption ? html`<figcaption>${im.caption}</figcaption>` : ''}</figure>`)}</div>`
    : html`<div class="item-visual">${icon(areaIcon(item.category), { cls: 'big' })}<span>${KINDS[item.kind]} · ${area}</span></div>`}
<nav class="tabs" aria-label="On this page"><a href="#overview">Overview</a><a href="#whats-new">What's new</a><a href="#details">Details</a><a href="#ratings">Ratings</a></nav>
<section id="overview" aria-labelledby="h-overview"><h2 id="h-overview">Overview</h2>${item.description ? html`<div class="prose">${textBlock(item.description)}</div>` : html`<p>${item.summary}</p>`}
${plain ? html`<div class="card soft"><h3>In plain words</h3><p>${plain.summary}</p>${plain.does?.length ? html`<p class="small"><strong>What it does:</strong> ${plain.does.join('; ')}</p>` : ''}${plain.touches?.length ? html`<p class="small"><strong>What it touches:</strong> ${plain.touches.join('; ')}</p>` : ''}<p class="muted small">Written by a model from the file and the listing, and read by a store reviewer.</p></div>` : ''}
<div class="card soft"><h3>How to use it</h3>${howTo(item, pub)}<p class="muted small">Items come from their publishers. Check what an item does and test it before you use it in production.</p></div></section>
<section id="whats-new" class="section" aria-labelledby="h-new"><h2 id="h-new">What's new</h2>${table(versions, [
  { label: 'Version', cell: (v) => html`${v.version}${v.id === item.live_version_id ? html` ${badge('Current', 'ok')}` : ''}${v.channel === 'preview' ? html` ${badge('Preview', 'warn')}` : ''}${v.status !== 'approved' ? html` ${badge(v.status, 'warn')}` : ''}` },
  { label: 'Works with', cell: (v) => (v.min_product ? `${v.min_product} or later` : 'Any version') },
  { label: 'Approved', cell: (v) => when(ctx, v.decided_at) },
  { label: 'What changed', cell: (v) => html`${v.notes ?? ''}${prevOf(v) ? html` <a class="small" href="/items/${item.slug}/compare?from=${prevOf(v).version}&amp;to=${v.version}">Compare with ${prevOf(v).version}</a>` : ''}` },
  { label: '', cell: (v) => (v.status === 'approved' && item.status === 'live' && !rule.limited ? html`<a href="/items/${item.slug}/versions/${v.version}/download">Download</a>` : '') },
], { empty: 'No approved version yet.' })}</section>
<section id="details" class="section" aria-labelledby="h-details"><h2 id="h-details">Details</h2><div class="card"><dl class="kv">
${live ? html`<dt>File size</dt><dd>${showSize(Number(live.size))}</dd><dt>SHA-256</dt><dd class="mono small">${live.sha256}</dd>` : ''}
<dt>Updated</dt><dd>${when(ctx, item.updated_at)}</dd>
<dt>Works with</dt><dd>${live?.min_product ? `${live.min_product} or later` : 'Any version'}</dd>
<dt>Calls</dt><dd>${item.declared_hosts ? html`<span class="mono small">${parseHosts(item.declared_hosts).join(', ')}</span>` : 'No outside hosts'}</dd>
${item.declared_data ? html`<dt>Data it uses</dt><dd>${item.declared_data}</dd>` : ''}
${item.source_url ? html`<dt>Source code</dt><dd><a href="${item.source_url}" rel="noopener nofollow">${item.source_url}</a></dd>` : ''}
<dt>Licence</dt><dd>${licence}${item.licence_text ? html`<div class="pre small">${item.licence_text}</div>` : ''}</dd>
${item.kind === 'toolkit' && item.toolkit_id ? html`<dt>Toolkit id</dt><dd class="mono">${item.toolkit_id}</dd>` : ''}
${manifest?.agents ? html`<dt>Agents</dt><dd>${manifest.agents.length}</dd>` : ''}
${manifest?.libraries?.length ? html`<dt>Libraries</dt><dd>${manifest.libraries.map((l) => `${l.artifact} ${l.version ?? ''}`.trim()).join(', ')}</dd>` : ''}
${manifest?.toolkits?.length ? html`<dt>Needs toolkits</dt><dd class="mono small">${manifest.toolkits.join(', ')}</dd>` : ''}
${tagRows.map((a) => html`<dt>${a.label}</dt><dd>${a.chosen.map((c, n) => html`${n ? ', ' : ''}<a href="/items?${a.axis}=${c.code}">${c.label}</a>`)}</dd>`)}
${item.tags ? html`<dt>Tags</dt><dd>${item.tags}</dd>` : ''}
<dt>Support</dt><dd>${support}</dd>
${item.homepage ? html`<dt>More</dt><dd><a href="${item.homepage}" rel="noopener nofollow">${item.homepage}</a></dd>` : ''}
</dl></div></section>
${await ratingsSection(ctx, item, { manage: can.manage })}
</div>
<aside class="side">
<section class="card">${download ? html`<p><a class="btn big block" href="${download}">Download ${live.version}</a></p>
<p class="muted small">${ctx.user ? '' : 'Downloading needs an account (free). '}${showSize(Number(live.size))} · ${Number(item.downloads)} download${Number(item.downloads) === 1 ? '' : 's'}</p>` : html`<p class="muted">${rule.limited ? 'Not approved by your company yet.' : 'No version to download.'}</p>`}
<dl class="kv"><dt>Publisher</dt><dd><a href="/publishers/${pub.slug}">${pub.name}</a></dd><dt>Version</dt><dd>${live?.version ?? '—'}</dd><dt>Support</dt><dd>${support}</dd></dl>
${ctx.user && item.status === 'live' ? html`<p class="small"><a href="/items/${item.slug}/report">Report this item</a></p>` : ''}</section>
${await trustCard(ctx, item, pub, live, checked)}
<section class="card"><h2>${pub.name}</h2>${pub.status === 'approved' ? html`<p>${verified(pub.tier)}</p>` : ''}${pub.about ? html`<p class="muted small">${pub.about.slice(0, 220)}${pub.about.length > 220 ? '…' : ''}</p>` : ''}<p><a href="/publishers/${pub.slug}">All items of this publisher ${glyph('arrow')}</a></p></section>
${can.review && item.status === 'live' ? html`<section class="card soft"><h2>Featured</h2><p class="muted small">${Number(item.featured) ? 'Shown in the Featured row of the store home.' : 'Not in the Featured row.'}</p>${form(ctx, `/review/items/${item.id}/feature`, button(Number(item.featured) ? 'Take out of Featured' : 'Feature on the home page', { kind: 'secondary', name: 'on', value: Number(item.featured) ? '0' : '1' }))}</section>` : ''}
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

    // what changed between two versions (lib/compare.mjs): approved ones for everyone, any for the publisher and reviewers
    r.get('/items/:slug/compare', async (req, res) => {
      const ctx = req.ctx;
      const item = await db.get('SELECT * FROM items WHERE slug = ?', [str(req.params.slug, 60)]);
      if (!item) return notFound(ctx);
      const can = await access(ctx, item);
      if (!can.see) return notFound(ctx);
      const pick = (v) => db.get(`SELECT * FROM item_versions WHERE item_id = ? AND version = ?${can.manage || can.review ? '' : " AND status = 'approved'"}`, [item.id, str(v, 40)]);
      const from = await pick(req.query.from);
      const to = await pick(req.query.to);
      if (!from || !to) return notFound(ctx);
      const parse = (v) => ({ ...v, manifest: JSON.parse(v.manifest || '{}') });
      const d = diffVersions(item.kind, parse(from), parse(to), (await S.lists.items('store_risky_actions')).map((x) => x.label));
      const list = (xs) => (xs.length ? html`<ul class="small">${xs.map((x) => html`<li class="mono">${x}</li>`)}</ul>` : html`<span class="muted">—</span>`);
      render(ctx, {
        title: `${item.name}: ${from.version} to ${to.version}`, wide: true,
        body: html`<p class="muted"><a href="/items/${item.slug}#whats-new">${item.name}</a></p><h1>What changed from ${from.version} to ${to.version}</h1>
${to.notes ? html`<p>${to.notes}</p>` : ''}
${d.riskyAdded.length ? html`<div class="notice warn"><span>New risky steps: <span class="mono">${d.riskyAdded.join(', ')}</span>. Check what they do before you install it.</span></div>` : ''}
${d.minProduct ? html`<p>Works with: ${d.minProduct.from ? `${d.minProduct.from} or later` : 'any version'} → ${d.minProduct.to ? `${d.minProduct.to} or later` : 'any version'}</p>` : ''}
${d.same ? html`<p class="muted">The checks see no difference in what it holds, the hosts it calls or the steps it uses.</p>` : table(d.rows, [
  { label: 'What', cell: (r) => r.what },
  { label: 'Added', cell: (r) => list(r.added) },
  { label: 'Removed', cell: (r) => list(r.removed) },
  { label: 'Changed', cell: (r) => list(r.changed) },
])}
<p class="muted small section">From what the store's checks read in each file. Hosts and steps are what a template or toolkit may reach and do: new ones are worth a look before you update.</p>`,
      });
    });

    r.get('/items/:slug/versions/:version/download', need('items.download'), async (req, res) => {
      const ctx = req.ctx;
      const item = await db.get('SELECT * FROM items WHERE slug = ?', [str(req.params.slug, 60)]);
      if (!item) return notFound(ctx);
      const can = await access(ctx, item);
      const v = await db.get('SELECT * FROM item_versions WHERE item_id = ? AND version = ?', [item.id, str(req.params.version, 40)]);
      // others download approved versions of live items; the publisher and reviewers may fetch any version to check it
      if (!v || !can.see || (!(item.status === 'live' && v.status === 'approved') && !can.manage && !can.review)) return notFound(ctx);
      if (!can.manage && !can.review && (await companyRule(db, ctx.user, item)).limited) return forbidden(ctx);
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
      const { values, tags, problem } = await readListing(req.body, kind, p);
      if (problem) return ctx.redirect(back, problem, 'error');
      const slug = str(req.body.slug, 60).toLowerCase() || slugify(values.name);
      if (!SLUG_RE.test(slug)) return ctx.redirect(back, 'The address name needs 2-60 lower-case letters, digits and -.', 'error');
      if (await db.get('SELECT id FROM items WHERE slug = ?', [slug])) return ctx.redirect(back, `The address name "${slug}" is taken. Choose another.`, 'error');
      if (kind === 'toolkit' && await db.get('SELECT id FROM items WHERE toolkit_id = ?', [values.toolkit_id])) return ctx.redirect(back, `Toolkit ${values.toolkit_id} already has an item; add a version to it instead.`, 'error');
      const id = await db.insert('items', { ...values, slug, kind, publisher_id: p.id, status: 'draft', downloads: 0, created_by: ctx.user.id, created_at: now(), updated_at: now() });
      await saveTags(id, tags);
      await ctx.audit('item.create', 'item', id, { slug, kind });
      await ctx.redirect(`/items/${slug}/edit`, 'Item made. Next: upload the first version.');
    });

    async function listingForm(ctx, action, it, p) {
      const { categories, licences } = await lists();
      const chosen = it.id ? await tagsOf(it.id) : Object.fromEntries(AXES.map((a) => [a.axis, new Set()]));
      const axisBoxes = (await axes()).filter((a) => a.items.length).map((a) => html`<fieldset class="axis"><legend>${a.label} <span class="muted small">${a.help}</span></legend>
${a.items.map((c) => checkbox(`ax_${a.axis}_${c.code}`, chosen[a.axis].has(c.code), c.label))}</fieldset>`);
      return form(ctx, action, html`<div class="cols"><div>
${field('Name', input('name', it.name, { required: true, max: 120 }))}
${it.id ? '' : field('Address name', input('slug', '', { max: 60, placeholder: 'empty: made from the name' }), 'Part of the address: /items/<name>. Cannot change later.')}
${field('In one sentence', input('summary', it.summary, { required: true, max: 300 }))}
${field('Description', textarea('description', it.description, { rows: 10, max: 20000 }), 'What it does, what it needs (toolkits, credentials, files), how to set it up. Plain text; https links work.')}
</div><div>
${it.kind === 'toolkit' ? field('Toolkit id', input('toolkit_id', it.toolkit_id, { required: true, max: 120, placeholder: `${p.slug}.something` }), 'As in the toolkit class (@OoaPackage id). The product checks it on install.') : ''}
${field('Area', select('category', categories.map((c) => ({ value: c.code, label: c.label })), it.category), 'The business function it serves.')}
${axisBoxes}
${field('Tags', input('tags', it.tags, { max: 300, placeholder: 'invoices, excel, sap' }))}
${field('Licence', select('licence', licences.map((l) => ({ value: l.code, label: l.label })), it.licence))}
${field('Licence terms (when Other)', textarea('licence_text', it.licence_text, { rows: 3, max: 4000 }))}
${field('Support', input('support', it.support, { required: true, max: 300, placeholder: 'https:// or an e-mail address' }), 'Where users get help with this item.')}
${field('More information', input('homepage', it.homepage, { max: 300, placeholder: 'https://' }))}
</div></div>
<fieldset class="axis"><legend>What it needs <span class="muted small">Checked against the file; reviewers and buyers see it</span></legend><div class="cols"><div>
${field('Hosts it calls', textarea('declared_hosts', it.declared_hosts, { rows: 3, max: 2000, placeholder: 'api.acme.com\n*.sharepoint.com' }), 'One per line. Every web address in the file must be on this list, or the version cannot be sent for review. *.name covers its sub-domains.')}
</div><div>
${field('Data it reads or changes', textarea('declared_data', it.declared_data, { rows: 3, max: 2000, placeholder: 'Reads invoices (PDF) from a mail box; writes rows to an Excel file.' }))}
${field('Source code', input('source_url', it.source_url, { max: 300, placeholder: 'https:// repository or tag' }), 'Needed for the Deep review lane and to use the Fast lane. Reviewers may build from it.')}
</div></div></fieldset>
<p>${button('Save')}</p>`);
    }
    async function readListing(body, kind, p) {
      const { categories, licences } = await lists();
      const v = {
        name: str(body.name, 120), summary: str(body.summary, 300), description: str(body.description, 20000) || null,
        category: categories.some((c) => c.code === body.category) ? body.category : 'other',
        tags: str(body.tags, 300).toLowerCase() || null, licence: licences.some((l) => l.code === body.licence) ? body.licence : 'free-change',
        licence_text: str(body.licence_text, 4000) || null, support: str(body.support, 300), homepage: str(body.homepage, 300) || null,
        toolkit_id: kind === 'toolkit' ? str(body.toolkit_id, 120) : null,
        declared_hosts: parseHosts(str(body.declared_hosts, 2000)).join('\n') || null, declared_data: str(body.declared_data, 2000) || null, source_url: str(body.source_url, 300) || null,
      };
      const badHost = parseHosts(v.declared_hosts).find((h) => !HOST_OK.test(h));
      if (badHost) return { problem: `"${badHost}" is not a host name (like api.acme.com or *.acme.com).` };
      if (!urlOk(v.source_url)) return { problem: 'Source code must be an https:// address.' };
      if (!v.name || !v.summary) return { problem: 'Give a name and a one-sentence summary.' };
      if (!supportOk(v.support)) return { problem: 'Support must be an https:// address or an e-mail address.' };
      if (!urlOk(v.homepage)) return { problem: 'More information must be an https:// address.' };
      if (v.licence === 'other' && !v.licence_text) return { problem: 'Give the licence terms, or choose a licence from the list.' };
      if (kind === 'toolkit' && !/^[a-z][a-z0-9_]*(\.[a-z][a-z0-9_]*)+$/.test(v.toolkit_id ?? '')) return { problem: `The toolkit id looks like ${p.slug}.name (lower-case, with a dot).` };
      return { values: v, tags: await readTags(body) };
    }

    /**
     * Other publishers' items that hold the same content (lib/similar.mjs): their approved versions and those in review.
     * A private publisher's item is not named to people outside its company.
     */
    async function similarTo(item, manifest, sha) {
      const rows = await db.all(`SELECT v.manifest, v.sha256, i.id AS item_id, i.slug, i.name, p.name AS publisher_name, p.org_id FROM item_versions v
        JOIN items i ON i.id = v.item_id JOIN publishers p ON p.id = i.publisher_id
        WHERE i.publisher_id <> ? AND i.kind = ? AND v.status IN ('approved', 'in_review')`, [item.publisher_id, item.kind]);
      const others = rows.map((r) => ({
        item_id: r.item_id, slug: r.slug, name: r.org_id ? "a company's private item" : r.name, publisher_name: r.org_id ? 'a private publisher' : r.publisher_name,
        prints: fingerprints(item.kind, JSON.parse(r.manifest || '{}'), r.sha256),
      }));
      return matches(fingerprints(item.kind, manifest, sha), others);
    }

    /** The risk of a version being sent: lib/trust.mjs assessRisk on what the store knows of it. */
    async function riskOf(item, p, v) {
      const man = JSON.parse(v.manifest || '{}');
      const patterns = (await S.lists.items('store_risky_actions')).map((x) => x.label);
      const approved = (await db.all("SELECT version, manifest FROM item_versions WHERE item_id = ? AND status = 'approved'", [item.id])).sort((a, b) => compareVersions(b.version, a.version));
      const before = new Set(JSON.parse(approved[0]?.manifest || '{}').hosts ?? []);
      return assessRisk({
        tier: p.tier, kind: item.kind, warnings: checkResults(v.checks).filter((c) => c.level === 'warning').length,
        undeclared: undeclaredHosts(man.hosts, parseHosts(item.declared_hosts)), risky: riskyActions(man.actions ?? [], patterns),
        source: Boolean(item.source_url), hasApproved: approved.length > 0, newHosts: (man.hosts ?? []).some((h) => !before.has(h)),
        similar: isSimilar(checkResults(v.checks)),
      });
    }

    /** The trust card: what the store knows about the current version, like a label on a food packet. */
    /** The finished verifications of a version by kind (kept by the verify module; none without it). */
    async function verified_(vId) {
      const rows = await db.all("SELECT kind, status, result FROM version_verifications WHERE version_id = ? AND status IN ('passed', 'failed')", [vId]).catch(() => []);
      return Object.fromEntries(rows.map((r) => [r.kind, { status: r.status, result: r.result ? JSON.parse(r.result) : {} }]));
    }
    async function trustCard(ctx, item, pub, live, checked = {}) {
      if (!live) return '';
      const man = JSON.parse(live.manifest || '{}');
      const checks = checkResults(live.checks);
      const warnings = checks.filter((c) => c.level === 'warning').length;
      // the reviews are kept by the review module; an installation without it shows none
      const reviews = await db.all("SELECT DISTINCT kind FROM version_reviews WHERE version_id = ? AND verdict = 'pass'", [live.id]).catch(() => []);
      const kinds = Object.keys(REVIEWS).filter((k) => reviews.some((r) => r.kind === k));
      const risky = riskyActions(man.actions ?? [], (await S.lists.items('store_risky_actions')).map((x) => x.label));
      const hosts = parseHosts(item.declared_hosts);
      const line = (ok, label, text) => html`<li class="${ok ? 't-ok' : 't-warn'}">${glyph(ok ? 'check' : 'alert')}<span><strong>${label}</strong> ${text}</span></li>`;
      return html`<section class="card trust" aria-labelledby="trust"><h2 id="trust">Trust card</h2><p class="muted small">Version ${live.version}${live.lane ? html` · ${LANES[live.lane]?.label} review lane` : ''}</p><ul>
${line(pub.status === 'approved', 'Publisher:', `${tierLabel(pub.tier)}${pub.status === 'approved' ? '' : ' (not approved)'}`)}
${line(!checks.some((c) => c.level === 'error'), 'Automatic checks:', warnings ? `passed, ${warnings} point${warnings === 1 ? '' : 's'} a reviewer looked at` : 'passed')}
${line(kinds.length > 0 || !live.lane, 'Reviewed:', kinds.length ? kinds.map((k) => REVIEWS[k].label.replace(' review', '').toLowerCase()).join(', ') : 'by a store reviewer')}
${line(true, 'Calls:', hosts.length ? hosts.join(', ') : 'no outside hosts')}
${item.kind === 'template' ? line(!risky.length, 'Risky steps:', risky.length ? `${risky.length} (${risky.slice(0, 3).join(', ')}${risky.length > 3 ? ', …' : ''})` : 'none') : line(true, 'Signed:', `by ${pub.slug}, checked by the store and again by the product`)}
${line(Boolean(item.source_url), 'Source code:', item.source_url ? 'given to the reviewers' : 'not given')}
${checked.build ? line(checked.build.status === 'passed', 'Built from source:', checked.build.status === 'passed' ? 'the store built it again and it matches' : 'did not match') : ''}
${checked.tests ? line(checked.tests.status === 'passed', 'Tested on:', (checked.tests.result.results ?? []).map((t) => `${t.product}${t.status === 'passed' ? '' : ' (failed)'}`).join(', ') || checked.tests.status) : ''}
${line(true, 'Last scanned:', when(ctx, live.scanned_at ?? live.decided_at))}
</ul></section>`;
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
      const maxImages = await imageLimit(S);
      const keyMissing = item.kind === 'toolkit' && !p.public_key;
      render(ctx, {
        title: `Manage ${item.name}`, wide: true,
        body: html`<h1>${item.name}</h1><p class="muted">${KINDS[item.kind]} by ${p.name} · ${badge(item.status, item.status === 'live' ? 'ok' : 'warn')} · <a href="/items/${item.slug}">Item page</a></p>
${item.status === 'withdrawn' ? html`<p class="flash warn">Withdrawn${item.withdrawn_reason ? `: ${item.withdrawn_reason}` : ''}. A reviewer can put it back.</p>` : ''}
<section class="card"><h2>Versions</h2>
${table(versions, [
  { label: 'Version', cell: (v) => html`${v.version}${v.channel === 'preview' ? html` ${badge('Preview', 'warn')}` : ''}` },
  { label: 'State', cell: (v) => html`${badge(v.status.replace('_', ' '), v.status === 'approved' ? 'ok' : v.status === 'refused' ? 'bad' : 'warn')}${v.lane ? html` <span class="muted small">${LANES[v.lane]?.label} lane</span>` : ''}` },
  { label: 'Checks', cell: (v) => html`<details><summary>${errorsIn(v.checks) ? `${errorsIn(v.checks)} error(s)` : 'Passed'}</summary>${showChecks(v.checks)}</details>` },
  { label: 'File', cell: (v) => html`<a href="/items/${item.slug}/versions/${v.version}/download">${v.file_name}</a> <span class="muted">${showSize(Number(v.size))}</span>` },
  { label: 'Note', cell: (v) => html`<span class="muted">${v.decision_note ?? ''}</span>` },
  { label: '', cell: (v) => html`${v.status === 'draft' && !errorsIn(v.checks) ? form(ctx, `/items/${item.slug}/versions/${v.id}/submit`, html`${isSimilar(checkResults(v.checks)) ? html`<p class="small">${checkbox('rights', false, 'I hold the rights to the content the checks found in another item')}</p>` : ''}${button('Send for review')}`, { cls: 'inline' }) : ''}
${['draft', 'refused'].includes(v.status) ? form(ctx, `/items/${item.slug}/versions/${v.id}/delete`, button('Delete', { kind: 'secondary' }), { cls: 'inline' }) : ''}` },
], { empty: 'No version yet.' })}
${keyMissing ? html`<p class="flash warn">Add the publisher's signing key on <a href="/publishers/${p.slug}/manage">the publisher page</a> before uploading a toolkit.</p>` : ''}
${item.status !== 'withdrawn' ? form(ctx, `/items/${item.slug}/versions`, html`<h3>Upload a version</h3><div class="row">
${field('Version', input('version', '', { required: true, max: 40, placeholder: '1.0.0' }))}
${field('Works with product version (from)', input('min_product', '', { max: 40, placeholder: 'e.g. 0.2.0; empty: any' }))}</div>
${field('What changed', input('notes', '', { max: 1000 }))}
${field('Channel', select('channel', [{ value: 'stable', label: 'Stable: becomes the current version once approved' }, { value: 'preview', label: 'Preview: offered beside the current version, for people who want to try it' }], 'stable'))}
${field(item.kind === 'toolkit' ? 'Signed toolkit jar' : 'Agent bundle (.json from Export on Build > Agents, Public tab)', html`<input type="file" name="file" required accept="${item.kind === 'toolkit' ? '.jar' : '.json'}">`, `Up to ${maxMb} MB. Checked as soon as it arrives.`)}
<p>${button('Upload and check')}</p>`, { multipart: true }) : ''}</section>
<section class="card"><h2>Listing</h2>${await listingForm(ctx, `/items/${item.slug}/edit`, item, p)}</section>
<section class="card"><h2>Screenshots</h2>
${images.length ? html`<div class="gallery small">${images.map((im) => html`<figure><img src="/items/${item.slug}/images/${im.id}" alt="${im.caption || ''}">${im.caption ? html`<figcaption>${im.caption}</figcaption>` : ''}${form(ctx, `/items/${item.slug}/images/${im.id}/delete`, button('Remove', { kind: 'secondary small' }))}</figure>`)}</div>` : html`<p class="muted">None yet. Without pictures, the item page shows the icon of its area.</p>`}
${images.length < maxImages ? form(ctx, `/items/${item.slug}/images`, html`<div class="form-grid">${field(`Picture: PNG or JPEG, up to ${IMAGE_MB} MB (${images.length} of ${maxImages})`, html`<input type="file" name="file" required accept=".png,.jpg,.jpeg,image/png,image/jpeg">`)} ${field('Caption', input('caption', '', { max: 200 }))}</div><p>${button('Add', { kind: 'secondary' })}</p>`, { multipart: true }) : html`<p class="muted">${maxImages} pictures, the most an item may have: remove one to add another.</p>`}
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
      const { values, tags, problem } = await readListing(req.body, item.kind, p);
      if (problem) return ctx.redirect(`/items/${item.slug}/edit`, problem, 'error');
      if (item.kind === 'toolkit' && values.toolkit_id !== item.toolkit_id && await db.get('SELECT id FROM items WHERE toolkit_id = ? AND id <> ?', [values.toolkit_id, item.id])) {
        return ctx.redirect(`/items/${item.slug}/edit`, `Toolkit ${values.toolkit_id} already has an item.`, 'error');
      }
      await db.update('items', item.id, { ...values, updated_at: now() });
      await saveTags(item.id, tags);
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
      const checked = item.kind === 'toolkit' ? checkToolkit(buf, p, { blocked: await blockedLibraries(S) }) : checkTemplate(buf);
      const approvedNewer = (await db.all("SELECT version FROM item_versions WHERE item_id = ? AND status = 'approved'", [item.id])).some((v) => compareVersions(v.version, version) >= 0);
      if (approvedNewer) checked.results.push({ level: 'warning', text: 'An approved version has the same or a higher number; this one will not become the current version.' });
      const notDeclared = undeclaredHosts(checked.manifest?.hosts, parseHosts(item.declared_hosts));
      if (notDeclared.length) checked.results.push({ level: 'warning', text: `Not on the listing's "Hosts it calls": ${notDeclared.join(', ')}. Add them to the listing before sending it for review.` });
      const similar = checked.manifest ? similarWarning(await similarTo(item, checked.manifest, f.sha256)) : null;
      if (similar) checked.results.push(similar);
      const { kept, problems } = await storeFiles(S, [f], ctx.user.id);
      if (!kept.length) return ctx.redirect(back, problems.join(' ') || 'The file was refused.', 'error');
      const id = await db.insert('item_versions', {
        item_id: item.id, version, notes: str(parsed.fields.notes, 1000) || null, min_product: minProduct || null, file_id: kept[0].id, sha256: f.sha256,
        size: f.size, file_name: f.name, status: 'draft', checks: checked.results, manifest: checked.manifest, created_by: ctx.user.id, created_at: now(),
        channel: parsed.fields.channel === 'preview' ? 'preview' : 'stable',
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
      const notDeclared = undeclaredHosts(JSON.parse(v.manifest || '{}').hosts, parseHosts(item.declared_hosts));
      if (notDeclared.length) return ctx.redirect(`/items/${item.slug}/edit`, `Declare every host the file calls first (Listing, "Hosts it calls"): ${notDeclared.join(', ')}.`, 'error');
      const similar = isSimilar(checkResults(v.checks));
      if (similar && req.body.rights !== 'on') return ctx.redirect(`/items/${item.slug}/edit`, 'The checks found the same content in another publisher\'s item: tick that you hold the rights to it, then send it again.', 'error');
      const p = await db.get('SELECT * FROM publishers WHERE id = ?', [item.publisher_id]);
      const risk = await riskOf(item, p, v);
      if (risk.lane === 'deep' && !item.source_url) return ctx.redirect(`/items/${item.slug}/edit`, `This version takes the Deep review lane (risk ${risk.score}), which needs the source code: add it to the listing ("Source code"), then send it again.`, 'error');
      await db.update('item_versions', v.id, { status: 'in_review', submitted_at: now(), risk_score: risk.score, lane: risk.lane, risk: risk.reasons, ...(similar ? { rights_confirmed_at: now() } : {}) });
      for (const rv of await reviewers(db, 'items.review')) {
        await S.mail.queue({ to: rv.email, template: 'version.submitted', locale: rv.locale, vars: { publisher: p.name, item: item.name, version: v.version, kind: KINDS[item.kind], id: v.id } });
      }
      await ctx.audit('version.submit', 'item', item.id, { version: v.version, lane: risk.lane, risk: risk.score });
      await ctx.redirect(`/items/${item.slug}/edit`, `Version ${v.version} sent for review (${LANES[risk.lane].label} lane). You get an e-mail with the outcome.`);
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
      const parsed = await parseMultipart(req, { tmpDir: path.join(S.config.dataDir, 'tmp'), maxBytes: IMAGE_MB * 1048576, maxFiles: 1, allowed: UPLOAD_TYPES });
      if (!ctx.checkCsrf(parsed.fields._csrf)) { await dropTemp(parsed.files); return ctx.redirect(back, 'The form was too old. Open the page again.', 'error'); }
      const f = parsed.files[0];
      if (!f) return ctx.redirect(back, parsed.problems.join(' ') || 'Choose a picture.', 'error');
      const have = await db.get('SELECT COUNT(*) AS n FROM item_images WHERE item_id = ?', [item.id]);
      if (Number(have.n) >= await imageLimit(S)) { await dropTemp(parsed.files); return ctx.redirect(back, 'This item has as many pictures as allowed. Remove one first.', 'error'); }
      // the type comes from the file's first bytes, not from its name
      const head = (await readFile(f.tmp)).subarray(0, 12);
      const type = head.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])) ? 'image/png'
        : head[0] === 0xff && head[1] === 0xd8 && head[2] === 0xff ? 'image/jpeg' : null;
      if (!type) { await dropTemp(parsed.files); return ctx.redirect(back, 'That is not a PNG or JPEG picture.', 'error'); }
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
    // raw is kept for pages that other modules render with these helpers
    void raw;
  },
};
