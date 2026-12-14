// Publishers: who may publish (D19, 3 Dec 2026: ONEOFFICEAUTOMATION staff, and partners a reviewer approves). A signed-in
// person applies for a publisher name; a reviewer approves or refuses it. The publisher's members manage its items; its
// public key (from `ooa toolkit keygen`) checks the signature of every toolkit it uploads.
import { html, field, select, textBlock, esc, raw } from '@ooa-portals/portal-core/html.mjs';
import { listState, applyList, hrefWith, renderListPage } from '@ooa-portals/portal-frame/kit.mjs';
import { frameWords } from '@ooa-portals/portal-core/frame.mjs';
import { render, need, str, int, notFound, forbidden } from '@ooa-portals/portal-core/app.mjs';
import { now, table as tbl } from '@ooa-portals/portal-core/db.mjs';
import { has } from '@ooa-portals/portal-core/rbac.mjs';
import { validEmail } from '@ooa-portals/portal-core/mail.mjs';
import { form, input, button, textarea, table, when, badge, heroSlim, emptyState, glyph } from '@ooa-portals/portal-core/ui.mjs';
import { cardGrid, verified } from '../lib/cards.mjs';
import { grantRoles } from '@ooa-portals/portal-core/modules/accounts.mjs';
import { publicKeyOf, keyFingerprint } from '../lib/checks.mjs';
import { TIERS, openTiers, tierLabel, DEFAULT_OPEN_TIERS } from '../lib/trust.mjs';
import { seesPublisher } from '../lib/visibility.mjs';
import { reputation, BADGES } from '../lib/reputation.mjs';

export const SLUG_RE = /^[a-z0-9][a-z0-9-]{1,59}$/;
export const slugify = (s) => String(s).toLowerCase().normalize('NFKD').replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 60);
const urlOk = (u) => !u || /^https:\/\/[^\s<>"]+$/.test(u);

/** The publishers a person belongs to. */
export async function publishersOf(db, userId) {
  return db.all('SELECT p.*, m.owner FROM publisher_members m JOIN publishers p ON p.id = m.publisher_id WHERE m.user_id = ? ORDER BY p.name', [userId]);
}
/** May the person manage this publisher's items? (items.publish with reach "all", or a member with items.publish). */
export async function canPublishFor(ctx, publisherId) {
  const u = ctx.user;
  if (!u || !has(u, 'items.publish')) return false;
  if (u.access.grants.get('items.publish').has('all')) return true;
  // a member publishes only while the publisher stays approved (a refused publisher's members may still hold the role)
  return Boolean(await ctx.S.db.get("SELECT m.id FROM publisher_members m JOIN publishers p ON p.id = m.publisher_id WHERE m.publisher_id = ? AND m.user_id = ? AND p.status = 'approved'", [publisherId, u.id]));
}
const isOwner = async (ctx, p) => (ctx.user?.access.grants.get('items.publish')?.has('all'))
  || Boolean(await ctx.S.db.get('SELECT id FROM publisher_members WHERE publisher_id = ? AND user_id = ? AND owner = 1', [p.id, ctx.user?.id ?? 0]));

/** People to tell about something waiting for review. */
export async function reviewers(db, perm) {
  return db.all(`SELECT DISTINCT u.* FROM users u JOIN user_roles ur ON ur.user_id = u.id JOIN role_permissions rp ON rp.role_id = ur.role_id
    WHERE rp.permission = ? AND u.status = 'active'`, [perm]);
}
/** The reputation badges of a publisher (lib/reputation.mjs), as badge markup. */
export async function reputationOf(db, p) {
  const approved = (await db.all("SELECT v.decided_at FROM item_versions v JOIN items i ON i.id = v.item_id WHERE i.publisher_id = ? AND v.status = 'approved'", [p.id]).catch(() => [])).map((r) => r.decided_at);
  const reviews = await db.all("SELECT r.created_at, r.reply_at FROM item_ratings r JOIN items i ON i.id = r.item_id WHERE i.publisher_id = ? AND r.body IS NOT NULL AND r.status = 'shown'", [p.id]).catch(() => []);
  return reputation({ approved, reviews, certified: Boolean(p.certified_at) });
}
export const reputationBadges = (codes) => codes.map((c) => html`<span class="badge outline" title="${BADGES[c].text}">${BADGES[c].label}</span>`);

export async function membersOf(db, publisherId) {
  return db.all("SELECT u.* FROM publisher_members m JOIN users u ON u.id = m.user_id WHERE m.publisher_id = ? AND u.status = 'active'", [publisherId]);
}

export const publishersModule = {
  id: 'publishers',
  name: 'Publishers',
  depends: ['accounts'],
  migrations: [{
    id: '001',
    tables: [
      tbl('publishers', {
        id: 'id', slug: 'str:60!', name: 'str:200!', website: 'str:300', about: 'text', status: "str:20!='pending'", public_key: 'str:200',
        created_by: 'ref', created_at: 'time!', decided_by: 'ref', decided_at: 'time', decision_note: 'text',
      }, { unique: [['slug']], indexes: [['status']] }),
      tbl('publisher_members', { id: 'id', publisher_id: 'ref!', user_id: 'ref!', owner: 'bool!', created_at: 'time!' }, { unique: [['publisher_id', 'user_id']], indexes: [['user_id']] }),
    ],
  }, {
    // publisher tiers (store phase 1, 13 Dec 2026): who is behind a publisher. Publishers approved before: certified
    // partners, except ONEOFFICEAUTOMATION's own publisher id, which is first party.
    id: '002',
    sql: (d) => [
      d === 'mysql' ? 'ALTER TABLE publishers ADD COLUMN tier VARCHAR(30) NULL' : 'ALTER TABLE publishers ADD COLUMN tier TEXT',
      "UPDATE publishers SET tier = 'certified-partner' WHERE status = 'approved'",
      "UPDATE publishers SET tier = 'first-party' WHERE status = 'approved' AND slug IN ('oneofficeautomation', 'ooa')",
    ],
  }, {
    // private catalogues (store phase 2): a private publisher belongs to one organisation, and only its people see its items
    id: '003',
    sql: (d) => [d === 'mysql' ? 'ALTER TABLE publishers ADD COLUMN org_id BIGINT NULL' : 'ALTER TABLE publishers ADD COLUMN org_id INTEGER', 'CREATE INDEX ix_publishers_org_id ON publishers (org_id)'],
  }, {
    // publisher reputation (store phase 2): its developers passed the certification (set by the store)
    id: '004',
    sql: (d) => [d === 'mysql' ? 'ALTER TABLE publishers ADD COLUMN certified_at DATETIME NULL' : 'ALTER TABLE publishers ADD COLUMN certified_at TEXT'],
  }],
  permissions: [
    { key: 'publishers.apply', label: 'Apply to publish', group: 'Store' },
    { key: 'publishers.review', label: 'Approve or refuse publishers', group: 'Review' },
    { key: 'publishers.tier', label: "Change a publisher's tier", group: 'Review' },
    { key: 'items.publish', label: 'Publish templates and toolkits', group: 'Store', scopes: ['own', 'all'] },
  ],
  roles: [
    { code: 'admin', grants: { 'publishers.apply': 'all', 'publishers.review': 'all', 'publishers.tier': 'all', 'items.publish': 'all' } },
    { code: 'store_reviewer', name: 'Store reviewer', audience: 'staff', shared: 'staff', description: 'Reviews publishers, new versions and reports; signs off the catalogue.', grants: { 'publishers.review': 'all', 'publishers.apply': 'all' } },
    { code: 'member', name: 'Member', audience: 'member', shared: 'member', description: 'Everyone with an account: downloads, reports, may apply to publish.', grants: { 'publishers.apply': 'all' } },
    { code: 'publisher', name: 'Publisher', audience: 'member', description: "Publishes for the publishers they belong to.", grants: { 'items.publish': 'own' } },
  ],
  settings: [
    { key: 'store.open_tiers', value: DEFAULT_OPEN_TIERS, label: `Publisher tiers open now (codes, comma-separated: ${Object.keys(TIERS).join(', ')})`, group: 'Store', type: 'text' },
  ],
  templates: [
    { key: 'publisher.applied', label: 'Publisher application (to reviewers)', subject: 'Publisher waiting: {{publisher}}', body: '{{name}} <{{email}}> applied to publish as "{{publisher}}" ({{slug}}).\n\n{{about}}\n\nApprove or refuse: {{site}}/review/publishers/{{id}}\n' },
    { key: 'publisher.approved', label: 'Publisher approved', subject: 'You can publish as {{publisher}}', body: 'Hello {{name}},\n\n"{{publisher}}" is approved. Add your first template or toolkit: {{site}}/publish\n' },
    { key: 'publisher.refused', label: 'Publisher refused', subject: 'Your publisher application: {{publisher}}', body: 'Hello {{name}},\n\nWe could not approve "{{publisher}}".{{reason}}\n' },
  ],
  setupLinks: () => [{ group: 'Store', href: '/review/publishers', label: 'Publishers', perm: 'publishers.review' }],
  async seed(S) {
    if (!(await S.db.get("SELECT id FROM publishers WHERE slug = 'oneofficeautomation'"))) {
      await S.db.insert('publishers', { slug: 'oneofficeautomation', name: 'ONEOFFICEAUTOMATION', website: 'https://oneofficeautomation.com', about: 'Templates and toolkits made by ONEOFFICEAUTOMATION.', status: 'approved', tier: 'first-party', created_at: now(), decided_at: now() });
    }
  },
  routes(r, S) {
    const db = S.db;

    // ---- public publisher page and key ----
    r.get('/publishers/:slug', async (req, res) => {
      const ctx = req.ctx;
      const p = await db.get('SELECT * FROM publishers WHERE slug = ?', [str(req.params.slug, 60)]);
      if (!p || (p.status !== 'approved' && !(await canPublishFor(ctx, p.id)) && !has(ctx.user, 'publishers.review'))) return notFound(ctx);
      if (!seesPublisher(ctx.user, p) && !(await canPublishFor(ctx, p.id)) && !has(ctx.user, 'publishers.review')) return notFound(ctx);
      // the same columns as the store's item lists (items.mjs ITEM_SELECT), read here to keep the modules apart
      const items = await db.all(`SELECT i.*, ? AS publisher_name, ? AS publisher_slug, ? AS publisher_org, v.version AS live_version, v.min_product, li.label AS category_label,
        (SELECT im.id FROM item_images im WHERE im.item_id = i.id ORDER BY im.sort, im.id LIMIT 1) AS image_id
        FROM items i LEFT JOIN item_versions v ON v.id = i.live_version_id LEFT JOIN list_items li ON li.list = 'store_categories' AND li.code = i.category
        WHERE i.publisher_id = ? AND i.status = 'live' ORDER BY i.featured DESC, i.name`, [p.name, p.slug, p.org_id ?? null, p.id]);
      const mine = await canPublishFor(ctx, p.id);
      const rep = await reputationOf(db, p);
      render(ctx, {
        title: p.name, wide: true,
        hero: heroSlim({
          crumbs: [['/', 'Store'], ['/items', 'Browse'], p.name], title: p.name,
          meta: html`${p.status === 'approved' ? verified(p.tier) : badge(p.status, 'warn')}${p.status === 'approved' ? reputationBadges(rep) : ''}<span class="mono">${p.slug}</span>
${p.website ? html`<a href="${p.website}" rel="noopener nofollow ugc">${p.website.replace(/^https:\/\//, '').replace(/\/$/, '')} ${glyph('external')}</a>` : ''}<span>${items.length} item${items.length === 1 ? '' : 's'}</span>`,
          actions: mine ? html`<a class="btn on-navy" href="/publishers/${p.slug}/manage">Manage</a>` : '',
        }),
        body: html`<div class="split"><div class="main">
${p.about ? html`<section aria-labelledby="about"><h2 id="about">About</h2><div class="prose">${textBlock(p.about)}</div></section>` : ''}
<section class="${p.about ? 'section' : ''}" aria-labelledby="items"><h2 id="items">Items</h2>${items.length ? cardGrid(items) : emptyState('Nothing published yet.', { ic: 'layers' })}</section>
</div><aside class="side">
<section class="card"><h2>Publisher</h2><dl class="kv"><dt>Id</dt><dd class="mono">${p.slug}</dd>${p.website ? html`<dt>Website</dt><dd><a href="${p.website}" rel="noopener nofollow ugc">${p.website}</a></dd>` : ''}
<dt>Tier</dt><dd>${p.status === 'approved' ? tierLabel(p.tier) : '—'}</dd><dt>Status</dt><dd>${p.status === 'approved' ? 'Approved by a store reviewer' : p.status}</dd></dl>
${rep.length ? html`<ul class="small">${rep.map((c) => html`<li><strong>${BADGES[c].label}:</strong> ${BADGES[c].text}</li>`)}</ul>` : ''}</section>
${p.public_key ? html`<section class="card"><h2>Toolkit signing key</h2><p class="small">Toolkits from this publisher are signed with this key. To install them, an administrator adds it once under <strong>Toolkits &gt; Publishers</strong> in One CommandCenter.</p>
<p class="mono small">${p.public_key}</p><p class="small">Fingerprint <span class="mono">${keyFingerprint(p.public_key)}</span></p><p><a class="btn secondary small" href="/publishers/${p.slug}/key.pub">Download ${p.slug}.pub</a></p></section>` : ''}
</aside></div>`,
      });
    });
    r.get('/publishers/:slug/key.pub', async (req, res) => {
      const p = await db.get("SELECT * FROM publishers WHERE slug = ? AND status = 'approved'", [str(req.params.slug, 60)]);
      if (!p?.public_key) return notFound(req.ctx);
      res.set({ 'Content-Disposition': `attachment; filename="${p.slug}.pub"`, 'Cache-Control': 'public, max-age=600' }).type('text/plain').send(`${p.public_key}\n`);
    });

    // ---- apply ----
    r.post('/publish/apply', need('publishers.apply'), async (req, res) => {
      const ctx = req.ctx;
      const name = str(req.body.name, 200);
      const slug = str(req.body.slug, 60).toLowerCase() || slugify(name);
      const website = str(req.body.website, 300);
      const about = str(req.body.about, 4000);
      if (!name || !SLUG_RE.test(slug)) return ctx.redirect('/publish', 'Give a name and a publisher id of 2-60 lower-case letters, digits and -.', 'error');
      if (!urlOk(website)) return ctx.redirect('/publish', 'The website must be an https:// address.', 'error');
      if (await db.get('SELECT id FROM publishers WHERE slug = ?', [slug])) return ctx.redirect('/publish', `The publisher id "${slug}" is taken. Choose another.`, 'error');
      const pending = await db.get("SELECT COUNT(*) AS n FROM publishers WHERE created_by = ? AND status = 'pending'", [ctx.user.id]);
      if (Number(pending.n) >= 3) return ctx.redirect('/publish', 'You already have applications waiting.', 'error');
      const id = await db.insert('publishers', { slug, name, website: website || null, about: about || null, status: 'pending', created_by: ctx.user.id, created_at: now() });
      await db.insert('publisher_members', { publisher_id: id, user_id: ctx.user.id, owner: 1, created_at: now() });
      await ctx.audit('publisher.apply', 'publisher', id, { slug });
      for (const rv of await reviewers(db, 'publishers.review')) {
        await S.mail.queue({ to: rv.email, template: 'publisher.applied', locale: rv.locale, vars: { name: ctx.user.name, email: ctx.user.email, publisher: name, slug, about: about ?? '', id } });
      }
      await ctx.redirect('/publish', 'Thank you. A reviewer checks the application; you get an e-mail.');
    });

    // ---- manage a publisher (members, key, details) ----
    const managed = async (ctx, slug) => {
      const p = await db.get('SELECT * FROM publishers WHERE slug = ?', [str(slug, 60)]);
      if (!p) return { miss: true };
      if (!(await canPublishFor(ctx, p.id)) && !(has(ctx.user, 'publishers.review'))) return { deny: true };
      return { p };
    };
    r.get('/publishers/:slug/manage', need(), async (req, res) => {
      const ctx = req.ctx;
      const { p, miss, deny } = await managed(ctx, req.params.slug);
      if (miss) return notFound(ctx);
      if (deny) return forbidden(ctx);
      const owner = await isOwner(ctx, p);
      const members = await db.all('SELECT u.id, u.name, u.email, m.owner FROM publisher_members m JOIN users u ON u.id = m.user_id WHERE m.publisher_id = ? ORDER BY u.name', [p.id]);
      render(ctx, {
        title: `Manage ${p.name}`,
        body: html`<h1>${p.name}</h1><p class="muted"><span class="mono">${p.slug}</span> · ${badge(p.status, p.status === 'approved' ? 'ok' : 'warn')} · <a href="/publishers/${p.slug}">Public page</a></p>
<div class="cols">
<section class="card"><h2>Details</h2>${owner ? form(ctx, `/publishers/${p.slug}/manage`, html`
${field('Name', input('name', p.name, { required: true }))}
${field('Website', input('website', p.website, { max: 300, placeholder: 'https://' }))}
${field('About', textarea('about', p.about, { rows: 4, max: 4000 }))}
${field('Toolkit signing key', textarea('public_key', p.public_key, { rows: 2, max: 200 }), html`The one line in <span class="mono">${p.slug}.pub</span> from <span class="mono">ooa toolkit keygen --publisher ${p.slug}</span>. Needed for toolkits; never paste the private key.`)}
<p>${button('Save')}</p>`) : html`<p class="muted">Only the publisher's owners change these.</p>`}</section>
<section class="card"><h2>Members</h2>${table(members, [
  { label: 'Name', cell: (m) => html`${m.name} <span class="muted">${m.email}</span>` },
  { label: '', cell: (m) => (Number(m.owner) ? badge('Owner') : '') },
  { label: '', cell: (m) => (owner && m.id !== ctx.user.id ? form(ctx, `/publishers/${p.slug}/members/${m.id}/remove`, button('Remove', { kind: 'secondary' }), { cls: 'inline' }) : '') },
])}${owner ? form(ctx, `/publishers/${p.slug}/members`, html`${field('Add a member (the e-mail of an account in the store)', input('email', '', { type: 'email', required: true, max: 254 }))}<p>${button('Add', { kind: 'secondary' })}</p>`) : ''}</section>
</div>`,
      });
    });
    r.post('/publishers/:slug/manage', need(), async (req, res) => {
      const ctx = req.ctx;
      const { p, miss, deny } = await managed(ctx, req.params.slug);
      if (miss) return notFound(ctx);
      if (deny || !(await isOwner(ctx, p))) return forbidden(ctx);
      const website = str(req.body.website, 300);
      const key = str(req.body.public_key, 200).replace(/\s+/g, '');
      if (!urlOk(website)) return ctx.redirect(`/publishers/${p.slug}/manage`, 'The website must be an https:// address.', 'error');
      if (key && !publicKeyOf(key)) return ctx.redirect(`/publishers/${p.slug}/manage`, 'That is not an Ed25519 public key. Paste the line from the .pub file that ooa toolkit keygen wrote.', 'error');
      await db.update('publishers', p.id, { name: str(req.body.name, 200) || p.name, website: website || null, about: str(req.body.about, 4000) || null, public_key: key || null });
      await ctx.audit('publisher.update', 'publisher', p.id, { key_changed: (key || null) !== p.public_key });
      await ctx.redirect(`/publishers/${p.slug}/manage`, 'Saved.');
    });
    r.post('/publishers/:slug/members', need(), async (req, res) => {
      const ctx = req.ctx;
      const { p, miss, deny } = await managed(ctx, req.params.slug);
      if (miss) return notFound(ctx);
      if (deny || !(await isOwner(ctx, p))) return forbidden(ctx);
      const email = str(req.body.email, 254).toLowerCase();
      const u = validEmail(email) ? await db.get("SELECT * FROM users WHERE email = ? AND status = 'active'", [email]) : null;
      if (!u) return ctx.redirect(`/publishers/${p.slug}/manage`, 'No active account has that e-mail address. Ask the person to make one first.', 'error');
      if (p.org_id && Number(u.org_id) !== Number(p.org_id)) return ctx.redirect(`/publishers/${p.slug}/manage`, 'A private publisher takes only people of its own organisation.', 'error');
      if (!(await db.get('SELECT id FROM publisher_members WHERE publisher_id = ? AND user_id = ?', [p.id, u.id]))) {
        await db.insert('publisher_members', { publisher_id: p.id, user_id: u.id, owner: 0, created_at: now() });
        if (p.status === 'approved') await grantRoles(db, u.id, ['publisher']);
      }
      await ctx.audit('publisher.member_add', 'publisher', p.id, { user: u.id });
      await ctx.redirect(`/publishers/${p.slug}/manage`, `${u.name} added.`);
    });
    r.post('/publishers/:slug/members/:uid/remove', need(), async (req, res) => {
      const ctx = req.ctx;
      const { p, miss, deny } = await managed(ctx, req.params.slug);
      if (miss) return notFound(ctx);
      if (deny || !(await isOwner(ctx, p))) return forbidden(ctx);
      const uid = int(req.params.uid);
      if (uid === ctx.user.id) return ctx.redirect(`/publishers/${p.slug}/manage`, 'You cannot remove yourself.', 'error');
      await db.run('DELETE FROM publisher_members WHERE publisher_id = ? AND user_id = ?', [p.id, uid]);
      await ctx.audit('publisher.member_remove', 'publisher', p.id, { user: uid });
      await ctx.redirect(`/publishers/${p.slug}/manage`, 'Removed.');
    });

    // ---- review of applications ----
    r.get('/review/publishers', need('publishers.review'), async (req, res) => {
      const ctx = req.ctx;
      const query = new URLSearchParams(Object.entries(req.query ?? {}).map(([k, v]) => [k, String([].concat(v)[0] ?? '')]));
      const list = await db.all("SELECT p.*, u.name AS by_name, u.email AS by_email FROM publishers p LEFT JOIN users u ON u.id = p.created_by ORDER BY CASE WHEN p.status = 'pending' THEN 0 ELSE 1 END, p.created_at DESC");
      const statuses = [...new Set(list.map((p) => p.status))];
      const filters = [{ name: 'status', label: 'State', options: statuses.map((v) => ({ value: v, label: v })) }];
      const sorts = { waiting: () => 0, name: (a, b) => a.name.localeCompare(b.name), since: (a, b) => String(b.created_at).localeCompare(String(a.created_at)) };
      const sort = { name: 'sort', label: 'Sort', options: [{ value: 'waiting', label: 'Waiting first' }, { value: 'name', label: 'Name' }, { value: 'since', label: 'Newest first' }] };
      const state = listState(query, { filters, sort });
      const result = applyList(list, state, { searchIn: ['name', 'slug', 'by_name', 'by_email'], filters, sorts });
      const groups = [{ label: 'States', open: true, items: statuses.map((s) => ({ label: s, count: list.filter((p) => p.status === s).length, href: hrefWith('/review/publishers', query, { status: state.filters.status === s ? null : s }), current: state.filters.status === s })) }];
      const body = renderListPage({
        t: frameWords(ctx), base: '/review/publishers', query, eyebrow: 'Review', title: 'Publishers',
        intro: 'Companies that publish in the store, and those that asked to.',
        badges: [`${list.length} publishers`, `${list.filter((p) => p.status === 'pending').length} waiting`],
        search: { placeholder: 'Name, address or who asked' }, filters, sort, state, result, groups, groupsLabel: 'States',
        columns: [
          { key: 'name', label: 'Publisher', width: 34, cls: 'wrap', html: (p) => `<a href="/review/publishers/${esc(p.id)}">${esc(p.name)}</a> <span class="mono muted">${esc(p.slug)}</span>` },
          { key: 'by_name', label: 'Asked by', width: 30, cls: 'wrap', html: (p) => (p.by_name ? `${esc(p.by_name)} <span class="muted">${esc(p.by_email)}</span>` : '<span class="muted">—</span>') },
          { key: 'created_at', label: 'Since', width: 16, html: (p) => String(when(ctx, p.created_at)) },
          { key: 'status', label: 'State', width: 14, html: (p) => String(badge(p.status, p.status === 'approved' ? 'ok' : p.status === 'pending' ? 'warn' : 'bad')) },
        ],
        empty: { title: 'No publishers match.' },
      });
      render(ctx, { title: 'Publishers', wide: true, body: raw(body) });
    });
    r.get('/review/publishers/:id', need('publishers.review'), async (req, res) => {
      const ctx = req.ctx;
      const p = await db.get('SELECT * FROM publishers WHERE id = ?', [int(req.params.id)]);
      if (!p) return notFound(ctx);
      const by = p.created_by ? await db.get('SELECT * FROM users WHERE id = ?', [p.created_by]) : null;
      const open = openTiers(await S.settings.get('store.open_tiers'));
      const orgs = await db.all("SELECT id, name FROM organisations WHERE status = 'active' ORDER BY name");
      const org = p.org_id ? await db.get('SELECT name FROM organisations WHERE id = ?', [p.org_id]) : null;
      // a private publisher's organisation: chosen once, on approval (the applicant's own organisation first)
      const orgChoice = select('org_id', orgs.map((o) => ({ value: String(o.id), label: o.name })), String(p.org_id ?? by?.org_id ?? ''), { empty: '— not private —' });
      const tierChoice = (cur) => select('tier', open.map((t) => ({ value: t, label: tierLabel(t) })), open.includes(cur) ? cur : open.at(-1));
      render(ctx, {
        title: p.name,
        body: html`<h1>${p.name}</h1><dl class="kv"><dt>Publisher id</dt><dd class="mono">${p.slug}</dd><dt>State</dt><dd>${p.status}</dd>
<dt>Asked by</dt><dd>${by ? html`${by.name} · ${by.email}` : '—'}</dd><dt>Website</dt><dd>${p.website ? html`<a href="${p.website}" rel="noopener nofollow">${p.website}</a>` : '—'}</dd>
<dt>About</dt><dd>${p.about ? textBlock(p.about) : '—'}</dd><dt>Tier</dt><dd>${p.status === 'approved' ? tierLabel(p.tier) : '—'}</dd>${p.decision_note ? html`<dt>Note</dt><dd>${p.decision_note}</dd>` : ''}</dl>
${p.status === 'approved' && has(ctx.user, 'publishers.tier') ? form(ctx, `/review/publishers/${p.id}/tier`, html`<div class="row">${field('Tier', tierChoice(p.tier), 'Only the tiers open now (Setup > Settings, Store).')} ${button('Change tier', { kind: 'secondary' })}</div>`) : ''}
${p.status === 'approved' && has(ctx.user, 'publishers.tier') ? form(ctx, `/review/publishers/${p.id}/certified`, html`<p>${p.certified_at ? html`Certified developer since ${when(ctx, p.certified_at)} ${button('Remove', { kind: 'secondary', name: 'certified', value: 'no' })}` : button('Mark as certified developer', { kind: 'secondary', name: 'certified', value: 'yes' })}</p>`) : ''}
${org ? html`<p class="notice"><span>Private publisher of <strong>${org.name}</strong>: its items are for that organisation's people only.</span></p>` : ''}
${form(ctx, `/review/publishers/${p.id}`, html`${p.status !== 'approved' ? html`${field('Tier when approved', tierChoice(p.tier), 'Who is behind this publisher. It goes into the risk score of every version.')}
${field('Organisation (Private publisher only)', orgChoice, 'Its items are seen and downloaded only by people of this organisation, and never appear in the public store or catalogues.')}` : ''}
${field('Note (sent to the applicant when refused)', input('note', '', { max: 1000 }))}
<p class="row">${p.status !== 'approved' ? button('Approve', { name: 'decision', value: 'approve' }) : ''} ${p.status !== 'refused' ? button(p.status === 'approved' ? 'Suspend' : 'Refuse', { kind: 'danger', name: 'decision', value: 'refuse' }) : ''}</p>`)}`,
      });
    });
    r.post('/review/publishers/:id', need('publishers.review'), async (req, res) => {
      const ctx = req.ctx;
      const p = await db.get('SELECT * FROM publishers WHERE id = ?', [int(req.params.id)]);
      if (!p) return notFound(ctx);
      const approve = req.body.decision === 'approve';
      const note = str(req.body.note, 1000);
      const open = openTiers(await S.settings.get('store.open_tiers'));
      const tier = open.includes(req.body.tier) ? req.body.tier : null;
      if (approve && !tier) return ctx.redirect(`/review/publishers/${p.id}`, 'Choose one of the tiers open now.', 'error');
      const orgId = int(req.body.org_id);
      const org = orgId ? await db.get("SELECT id FROM organisations WHERE id = ? AND status = 'active'", [orgId]) : null;
      if (approve && (tier === 'private') !== Boolean(org)) return ctx.redirect(`/review/publishers/${p.id}`, 'A Private publisher needs its organisation, and only a Private publisher has one.', 'error');
      await db.update('publishers', p.id, { status: approve ? 'approved' : 'refused', decided_by: ctx.user.id, decided_at: now(), decision_note: note || null, ...(approve ? { tier, org_id: org?.id ?? null } : {}) });
      const members = await db.all('SELECT u.* FROM publisher_members m JOIN users u ON u.id = m.user_id WHERE m.publisher_id = ?', [p.id]);
      for (const m of members) {
        if (approve) await grantRoles(db, m.id, ['publisher']);
        await S.mail.queue({ to: m.email, template: approve ? 'publisher.approved' : 'publisher.refused', locale: m.locale, vars: { name: m.name, publisher: p.name, reason: note ? ` ${note}` : '' } });
      }
      // a refused or suspended publisher's items leave the store (they can come back after a new approval)
      if (!approve) await db.run("UPDATE items SET status = 'withdrawn', withdrawn_reason = ? WHERE publisher_id = ? AND status = 'live'", ['The publisher was suspended.', p.id]);
      await ctx.audit(approve ? 'publisher.approve' : 'publisher.refuse', 'publisher', p.id, { note, ...(approve ? { tier } : {}) });
      await ctx.redirect('/review/publishers', approve ? `${p.name} approved.` : `${p.name} refused.`);
    });
    r.post('/review/publishers/:id/certified', need('publishers.tier'), async (req, res) => {
      const ctx = req.ctx;
      const p = await db.get("SELECT * FROM publishers WHERE id = ? AND status = 'approved'", [int(req.params.id)]);
      if (!p) return notFound(ctx);
      const on = req.body.certified === 'yes';
      await db.update('publishers', p.id, { certified_at: on ? now() : null });
      await ctx.audit(on ? 'publisher.certify' : 'publisher.uncertify', 'publisher', p.id);
      await ctx.redirect(`/review/publishers/${p.id}`, on ? `${p.name}: certified developer.` : `${p.name}: no longer marked certified.`);
    });
    r.post('/review/publishers/:id/tier', need('publishers.tier'), async (req, res) => {
      const ctx = req.ctx;
      const p = await db.get("SELECT * FROM publishers WHERE id = ? AND status = 'approved'", [int(req.params.id)]);
      if (!p) return notFound(ctx);
      const tier = openTiers(await S.settings.get('store.open_tiers')).includes(req.body.tier) ? req.body.tier : null;
      if (!tier) return ctx.redirect(`/review/publishers/${p.id}`, 'Choose one of the tiers open now.', 'error');
      if ((tier === 'private') !== Boolean(p.org_id)) return ctx.redirect(`/review/publishers/${p.id}`, 'A publisher becomes private, or stops being private, only through a new application: its items would change audience.', 'error');
      await db.update('publishers', p.id, { tier });
      await ctx.audit('publisher.tier', 'publisher', p.id, { from: p.tier, to: tier });
      await ctx.redirect(`/review/publishers/${p.id}`, `${p.name} is now: ${tierLabel(tier)}.`);
    });
  },
};
