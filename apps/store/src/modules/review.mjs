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
import { checkCatalogue, checkTemplate, checkToolkit, compareVersions, sha256 } from '../lib/checks.mjs';
import { writeZip } from '../lib/zip.mjs';
import { KINDS, refreshLive, showChecks, checkResults, blockedLibraries } from './items.mjs';
import { membersOf, reviewers } from './publishers.mjs';
import { LANES, REVIEWS, undeclaredHosts, parseHosts } from '../lib/trust.mjs';
import { stageOf, reviewBlock, approveBlock } from '../lib/stages.mjs';
import { publicOnly, visibleWhere } from '../lib/visibility.mjs';
import { KINDS as VERIFY, OPEN as VERIFY_OPEN, verifyBlock } from '../lib/verify.mjs';

const feedPath = (S) => path.join(S.config.dataDir, 'catalogue', 'templates.json');

/** Live templates with their current version and its agents: what the signed catalogue must hold. */
async function approvedTemplates(S) {
  const rows = await S.db.all(`SELECT i.slug, i.name, i.summary, i.category, v.version, v.min_product, v.manifest, v.file_id, p.name AS publisher_name
    FROM items i JOIN item_versions v ON v.id = i.live_version_id JOIN publishers p ON p.id = i.publisher_id
    WHERE i.kind = 'template' AND i.status = 'live' AND ${publicOnly('i')} ORDER BY i.slug`);
  return rows.map((r) => ({ ...r, agents: JSON.parse(r.manifest || '{}').agents ?? [] }));
}

/**
 * The nightly check: reads the file of every live item's current version again and runs today's checks on it (rules
 * change, and a publisher's key can be replaced). A version that now has an error takes its item out of the store at
 * once; the publisher and the security reviewers are told. Returns { scanned, suspended: [slug] }.
 */
export async function rescan(S) {
  const db = S.db;
  const rows = await db.all(`SELECT v.*, i.kind, i.slug, i.name AS item_name, i.publisher_id, i.declared_hosts, f.path AS file_path
    FROM items i JOIN item_versions v ON v.id = i.live_version_id JOIN files f ON f.id = v.file_id WHERE i.status = 'live' ORDER BY i.id`);
  const suspended = [];
  for (const r of rows) {
    let results;
    let manifest = null;
    const buf = await readFile(path.join(S.config.dataDir, 'files', r.file_path)).catch(() => null);
    if (!buf) results = [{ level: 'error', text: 'The file is missing from the store.' }];
    else if (sha256(buf) !== r.sha256) results = [{ level: 'error', text: 'The stored file changed after it was approved.' }];
    else {
      const p = await db.get('SELECT * FROM publishers WHERE id = ?', [r.publisher_id]);
      ({ results, manifest } = r.kind === 'toolkit' ? checkToolkit(buf, p, { blocked: await blockedLibraries(S) }) : checkTemplate(buf));
      const extra = undeclaredHosts(manifest?.hosts, parseHosts(r.declared_hosts));
      if (extra.length) results.push({ level: 'warning', text: `Not on the listing's "Hosts it calls": ${extra.join(', ')}.` });
    }
    await db.update('item_versions', r.id, { checks: results, scanned_at: now(), ...(manifest ? { manifest } : {}) });
    const errors = results.filter((c) => c.level === 'error');
    if (!errors.length) continue;
    const reason = `Suspended by the nightly check: ${errors[0].text}`;
    await db.run("UPDATE items SET status = 'withdrawn', withdrawn_reason = ?, featured = 0 WHERE id = ?", [reason, r.item_id]);
    await S.audit(null, 'item.suspend', 'item', r.item_id, { version: r.version, errors: errors.map((e) => e.text) });
    const vars = { item: r.item_name, slug: r.slug, note: errors.map((e) => e.text).join('\n') };
    await tellMembers(S, r.publisher_id, 'item.withdrawn', vars);
    for (const rv of await reviewers(db, 'reviews.security')) await S.mail.queue({ to: rv.email, template: 'item.suspended', locale: rv.locale, vars });
    suspended.push(r.slug);
  }
  return { scanned: rows.length, suspended };
}

/** The verification card of the review page: what the outside services found (modules/verify.mjs). */
function verifyCard(ctx, v, rows, services) {
  if (!rows.length) {
    if (!services?.runner && !services?.summary) return '';
    return html`<section class="card"><h2>Verification</h2><p class="muted small">${v.status === 'in_review' ? 'Starts within a minute of sending.' : 'Not run for this version.'}</p></section>`;
  }
  const tone = { passed: 'ok', failed: 'p-critical', error: 'p-high' };
  const word = { queued: 'Waiting', running: 'Running', passed: 'Passed', failed: 'Failed', error: 'Could not run' };
  const one = (r) => {
    const a = r.result ? JSON.parse(r.result) : {};
    const again = v.status === 'in_review' && !VERIFY_OPEN.includes(r.status)
      ? form(ctx, `/review/versions/${v.id}/verify/${r.kind}`, button('Run again', { kind: 'secondary' }), { cls: 'inline' }) : '';
    return html`<li>${badge(word[r.status] ?? r.status, tone[r.status] ?? 'warn')} <strong>${VERIFY[r.kind]?.label ?? r.kind}</strong>
${a.detail ? html`<p class="small">${a.detail}</p>` : ''}
${a.results?.length ? html`<ul class="small">${a.results.map((t) => html`<li>${t.product}: ${t.status}${t.note ? html` (${t.note})` : ''}</li>`)}</ul>` : ''}
${a.summary ? html`<p>${a.summary}</p>${a.does?.length ? html`<p class="small"><strong>Does:</strong> ${a.does.join('; ')}</p>` : ''}${a.touches?.length ? html`<p class="small"><strong>Touches:</strong> ${a.touches.join('; ')}</p>` : ''}<p class="muted small">Written by a model from the file and the listing: check it against what you see.</p>` : ''}
${a.log_url ? html`<p class="small"><a href="${a.log_url}" rel="noopener nofollow">Full log</a></p>` : ''}${again}</li>`;
  };
  return html`<section class="card"><h2>Verification</h2><ul class="stages">${rows.map(one)}</ul></section>`;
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
  }, {
    // review stages (store phase 1): the reviews a version's lane needs, then final approval by someone else
    id: '002',
    tables: [
      tbl('version_reviews', { id: 'id', version_id: 'ref!', kind: 'str:20!', user_id: 'ref!', verdict: 'str:20!', note: 'text', checklist: 'json', at: 'time!' }, { indexes: [['version_id']] }),
      tbl('version_approvals', { id: 'id', version_id: 'ref!', user_id: 'ref!', note: 'text', at: 'time!' }, { unique: [['version_id', 'user_id']] }),
    ],
  }],
  permissions: [
    { key: 'items.review', label: 'Review versions and reports', group: 'Review' },
    { key: 'catalogue.manage', label: 'Publish the signed template catalogue', group: 'Review' },
    { key: 'reviews.technical', label: 'Do the technical review of a version', group: 'Review' },
    { key: 'reviews.content', label: 'Do the content review of a version', group: 'Review' },
    { key: 'reviews.security', label: 'Do the security review of a version', group: 'Review' },
    { key: 'items.approve', label: 'Give the final approval of a reviewed version', group: 'Review' },
  ],
  jobs: [{ name: 'rescan', every: 86400000, run: async (S) => { if ((await S.settings.get('store.rescan')) !== false) await rescan(S); } }],
  settings: [
    { key: 'store.rescan', value: true, label: 'Check every live item again each day, and suspend one that fails', group: 'Store', type: 'bool' },
    { key: 'store.two_person_rule', value: true, label: 'Two-person rule: whoever approves a version did not review it', group: 'Store', type: 'bool' },
  ],
  roles: [
    { code: 'admin', grants: { 'items.review': 'all', 'catalogue.manage': 'all', 'reviews.technical': 'all', 'reviews.content': 'all', 'reviews.security': 'all', 'items.approve': 'all' } },
    { code: 'store_reviewer', grants: { 'items.review': 'all', 'catalogue.manage': 'all', 'reviews.technical': 'all', 'reviews.content': 'all', 'reviews.security': 'all' } },
    // the staff roles of the review workflow (store phase 1); a person may hold several, but the stage rules still apply
    { code: 'store_manager', name: 'Store manager', audience: 'staff', description: 'Approves publishers and sets their tier, gives the final approval of reviewed versions, keeps the lists and the catalogue.', grants: {
      'publishers.review': 'all', 'publishers.tier': 'all', 'items.approve': 'all', 'items.review': 'all', 'catalogue.manage': 'all', 'admin.lists': 'all', 'audit.view': 'all', 'items.download': 'all', 'publishers.apply': 'all' } },
    { code: 'technical_reviewer', name: 'Technical reviewer', audience: 'staff', description: 'Does the technical review of versions: what it does, tried on a test installation.', grants: { 'items.review': 'all', 'reviews.technical': 'all', 'items.download': 'all' } },
    { code: 'content_reviewer', name: 'Content reviewer', audience: 'staff', description: 'Does the content review of versions: the listing, pictures, categories and names.', grants: { 'items.review': 'all', 'reviews.content': 'all', 'items.download': 'all' } },
    { code: 'security_reviewer', name: 'Security reviewer', audience: 'staff', description: 'Does the security review of Deep-lane versions; withdraws an item at once when it is unsafe.', grants: { 'items.review': 'all', 'reviews.security': 'all', 'items.download': 'all' } },
    { code: 'store_auditor', name: 'Store auditor', audience: 'staff', description: 'Reads the audit log; changes nothing.', grants: { 'audit.view': 'all' } },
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
      name: 'review_checklist_content', label: 'Review checklist: content', help: 'The content reviewer ticks every line.',
      items: [
        { code: 'claims', label: 'Name, summary and pictures make no claim the item does not keep' },
        { code: 'categories', label: 'Area and categories fit what it does' },
        { code: 'samples', label: 'Pictures show sample data only' },
        { code: 'names', label: "No other company's name or logo used without its permission" },
      ],
    },
    {
      name: 'review_checklist_security', label: 'Review checklist: security', help: 'The security reviewer ticks every line (Deep lane).',
      items: [
        { code: 'hosts', label: 'The hosts it calls are the declared ones, and each has a reason' },
        { code: 'risky', label: 'Every risky step (delete, send, run code) is needed for what it does' },
        { code: 'source', label: 'The source code was read, and builds into what was uploaded' },
        { code: 'secrets', label: 'Credentials come from the vault; no personal data leaves the company unannounced' },
      ],
    },
    {
      name: 'review_checklist', label: 'Review checklist: technical', help: 'The technical reviewer ticks every line.',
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
    { key: 'version.ready', label: 'Version reviewed, waiting for final approval (to approvers)', subject: 'To approve: {{item}} {{version}}', body: '{{item}} {{version}} passed its reviews ({{lane}} lane) and waits for final approval.\n\n{{site}}/review/versions/{{id}}\n' },
    { key: 'version.approved', label: 'Version approved (to the publisher)', subject: 'Approved: {{item}} {{version}}', body: '{{item}} {{version}} is approved{{current}}.\n\n{{note}}\n\n{{site}}/items/{{slug}}\n' },
    { key: 'version.refused', label: 'Version refused (to the publisher)', subject: 'Not approved: {{item}} {{version}}', body: '{{item}} {{version}} was not approved.\n\nReason: {{note}}\n\nFix it and upload a new version: {{site}}/items/{{slug}}/edit\n' },
    { key: 'item.withdrawn', label: 'Item withdrawn by a reviewer (to the publisher)', subject: 'Withdrawn: {{item}}', body: 'A reviewer took {{item}} out of the store.\n\nReason: {{note}}\n\n{{site}}/items/{{slug}}/edit\n' },
    { key: 'item.suspended', label: 'Item suspended by the nightly check (to security reviewers)', subject: 'Suspended: {{item}}', body: 'The nightly check took {{item}} out of the store:\n\n{{note}}\n\nLook at it, then put it back or leave it out: {{site}}/review/items\n' },
    { key: 'report.new', label: 'Item reported (to reviewers)', subject: 'Reported: {{item}}', body: 'Someone reported {{item}}: {{reason}}.\n\n{{details}}\n\n{{site}}/review/reports\n' },
  ],
  menu: (ctx) => (has(ctx.user, 'items.review') || has(ctx.user, 'items.approve') || has(ctx.user, 'publishers.review') ? [{ href: '/review', label: 'Review', group: 'Admin', order: 30, icon: 'check2' }] : []),
  setupLinks: () => [
    { group: 'Store', href: '/review/catalogue', label: 'Signed template catalogue', perm: 'catalogue.manage' },
    { group: 'Store', href: '/admin/lists', label: 'Review checklist and report reasons (Lists)', perm: 'admin.lists' },
  ],
  routes(r, S) {
    const db = S.db;

    // ---- review stages (lib/stages.mjs holds the rules) ----
    const stageFor = async (v) => {
      const reviews = await db.all("SELECT r.*, u.name AS user_name FROM version_reviews r JOIN users u ON u.id = r.user_id WHERE r.version_id = ? AND r.verdict = 'pass' ORDER BY r.id", [v.id]);
      const approvals = await db.all('SELECT a.*, u.name AS user_name FROM version_approvals a JOIN users u ON u.id = a.user_id WHERE a.version_id = ? ORDER BY a.id', [v.id]);
      return { reviews, stage: stageOf(v, reviews, approvals) };
    };
    const whoFor = async (ctx, item) => ({
      id: ctx.user.id, may: (perm) => has(ctx.user, perm),
      member: Boolean(await db.get('SELECT id FROM publisher_members WHERE publisher_id = ? AND user_id = ?', [item.publisher_id, ctx.user.id])),
    });
    const twoPerson = async () => (await S.settings.get('store.two_person_rule')) !== false;
    // verifications are kept by the verify module; an installation without it has none
    const verificationsOf = (vId) => db.all('SELECT * FROM version_verifications WHERE version_id = ? ORDER BY id', [vId]).catch(() => []);
    const verifyHold = async (rows) => verifyBlock(rows, { required: (await S.settings.get('store.verify_required')) !== false });
    const mayActOnVersions = (u) => has(u, 'items.review') || has(u, 'items.approve');

    // ---- reports (any signed-in person) ----
    // a private item may be reported by the people of its organisation only
    const liveItem = (slug, user) => { const vis = visibleWhere(user); return db.get(`SELECT i.* FROM items i WHERE i.slug = ? AND i.status = 'live' AND ${vis.sql}`, [str(slug, 60), ...vis.args]); };
    r.get('/items/:slug/report', need(), async (req, res) => {
      const ctx = req.ctx;
      const item = await liveItem(req.params.slug, ctx.user);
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
      const item = await liveItem(req.params.slug, ctx.user);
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
      const canItems = mayActOnVersions(ctx.user);
      const canPubs = has(ctx.user, 'publishers.review');
      if (!canItems && !canPubs) return render(ctx, { status: 403, title: 'Not allowed', body: html`<h1>Not allowed</h1>` });
      const query = new URLSearchParams(Object.entries(req.query ?? {}).map(([k, v]) => [k, String([].concat(v)[0] ?? '')]));
      const versions = canItems ? await db.all(`SELECT v.*, i.name AS item_name, i.slug, i.kind, p.name AS publisher_name FROM item_versions v
        JOIN items i ON i.id = v.item_id JOIN publishers p ON p.id = i.publisher_id WHERE v.status = 'in_review' ORDER BY v.submitted_at`) : [];
      const pubs = canPubs ? await db.all("SELECT * FROM publishers WHERE status = 'pending' ORDER BY created_at") : [];
      const reports = canItems ? Number((await db.get("SELECT COUNT(*) AS n FROM item_reports WHERE status = 'open'"))?.n ?? 0) : 0;
      const rows = [
        ...await Promise.all(versions.map(async (v) => {
          const { stage } = await stageFor(v);
          const step = stage.readyToApprove ? `Final approval${stage.approvalsNeeded > 1 ? ` (${stage.approvals.length} of ${stage.approvalsNeeded})` : ''}` : `${stage.needed.length - stage.missing.length} of ${stage.needed.length} reviews`;
          return { id: v.id, what: 'version', label: `${v.item_name} ${v.version}`, href: `/review/versions/${v.id}`, kind: v.kind, publisher: v.publisher_name, checks: v.checks, at: v.submitted_at, lane: LANES[stage.lane].label, step };
        })),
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
          ...(has(ctx.user, 'items.review') ? [{ label: 'Reports', count: reports, href: '/review/reports' }, { label: 'All items', href: '/review/items' }] : []),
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
          { key: 'what', label: 'Waiting', width: 16, html: (x) => (x.what === 'version' ? `${esc(x.step)}<br><span class="muted small">${esc(x.lane)} lane</span>` : esc(WHAT[x.what])) },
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
    r.get('/review/versions/:id', need(), async (req, res) => {
      const ctx = req.ctx;
      if (!mayActOnVersions(ctx.user)) return render(ctx, { status: 403, title: 'Not allowed', body: html`<h1>Not allowed</h1>` });
      const v = await db.get('SELECT * FROM item_versions WHERE id = ?', [int(req.params.id)]);
      if (!v) return notFound(ctx);
      const item = await db.get('SELECT * FROM items WHERE id = ?', [v.item_id]);
      const p = await db.get('SELECT * FROM publishers WHERE id = ?', [item.publisher_id]);
      const manifest = v.manifest ? JSON.parse(v.manifest) : null;
      const { reviews, stage } = await stageFor(v);
      const who = await whoFor(ctx, item);
      const tp = await twoPerson();
      const lists = Object.fromEntries(await Promise.all(Object.entries(REVIEWS).map(async ([k, x]) => [k, await S.lists.items(x.list)])));
      const risk = v.risk ? JSON.parse(v.risk) : [];
      const reviewForm = (kind) => {
        const block = reviewBlock(who, stage, kind, { twoPerson: tp });
        if (stage.done[kind]) return html`<li>${badge('Passed', 'ok')} <strong>${REVIEWS[kind].label}</strong> <span class="muted small">by ${stage.done[kind].user_name}, ${when(ctx, stage.done[kind].at)}</span></li>`;
        if (block) return html`<li>${badge('Waiting', 'warn')} <strong>${REVIEWS[kind].label}</strong> <span class="muted small">${who.may(REVIEWS[kind].perm) ? block : ''}</span></li>`;
        return html`<li>${badge('Waiting', 'warn')} <strong>${REVIEWS[kind].label}</strong>
${form(ctx, `/review/versions/${v.id}/review`, html`<input type="hidden" name="kind" value="${kind}">${lists[kind].map((c) => html`<p>${checkbox(`check_${c.code}`, false, c.label)}</p>`)}
${field('Note (needed for Changes needed: the publisher reads it)', textarea('note', '', { rows: 3, max: 4000 }))}
<p>${errors ? html`<span class="muted small">The checks found errors, so it can only go back.</span>` : button('Passed', { name: 'verdict', value: 'pass' })} ${button('Changes needed', { kind: 'danger', name: 'verdict', value: 'changes' })}</p>`)}</li>`;
      };
      const vrows = await verificationsOf(v.id);
      const approveWhy = approveBlock(who, stage, reviews, { twoPerson: tp }) ?? await verifyHold(vrows);
      const earlier = (await db.all("SELECT version, decided_at FROM item_versions WHERE item_id = ? AND status = 'approved'", [item.id])).sort((a, b) => compareVersions(b.version, a.version));
      const errors = checkResults(v.checks).filter((c) => c.level === 'error').length;
      const lane = LANES[stage.lane];
      render(ctx, {
        title: `Review ${item.name} ${v.version}`, wide: true,
        body: html`<p class="muted"><a href="/review">Review</a></p><h1>${item.name} ${v.version}</h1>
<p class="muted">${KINDS[item.kind]} by <a href="/publishers/${p.slug}">${p.name}</a> · ${badge(v.status.replace('_', ' '), v.status === 'approved' ? 'ok' : 'warn')} · <a href="/items/${item.slug}">Item page</a></p>
<div class="item-layout"><div>
<section class="card"><h2>${lane.label} lane${v.risk_score != null ? html` <span class="muted small">risk ${v.risk_score} of 100</span>` : ''}</h2><p class="muted small">${lane.text} Needs: ${stage.needed.map((k) => REVIEWS[k].label.toLowerCase()).join(', ')}; ${lane.approvals === 1 ? 'one final approval' : `${lane.approvals} final approvals by different people`}.</p>
${risk.length ? html`<ul class="small">${risk.map((x) => html`<li>${x}</li>`)}</ul>` : ''}</section>
<section class="card"><h2>Automatic checks</h2>${showChecks(v.checks)}</section>
${verifyCard(ctx, v, vrows, S.config.verify)}
<section class="card"><h2>What it declares</h2><dl class="kv"><dt>Hosts it calls</dt><dd class="mono small">${item.declared_hosts ?? 'none'}</dd><dt>Found in the file</dt><dd class="mono small">${(manifest?.hosts ?? []).join(', ') || 'none'}</dd>
${v.rights_confirmed_at ? html`<dt>Rights</dt><dd>The publisher confirmed they hold the rights to the content found in another item (${when(ctx, v.rights_confirmed_at)}).</dd>` : ''}<dt>Data</dt><dd>${item.declared_data ?? '—'}</dd><dt>Source code</dt><dd>${item.source_url ? html`<a href="${item.source_url}" rel="noopener nofollow">${item.source_url}</a>` : 'not given'}</dd></dl></section>
<section class="card"><h2>What it holds</h2>
${item.kind === 'toolkit' && manifest ? html`<dl class="kv"><dt>Class</dt><dd class="mono">${manifest.class}</dd><dt>Publisher in the jar</dt><dd class="mono">${manifest.publisher}</dd><dt>Toolkit id (listing)</dt><dd class="mono">${item.toolkit_id}</dd><dt>Classes</dt><dd>${manifest.classes}</dd><dt>Libraries</dt><dd>${(manifest.libraries ?? []).map((l) => `${l.group ? `${l.group}:` : ''}${l.artifact} ${l.version ?? ''}`.trim()).join(', ') || 'none found'}</dd>${manifest.licences?.length ? html`<dt>Licences to check</dt><dd>${manifest.licences.join(', ')}</dd>` : ''}</dl>` : ''}
${item.kind === 'template' && manifest ? html`${table(manifest.agents, [{ label: 'Agent', cell: (a) => a.name }, { label: 'Path', cell: (a) => html`<span class="mono small">${a.path}</span>` }, { label: 'SHA-256', cell: (a) => html`<span class="mono small">${String(a.sha256).slice(0, 12)}…</span>` }])}
${manifest.toolkits.length ? html`<p>Toolkits used: <span class="mono">${manifest.toolkits.join(', ')}</span></p>` : ''}` : ''}
<p><a href="/items/${item.slug}/versions/${v.version}/download">Download the file</a> (${showSize(Number(v.size))}, SHA-256 <span class="mono small">${v.sha256}</span>) and open it on a test installation.</p></section>
<section class="card"><h2>Listing</h2><p><strong>${item.summary}</strong></p>${item.description ? textBlock(item.description) : ''}
<p class="muted small">Works with: ${v.min_product ? `${v.min_product} or later` : 'any version'} · What changed: ${v.notes ?? '—'} · Approved before: ${earlier.map((e) => e.version).join(', ') || 'none'}${v.channel === 'preview' ? ' · Channel: Preview' : ''}</p>
${earlier.length ? html`<p><a href="/items/${item.slug}/compare?from=${earlier[0].version}&amp;to=${v.version}">What changed since ${earlier[0].version}</a></p>` : ''}</section>
</div><aside class="side">
${v.status === 'in_review' ? html`<section class="card"><h2>Reviews</h2><ul class="stages">${stage.needed.map(reviewForm)}</ul></section>
<section class="card"><h2>Final approval</h2><p class="muted small">${stage.approvals.length} of ${stage.approvalsNeeded}${stage.approvals.length ? html`: ${stage.approvals.map((a) => a.user_name).join(', ')}` : ''}</p>
${approveWhy ? html`<p class="muted small">${approveWhy}</p>` : form(ctx, `/review/versions/${v.id}/approve`, html`${field('Note to the publisher', input('note', '', { max: 2000 }))}<p>${button(stage.approvals.length + 1 >= stage.approvalsNeeded ? 'Approve and publish' : 'Approve (first of two)')}</p>`)}</section>
${who.may('items.review') && !who.member ? html`<section class="card"><h2>Send back</h2>${form(ctx, `/review/versions/${v.id}`, html`${field('Reason (the publisher reads it)', textarea('note', '', { rows: 3, max: 4000 }))}<p>${button('Refuse this version', { kind: 'danger', name: 'decision', value: 'refuse' })}</p>`)}</section>` : ''}`
    : html`<section class="card"><p>Decided ${when(ctx, v.decided_at)}${v.decision_note ? html`: ${v.decision_note}` : ''}</p></section>`}
</aside></div>`,
      });
    });
    // refuse at any stage (a reviewer outside the publisher)
    r.post('/review/versions/:id', need('items.review'), async (req, res) => {
      const ctx = req.ctx;
      const v = await db.get("SELECT * FROM item_versions WHERE id = ? AND status = 'in_review'", [int(req.params.id)]);
      if (!v) return notFound(ctx);
      const item = await db.get('SELECT * FROM items WHERE id = ?', [v.item_id]);
      const back = `/review/versions/${v.id}`;
      if ((await whoFor(ctx, item)).member) return ctx.redirect(back, 'You belong to the publisher of this item.', 'error');
      if (req.body.decision !== 'refuse') return ctx.redirect(back, 'Do the reviews, then the final approval.', 'error');
      const note = str(req.body.note, 4000);
      if (!note) return ctx.redirect(back, 'Say why, so the publisher can fix it.', 'error');
      await refuse(ctx, v, item, note);
      return ctx.redirect('/review', `${item.name} ${v.version} refused; the publisher was told.`);
    });
    async function refuse(ctx, v, item, note) {
      await db.update('item_versions', v.id, { status: 'refused', decided_by: ctx.user.id, decided_at: now(), decision_note: note });
      await tellMembers(S, item.publisher_id, 'version.refused', { item: item.name, version: v.version, slug: item.slug, note });
      await ctx.audit('version.refuse', 'item', item.id, { version: v.version, note });
    }

    // one review: passed (every line of its checklist ticked) or changes needed (the version goes back to the publisher)
    r.post('/review/versions/:id/review', need(), async (req, res) => {
      const ctx = req.ctx;
      const v = await db.get("SELECT * FROM item_versions WHERE id = ? AND status = 'in_review'", [int(req.params.id)]);
      if (!v) return notFound(ctx);
      const item = await db.get('SELECT * FROM items WHERE id = ?', [v.item_id]);
      const back = `/review/versions/${v.id}`;
      const kind = String(req.body.kind ?? '');
      const { stage } = await stageFor(v);
      const block = reviewBlock(await whoFor(ctx, item), stage, kind, { twoPerson: await twoPerson() });
      if (block) return REVIEWS[kind] && !has(ctx.user, REVIEWS[kind].perm) ? res.status(403).end() : ctx.redirect(back, block, 'error');
      const note = str(req.body.note, 4000);
      if (req.body.verdict === 'changes') {
        if (!note) return ctx.redirect(back, 'Say what to change, so the publisher can fix it.', 'error');
        await db.insert('version_reviews', { version_id: v.id, kind, user_id: ctx.user.id, verdict: 'changes', note, at: now() });
        await refuse(ctx, v, item, `${REVIEWS[kind].label}: ${note}`);
        return ctx.redirect('/review', `${item.name} ${v.version} went back to the publisher.`);
      }
      if (req.body.verdict !== 'pass') return ctx.redirect(back, 'Choose Passed or Changes needed.', 'error');
      if (checkResults(v.checks).some((c) => c.level === 'error')) return ctx.redirect(back, 'The checks found errors; this version can only go back.', 'error');
      const list = await S.lists.items(REVIEWS[kind].list);
      const missing = list.filter((c) => req.body[`check_${c.code}`] !== 'on');
      if (missing.length) return ctx.redirect(back, `Tick every line of the checklist first (${missing.length} left).`, 'error');
      await db.insert('version_reviews', { version_id: v.id, kind, user_id: ctx.user.id, verdict: 'pass', note: note || null, checklist: list.map((c) => c.code), at: now() });
      await ctx.audit('version.review', 'item', item.id, { version: v.version, kind });
      const after = (await stageFor(v)).stage;
      if (after.readyToApprove) {
        for (const a of await reviewers(db, 'items.approve')) await S.mail.queue({ to: a.email, template: 'version.ready', locale: a.locale, vars: { item: item.name, version: v.version, lane: LANES[after.lane].label, id: v.id } });
      }
      return ctx.redirect(back, after.readyToApprove ? `${REVIEWS[kind].label} passed. All reviews are done: it waits for final approval.` : `${REVIEWS[kind].label} passed.`);
    });

    // final approval: when the version has as many approvals as its lane needs, it is approved and may go live
    r.post('/review/versions/:id/approve', need(), async (req, res) => {
      const ctx = req.ctx;
      if (!has(ctx.user, 'items.approve')) return res.status(403).end();
      const v = await db.get("SELECT * FROM item_versions WHERE id = ? AND status = 'in_review'", [int(req.params.id)]);
      if (!v) return notFound(ctx);
      const item = await db.get('SELECT * FROM items WHERE id = ?', [v.item_id]);
      const back = `/review/versions/${v.id}`;
      if (checkResults(v.checks).some((c) => c.level === 'error')) return ctx.redirect(back, 'The checks found errors; this version can only be refused.', 'error');
      const { reviews, stage } = await stageFor(v);
      const block = approveBlock(await whoFor(ctx, item), stage, reviews, { twoPerson: await twoPerson() });
      if (block) return ctx.redirect(back, block, 'error');
      const hold = await verifyHold(await verificationsOf(v.id));
      if (hold) return ctx.redirect(back, hold, 'error');
      const note = str(req.body.note, 2000);
      await db.insert('version_approvals', { version_id: v.id, user_id: ctx.user.id, note: note || null, at: now() });
      await ctx.audit('version.approval', 'item', item.id, { version: v.version, of: stage.approvalsNeeded });
      if (stage.approvals.length + 1 < stage.approvalsNeeded) return ctx.redirect(back, 'Approved. A second person approves it too (Deep lane).');
      await db.update('item_versions', v.id, { status: 'approved', decided_by: ctx.user.id, decided_at: now(), decision_note: note || null });
      await refreshLive(db, item.id);
      const after = await db.get('SELECT live_version_id FROM items WHERE id = ?', [item.id]);
      await tellMembers(S, item.publisher_id, 'version.approved', { item: item.name, version: v.version, slug: item.slug, note, current: after.live_version_id === v.id ? ' and is now the current version in the store' : '' });
      await ctx.audit('version.approve', 'item', item.id, { version: v.version, lane: stage.lane });
      const signAgain = item.kind === 'template' && after.live_version_id === v.id ? ' The template catalogue needs signing again to include it.' : '';
      return ctx.redirect('/review', `${item.name} ${v.version} approved.${signAgain}`);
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
        WHERE i.kind = 'toolkit' AND i.status = 'live' AND ${publicOnly('i')} ORDER BY i.toolkit_id`);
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
