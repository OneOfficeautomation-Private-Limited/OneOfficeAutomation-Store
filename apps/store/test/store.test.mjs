import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { generateKeyPairSync, sign, createHash } from 'node:crypto';
import { createDb, now } from '@ooa-portals/portal-core/db.mjs';
import { createApp } from '@ooa-portals/portal-core/app.mjs';
import { hashPassword } from '@ooa-portals/portal-core/auth.mjs';
import { grantRoles } from '@ooa-portals/portal-core/modules/accounts.mjs';
import { modules } from '../src/modules/index.mjs';
import { rescan } from '../src/modules/review.mjs';
import { runVerify } from '../src/modules/verify.mjs';
import { kindsFor, productsFor, verifyBlock, readAnswer, servicesFromEnv } from '../src/lib/verify.mjs';
import { fingerprints, matches } from '../src/lib/similar.mjs';
import { reputation } from '../src/lib/reputation.mjs';
import { diffVersions } from '../src/lib/compare.mjs';
import { readZip, writeZip, crc32 } from '../src/lib/zip.mjs';
import { checkTemplate, checkToolkit, checkCatalogue, bundleChecksum, compareVersions, parseBlocked } from '../src/lib/checks.mjs';
import { parseHosts, undeclaredHosts, assessRisk, riskyActions } from '../src/lib/trust.mjs';

const quiet = { info() {}, warn() {}, error(m) { if (!/job /.test(m)) console.error(m); } };
const PW = 'correct-horse-battery-9';
const sha = (s) => createHash('sha256').update(s).digest('hex');
const keyPair = () => {
  const { publicKey, privateKey } = generateKeyPairSync('ed25519');
  return { pub: publicKey.export({ type: 'spki', format: 'der' }).toString('base64'), privateKey };
};
const vendor = keyPair();
const acme = keyPair();
let dir; let S; let db; let server; let base;
const P = {};

/** An agent bundle as the product's Export writes it. */
function bundle(flows) {
  const agents = flows.map((f, n) => {
    const content = JSON.stringify(f);
    return { path: `/Bots/Sample/agent${n + 1}`, bot_id: f.id, name: f.name, version: 1, production: true, included_as: 'chosen', sha256: sha(content), content };
  });
  return { format: 'ooa.bundle', format_version: 1, exported_at: '2026-12-01T00:00:00Z', exported_by: 'test', source: 'test', agents, checksum: bundleChecksum(agents) };
}
const flow = (name, args = { text: 'hello' }) => ({ id: `id-${name}`, name, variables: [], steps: [{ id: 's1', action: 'core/log', args }, { id: 's2', action: 'acme.excel/open', args: {} }] });
/** A toolkit jar signed as `ooa toolkit sign` does (signature over the digest text). */
function jar(publisher, privateKey, { cls = 'com.acme.Excel', tamper = false, extra = [] } = {}) {
  const digest = sha(`${publisher}:${cls}`);
  const signature = sign(null, Buffer.from(tamper ? digest.replace(/^./, (c) => (c === 'a' ? 'b' : 'a')) : digest, 'utf8'), privateKey).toString('base64');
  return writeZip([
    { name: 'META-INF/MANIFEST.MF', data: 'Manifest-Version: 1.0\n' },
    { name: `${cls.replace(/\./g, '/')}.class`, data: Buffer.from([0xca, 0xfe, 0xba, 0xbe, 0, 0, 0, 52]) },
    { name: 'META-INF/ooa-toolkit.json', data: JSON.stringify({ class: cls, publisher, digest, signature }) },
    ...extra,
  ]);
}
/** What `ooa release templates` makes from the folder: a feed signed with the given key. */
function signFolder(zipBuf, privateKey, { change } = {}) {
  const entries = readZip(zipBuf);
  const files = new Map(entries.map((e) => [e.name, e.read().toString('utf8')]));
  const templates = [];
  for (const [name, text] of files) {
    if (!name.endsWith('/template.json')) continue;
    const id = name.split('/')[0];
    const d = JSON.parse(text);
    const agents = Object.entries(d.agents).map(([p, file]) => {
      let content = files.get(`${id}/${file}`);
      if (change) content = content.replace('hello', 'changed');
      return { path: p, bot_id: 'x', name: 'x', version: 1, production: true, included_as: 'chosen', sha256: sha(content), content };
    });
    templates.push({ id, name: d.name, description: d.description, category: d.category, version: d.version, bundle: { format: 'ooa.bundle', format_version: 1, agents, checksum: bundleChecksum(agents) } });
  }
  const payload = Buffer.from(JSON.stringify({ catalog: 'ONEOFFICEAUTOMATION', created: '2026-12-03T10:00:00Z', templates }), 'utf8');
  return JSON.stringify({ format: 'ooa-templates-1', payload: payload.toString('base64'), signature: sign(null, payload, privateKey).toString('base64') });
}

async function person(email, audience, roles) {
  const id = await db.insert('users', { email, name: email.split('@')[0], password_hash: await hashPassword(PW), status: 'active', audience, email_verified: 1, created_at: now() });
  await grantRoles(db, id, roles);
  return id;
}

before(async () => {
  dir = await mkdtemp(path.join(tmpdir(), 'ooa-store-'));
  db = await createDb(process.env.TEST_DB === 'mysql'
    ? { dialect: 'mysql', host: process.env.DB_HOST ?? '127.0.0.1', port: Number(process.env.DB_PORT ?? 3306), user: process.env.DB_USER, password: process.env.DB_PASSWORD, database: process.env.DB_NAME }
    : { dialect: 'sqlite' });
  const config = { site: { id: 'store', name: 'ONEOFFICEAUTOMATION store', cookie: 'ooa_store', css: 'store.css', audiences: [['staff', 'Staff'], ['member', 'Members']] }, publicDir: path.resolve('public'), baseUrl: 'http://127.0.0.1:1', dataDir: dir, vendorPublicKey: vendor.pub };
  const made = await createApp({ db, config, modules, log: quiet });
  S = made.S;
  P.admin = await person('admin@x.test', 'staff', ['admin']);
  P.reviewer = await person('rev@x.test', 'staff', ['store_reviewer']);
  P.manager = await person('manager@x.test', 'staff', ['store_manager']);
  P.tech = await person('tech@x.test', 'staff', ['technical_reviewer']);
  P.auditor = await person('auditor@x.test', 'staff', ['store_auditor']);
  P.boss = await person('boss@x.test', 'staff', ['admin']);
  P.m = await person('m@acme.test', 'member', ['member']);
  P.other = await person('o@other.test', 'member', ['member']);
  P.plain = await person('p@plain.test', 'member', ['member']);
  await new Promise((ok) => { server = made.app.listen(0, '127.0.0.1', ok); });
  base = `http://127.0.0.1:${server.address().port}`;
  S.config.baseUrl = base;
});
after(async () => { server?.close(); await db.close(); await rm(dir, { recursive: true, force: true }); });

function cookieJar() {
  let cookie = '';
  return {
    async go(p, opts = {}) {
      const r = await fetch(base + p, { redirect: 'manual', ...opts, headers: { ...(opts.headers ?? {}), ...(cookie ? { cookie } : {}) } });
      for (const c of r.headers.getSetCookie?.() ?? []) if (c.startsWith('ooa_store=')) cookie = c.split(';')[0];
      return r;
    },
    async csrf(p) { const h = await (await this.go(p)).text(); return h.match(/name="_csrf" value="([^"]+)"/)?.[1]; },
    async post(p, fields, from = p) {
      const _csrf = await this.csrf(from);
      return this.go(p, { method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded' }, body: new URLSearchParams({ _csrf, ...fields }) });
    },
    async upload(p, from, fields, file, name) {
      const fd = new FormData();
      fd.append('_csrf', await this.csrf(from));
      for (const [k, v] of Object.entries(fields)) fd.append(k, v);
      fd.append('file', new Blob([file]), name);
      return this.go(p, { method: 'POST', body: fd });
    },
    async flash(p) { return (await (await this.go(p)).text()).match(/class="flash[^"]*"[^>]*>([^<]*)/)?.[1] ?? ''; },
  };
}
// one session per person for the whole file: the store allows 8 sign-ins per address in 15 minutes
const sessions = new Map();
async function signedIn(email) {
  if (sessions.has(email)) return sessions.get(email);
  const j = cookieJar();
  sessions.set(email, j);
  const r = await j.post('/signin', { email, password: PW });
  assert.equal(r.status, 303, `sign-in of ${email}`);
  return j;
}

/** Every line of a review's checklist ticked. */
const ticksFor = async (list) => Object.fromEntries((await S.lists.items(list)).map((c) => [`check_${c.code}`, 'on']));
const LISTS = { technical: 'review_checklist', content: 'review_checklist_content', security: 'review_checklist_security' };
/** The reviews a version's lane needs, by the store reviewer, then the final approval by the administrator. */
async function reviewAndApprove(vId) {
  const rv = await signedIn('rev@x.test');
  const v = await db.get('SELECT lane FROM item_versions WHERE id = ?', [vId]);
  const kinds = { fast: ['technical'], deep: ['technical', 'content', 'security'] }[v.lane] ?? ['technical', 'content'];
  for (const kind of kinds) await rv.post(`/review/versions/${vId}/review`, { kind, verdict: 'pass', ...(await ticksFor(LISTS[kind])) }, `/review/versions/${vId}`);
  const ad = await signedIn('admin@x.test');
  await ad.post(`/review/versions/${vId}/approve`, {}, `/review/versions/${vId}`);
  if (v.lane === 'deep') await (await signedIn('manager@x.test')).post(`/review/versions/${vId}/approve`, {}, `/review/versions/${vId}`);
}

// ---------- the parts without HTTP ----------
test('zip: what is written reads back; damaged content is caught', () => {
  assert.equal(crc32(Buffer.from('123456789')), 0xcbf43926);
  const z = writeZip([{ name: 'a/b.txt', data: 'hello' }, { name: 'c.bin', data: Buffer.alloc(1000, 7) }]);
  const e = readZip(z);
  assert.deepEqual(e.map((x) => x.name), ['a/b.txt', 'c.bin']);
  assert.equal(e[0].read().toString(), 'hello');
  assert.equal(e[1].read().length, 1000);
  assert.deepEqual(writeZip([{ name: 'x', data: 'y' }]), writeZip([{ name: 'x', data: 'y' }]), 'the same input gives the same zip');
  assert.throws(() => readZip(Buffer.from('not a zip at all, just some text here')), /not a zip/);
});

test('versions compare by number', () => {
  assert.equal(compareVersions('1.10.0', '1.9.3') > 0, true);
  assert.equal(compareVersions('1.0', '1.0.0'), 0);
  assert.equal(compareVersions('0.2.0', '0.10') < 0, true);
});

test('template checks: a clean export passes; typed passwords, changed content and other files fail', () => {
  const ok = checkTemplate(Buffer.from(JSON.stringify(bundle([flow('one')]))));
  assert.deepEqual(ok.results.filter((r) => r.level === 'error'), []);
  assert.deepEqual(ok.manifest.toolkits, ['acme.excel']);
  const secret = checkTemplate(Buffer.from(JSON.stringify(bundle([flow('two', { password: 'hunter2', token: '$tok', api_key: { $credential: 'x' } })]))));
  assert.equal(secret.results.filter((r) => r.level === 'error').length, 1, 'only the typed password; a $variable and a vault credential are fine');
  const b = bundle([flow('three')]);
  b.agents[0].content = b.agents[0].content.replace('hello', 'bye');
  assert.ok(checkTemplate(Buffer.from(JSON.stringify(b))).results.some((r) => /does not match its SHA-256/.test(r.text)));
  assert.ok(checkTemplate(Buffer.from('<html>')).results.some((r) => /not JSON/.test(r.text)));
});

test('hosts and actions found in a template; example hosts do not count; declared hosts cover sub-domains', () => {
  const t = checkTemplate(Buffer.from(JSON.stringify(bundle([flow('web', { url: 'https://API.acme.com:8443/v1', doc: 'see https://example.com/x and http://localhost/' })]))));
  assert.deepEqual(t.manifest.hosts, ['api.acme.com']);
  assert.deepEqual(t.manifest.actions, ['acme.excel/open', 'core/log']);
  assert.deepEqual(undeclaredHosts(['api.acme.com', 'files.box.test2.com'], parseHosts('*.acme.com, https://files.box.test2.com/path')), []);
  assert.deepEqual(undeclaredHosts(['acme.com', 'evil.com'], ['*.acme.com']), ['evil.com'], '*.acme.com covers acme.com, not other names');
});

test('risk score and lane: tier, kind, warnings, risky steps and source decide; Fast only for a clean update', () => {
  assert.deepEqual(riskyActions(['ooa.file/delete', 'ooa.excel/open', 'ooa.email/send', 'ooa.file_transfer/send_command'], ['*/delete*', '*/send*']), ['ooa.email/send', 'ooa.file/delete', 'ooa.file_transfer/send_command']);
  const base1 = { tier: 'first-party', kind: 'template', warnings: 0, undeclared: [], risky: [], source: true, hasApproved: true, newHosts: false };
  assert.equal(assessRisk(base1).lane, 'fast');
  assert.equal(assessRisk({ ...base1, hasApproved: false }).lane, 'standard', 'a first version is never Fast');
  assert.equal(assessRisk({ ...base1, newHosts: true }).lane, 'standard', 'new hosts are never Fast');
  assert.equal(assessRisk({ ...base1, source: false }).lane, 'standard', 'no source, no Fast lane');
  const partner = { ...base1, tier: 'certified-partner', hasApproved: false, source: false };
  assert.deepEqual([assessRisk(partner).score, assessRisk(partner).lane], [30, 'standard']);
  const risky = assessRisk({ ...partner, risky: ['a/delete', 'b/send', 'c/run_command'] });
  assert.deepEqual([risky.score, risky.lane], [60, 'deep']);
  assert.ok(risky.reasons.some((r) => /Risky steps: a\/delete/.test(r)));
  assert.equal(assessRisk({ ...partner, kind: 'toolkit', warnings: 1 }).lane, 'deep', 'a partner toolkit with a warning and no source');
});

test('toolkit checks: the publisher\'s signature must check out', () => {
  const pub = { slug: 'acme', public_key: acme.pub };
  assert.deepEqual(checkToolkit(jar('acme', acme.privateKey), pub).results.filter((r) => r.level === 'error'), []);
  assert.ok(checkToolkit(jar('acme', acme.privateKey, { tamper: true }), pub).results.some((r) => /does not check out/.test(r.text)));
  assert.ok(checkToolkit(jar('other', acme.privateKey), pub).results.some((r) => /signed as publisher "other"/.test(r.text)));
  assert.ok(checkToolkit(jar('acme', vendor.privateKey), pub).results.some((r) => /does not check out/.test(r.text)), 'another key');
  assert.ok(checkToolkit(jar('acme', acme.privateKey), { slug: 'acme', public_key: null }).results.some((r) => /no public key/.test(r.text)));
  assert.ok(checkToolkit(jar('oneofficeautomation', acme.privateKey), { slug: 'oneofficeautomation', public_key: acme.pub }).results.some((r) => /reserved/.test(r.text)), 'the product name is reserved');
  assert.ok(checkToolkit(Buffer.from('nope'), pub).results.some((r) => r.level === 'error'));
});

// ---------- the whole way, over HTTP ----------
test('publisher: apply, approval by a reviewer, then publishing is allowed', async () => {
  const m = await signedIn('m@acme.test');
  assert.equal((await m.go('/publish/new/acme/template')).status, 403, 'not yet a publisher');
  const r = await m.post('/publish/apply', { name: 'Acme Automation', slug: 'acme', website: 'https://acme.test', about: 'Excel agents' }, '/publish');
  assert.equal(r.status, 303);
  const p = await db.get("SELECT * FROM publishers WHERE slug = 'acme'");
  assert.equal(p.status, 'pending');
  const rv = await signedIn('rev@x.test');
  assert.match(await (await rv.go('/review')).text(), /Acme Automation/);
  // a tier that is not open now is refused; the tier goes with the approval
  await rv.post(`/review/publishers/${p.id}`, { decision: 'approve', note: '', tier: 'community' }, `/review/publishers/${p.id}`);
  assert.equal((await db.get('SELECT status FROM publishers WHERE id = ?', [p.id])).status, 'pending', 'community developers are not open at launch');
  await rv.post(`/review/publishers/${p.id}`, { decision: 'approve', note: '', tier: 'certified-partner' }, `/review/publishers/${p.id}`);
  assert.deepEqual({ ...(await db.get('SELECT status, tier FROM publishers WHERE id = ?', [p.id])) }, { status: 'approved', tier: 'certified-partner' });
  P.pub = p.id;
  // the owner adds the signing key
  const k = await m.post('/publishers/acme/manage', { name: 'Acme Automation', website: 'https://acme.test', about: 'Excel agents', public_key: acme.pub }, '/publishers/acme/manage');
  assert.equal(k.status, 303);
  assert.equal((await db.get('SELECT public_key FROM publishers WHERE id = ?', [p.id])).public_key, acme.pub);
  assert.equal((await (await fetch(`${base}/publishers/acme/key.pub`)).text()).trim(), acme.pub);
});

test('publisher tier: only a person with publishers.tier changes it, only to an open tier; the change is logged', async () => {
  const rv = await signedIn('rev@x.test');
  assert.equal((await rv.post(`/review/publishers/${P.pub}/tier`, { tier: 'first-party' }, `/review/publishers/${P.pub}`)).status, 403, 'a store reviewer may approve but not re-tier');
  const ad = await signedIn('admin@x.test');
  await ad.post(`/review/publishers/${P.pub}/tier`, { tier: 'customer' }, `/review/publishers/${P.pub}`);
  assert.equal((await db.get('SELECT tier FROM publishers WHERE id = ?', [P.pub])).tier, 'certified-partner', 'customers are not open at launch');
  await S.settings.set('store.open_tiers', 'first-party,certified-partner,customer');
  await ad.post(`/review/publishers/${P.pub}/tier`, { tier: 'customer' }, `/review/publishers/${P.pub}`);
  assert.equal((await db.get('SELECT tier FROM publishers WHERE id = ?', [P.pub])).tier, 'customer');
  assert.ok(await db.get("SELECT id FROM audit_log WHERE action = 'publisher.tier' AND object_id = ?", [String(P.pub)]));
  await ad.post(`/review/publishers/${P.pub}/tier`, { tier: 'certified-partner' }, `/review/publishers/${P.pub}`);
  await S.settings.set('store.open_tiers', 'first-party,certified-partner,private');
});

test('template: listing, upload with checks, review with checklist, then live and downloadable', async () => {
  const m = await signedIn('m@acme.test');
  const made = await m.post('/publish/new/acme/template', { name: 'Invoice reader', slug: 'invoice-reader', summary: 'Reads invoices into Excel.', category: 'finance', licence: 'free-change', support: 'help@acme.test', description: 'Long text', ax_core_excel: 'on', ax_core_pdf: 'on', 'ax_region_india-gst-e-invoice': 'on', ax_core_nonsense: 'on' }, '/publish/new/acme/template');
  assert.equal(made.headers.get('location'), '/items/invoice-reader/edit');
  // the category axes: only codes of the lists are kept
  const inv = await db.get("SELECT id FROM items WHERE slug = 'invoice-reader'");
  assert.deepEqual((await db.all('SELECT axis, code FROM item_tags WHERE item_id = ? ORDER BY axis, code', [inv.id])).map((t) => `${t.axis}:${t.code}`), ['core:excel', 'core:pdf', 'region:india-gst-e-invoice']);
  assert.equal((await fetch(`${base}/items/invoice-reader`)).status, 404, 'a draft is not public');
  // an upload with a typed password is kept as a draft with errors and cannot be sent
  const bad = await m.upload('/items/invoice-reader/versions', '/items/invoice-reader/edit', { version: '1.0.0', min_product: '0.2.0' }, JSON.stringify(bundle([flow('x', { password: 'typed' })])), 'b.json');
  assert.equal(bad.status, 303);
  const badV = await db.get("SELECT * FROM item_versions WHERE version = '1.0.0'");
  const sent = await m.post(`/items/invoice-reader/versions/${badV.id}/submit`, {}, '/items/invoice-reader/edit');
  assert.equal(sent.status, 303);
  assert.equal((await db.get('SELECT status FROM item_versions WHERE id = ?', [badV.id])).status, 'draft');
  await m.post(`/items/invoice-reader/versions/${badV.id}/delete`, {}, '/items/invoice-reader/edit');
  // wrong kind of file
  const exe = await m.upload('/items/invoice-reader/versions', '/items/invoice-reader/edit', { version: '1.0.0' }, 'MZ', 'tool.exe');
  assert.equal(exe.status, 303);
  assert.equal((await db.get("SELECT COUNT(*) AS n FROM item_versions WHERE version = '1.0.0'")).n, 0);
  // a clean one
  await m.upload('/items/invoice-reader/versions', '/items/invoice-reader/edit', { version: '1.0.0', min_product: '0.2.0', notes: 'First' }, JSON.stringify(bundle([flow('reader')])), 'b.json');
  const v = await db.get("SELECT * FROM item_versions WHERE version = '1.0.0'");
  assert.equal(v.status, 'draft');
  await m.post(`/items/invoice-reader/versions/${v.id}/submit`, {}, '/items/invoice-reader/edit');
  assert.equal((await db.get('SELECT status FROM item_versions WHERE id = ?', [v.id])).status, 'in_review');
  assert.ok(await db.get("SELECT id FROM mail_outbox WHERE to_addr = 'rev@x.test' AND subject LIKE 'To review:%'"), 'reviewers are told');
  // review: the checklist is needed to approve, a reason to refuse
  const rv = await signedIn('rev@x.test');
  assert.match(await (await rv.go(`/review/versions/${v.id}`)).text(), /Automatic checks/);
  assert.match(await (await rv.go(`/review/versions/${v.id}`)).text(), /Standard lane/);
  // a review without every line ticked, and a refusal without a reason, change nothing
  await rv.post(`/review/versions/${v.id}/review`, { kind: 'technical', verdict: 'pass' }, `/review/versions/${v.id}`);
  await rv.post(`/review/versions/${v.id}`, { decision: 'refuse', note: '' }, `/review/versions/${v.id}`);
  assert.equal((await db.get('SELECT status FROM item_versions WHERE id = ?', [v.id])).status, 'in_review');
  assert.equal((await db.get('SELECT COUNT(*) AS n FROM version_reviews WHERE version_id = ?', [v.id])).n, 0);
  // the publisher's member cannot review their own item, even with the permission
  const m2 = await signedIn('m@acme.test');
  assert.equal((await m2.post(`/review/versions/${v.id}/review`, { kind: 'technical', verdict: 'pass', ...(await ticksFor('review_checklist')) }, '/items/invoice-reader/edit')).status, 403);
  // technical, then content; nobody approves before both are done
  await rv.post(`/review/versions/${v.id}/review`, { kind: 'technical', verdict: 'pass', ...(await ticksFor('review_checklist')) }, `/review/versions/${v.id}`);
  const ad = await signedIn('admin@x.test');
  await ad.post(`/review/versions/${v.id}/approve`, {}, `/review/versions/${v.id}`);
  assert.match(await ad.flash(`/review/versions/${v.id}`), /Waiting for: content review/);
  await rv.post(`/review/versions/${v.id}/review`, { kind: 'content', verdict: 'pass', ...(await ticksFor('review_checklist_content')) }, `/review/versions/${v.id}`);
  assert.ok(await db.get("SELECT id FROM mail_outbox WHERE to_addr = 'admin@x.test' AND subject LIKE 'To approve:%'"), 'approvers are told');
  // the two-person rule: the reviewer may not approve (they lack items.approve anyway); an admin who reviewed may not either
  assert.equal((await rv.post(`/review/versions/${v.id}/approve`, {}, `/review/versions/${v.id}`)).status, 403);
  assert.equal((await db.get('SELECT status FROM item_versions WHERE id = ?', [v.id])).status, 'in_review');
  await ad.post(`/review/versions/${v.id}/approve`, {}, `/review/versions/${v.id}`);
  const item = await db.get("SELECT * FROM items WHERE slug = 'invoice-reader'");
  assert.equal(item.status, 'live');
  assert.equal(item.live_version_id, v.id);
  assert.ok(await db.get("SELECT id FROM mail_outbox WHERE to_addr = 'm@acme.test' AND subject LIKE 'Approved:%'"));
  // anyone browses; downloading needs an account and is counted
  const page = await (await fetch(`${base}/items/invoice-reader`)).text();
  assert.match(page, /Invoice reader/);
  assert.match(page, /Downloading needs an account/);
  assert.match(await (await fetch(`${base}/items?q=invoice`)).text(), /Invoice reader/);
  assert.doesNotMatch(await (await fetch(`${base}/items?product=0.1.0`)).text(), /Invoice reader/, 'needs 0.2.0 or later');
  const anon = await fetch(`${base}/items/invoice-reader/versions/1.0.0/download`, { redirect: 'manual' });
  assert.equal(anon.status, 303);
  assert.match(anon.headers.get('location'), /^\/signin/);
  const o = await signedIn('o@other.test');
  const dl = await o.go('/items/invoice-reader/versions/1.0.0/download');
  assert.equal(dl.status, 200);
  assert.match(dl.headers.get('content-disposition'), /invoice-reader-1\.0\.0\.json/);
  assert.equal(JSON.parse(await dl.text()).format, 'ooa.bundle');
  assert.equal((await db.get('SELECT downloads FROM items WHERE id = ?', [item.id])).downloads, 1);
  assert.equal((await db.get('SELECT COUNT(*) AS n FROM downloads WHERE user_id = ?', [P.other])).n, 1);
});

test('declared hosts: a version that calls an undeclared host cannot be sent for review until the listing names it', async () => {
  const m = await signedIn('m@acme.test');
  const listing = { name: 'Rate fetcher', summary: 'Fetches rates.', category: 'finance', licence: 'free-change', support: 'help@acme.test' };
  await m.post('/publish/new/acme/template', { ...listing, slug: 'rate-fetcher' }, '/publish/new/acme/template');
  assert.match(await m.flash('/items/rate-fetcher/edit'), /Next: upload/);
  await m.upload('/items/rate-fetcher/versions', '/items/rate-fetcher/edit', { version: '1.0.0' }, JSON.stringify(bundle([flow('rates', { url: 'https://rates.bank.test2.com/today' })])), 'b.json');
  const v = await db.get("SELECT v.* FROM item_versions v JOIN items i ON i.id = v.item_id WHERE i.slug = 'rate-fetcher'");
  assert.ok(JSON.parse(v.checks).some((c) => c.level === 'warning' && /rates\.bank\.test2\.com/.test(c.text)), 'a warning at upload');
  await m.post(`/items/rate-fetcher/versions/${v.id}/submit`, {}, '/items/rate-fetcher/edit');
  assert.equal((await db.get('SELECT status FROM item_versions WHERE id = ?', [v.id])).status, 'draft', 'blocked at sending');
  assert.equal((await m.post('/items/rate-fetcher/edit', { ...listing, declared_hosts: 'not a host!' }, '/items/rate-fetcher/edit')).status, 303);
  assert.equal((await db.get("SELECT declared_hosts FROM items WHERE slug = 'rate-fetcher'")).declared_hosts, null, 'a bad host name is refused');
  await m.post('/items/rate-fetcher/edit', { ...listing, declared_hosts: 'https://rates.bank.test2.com/\napi.other.test2.com', declared_data: 'Reads exchange rates.', source_url: 'https://git.acme.test/rates' }, '/items/rate-fetcher/edit');
  assert.equal((await db.get("SELECT declared_hosts FROM items WHERE slug = 'rate-fetcher'")).declared_hosts, 'api.other.test2.com\nrates.bank.test2.com');
  await m.post(`/items/rate-fetcher/versions/${v.id}/submit`, {}, '/items/rate-fetcher/edit');
  assert.equal((await db.get('SELECT status FROM item_versions WHERE id = ?', [v.id])).status, 'in_review');
});

test('lane: a template with risky steps takes the Deep lane and needs its source before it can be sent', async () => {
  const m = await signedIn('m@acme.test');
  const listing = { name: 'Mail cleaner', summary: 'Deletes and forwards mail.', category: 'it', licence: 'free-change', support: 'help@acme.test' };
  await m.post('/publish/new/acme/template', { ...listing, slug: 'mail-cleaner' }, '/publish/new/acme/template');
  const steps = { id: 'id-mc', name: 'mc', variables: [], steps: [{ id: 's1', action: 'ooa.email/delete', args: {} }, { id: 's2', action: 'ooa.email/send', args: {} }, { id: 's3', action: 'ooa.file_transfer/send_command', args: {} }] };
  await m.upload('/items/mail-cleaner/versions', '/items/mail-cleaner/edit', { version: '1.0.0' }, JSON.stringify(bundle([steps])), 'b.json');
  const v = await db.get("SELECT v.* FROM item_versions v JOIN items i ON i.id = v.item_id WHERE i.slug = 'mail-cleaner'");
  await m.post(`/items/mail-cleaner/versions/${v.id}/submit`, {}, '/items/mail-cleaner/edit');
  assert.match(await m.flash('/items/mail-cleaner/edit'), /Deep review lane .*source code/);
  assert.equal((await db.get('SELECT status FROM item_versions WHERE id = ?', [v.id])).status, 'draft');
  await m.post('/items/mail-cleaner/edit', { ...listing, source_url: 'https://git.acme.test/mail-cleaner' }, '/items/mail-cleaner/edit');
  await m.post(`/items/mail-cleaner/versions/${v.id}/submit`, {}, '/items/mail-cleaner/edit');
  const sent = await db.get('SELECT status, lane, risk_score, risk FROM item_versions WHERE id = ?', [v.id]);
  assert.deepEqual([sent.status, sent.lane, Number(sent.risk_score)], ['in_review', 'deep', 50]);
  assert.match(sent.risk, /Risky steps/);
  assert.equal((await db.get("SELECT lane FROM item_versions v JOIN items i ON i.id = v.item_id WHERE i.slug = 'rate-fetcher'")).lane, 'standard');
});

test('Deep lane: a security review, and two approvals by two people who did not review it', async () => {
  const v = await db.get("SELECT v.* FROM item_versions v JOIN items i ON i.id = v.item_id WHERE i.slug = 'mail-cleaner'");
  const ad = await signedIn('admin@x.test');
  await ad.post(`/review/versions/${v.id}/review`, { kind: 'security', verdict: 'pass', ...(await ticksFor('review_checklist_security')) }, `/review/versions/${v.id}`);
  const rv = await signedIn('rev@x.test');
  for (const kind of ['technical', 'content']) await rv.post(`/review/versions/${v.id}/review`, { kind, verdict: 'pass', ...(await ticksFor(LISTS[kind])) }, `/review/versions/${v.id}`);
  assert.match(await (await rv.go('/review')).text(), /Final approval \(0 of 2\)/);
  await ad.post(`/review/versions/${v.id}/approve`, {}, `/review/versions/${v.id}`);
  assert.match(await ad.flash(`/review/versions/${v.id}`), /You reviewed this version/);
  const mg = await signedIn('manager@x.test');
  await mg.post(`/review/versions/${v.id}/approve`, {}, `/review/versions/${v.id}`);
  assert.equal((await db.get('SELECT status FROM item_versions WHERE id = ?', [v.id])).status, 'in_review', 'one of two');
  await mg.post(`/review/versions/${v.id}/approve`, {}, `/review/versions/${v.id}`);
  assert.equal((await db.get('SELECT COUNT(*) AS n FROM version_approvals WHERE version_id = ?', [v.id])).n, 1, 'the same person twice counts once');
  await (await signedIn('boss@x.test')).post(`/review/versions/${v.id}/approve`, {}, `/review/versions/${v.id}`);
  assert.equal((await db.get('SELECT status FROM item_versions WHERE id = ?', [v.id])).status, 'approved');
  assert.equal((await db.get("SELECT status FROM items WHERE slug = 'mail-cleaner'")).status, 'live');
  assert.ok(await db.get("SELECT id FROM audit_log WHERE action = 'version.approve' AND detail LIKE '%deep%'"));
});

test('trust card: tier, checks, the reviews done, hosts, risky steps and source of the current version', async () => {
  const page = await (await fetch(`${base}/items/mail-cleaner`)).text();
  const card = page.slice(page.indexOf('id="trust"'), page.indexOf('</section>', page.indexOf('id="trust"')));
  assert.match(card, /Deep review lane/);
  assert.match(card, /Publisher:<\/strong> Certified partner/);
  assert.match(card, /Reviewed:<\/strong> technical, content, security/);
  assert.match(card, /Calls:<\/strong> no outside hosts/);
  assert.match(card, /class="t-warn"><svg[^>]*>.*<\/svg><span><strong>Risky steps:<\/strong> 3 \(ooa\.email\/delete, ooa\.email\/send, ooa\.file_transfer\/send_command\)/s);
  assert.match(card, /Source code:<\/strong> given to the reviewers/);
  assert.doesNotMatch(page, /style=/, 'no inline style');
});

test('staff roles: a technical reviewer does only the technical review; an auditor reads the log and reviews nothing', async () => {
  const m = await signedIn('m@acme.test');
  await m.upload('/items/invoice-reader/versions', '/items/invoice-reader/edit', { version: '1.5.0' }, JSON.stringify(bundle([flow('reader15')])), 'b.json');
  const v = await db.get("SELECT v.* FROM item_versions v JOIN items i ON i.id = v.item_id WHERE i.slug = 'invoice-reader' AND v.version = '1.5.0'");
  await m.post(`/items/invoice-reader/versions/${v.id}/submit`, {}, '/items/invoice-reader/edit');
  const tech = await signedIn('tech@x.test');
  assert.equal((await tech.post(`/review/versions/${v.id}/review`, { kind: 'content', verdict: 'pass', ...(await ticksFor('review_checklist_content')) }, `/review/versions/${v.id}`)).status, 403);
  await tech.post(`/review/versions/${v.id}/review`, { kind: 'technical', verdict: 'pass', ...(await ticksFor('review_checklist')) }, `/review/versions/${v.id}`);
  assert.ok(await db.get("SELECT id FROM version_reviews WHERE version_id = ? AND kind = 'technical' AND user_id = ?", [v.id, P.tech]));
  assert.equal((await tech.post(`/review/versions/${v.id}/approve`, {}, `/review/versions/${v.id}`)).status, 403, 'reviewers do not approve');
  const au = await signedIn('auditor@x.test');
  assert.equal((await au.go(`/review/versions/${v.id}`)).status, 403);
  assert.equal((await au.go('/admin/audit')).status, 200);
  await (await signedIn('rev@x.test')).post(`/review/versions/${v.id}`, { decision: 'refuse', note: 'Test version.' }, `/review/versions/${v.id}`);
});

test('changes needed: a reviewer sends the version back with a note, and the publisher is told', async () => {
  const v = await db.get("SELECT v.* FROM item_versions v JOIN items i ON i.id = v.item_id WHERE i.slug = 'rate-fetcher'");
  const rv = await signedIn('rev@x.test');
  await rv.post(`/review/versions/${v.id}/review`, { kind: 'content', verdict: 'changes', note: '' }, `/review/versions/${v.id}`);
  assert.equal((await db.get('SELECT status FROM item_versions WHERE id = ?', [v.id])).status, 'in_review', 'a note is needed');
  await rv.post(`/review/versions/${v.id}/review`, { kind: 'content', verdict: 'changes', note: 'Say which bank.' }, `/review/versions/${v.id}`);
  const after = await db.get('SELECT status, decision_note FROM item_versions WHERE id = ?', [v.id]);
  assert.deepEqual([after.status, after.decision_note], ['refused', 'Content review: Say which bank.']);
  assert.ok(await db.get("SELECT id FROM mail_outbox WHERE to_addr = 'm@acme.test' AND subject LIKE 'Not approved: Rate fetcher%'"));
});

test('access: another member cannot manage the item; a refused publisher cannot publish', async () => {
  const o = await signedIn('o@other.test');
  assert.equal((await o.go('/items/invoice-reader/edit')).status, 403);
  const r = await o.upload('/items/invoice-reader/versions', '/items/invoice-reader', { version: '9.0.0' }, JSON.stringify(bundle([flow('x')])), 'b.json');
  assert.equal(r.status, 403);
  await o.post('/publish/apply', { name: 'Other Co', slug: 'other', about: '' }, '/publish');
  const p = await db.get("SELECT * FROM publishers WHERE slug = 'other'");
  const rv = await signedIn('rev@x.test');
  await rv.post(`/review/publishers/${p.id}`, { decision: 'refuse', note: 'Unknown company' }, `/review/publishers/${p.id}`);
  assert.equal((await db.get('SELECT status FROM publishers WHERE id = ?', [p.id])).status, 'refused');
  assert.equal((await o.go('/publish/new/other/template')).status, 403);
  // even with the publisher role (granted earlier, say), the applicant, a member of a refused publisher cannot publish for it
  await grantRoles(db, P.other, ['publisher']);
  const o2 = await signedIn('o@other.test');
  assert.equal((await o2.go('/publish/new/other/template')).status, 404);
  assert.equal((await o2.post('/publish/new', { publisher_id: String(p.id), kind: 'template' }, '/publish')).status, 403);
  const plain = await signedIn('p@plain.test');
  assert.equal((await plain.go('/review')).status, 403);
  assert.equal((await plain.go('/review/catalogue')).status, 403);
});

test('toolkit: signed jar checked against the publisher key; listed in toolkits.json', async () => {
  const m = await signedIn('m@acme.test');
  const bad = await m.post('/publish/new/acme/toolkit', { name: 'Excel toolkit', slug: 'excel', summary: 'Excel actions.', category: 'it', licence: 'free-change', support: 'https://acme.test/help', toolkit_id: 'Bad Id' }, '/publish/new/acme/toolkit');
  assert.equal(bad.headers.get('location'), '/publish/new/acme/toolkit');
  await m.post('/publish/new/acme/toolkit', { name: 'Excel toolkit', slug: 'excel', summary: 'Excel actions.', category: 'it', licence: 'free-change', support: 'https://acme.test/help', toolkit_id: 'acme.excel' }, '/publish/new/acme/toolkit');
  await m.upload('/items/excel/versions', '/items/excel/edit', { version: '1.0.0' }, jar('acme', acme.privateKey, { tamper: true }), 'excel.jar');
  const t = await db.get("SELECT v.* FROM item_versions v JOIN items i ON i.id = v.item_id WHERE i.slug = 'excel'");
  assert.ok(JSON.parse(t.checks).some((c) => c.level === 'error'), 'a changed jar fails');
  await m.post(`/items/excel/versions/${t.id}/delete`, {}, '/items/excel/edit');
  await m.upload('/items/excel/versions', '/items/excel/edit', { version: '1.0.0' }, jar('acme', acme.privateKey), 'excel.jar');
  const v = await db.get("SELECT v.* FROM item_versions v JOIN items i ON i.id = v.item_id WHERE i.slug = 'excel'");
  assert.ok(!JSON.parse(v.checks).some((c) => c.level === 'error'), JSON.stringify(v.checks));
  await m.post(`/items/excel/versions/${v.id}/submit`, {}, '/items/excel/edit');
  const rv = await signedIn('rev@x.test');
  await reviewAndApprove(v.id);
  const list = await (await fetch(`${base}/catalogue/toolkits.json`)).json();
  assert.equal(list.format, 'ooa-toolkits-1');
  assert.equal(list.toolkits.length, 1);
  assert.equal(list.toolkits[0].id, 'acme.excel');
  assert.equal(list.toolkits[0].publisher_key, acme.pub);
  const page = await (await fetch(`${base}/items/excel`)).text();
  assert.match(page, /acme\.pub/);
});

test('catalogue: folder for signing, only an unchanged vendor-signed feed is published', async () => {
  assert.equal((await fetch(`${base}/catalogue/templates.json`)).status, 404, 'none yet');
  const rv = await signedIn('rev@x.test');
  const zr = await rv.go('/review/catalogue/folder.zip');
  assert.equal(zr.status, 200);
  const zip = Buffer.from(await zr.arrayBuffer());
  const names = readZip(zip).map((e) => e.name);
  assert.ok(names.includes('invoice-reader/template.json'));
  assert.ok(names.includes('invoice-reader/agents/001.json'));
  const def = JSON.parse(readZip(zip).find((e) => e.name === 'invoice-reader/template.json').read().toString());
  assert.equal(def.category, 'Finance');
  assert.equal(def.version, '1.0.0');
  assert.equal(def.publisher, 'Acme Automation', 'the product shows the real publisher');
  assert.equal(def.page, `${base}/items/invoice-reader`);
  assert.equal(def.min_product, '0.2.0');
  // signed with another key, or with changed agents: refused
  const other = keyPair();
  await rv.upload('/review/catalogue', '/review/catalogue', {}, signFolder(zip, other.privateKey), 'templates.json');
  assert.equal((await fetch(`${base}/catalogue/templates.json`)).status, 404);
  await rv.upload('/review/catalogue', '/review/catalogue', {}, signFolder(zip, vendor.privateKey, { change: true }), 'templates.json');
  assert.equal((await fetch(`${base}/catalogue/templates.json`)).status, 404);
  // the real thing
  const good = signFolder(zip, vendor.privateKey);
  await rv.upload('/review/catalogue', '/review/catalogue', {}, good, 'templates.json');
  const served = await fetch(`${base}/catalogue/templates.json`);
  assert.equal(served.status, 200);
  assert.equal(await served.text(), good, 'served exactly as signed');
  const checked = checkCatalogue(good, vendor.pub, []);
  assert.ok(checked.results.some((r) => /not an approved template/.test(r.text)), 'the check compares with what is approved');
  assert.match(await (await rv.go('/review/catalogue')).text(), /Up to date/);
});

test('reports and withdrawal', async () => {
  const o = await signedIn('o@other.test');
  assert.equal((await fetch(`${base}/items/invoice-reader/report`, { redirect: 'manual' })).status, 303, 'needs sign-in');
  await o.post('/items/invoice-reader/report', { reason: 'broken', details: 'Fails on PDF' }, '/items/invoice-reader/report');
  const rep = await db.get('SELECT * FROM item_reports');
  assert.equal(rep.reason, 'broken');
  const rv = await signedIn('rev@x.test');
  assert.match(await (await rv.go('/review/reports')).text(), /Fails on PDF/);
  const item = await db.get("SELECT * FROM items WHERE slug = 'invoice-reader'");
  await rv.post(`/review/items/${item.id}/withdraw`, { reason: 'Broken on PDFs' }, '/review/items');
  assert.equal((await db.get('SELECT status FROM items WHERE id = ?', [item.id])).status, 'withdrawn');
  assert.equal((await fetch(`${base}/items/invoice-reader`)).status, 404, 'gone from the store');
  assert.equal((await o.go('/items/invoice-reader/versions/1.0.0/download')).status, 404);
  assert.match(await (await rv.go('/review/catalogue')).text(), /Needs signing again/);
  await rv.post(`/review/items/${item.id}/restore`, {}, '/review/items');
  assert.equal((await db.get('SELECT status FROM items WHERE id = ?', [item.id])).status, 'live');
  await rv.post(`/review/reports/${rep.id}/close`, { note: 'Fixed in 1.0.1' }, '/review/reports');
  assert.equal((await db.get('SELECT status FROM item_reports WHERE id = ?', [rep.id])).status, 'closed');
});

test('a higher approved version becomes the current one', async () => {
  const m = await signedIn('m@acme.test');
  await m.upload('/items/invoice-reader/versions', '/items/invoice-reader/edit', { version: '1.1.0', notes: 'PDF fix' }, JSON.stringify(bundle([flow('reader2')])), 'b.json');
  const v = await db.get("SELECT * FROM item_versions WHERE version = '1.1.0'");
  await m.post(`/items/invoice-reader/versions/${v.id}/submit`, {}, '/items/invoice-reader/edit');
  const rv = await signedIn('rev@x.test');
  await reviewAndApprove(v.id);
  assert.equal((await db.get("SELECT live_version_id FROM items WHERE slug = 'invoice-reader'")).live_version_id, v.id);
  const page = await (await fetch(`${base}/items/invoice-reader`)).text();
  assert.match(page, /1\.1\.0/);
  assert.match(page, /1\.0\.0/, 'history stays');
});

test('sign-up without approval: active with the member role once the e-mail is confirmed', async () => {
  const j = cookieJar();
  const r = await j.post('/signup', { name: 'New Person', email: 'new@new.test', password: PW, password2: PW, country: 'IN' }, '/signup');
  assert.equal(r.status, 303);
  const u = await db.get("SELECT * FROM users WHERE email = 'new@new.test'");
  assert.ok(u, 'account made');
  const mail = await db.get("SELECT * FROM mail_outbox WHERE to_addr = 'new@new.test' ORDER BY id DESC LIMIT 1");
  const link = mail.body.match(/https?:\/\/\S+/)[0].replace(/^https?:\/\/[^/]+/, '');
  await j.go(link);
  const after = await db.get("SELECT * FROM users WHERE email = 'new@new.test'");
  assert.equal(after.status, 'active');
  assert.ok(await db.get("SELECT ur.id FROM user_roles ur JOIN roles r ON r.id = ur.role_id WHERE ur.user_id = ? AND r.code = 'member'", [after.id]));
});

test('people: an administrator makes a reviewer and switches an account off; not on themselves', async () => {
  const a = await signedIn('admin@x.test');
  const role = await db.get("SELECT id FROM roles WHERE code = 'store_reviewer'");
  const member = await db.get("SELECT id FROM roles WHERE code = 'member'");
  await a.post(`/admin/people/${P.plain}`, { [`role_${role.id}`]: 'on', [`role_${member.id}`]: 'on' }, `/admin/people/${P.plain}`);
  const p = await signedIn('p@plain.test');
  assert.equal((await p.go('/review')).status, 200, 'now a reviewer');
  await a.post(`/admin/people/${P.plain}/status`, { status: 'disabled' }, `/admin/people/${P.plain}`);
  assert.equal((await p.go('/review')).status, 303, 'signed out at once');
  assert.notEqual((await cookieJar().post('/signin', { email: 'p@plain.test', password: PW })).headers.get('location'), '/');
  // the administrator cannot take their own role or switch themselves off
  await a.post(`/admin/people/${P.admin}`, {}, `/admin/people/${P.admin}`);
  assert.ok(await db.get("SELECT ur.id FROM user_roles ur JOIN roles r ON r.id = ur.role_id WHERE ur.user_id = ? AND r.code = 'admin'", [P.admin]));
  await a.post(`/admin/people/${P.admin}/status`, { status: 'disabled' }, `/admin/people/${P.admin}`);
  assert.equal((await db.get('SELECT status FROM users WHERE id = ?', [P.admin])).status, 'active');
  const r = await a.post('/admin/people/invite', { email: 'staff2@x.test', name: 'Staff Two', role: 'store_reviewer' }, '/admin/people');
  assert.equal(r.status, 303);
  assert.ok(await db.get("SELECT id FROM mail_outbox WHERE to_addr = 'staff2@x.test'"));
  const plain = await signedIn('m@acme.test');
  assert.equal((await plain.go('/admin/people')).status, 403);
});

// ---------- the store's pages (look A) ----------
const PNG = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.alloc(64, 1)]);
const JPEG = Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), Buffer.alloc(64, 2)]);

test('item page without pictures shows the area icon; publisher page lists the items with the tier badge', async () => {
  const page = await (await fetch(`${base}/items/invoice-reader`)).text();
  assert.match(page, /class="hero slim"/);
  assert.match(page, /class="item-visual"/, 'the area icon, never a made-up picture');
  assert.doesNotMatch(page, /\/images\/\d+/);
  assert.match(page, /What's new/);
  assert.match(page, /SHA-256/);
  assert.match(page, /Certified partner/);
  assert.doesNotMatch(page, /style=/, 'no inline styles (the CSP refuses them)');
  const pub = await fetch(`${base}/publishers/acme`);
  assert.equal(pub.status, 200);
  const ph = await pub.text();
  assert.match(ph, /Acme Automation/);
  assert.match(ph, /Certified partner/);
  assert.match(ph, /href="https:\/\/acme\.test"/);
  assert.match(ph, /href="\/items\/invoice-reader"/);
  assert.equal((await fetch(`${base}/publishers/other`)).status, 404, 'a refused publisher has no public page');
  // item cards link to the publisher page
  assert.match(await (await fetch(`${base}/items`)).text(), /href="\/publishers\/acme"/);
});

test('featured: only reviewers and administrators set it; the home page shows the row only when there is one', async () => {
  const item = await db.get("SELECT * FROM items WHERE slug = 'invoice-reader'");
  assert.doesNotMatch(await (await fetch(`${base}/`)).text(), /id="featured"/, 'no row without featured items');
  const m = await signedIn('m@acme.test');
  assert.equal((await m.post(`/review/items/${item.id}/feature`, { on: '1' }, '/items/invoice-reader')).status, 403, 'the publisher cannot');
  assert.equal(Number((await db.get('SELECT featured FROM items WHERE id = ?', [item.id])).featured), 0);
  const rv = await signedIn('rev@x.test');
  assert.match(await (await rv.go('/items/invoice-reader')).text(), /Feature on the home page/);
  assert.equal((await rv.post(`/review/items/${item.id}/feature`, { on: '1' }, '/review/items')).status, 303);
  assert.equal(Number((await db.get('SELECT featured FROM items WHERE id = ?', [item.id])).featured), 1);
  const home = await (await fetch(`${base}/`)).text();
  assert.match(home, /id="featured"/);
  assert.match(home, /Start from an agent that already works/);
  assert.match(home, /Browse by area/);
  const a = await signedIn('admin@x.test');
  await a.post(`/review/items/${item.id}/feature`, { on: '0' }, '/review/items');
  assert.equal(Number((await db.get('SELECT featured FROM items WHERE id = ?', [item.id])).featured), 0);
  // a draft or withdrawn item cannot be featured
  const draft = await db.get("SELECT * FROM items WHERE status <> 'live' LIMIT 1");
  if (draft) {
    await rv.post(`/review/items/${draft.id}/feature`, { on: '1' }, '/review/items');
    assert.equal(Number((await db.get('SELECT featured FROM items WHERE id = ?', [draft.id])).featured), 0);
  }
});

test('screenshots: PNG and JPEG only, checked by their first bytes, at most 5 and 2 MB each', async () => {
  const m = await signedIn('m@acme.test');
  const item = await db.get("SELECT * FROM items WHERE slug = 'invoice-reader'");
  const count = async () => Number((await db.get('SELECT COUNT(*) AS n FROM item_images WHERE item_id = ?', [item.id])).n);
  const up = (buf, name) => m.upload('/items/invoice-reader/images', '/items/invoice-reader/edit', { caption: 'Shot' }, buf, name);
  await up(Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"/>'), 'fake.png');
  assert.equal(await count(), 0, 'a file named .png that is not a PNG is refused');
  await up(Buffer.concat([Buffer.from('RIFF0000WEBP'), Buffer.alloc(32)]), 'x.webp');
  assert.equal(await count(), 0, 'WebP is not taken any more');
  await up(Buffer.concat([PNG, Buffer.alloc(2 * 1048576 + 10)]), 'big.png');
  assert.equal(await count(), 0, 'larger than 2 MB');
  await up(PNG, 'one.png');
  await up(JPEG, 'two.jpg');
  assert.equal(await count(), 2);
  const im = await db.get('SELECT * FROM item_images WHERE item_id = ? ORDER BY id LIMIT 1', [item.id]);
  const got = await fetch(`${base}/items/invoice-reader/images/${im.id}`);
  assert.equal(got.headers.get('content-type'), 'image/png');
  assert.equal(got.headers.get('x-content-type-options'), 'nosniff');
  assert.match(got.headers.get('content-security-policy'), /sandbox/);
  for (let n = 0; n < 5; n++) await up(PNG, `more${n}.png`);
  assert.equal(await count(), 5, 'at most 5');
  const page = await (await fetch(`${base}/items/invoice-reader`)).text();
  assert.match(page, /class="gallery"/);
  assert.doesNotMatch(page, /class="item-visual"/);
  assert.match(await (await fetch(`${base}/items`)).text(), /\/items\/invoice-reader\/images\/\d+/, 'the card shows the first picture');
  assert.equal((await fetch(`${base}/items/invoice-reader/images/999999`)).status, 404);
});

test('browse list in the page kit: filters in the address, numbering on page 2, chips, groups, no inline style or script', async () => {
  const pub = (await db.get("SELECT id FROM publishers WHERE slug = 'oneofficeautomation'")).id;
  for (let i = 0; i < 30; i++) {
    await db.insert('items', { slug: `kit-item-${i}`, kind: i % 3 ? 'template' : 'toolkit', publisher_id: pub, name: `Kitlist item ${String(i).padStart(2, '0')}`, summary: `Summary ${i}`, category: i % 2 ? 'finance' : 'it', licence: 'free-change', support: 'https://oneofficeautomation.com/contact', status: 'live', downloads: i, created_at: now(), updated_at: `2026-12-01 10:${String(i).padStart(2, '0')}:00` });
  }
  await db.insert('items', { slug: 'kit-item-draft', kind: 'template', publisher_id: pub, name: 'Kitlist draft', summary: 'x', category: 'it', licence: 'free-change', support: 'https://oneofficeautomation.com/contact', status: 'draft', created_at: now(), updated_at: now() });
  const h1 = await (await fetch(`${base}/items?q=kitlist&per=25`)).text();
  assert.match(h1, /class="ok-page-kit"/);
  assert.match(h1, /Showing 1–25 of 30/);
  assert.doesNotMatch(h1, /Kitlist draft/, 'only live items');
  assert.match(h1, /<td class="ok-num">1<\/td>/);
  assert.match(h1, /href="\/items\?q=kitlist&amp;per=25&amp;page=2"/);
  assert.match(h1, /Areas/);
  assert.match(h1, /<span>Finance<\/span><span class="ok-n">15<\/span>/, 'the area group counts under the search');
  assert.doesNotMatch(h1, /style=|<script>/, 'no inline style or script');
  const h2 = await (await fetch(`${base}/items?q=kitlist&per=25&page=2`)).text();
  assert.match(h2, /<td class="ok-num">26<\/td>/, 'numbering goes on on page 2');
  const h3 = await (await fetch(`${base}/items?q=kitlist&category=finance&kind=template`)).text();
  assert.match(h3, /Showing 1–10 of 10/);
  assert.match(h3, /class="ok-chip">Area: Finance<a href="\/items\?q=kitlist&amp;kind=template"/, 'the chip removes only its filter');
  assert.match(h3, /<h1 class="ok-title">Finance<\/h1>/);
  const h4 = await (await fetch(`${base}/items?q=kitlist&sort=popular`)).text();
  assert.ok(h4.indexOf('Kitlist item 29') < h4.indexOf('Kitlist item 28'), 'most downloaded first');
  assert.match(await (await fetch(`${base}/items?q=kitlist&category=nonsense`)).text(), /of 30/, 'an unknown value is ignored');
  // a category axis: a filter once a live item carries a code; the item page links to it
  for (const i of [1, 2, 4]) await db.insert('item_tags', { item_id: (await db.get('SELECT id FROM items WHERE slug = ?', [`kit-item-${i}`])).id, axis: 'app', code: 'tally' });
  const h5 = await (await fetch(`${base}/items?q=kitlist&app=tally`)).text();
  assert.match(h5, /Showing 1–3 of 3/);
  assert.match(h5, /class="ok-chip">Apps: Tally/);
  assert.match(await (await fetch(`${base}/items/kit-item-1`)).text(), /<dt>Apps<\/dt><dd><a href="\/items\?app=tally">Tally<\/a>/);
});

test('review lists in the page kit; Who has access for administrators only', async () => {
  // administrators review too (items.review, publishers.review); one sign-in each, the sign-in limit is 8 per address
  const rv = await signedIn('admin@x.test');
  const items = await (await rv.go('/review/items?q=kitlist&status=draft')).text();
  assert.match(items, /class="ok-page-kit"/);
  assert.match(items, /Kitlist draft/);
  assert.doesNotMatch(items, /Kitlist item 01/);
  assert.match(items, /class="ok-chip">State: draft/);
  const live = await (await rv.go('/review/items?q=kitlist+item+05')).text();
  assert.match(live, /name="_csrf"/, 'the withdraw and feature forms stay');
  assert.match(live, /\/review\/items\/\d+\/withdraw/);
  assert.doesNotMatch(live, /style=|<script>/);
  const pubs = await (await rv.go('/review/publishers?status=approved')).text();
  assert.match(pubs, /class="ok-page-kit"/);
  assert.match(pubs, /ONEOFFICEAUTOMATION/);
  const m = await signedIn('o@other.test');
  assert.equal((await m.go('/review/items')).status, 403);
  assert.equal((await m.go('/admin/access')).status, 403);
  const adm = rv;
  const acc = await adm.go('/admin/access');
  assert.equal(acc.status, 200);
  const h = await acc.text();
  assert.match(h, /Who has access/);
  assert.match(h, /rev@x\.test/);
  assert.match(h, /Staff/, 'the store reviewer is under the shared role Staff');
  assert.equal((await adm.go('/admin/permissions')).status, 200);
});

test('the menu has an icon on every entry, so the folded rail can be read', async () => {
  const h = await (await fetch(`${base}/items`)).text();
  const tree = h.slice(h.indexOf('<nav class="of-tree"'), h.indexOf('</nav>', h.indexOf('<nav class="of-tree"')));
  const items = tree.match(/<a class="of-item"[\s\S]*?<\/a>/g) ?? [];
  assert.ok(items.length >= 4);
  for (const it of items) assert.match(it, /<svg class="of-ico"/, `icon for ${it.slice(0, 80)}`);
});

test('review queue and reports in the page kit: filters, chips, the close form, reviewers only', async () => {
  await db.insert('publishers', { slug: 'kit-waiting', name: 'Kitqueue Waiting Ltd', status: 'pending', created_at: now() });
  const item = await db.get("SELECT id FROM items WHERE slug = 'kit-item-3'");
  await db.insert('item_reports', { item_id: item.id, reason: 'broken', details: 'Kitreport open one', status: 'open', created_at: now() });
  await db.insert('item_reports', { item_id: item.id, reason: 'other', details: 'Kitreport closed one', status: 'closed', created_at: now(), note: 'done' });
  const adm = await signedIn('admin@x.test');
  const q = await (await adm.go('/review?what=publisher')).text();
  assert.match(q, /class="ok-page-kit"/);
  assert.match(q, /Kitqueue Waiting Ltd/);
  assert.match(q, /class="ok-chip">Waiting: Publisher applications<a href="\/review"/, 'the chip removes the filter');
  assert.match(q, /href="\/review\/reports"/, 'the other review lists on the left');
  assert.doesNotMatch(q, /style=|<script>/);
  const open = await (await adm.go('/review/reports?q=kitreport')).text();
  assert.match(open, /Kitreport open one/);
  assert.doesNotMatch(open, /Kitreport closed one/, 'open reports by default');
  assert.match(open, /<input type="hidden" name="show" value="open">/);
  assert.match(open, /\/review\/reports\/\d+\/close/, 'the close form stays');
  assert.match(open, /name="_csrf"/);
  assert.doesNotMatch(open, /style=|<script>/);
  const all = await (await adm.go('/review/reports?q=kitreport&all=1')).text();
  assert.match(all, /Kitreport closed one/, 'the old ?all=1 still shows all');
  const closed = await (await adm.go('/review/reports?q=kitreport&show=closed&reason=other')).text();
  assert.match(closed, /Kitreport closed one/);
  assert.match(closed, /class="ok-chip">Reason: Other<a href="\/review\/reports\?q=kitreport&amp;show=closed"/);
  const o = await signedIn('o@other.test');
  assert.equal((await o.go('/review')).status, 403);
  assert.equal((await o.go('/review/reports')).status, 403);
});

test('nightly check: live versions are read again; one that now fails takes its item out and the people are told', async () => {
  const first = await rescan(S);
  assert.ok(first.scanned >= 3);
  assert.deepEqual(first.suspended, []);
  assert.ok((await db.get("SELECT v.scanned_at FROM items i JOIN item_versions v ON v.id = i.live_version_id WHERE i.slug = 'invoice-reader'")).scanned_at);
  // the publisher's key is replaced: the toolkit signed with the old key no longer checks out
  const other = keyPair();
  const before = (await db.get('SELECT public_key FROM publishers WHERE id = ?', [P.pub])).public_key;
  await db.run('UPDATE publishers SET public_key = ? WHERE id = ?', [other.pub, P.pub]);
  const second = await rescan(S);
  assert.deepEqual(second.suspended, ['excel']);
  const item = await db.get("SELECT status, withdrawn_reason FROM items WHERE slug = 'excel'");
  assert.equal(item.status, 'withdrawn');
  assert.match(item.withdrawn_reason, /^Suspended by the nightly check: The signature does not check out/);
  assert.ok(await db.get("SELECT id FROM audit_log WHERE action = 'item.suspend'"));
  assert.ok(await db.get("SELECT id FROM mail_outbox WHERE to_addr = 'rev@x.test' AND subject = 'Suspended: Excel toolkit'"), 'security reviewers are told');
  assert.ok(await db.get("SELECT id FROM mail_outbox WHERE to_addr = 'm@acme.test' AND subject = 'Withdrawn: Excel toolkit'"), 'the publisher is told');
  await db.run('UPDATE publishers SET public_key = ? WHERE id = ?', [before, P.pub]);
});

test('private catalogue: a private publisher of an organisation; only its people see, report and download its items', async () => {
  const org = await db.insert('organisations', { name: 'Contoso Test Ltd', kind: 'customer', status: 'active', created_at: now(), direct_tickets: 0 });
  const other = await db.insert('organisations', { name: 'Fabrikam Test Ltd', kind: 'customer', status: 'active', created_at: now(), direct_tickets: 0 });
  P.cust = await person('owner@contoso.test', 'member', ['member']);
  P.colleague = await person('colleague@contoso.test', 'member', ['member']);
  P.outsider = await person('someone@fabrikam.test', 'member', ['member']);
  await db.run('UPDATE users SET org_id = ? WHERE id IN (?, ?)', [org, P.cust, P.colleague]);
  await db.run('UPDATE users SET org_id = ? WHERE id = ?', [other, P.outsider]);
  const c = await signedIn('owner@contoso.test');
  await c.post('/publish/apply', { name: 'Contoso internal', slug: 'contoso-internal', about: 'Our own agents' }, '/publish');
  const p = await db.get("SELECT * FROM publishers WHERE slug = 'contoso-internal'");
  const rv = await signedIn('rev@x.test');
  await rv.post(`/review/publishers/${p.id}`, { decision: 'approve', note: '', tier: 'private', org_id: '' }, `/review/publishers/${p.id}`);
  assert.equal((await db.get('SELECT status FROM publishers WHERE id = ?', [p.id])).status, 'pending', 'private needs its organisation');
  await rv.post(`/review/publishers/${p.id}`, { decision: 'approve', note: '', tier: 'certified-partner', org_id: String(org) }, `/review/publishers/${p.id}`);
  assert.equal((await db.get('SELECT status FROM publishers WHERE id = ?', [p.id])).status, 'pending', 'only a private publisher has an organisation');
  await rv.post(`/review/publishers/${p.id}`, { decision: 'approve', note: '', tier: 'private', org_id: String(org) }, `/review/publishers/${p.id}`);
  assert.deepEqual({ ...(await db.get('SELECT status, tier, org_id FROM publishers WHERE id = ?', [p.id])) }, { status: 'approved', tier: 'private', org_id: org });
  // members come from the organisation only
  await c.post('/publishers/contoso-internal/members', { email: 'someone@fabrikam.test' }, '/publishers/contoso-internal/manage');
  assert.equal((await db.get('SELECT COUNT(*) AS n FROM publisher_members WHERE publisher_id = ?', [p.id])).n, 1);
  // a private item goes through the same checks, reviews and approval
  await c.post('/publish/new/contoso-internal/template', { name: 'Contoso payroll check', slug: 'contoso-payroll', summary: 'Checks payroll.', category: 'finance', licence: 'free-change', support: 'it@contoso.test', source_url: 'https://git.contoso.test/payroll' }, '/publish/new/contoso-internal/template');
  await c.upload('/items/contoso-payroll/versions', '/items/contoso-payroll/edit', { version: '1.0.0' }, JSON.stringify(bundle([flow('payroll')])), 'b.json');
  const v = await db.get("SELECT v.* FROM item_versions v JOIN items i ON i.id = v.item_id WHERE i.slug = 'contoso-payroll'");
  await c.post(`/items/contoso-payroll/versions/${v.id}/submit`, {}, '/items/contoso-payroll/edit');
  await reviewAndApprove(v.id);
  assert.equal((await db.get("SELECT status FROM items WHERE slug = 'contoso-payroll'")).status, 'live');
  // outsiders: not in lists, no page, no download, not in the catalogues
  assert.doesNotMatch(await (await fetch(`${base}/items?q=payroll`)).text(), /Contoso payroll check/);
  assert.doesNotMatch(await (await fetch(`${base}/`)).text(), /Contoso payroll check/);
  assert.equal((await fetch(`${base}/items/contoso-payroll`)).status, 404);
  assert.equal((await fetch(`${base}/publishers/contoso-internal`)).status, 404);
  const out = await signedIn('someone@fabrikam.test');
  assert.equal((await out.go('/items/contoso-payroll')).status, 404);
  assert.equal((await out.go('/items/contoso-payroll/versions/1.0.0/download')).status, 404);
  assert.equal((await out.go('/items/contoso-payroll/report')).status, 404);
  assert.doesNotMatch(await (await out.go('/items?q=payroll')).text(), /Contoso payroll check/);
  // the organisation's people: listed with a badge, page, download
  const col = await signedIn('colleague@contoso.test');
  const list = await (await col.go('/items?q=payroll')).text();
  assert.match(list, /Contoso payroll check/);
  const page = await (await col.go('/items/contoso-payroll')).text();
  assert.match(page, /Your company only/);
  assert.equal((await col.go('/items/contoso-payroll/versions/1.0.0/download')).status, 200);
  assert.equal((await col.go('/items/contoso-payroll/report')).status, 200);
  // never in the signed catalogue folder or the toolkit list
  const ad = await signedIn('admin@x.test');
  const zip = Buffer.from(await (await ad.go('/review/catalogue/folder.zip')).arrayBuffer());
  assert.ok(!readZip(zip).some((e) => e.name.startsWith('contoso-payroll/')), 'not in the folder for the public catalogue');
});

test('verification rules: which kinds run, the product list, what holds up approval, what is kept of an answer', () => {
  assert.deepEqual(servicesFromEnv({}), { runner: null, summary: null });
  assert.deepEqual(servicesFromEnv({ STORE_RUNNER_URL: 'https://runner.test/', STORE_RUNNER_TOKEN: 't' }).runner, { url: 'https://runner.test', token: 't' });
  assert.equal(servicesFromEnv({ STORE_SUMMARY_URL: 'file:///etc' }).summary, null);
  const both = { runner: { url: 'https://r' }, summary: { url: 'https://s' } };
  assert.deepEqual(kindsFor({}, {}, { kind: 'toolkit', source_url: 'https://git' }), [], 'off until a service is set');
  assert.deepEqual(kindsFor(both, {}, { kind: 'toolkit', source_url: 'https://git' }), ['build', 'tests', 'summary']);
  assert.deepEqual(kindsFor(both, {}, { kind: 'toolkit', source_url: null }), ['tests', 'summary'], 'no source, no build');
  assert.deepEqual(kindsFor(both, { tests: false }, { kind: 'template' }), ['summary']);
  assert.deepEqual(kindsFor({ summary: both.summary }, {}, { kind: 'template' }), ['summary']);
  assert.deepEqual(productsFor('0.3.0, 0.4.1 junk 0.2.0', '0.2.0'), ['0.2.0', '0.3.0', '0.4.1']);
  assert.deepEqual(productsFor('', null), []);
  assert.equal(verifyBlock([]), null);
  assert.match(verifyBlock([{ kind: 'tests', status: 'running' }]), /Waiting for: test matrix/);
  assert.match(verifyBlock([{ kind: 'build', status: 'failed' }]), /Built from source: failed/);
  assert.match(verifyBlock([{ kind: 'tests', status: 'error' }]), /run it again/);
  assert.equal(verifyBlock([{ kind: 'summary', status: 'running' }]), null, 'the summary never holds it up');
  assert.equal(verifyBlock([{ kind: 'build', status: 'failed' }], { required: false }), null);
  assert.equal(readAnswer('build', {}).status, 'error');
  assert.equal(readAnswer('build', { status: 'passed', log_url: 'javascript:alert(1)' }).log_url, null);
  const t = readAnswer('tests', { status: 'failed', results: [{ product: '0.2.0', status: 'weird' }] });
  assert.deepEqual(t.results, [{ product: '0.2.0', status: 'failed', note: null }]);
  assert.deepEqual(readAnswer('summary', { status: 'passed', summary: 'x', does: ['a', 1], touches: 'no' }).does, ['a']);
});

test('verification services: off until set; then each version in review is sent, answers come back, a failed test run holds up approval', async () => {
  const before = S.config.verify;
  const calls = [];
  const jobs = new Map();
  let tests = 'failed';
  const fake = async (url, opts) => {
    const u = new URL(url);
    calls.push({ host: u.host, method: opts.method, auth: opts.headers.Authorization, body: opts.body ? JSON.parse(opts.body) : null });
    if (opts.method === 'POST') { const id = `job-${calls.length}`; jobs.set(id, JSON.parse(opts.body)); return Response.json({ id }); }
    const job = jobs.get(decodeURIComponent(u.pathname.split('/').pop()));
    if (job.kind === 'tests') return Response.json({ status: tests, detail: tests === 'failed' ? 'Step 2 stopped on 0.3.0.' : 'All steps ran.', results: job.products.map((product) => ({ product, status: tests })) });
    return Response.json({ status: 'passed', summary: 'Files leave requests from a mailbox into a workbook.', does: ['reads one mailbox'], touches: ['mail', 'Excel files'] });
  };
  try {
    S.config.verify = {};
    assert.deepEqual(await runVerify(S, fake), { queued: 0, started: 0, finished: 0 });
    const c = await signedIn('owner@contoso.test');
    await c.post('/publish/new/contoso-internal/template', { name: 'Contoso leave filer', slug: 'contoso-leave', summary: 'Files leave.', category: 'hr', licence: 'free-change', support: 'it@contoso.test', source_url: 'https://git.contoso.test/leave' }, '/publish/new/contoso-internal/template');
    await c.upload('/items/contoso-leave/versions', '/items/contoso-leave/edit', { version: '1.0.0' }, JSON.stringify(bundle([flow('leave')])), 'b.json');
    const v = await db.get("SELECT v.* FROM item_versions v JOIN items i ON i.id = v.item_id WHERE i.slug = 'contoso-leave'");
    await c.post(`/items/contoso-leave/versions/${v.id}/submit`, {}, '/items/contoso-leave/edit');
    assert.equal((await db.get('SELECT status FROM item_versions WHERE id = ?', [v.id])).status, 'in_review');

    S.config.verify = { runner: { url: 'https://runner.test', token: 'runner-token' }, summary: { url: 'https://summary.test', token: 'summary-token' } };
    await S.settings.set('store.test_products', '0.3.0');
    await runVerify(S, fake);
    const rows = async () => Object.fromEntries((await db.all('SELECT kind, status FROM version_verifications WHERE version_id = ?', [v.id])).map((r) => [r.kind, r.status]));
    assert.deepEqual(await rows(), { tests: 'running', summary: 'running' }, 'a template: no build');
    const sent = calls.filter((x) => x.method === 'POST' && x.body.item.slug === 'contoso-leave');
    const testsJob = sent.find((x) => x.body.kind === 'tests');
    assert.equal(testsJob.host, 'runner.test');
    assert.equal(testsJob.auth, 'Bearer runner-token');
    assert.deepEqual(testsJob.body.products, ['0.3.0']);
    assert.equal(createHash('sha256').update(Buffer.from(testsJob.body.file.base64, 'base64')).digest('hex'), v.sha256, 'the uploaded file itself');
    assert.equal(sent.find((x) => x.body.kind === 'summary').auth, 'Bearer summary-token');

    // still running: the reviews go on, final approval waits
    await reviewAndApprove(v.id);
    assert.equal((await db.get('SELECT status FROM item_versions WHERE id = ?', [v.id])).status, 'in_review');
    const rv = await signedIn('rev@x.test');
    const ad = await signedIn('admin@x.test');
    assert.match(await (await ad.go(`/review/versions/${v.id}`)).text(), /Waiting for: test matrix/);
    // the test run fails: still held, the page says why and shows each product
    await runVerify(S, fake);
    assert.deepEqual(await rows(), { tests: 'failed', summary: 'passed' });
    const page = await (await ad.go(`/review/versions/${v.id}`)).text();
    assert.match(page, /Test matrix/);
    assert.match(page, /Step 2 stopped on 0\.3\.0\./);
    assert.match(page, /Files leave requests from a mailbox into a workbook\./);
    assert.match(page, /Test matrix: failed/);
    await reviewAndApprove(v.id);
    assert.equal((await db.get('SELECT status FROM item_versions WHERE id = ?', [v.id])).status, 'in_review');
    // run again after the fix: passes, approval goes through
    assert.equal((await (await signedIn('o@other.test')).post(`/review/versions/${v.id}/verify/tests`, {}, '/')).status, 403, 'reviewers only');
    await rv.post(`/review/versions/${v.id}/verify/tests`, {}, `/review/versions/${v.id}`);
    assert.equal((await rows()).tests, 'queued');
    tests = 'passed';
    await runVerify(S, fake);
    await runVerify(S, fake);
    assert.equal((await rows()).tests, 'passed');
    await reviewAndApprove(v.id);
    assert.equal((await db.get('SELECT status FROM item_versions WHERE id = ?', [v.id])).status, 'approved');
    // the item page: the summary in plain words and the products on the trust card
    const item = await (await signedIn('colleague@contoso.test')).go('/items/contoso-leave');
    const text = await item.text();
    assert.match(text, /In plain words/);
    assert.match(text, /What it touches:<\/strong> mail; Excel files/);
    assert.match(text, /Tested on:<\/strong> 0\.3\.0/);
    // a service that does not answer: tried again, then marked so a reviewer can run it again
    const dead = async () => { throw new Error('connection refused'); };
    await c.upload('/items/contoso-leave/versions', '/items/contoso-leave/edit', { version: '1.1.0' }, JSON.stringify(bundle([flow('leave2')])), 'b.json');
    const v2 = await db.get("SELECT v.* FROM item_versions v JOIN items i ON i.id = v.item_id WHERE i.slug = 'contoso-leave' AND v.version = '1.1.0'");
    await c.post(`/items/contoso-leave/versions/${v2.id}/submit`, {}, '/items/contoso-leave/edit');
    for (let n = 0; n < 5; n++) await runVerify(S, dead);
    const gaveUp = await db.get("SELECT status, attempts FROM version_verifications WHERE version_id = ? AND kind = 'tests'", [v2.id]);
    assert.deepEqual({ ...gaveUp }, { status: 'error', attempts: 5 });
  } finally {
    S.config.verify = before;
    await S.settings.set('store.test_products', '');
  }
});

test('similarity: the same agents in another publisher\'s item are flagged; the publisher confirms the rights to send it', async () => {
  const mine = fingerprints('template', { agents: [{ sha256: 'a' }, { sha256: 'b' }] }, 'x');
  const found = matches(mine, [
    { item_id: 1, slug: 'one', name: 'One', publisher_name: 'P', prints: ['agent:a'] },
    { item_id: 1, slug: 'one', name: 'One', publisher_name: 'P', prints: ['agent:b'] },
    { item_id: 2, slug: 'two', name: 'Two', publisher_name: 'Q', prints: ['agent:z'] },
  ]);
  assert.deepEqual(found, [{ slug: 'one', name: 'One', publisher_name: 'P', shared: 2, of: 2 }], 'versions of one item merged');
  assert.deepEqual(fingerprints('toolkit', { class: 'a.B' }, 'f'), ['file:f', 'class:a.B']);

  const m = await signedIn('m@acme.test');
  await m.post('/publish/new/acme/template', { name: 'Payroll copy', slug: 'payroll-copy', summary: 'Checks payroll.', category: 'finance', licence: 'free-change', support: 'help@acme.test', source_url: 'https://git.acme.test/p' }, '/publish/new/acme/template');
  await m.upload('/items/payroll-copy/versions', '/items/payroll-copy/edit', { version: '1.0.0' }, JSON.stringify(bundle([flow('payroll')])), 'b.json');
  const v = await db.get("SELECT v.* FROM item_versions v JOIN items i ON i.id = v.item_id WHERE i.slug = 'payroll-copy'");
  const warn = JSON.parse(v.checks).find((c) => c.code === 'similar');
  assert.ok(warn, 'flagged');
  assert.match(warn.text, /a company's private item by a private publisher \(1 of 1\)/, 'a private item is not named');
  assert.doesNotMatch(warn.text, /Contoso/);
  assert.match(await (await m.go('/items/payroll-copy/edit')).text(), /I hold the rights/);
  await m.post(`/items/payroll-copy/versions/${v.id}/submit`, {}, '/items/payroll-copy/edit');
  assert.equal((await db.get('SELECT status FROM item_versions WHERE id = ?', [v.id])).status, 'draft', 'not without the confirmation');
  await m.post(`/items/payroll-copy/versions/${v.id}/submit`, { rights: 'on' }, '/items/payroll-copy/edit');
  const sent = await db.get('SELECT status, rights_confirmed_at, risk FROM item_versions WHERE id = ?', [v.id]);
  assert.equal(sent.status, 'in_review');
  assert.ok(sent.rights_confirmed_at);
  assert.match(sent.risk, /another publisher's item \(\+15\)/);
  assert.match(await (await (await signedIn('rev@x.test')).go(`/review/versions/${v.id}`)).text(), /confirmed they hold the rights/);
  // the same publisher's own items never count
  await m.upload('/items/payroll-copy/versions', '/items/payroll-copy/edit', { version: '1.0.1' }, JSON.stringify(bundle([flow('payroll')])), 'b.json');
  const v2 = await db.get("SELECT v.checks FROM item_versions v JOIN items i ON i.id = v.item_id WHERE i.slug = 'payroll-copy' AND v.version = '1.0.1'");
  assert.equal(JSON.parse(v2.checks).filter((c) => c.code === 'similar').length, 1, 'still the other publisher only');
});

test('library checks: libraries in a toolkit are listed; a blocked version fails, a newer one passes; licences to check are flagged', async () => {
  const blocked = parseBlocked(['org.apache.logging.log4j:log4j-core < 2.17.1 — Log4Shell', '*:snakeyaml < 2.0', 'not a rule']);
  assert.deepEqual(blocked.map((x) => [x.group, x.artifact, x.below, x.reason]), [['org.apache.logging.log4j', 'log4j-core', '2.17.1', 'Log4Shell'], ['*', 'snakeyaml', '2.0', null]]);
  const pom = (g, a, v) => ({ name: `META-INF/maven/${g}/${a}/pom.properties`, data: `groupId=${g}\nartifactId=${a}\nversion=${v}\n` });
  const pub = { slug: 'acme', public_key: acme.pub };
  const old = checkToolkit(jar('acme', acme.privateKey, { extra: [pom('org.apache.logging.log4j', 'log4j-core', '2.14.1'), { name: 'lib/snakeyaml-1.33.jar', data: 'x' }, { name: 'META-INF/LICENSE', data: 'GNU GENERAL PUBLIC LICENSE Version 3' }] }), pub, { blocked });
  const errors = old.results.filter((r) => r.level === 'error').map((r) => r.text);
  assert.equal(errors.length, 2);
  assert.match(errors[0], /log4j-core 2\.14\.1 has a known security problem \(Log4Shell\)\. Use 2\.17\.1 or later/);
  assert.match(errors[1], /snakeyaml 1\.33/);
  assert.ok(old.results.some((r) => r.level === 'warning' && /GPL \(META-INF\/LICENSE\)/.test(r.text)));
  assert.deepEqual(old.manifest.libraries.map((l) => `${l.artifact} ${l.version}`), ['log4j-core 2.14.1', 'snakeyaml 1.33']);
  const fine = checkToolkit(jar('acme', acme.privateKey, { extra: [pom('org.apache.logging.log4j', 'log4j-core', '2.17.2'), { name: 'META-INF/LICENSE', data: 'GNU LESSER GENERAL PUBLIC LICENSE' }] }), pub, { blocked });
  assert.equal(fine.results.filter((r) => r.level !== 'info').length, 0, 'a newer version and the LGPL pass');
  // the store's own list is used on upload
  assert.ok((await S.lists.items('store_blocked_libraries')).some((x) => /log4j-core < 2\.17\.1/.test(x.label)));
});

test('customer and community publishers: never the Fast lane; a community developer\'s first version goes Deep', () => {
  const clean = { kind: 'template', warnings: 0, undeclared: [], risky: [], source: true, newHosts: false };
  assert.equal(assessRisk({ ...clean, tier: 'first-party', hasApproved: true }).lane, 'fast');
  assert.equal(assessRisk({ ...clean, tier: 'customer', hasApproved: true }).lane, 'standard');
  assert.equal(assessRisk({ ...clean, tier: 'community', hasApproved: true }).lane, 'standard');
  const first = assessRisk({ ...clean, tier: 'community', hasApproved: false });
  assert.equal(first.lane, 'deep');
  assert.match(first.reasons.at(-1), /first version/);
});

test('company store: with "approved items only", a company\'s people download only what its store admin approved and its own items', async () => {
  const org = (await db.get("SELECT id FROM organisations WHERE name = 'Contoso Test Ltd'")).id;
  P.compadmin = await person('storeadmin@contoso.test', 'member', ['member', 'company_store_admin']);
  await db.run('UPDATE users SET org_id = ? WHERE id = ?', [org, P.compadmin]);
  const ca = await signedIn('storeadmin@contoso.test');
  const col = await signedIn('colleague@contoso.test');
  const live = await db.get("SELECT i.*, v.version FROM items i JOIN item_versions v ON v.id = i.live_version_id WHERE i.slug = 'invoice-reader'");
  assert.ok(live, 'a public live item');
  const dl = (j, slug, version) => j.go(`/items/${slug}/versions/${version}/download`);
  // open: nothing changes
  assert.equal((await dl(col, live.slug, live.version)).status, 200);
  assert.equal((await col.go('/company/store')).status, 403, 'only the company store admin');
  await ca.post('/company/store/mode', { mode: 'approved' }, '/company/store');
  assert.equal((await dl(col, live.slug, live.version)).status, 403);
  const page = await (await col.go(`/items/${live.slug}`)).text();
  assert.match(page, /allows only the items its store admin approved/);
  assert.doesNotMatch(page, new RegExp(`/items/${live.slug}/versions/${live.version}/download"`));
  // the company's own private items stay open; people outside the company are not limited
  assert.equal((await dl(col, 'contoso-payroll', '1.0.0')).status, 200);
  assert.equal((await dl(await signedIn('o@other.test'), live.slug, live.version)).status, 200);
  // approved by the admin (from the item page): then allowed; the approval is logged
  assert.match(await (await ca.go(`/items/${live.slug}`)).text(), /Approve for my company/);
  await ca.post(`/company/store/items/${live.id}`, { approve: 'yes', back: `/items/${live.slug}` }, `/items/${live.slug}`);
  assert.equal((await dl(col, live.slug, live.version)).status, 200);
  assert.match(await (await ca.go('/company/store')).text(), /1 item approved/);
  assert.ok(await db.get("SELECT id FROM audit_log WHERE action = 'company.item_approve'"));
  await ca.post(`/company/store/items/${live.id}`, { approve: 'no' }, '/company/store');
  assert.equal((await dl(col, live.slug, live.version)).status, 403);
  await ca.post('/company/store/mode', { mode: 'open' }, '/company/store');
  assert.equal((await dl(col, live.slug, live.version)).status, 200);
});

test('ratings: only people who downloaded rate, once each; the publisher replies; a reviewer hides one; the item keeps the average', async () => {
  const item = await db.get("SELECT i.*, v.version FROM items i JOIN item_versions v ON v.id = i.live_version_id WHERE i.slug = 'invoice-reader'");
  P.rater = await person('rater@x.test', 'member', ['member']);
  const plain = await signedIn('rater@x.test');
  await plain.post(`/items/${item.slug}/ratings`, { stars: '5' }, `/items/${item.slug}`);
  assert.equal((await db.get('SELECT COUNT(*) AS n FROM item_ratings WHERE item_id = ?', [item.id])).n, 0, 'not before downloading');
  assert.match(await (await plain.go(`/items/${item.slug}`)).text(), /Download the item to rate it/);
  await plain.go(`/items/${item.slug}/versions/${item.version}/download`);
  await plain.post(`/items/${item.slug}/ratings`, { stars: '4', title: 'Saves time', body: 'Reads our invoices well.' }, `/items/${item.slug}`);
  await plain.post(`/items/${item.slug}/ratings`, { stars: '2', title: 'Changed my mind' }, `/items/${item.slug}`);
  const other = await signedIn('o@other.test');
  await other.go(`/items/${item.slug}/versions/${item.version}/download`);
  await other.post(`/items/${item.slug}/ratings`, { stars: '5', title: 'Great' }, `/items/${item.slug}`);
  await other.post(`/items/${item.slug}/ratings`, { stars: '9' }, `/items/${item.slug}`);
  let it = await db.get('SELECT rating_avg, rating_count FROM items WHERE id = ?', [item.id]);
  assert.deepEqual([Number(it.rating_avg), Number(it.rating_count)], [3.5, 2], 'one per person, the change counts, 9 stars refused');
  // the publisher: cannot rate their own item, replies
  const m = await signedIn('m@acme.test');
  await m.go(`/items/${item.slug}/versions/${item.version}/download`);
  await m.post(`/items/${item.slug}/ratings`, { stars: '5' }, `/items/${item.slug}`);
  assert.equal((await db.get('SELECT COUNT(*) AS n FROM item_ratings WHERE item_id = ?', [item.id])).n, 2);
  const mine = await db.get('SELECT id FROM item_ratings WHERE item_id = ? AND user_id = ?', [item.id, P.rater]);
  await m.post(`/items/${item.slug}/ratings/${mine.id}/reply`, { reply: 'Thanks, fixed in 1.2.' }, `/items/${item.slug}`);
  assert.equal((await plain.post(`/items/${item.slug}/ratings/${mine.id}/reply`, { reply: 'me' }, `/items/${item.slug}`)).status, 403);
  const page = await (await fetch(`${base}/items/${item.slug}`)).text();
  assert.match(page, /Changed my mind/);
  assert.match(page, /Reply from the publisher/);
  assert.match(page, /Thanks, fixed in 1\.2\./);
  assert.match(page, /3\.5 \(2\)/);
  assert.equal((await db.get("SELECT COUNT(*) AS n FROM mail_outbox WHERE template = 'rating.new' AND to_addr = 'm@acme.test'")).n, 2, 'the publisher hears of each new rating, not of changes');
  // a reviewer hides one with a reason; the average follows; members cannot hide
  assert.equal((await other.post(`/items/${item.slug}/ratings/${mine.id}/hide`, { hide: 'yes', reason: 'x' }, `/items/${item.slug}`)).status, 403);
  const rv = await signedIn('rev@x.test');
  await rv.post(`/items/${item.slug}/ratings/${mine.id}/hide`, { hide: 'yes', reason: '' }, `/items/${item.slug}`);
  assert.equal((await db.get('SELECT status FROM item_ratings WHERE id = ?', [mine.id])).status, 'shown', 'a reason is needed');
  await rv.post(`/items/${item.slug}/ratings/${mine.id}/hide`, { hide: 'yes', reason: 'Personal data in the text' }, `/items/${item.slug}`);
  it = await db.get('SELECT rating_avg, rating_count FROM items WHERE id = ?', [item.id]);
  assert.deepEqual([Number(it.rating_avg), Number(it.rating_count)], [5, 1]);
  assert.doesNotMatch(await (await fetch(`${base}/items/${item.slug}`)).text(), /Changed my mind/);
  assert.match(await (await plain.go(`/items/${item.slug}`)).text(), /Changed my mind/, 'the writer still sees their own, marked hidden');
  // the card in the lists shows the average
  assert.match(await (await fetch(`${base}/publishers/acme`)).text(), /5\.0 \(1\)/);
  assert.match(await (await fetch(`${base}/items?q=invoice+reader`)).text(), /5\.0 \(1\)/, 'and the browse table');
});

test('publisher reputation: badges for regular updates, quick replies and certified developers', async () => {
  const at = Date.parse('2026-12-14T00:00:00Z');
  const days = (n) => new Date(at - n * 86400000).toISOString();
  assert.deepEqual(reputation({ approved: [days(200), days(30)], at }), ['updates']);
  assert.deepEqual(reputation({ approved: [days(200), days(150)], at }), [], 'the latest is too old');
  assert.deepEqual(reputation({ approved: [days(30)], at }), [], 'one version is not a rhythm');
  const quick = [1, 2, 3].map((n) => ({ created_at: days(n + 10), reply_at: days(n + 9) }));
  assert.deepEqual(reputation({ reviews: quick, at }), ['replies']);
  assert.deepEqual(reputation({ reviews: [...quick, { created_at: days(5) }, { created_at: days(6) }], at }), [], 'three of five answered is too few');
  assert.deepEqual(reputation({ reviews: quick.map((r) => ({ ...r, reply_at: days(1) })), at }), [], 'slow replies');
  assert.deepEqual(reputation({ certified: true, at }), ['certified']);
  // certified by the store, shown on the publisher and item pages; not by the publisher
  const p = await db.get("SELECT id FROM publishers WHERE slug = 'acme'");
  const m = await signedIn('m@acme.test');
  assert.equal((await m.post(`/review/publishers/${p.id}/certified`, { certified: 'yes' }, '/publish')).status, 403);
  await (await signedIn('admin@x.test')).post(`/review/publishers/${p.id}/certified`, { certified: 'yes' }, `/review/publishers/${p.id}`);
  assert.match(await (await fetch(`${base}/publishers/acme`)).text(), /Certified developer/);
  assert.match(await (await fetch(`${base}/items/invoice-reader`)).text(), /Certified developer/);
  assert.ok(await db.get("SELECT id FROM audit_log WHERE action = 'publisher.certify'"));
});

test('collections: staff make one; anyone sees it; Download all gives each item the person may have, counted as downloads', async () => {
  const ad = await signedIn('admin@x.test');
  assert.equal((await (await signedIn('m@acme.test')).go('/review/collections')).status, 403);
  await ad.post('/review/collections', { name: 'Month-end close', slug: 'month-end-close', summary: 'Close the books faster.' }, '/review/collections');
  const c = await db.get("SELECT * FROM collections WHERE slug = 'month-end-close'");
  for (const [item, sort] of [['invoice-reader', '1'], ['contoso-payroll', '2'], ['no-such-item', '3']]) await ad.post(`/review/collections/${c.id}/items`, { item, sort }, `/review/collections/${c.id}`);
  assert.equal((await db.get('SELECT COUNT(*) AS n FROM collection_items WHERE collection_id = ?', [c.id])).n, 2);
  assert.equal((await fetch(`${base}/collections/month-end-close`)).status, 404, 'a draft is for staff');
  await ad.post(`/review/collections/${c.id}`, { name: 'Month-end close', summary: 'Close the books faster.', description: 'Reads invoices and checks payroll.', status: 'published', sort: '1' }, `/review/collections/${c.id}`);
  const list = await (await fetch(`${base}/collections`)).text();
  assert.match(list, /Month-end close/);
  assert.match(list, /1 item</, 'the private item is not counted for the public');
  const pub = await (await fetch(`${base}/collections/month-end-close`)).text();
  assert.match(pub, /Invoice reader/);
  assert.doesNotMatch(pub, /Contoso payroll/);
  const inside = await (await (await signedIn('colleague@contoso.test')).go('/collections/month-end-close')).text();
  assert.match(inside, /Contoso payroll/, "the company's own people see its item");
  // download all: a zip with each file and the contents list; downloads counted
  const before = (await db.get("SELECT downloads FROM items WHERE slug = 'invoice-reader'")).downloads;
  const r = await (await signedIn('colleague@contoso.test')).go('/collections/month-end-close/download');
  assert.equal(r.status, 200);
  assert.equal(r.headers.get('content-type'), 'application/zip');
  const names = readZip(Buffer.from(await r.arrayBuffer())).map((e) => e.name).sort();
  assert.equal(names.length, 3);
  assert.ok(names.includes('CONTENTS.txt'));
  assert.ok(names.some((n) => /^invoice-reader-.*\.json$/.test(n)) && names.some((n) => /^contoso-payroll-1\.0\.0\.json$/.test(n)));
  assert.equal(Number((await db.get("SELECT downloads FROM items WHERE slug = 'invoice-reader'")).downloads), Number(before) + 1);
  const outsider = await (await signedIn('someone@fabrikam.test')).go('/collections/month-end-close/download');
  assert.deepEqual(readZip(Buffer.from(await outsider.arrayBuffer())).map((e) => e.name).filter((n) => n.startsWith('contoso')), [], 'never another company\'s item');
  assert.equal((await fetch(`${base}/collections/month-end-close/download`, { redirect: 'manual' })).status, 303, 'needs sign-in');
});

test('update channels: a Preview is offered beside the Stable version; Compare shows what changed', async () => {
  const d = diffVersions('template',
    { min_product: '0.2.0', manifest: { agents: [{ path: '/a', sha256: '1' }, { path: '/b', sha256: '2' }], actions: ['core/log'], hosts: [], toolkits: [] } },
    { min_product: '0.3.0', manifest: { agents: [{ path: '/a', sha256: '9' }, { path: '/c', sha256: '3' }], actions: ['core/log', 'ooa.file/delete_file'], hosts: ['api.acmerates.com'], toolkits: [] } },
    ['*/delete*']);
  assert.deepEqual(d.rows.map((r) => [r.what, r.added, r.removed, r.changed]), [
    ['Agents', ['/c'], ['/b'], ['/a']], ['Steps (actions)', ['ooa.file/delete_file'], [], []], ['Hosts it calls', ['api.acmerates.com'], [], []]]);
  assert.deepEqual(d.riskyAdded, ['ooa.file/delete_file']);
  assert.deepEqual(d.minProduct, { from: '0.2.0', to: '0.3.0' });
  const lib = diffVersions('toolkit', { manifest: { class: 'a.B', libraries: [{ group: 'g', artifact: 'x', version: '1' }] } }, { manifest: { class: 'a.B', libraries: [{ group: 'g', artifact: 'x', version: '2' }] } });
  assert.deepEqual(lib.rows[0].changed, ['g:x 1 \u2192 2']);

  const m = await signedIn('m@acme.test');
  const item = await db.get("SELECT * FROM items WHERE slug = 'invoice-reader'");
  const liveBefore = (await db.get('SELECT version FROM item_versions WHERE id = ?', [item.live_version_id])).version;
  const two = bundle([flow('reader'), { id: 'id-wait', name: 'wait', variables: [], steps: [{ id: 's1', action: 'core/wait', args: {} }] }]);
  await m.upload('/items/invoice-reader/versions', '/items/invoice-reader/edit', { version: '9.0.0', channel: 'preview', notes: 'Adds a waiting agent' }, JSON.stringify(two), 'b.json');
  const pv = await db.get("SELECT * FROM item_versions WHERE item_id = ? AND version = '9.0.0'", [item.id]);
  assert.equal(pv.channel, 'preview');
  await m.post(`/items/invoice-reader/versions/${pv.id}/submit`, { rights: 'on' }, '/items/invoice-reader/edit');
  await reviewAndApprove(pv.id);
  const after = await db.get('SELECT live_version_id, preview_version_id FROM items WHERE id = ?', [item.id]);
  assert.equal(after.live_version_id, item.live_version_id, 'a Preview does not replace the Stable version');
  assert.equal(after.preview_version_id, pv.id);
  const page = await (await m.go('/items/invoice-reader')).text();
  assert.match(page, /Try preview 9\.0\.0/);
  assert.match(page, new RegExp(`compare\\?from=${liveBefore.replace(/\./g, '\\.')}&amp;to=9\\.0\\.0`));
  const cmp = await (await fetch(`${base}/items/invoice-reader/compare?from=${liveBefore}&to=9.0.0`)).text();
  assert.match(cmp, /What changed from/);
  assert.match(cmp, /core\/wait/);
  assert.match(cmp, /Adds a waiting agent/);
  // drafts are compared only by the publisher and reviewers
  await m.upload('/items/invoice-reader/versions', '/items/invoice-reader/edit', { version: '9.1.0' }, JSON.stringify(two), 'b.json');
  assert.equal((await fetch(`${base}/items/invoice-reader/compare?from=9.0.0&to=9.1.0`)).status, 404);
  assert.equal((await m.go('/items/invoice-reader/compare?from=9.0.0&to=9.1.0')).status, 200);
  // a newer Stable version takes over and the older Preview is no longer offered
  const sv = await db.get("SELECT id FROM item_versions WHERE item_id = ? AND version = '9.1.0'", [item.id]);
  await m.post(`/items/invoice-reader/versions/${sv.id}/submit`, { rights: 'on' }, '/items/invoice-reader/edit');
  await reviewAndApprove(sv.id);
  const last = await db.get('SELECT live_version_id, preview_version_id FROM items WHERE id = ?', [item.id]);
  assert.deepEqual([last.live_version_id, last.preview_version_id], [sv.id, null]);
});
