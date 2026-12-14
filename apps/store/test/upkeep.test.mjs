// The publisher's and the catalogue team's upkeep that store.test.mjs does not reach: people added to and removed from
// a publisher, Publish new refused or sent on, toolkit ids that clash on edit, pictures removed, an item withdrawn by
// its publisher (versions in review go back to draft), and items taken out of a collection. Its own people, publisher
// and items (names starting with upk), so it can share the MySQL test database with the other files; runs after
// store.test.mjs (file names in order) and takes its rows away at the end.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { createDb, now } from '@ooa-portals/portal-core/db.mjs';
import { createApp } from '@ooa-portals/portal-core/app.mjs';
import { hashPassword } from '@ooa-portals/portal-core/auth.mjs';
import { grantRoles } from '@ooa-portals/portal-core/modules/accounts.mjs';
import { modules } from '../src/modules/index.mjs';

const quiet = { info() {}, warn() {}, error(m) { if (!/job /.test(m)) console.error(m); } };
const PW = 'correct-horse-battery-9';
const PNG = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.alloc(64, 1)]);
let dir; let S; let db; let server; let base;
const P = {};

async function person(email, audience, roles) {
  const id = await db.insert('users', { email, name: email.split('@')[0], password_hash: await hashPassword(PW), status: 'active', audience, email_verified: 1, created_at: now() });
  await grantRoles(db, id, roles);
  return id;
}
const item = (slug, kind, extra = {}) => db.insert('items', { slug, kind, publisher_id: P.pub, name: `Upk ${slug}`, summary: 'An upkeep test item.', category: 'other', licence: 'free-change', support: 'help@upk.test', status: 'draft', downloads: 0, created_at: now(), updated_at: now(), ...extra });

before(async () => {
  dir = await mkdtemp(path.join(tmpdir(), 'ooa-store-upk-'));
  db = await createDb(process.env.TEST_DB === 'mysql'
    ? { dialect: 'mysql', host: process.env.DB_HOST ?? '127.0.0.1', port: Number(process.env.DB_PORT ?? 3306), user: process.env.DB_USER, password: process.env.DB_PASSWORD, database: process.env.DB_NAME }
    : { dialect: 'sqlite' });
  const config = { site: { id: 'store', name: 'ONEOFFICEAUTOMATION store', cookie: 'ooa_store', css: 'store.css', audiences: [['staff', 'Staff'], ['member', 'Members']] }, publicDir: path.resolve('public'), baseUrl: 'http://127.0.0.1:1', dataDir: dir };
  const made = await createApp({ db, config, modules, log: quiet });
  S = made.S;
  P.admin = await person('upk-admin@x.test', 'staff', ['admin']);
  P.owner = await person('upk-owner@upk.test', 'member', ['member', 'publisher']);
  P.helper = await person('upk-helper@upk.test', 'member', ['member']);
  P.stranger = await person('upk-stranger@else.test', 'member', ['member', 'publisher']);
  P.pub = await db.insert('publishers', { slug: 'upk-pub', name: 'Upk Publisher', status: 'approved', created_by: P.owner, created_at: now() });
  P.pending = await db.insert('publishers', { slug: 'upk-pending', name: 'Upk Pending', status: 'pending', created_by: P.owner, created_at: now() });
  await db.insert('publisher_members', { publisher_id: P.pub, user_id: P.owner, owner: 1, created_at: now() });
  await db.insert('publisher_members', { publisher_id: P.pending, user_id: P.owner, owner: 1, created_at: now() });
  await new Promise((ok) => { server = made.app.listen(0, '127.0.0.1', ok); });
  base = `http://127.0.0.1:${server.address().port}`;
  S.config.baseUrl = base;
});
after(async () => {
  server?.close();
  // take this file's rows away so the next files see the database as before
  const items = (await db.all("SELECT id FROM items WHERE slug LIKE 'upk-%'")).map((r) => r.id);
  for (const id of items) {
    await db.run('DELETE FROM item_images WHERE item_id = ?', [id]);
    await db.run('DELETE FROM item_versions WHERE item_id = ?', [id]);
    await db.run('DELETE FROM collection_items WHERE item_id = ?', [id]);
    await db.run('DELETE FROM item_tags WHERE item_id = ?', [id]);
  }
  await db.run("DELETE FROM items WHERE slug LIKE 'upk-%'");
  await db.run("DELETE FROM collections WHERE slug LIKE 'upk-%'");
  await db.run("DELETE FROM publisher_members WHERE publisher_id IN (SELECT id FROM publishers WHERE slug LIKE 'upk-%')");
  await db.run("DELETE FROM publishers WHERE slug LIKE 'upk-%'");
  await db.close();
  await rm(dir, { recursive: true, force: true });
});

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
const sessions = new Map();
async function signedIn(email) {
  if (sessions.has(email)) return sessions.get(email);
  const j = cookieJar();
  const r = await j.post('/signin', { email, password: PW });
  assert.equal(r.status, 303, `sign-in of ${email}`);
  sessions.set(email, j);
  return j;
}
const members = async () => (await db.all('SELECT user_id FROM publisher_members WHERE publisher_id = ? ORDER BY user_id', [P.pub])).map((r) => Number(r.user_id));

test('publisher people: the owner adds a person with an account (who may then publish) and removes them, never themselves', async () => {
  const o = await signedIn('upk-owner@upk.test');
  const manage = '/publishers/upk-pub/manage';
  await o.post('/publishers/upk-pub/members', { email: 'nobody@upk.test' }, manage);
  assert.match(await o.flash(manage), /No active account has that e-mail address/);
  await o.post('/publishers/upk-pub/members', { email: 'UPK-Helper@upk.test' }, manage);
  assert.match(await o.flash(manage), /upk-helper added/);
  assert.deepEqual(await members(), [P.owner, P.helper].sort((a, b) => a - b));
  assert.ok(await db.get("SELECT ur.user_id FROM user_roles ur JOIN roles r ON r.id = ur.role_id WHERE ur.user_id = ? AND r.code = 'publisher'", [P.helper]), 'an approved publisher: the person gets the publisher role');
  await o.post('/publishers/upk-pub/members', { email: 'upk-helper@upk.test' }, manage);
  assert.equal((await members()).length, 2, 'added twice: still one row');
  assert.ok(await db.get("SELECT id FROM audit_log WHERE action = 'publisher.member_add' AND object_id = ?", [String(P.pub)]));

  // the helper is a member, not an owner: may not change the people
  const h = await signedIn('upk-helper@upk.test');
  assert.equal((await h.post(`/publishers/upk-pub/members/${P.owner}/remove`, {}, '/publishers/upk-pub/manage')).status, 403);
  // someone of another publisher may not either; an unknown publisher is not found
  const s = await signedIn('upk-stranger@else.test');
  assert.equal((await s.post('/publishers/upk-pub/members', { email: 'upk-stranger@else.test' }, '/')).status, 403);
  assert.equal((await o.post('/publishers/upk-none/members/1/remove', {}, manage)).status, 404);

  await o.post(`/publishers/upk-pub/members/${P.owner}/remove`, {}, manage);
  assert.match(await o.flash(manage), /cannot remove yourself/);
  await o.post(`/publishers/upk-pub/members/${P.helper}/remove`, {}, manage);
  assert.match(await o.flash(manage), /Removed/);
  assert.deepEqual(await members(), [P.owner]);
  assert.ok(await db.get("SELECT id FROM audit_log WHERE action = 'publisher.member_remove' AND object_id = ?", [String(P.pub)]));
});

test('Publish new: only for an approved publisher the person publishes for; an unknown kind becomes a template', async () => {
  const o = await signedIn('upk-owner@upk.test');
  let r = await o.post('/publish/new', { publisher_id: String(P.pub), kind: 'toolkit' }, '/publish');
  assert.equal(r.status, 303);
  assert.equal(r.headers.get('location'), '/publish/new/upk-pub/toolkit');
  r = await o.post('/publish/new', { publisher_id: String(P.pub), kind: 'spaceship' }, '/publish');
  assert.equal(r.headers.get('location'), '/publish/new/upk-pub/template');
  assert.equal((await o.post('/publish/new', { publisher_id: String(P.pending), kind: 'template' }, '/publish')).status, 403, 'not approved');
  const s = await signedIn('upk-stranger@else.test');
  assert.equal((await s.post('/publish/new', { publisher_id: String(P.pub), kind: 'template' }, '/publish')).status, 403, 'not one of its people');
});

test('editing a toolkit: an id that another item has is refused; its own id is kept', async () => {
  await item('upk-tk1', 'toolkit', { toolkit_id: 'upk_pub.one' });
  await item('upk-tk2', 'toolkit', { toolkit_id: 'upk_pub.two' });
  const o = await signedIn('upk-owner@upk.test');
  const listing = { name: 'Upk toolkit two', summary: 'Second toolkit.', category: 'other', licence: 'free-change', support: 'help@upk.test' };
  await o.post('/items/upk-tk2/edit', { ...listing, toolkit_id: 'upk_pub.one' }, '/items/upk-tk2/edit');
  assert.match(await o.flash('/items/upk-tk2/edit'), /Toolkit upk_pub\.one already has an item/);
  assert.equal((await db.get("SELECT toolkit_id FROM items WHERE slug = 'upk-tk2'")).toolkit_id, 'upk_pub.two');
  await o.post('/items/upk-tk2/edit', { ...listing, toolkit_id: 'upk_pub.two' }, '/items/upk-tk2/edit');
  const t = await db.get("SELECT * FROM items WHERE slug = 'upk-tk2'");
  assert.equal(t.name, 'Upk toolkit two');
  assert.equal(t.toolkit_id, 'upk_pub.two');
});

test('pictures: the publisher removes one; another item\'s picture is left alone', async () => {
  await item('upk-pic', 'template');
  await item('upk-pic2', 'template');
  const o = await signedIn('upk-owner@upk.test');
  for (const slug of ['upk-pic', 'upk-pic2']) {
    const r = await o.upload(`/items/${slug}/images`, `/items/${slug}/edit`, { caption: 'Shot' }, PNG, 'shot.png');
    assert.equal(r.status, 303);
  }
  const mine = await db.get("SELECT im.id FROM item_images im JOIN items i ON i.id = im.item_id WHERE i.slug = 'upk-pic'");
  const theirs = await db.get("SELECT im.id FROM item_images im JOIN items i ON i.id = im.item_id WHERE i.slug = 'upk-pic2'");
  await o.post(`/items/upk-pic/images/${theirs.id}/delete`, {}, '/items/upk-pic/edit');
  assert.ok(await db.get('SELECT id FROM item_images WHERE id = ?', [theirs.id]), 'the id of another item\'s picture removes nothing');
  await o.post(`/items/upk-pic/images/${mine.id}/delete`, {}, '/items/upk-pic/edit');
  assert.equal(await db.get('SELECT id FROM item_images WHERE id = ?', [mine.id]), undefined);
  assert.match(await o.flash('/items/upk-pic/edit'), /Picture removed/);
  const s = await signedIn('upk-stranger@else.test');
  assert.equal((await s.post(`/items/upk-pic2/images/${theirs.id}/delete`, {}, '/')).status, 403);
  assert.equal((await o.post('/items/upk-none/images/1/delete', {}, '/items/upk-pic/edit')).status, 404);
});

test('withdrawal by the publisher: a reason is needed; versions in review go back to draft', async () => {
  const id = await item('upk-wd', 'template');
  const file = await db.get("SELECT im.file_id AS id FROM item_images im JOIN items i ON i.id = im.item_id WHERE i.slug = 'upk-pic2'");
  await db.insert('item_versions', { item_id: id, version: '1.0.0', file_id: file.id, sha256: 'a'.repeat(64), size: 1, file_name: 'x.json', status: 'in_review', created_at: now(), submitted_at: now() });
  const o = await signedIn('upk-owner@upk.test');
  await o.post('/items/upk-wd/withdraw', { reason: '' }, '/items/upk-wd/edit');
  assert.match(await o.flash('/items/upk-wd/edit'), /Give a reason/);
  assert.equal((await db.get('SELECT status FROM items WHERE id = ?', [id])).status, 'draft');
  await o.post('/items/upk-wd/withdraw', { reason: 'Replaced by a better one' }, '/items/upk-wd/edit');
  const it = await db.get('SELECT * FROM items WHERE id = ?', [id]);
  assert.equal(it.status, 'withdrawn');
  assert.equal(it.withdrawn_reason, 'Replaced by a better one');
  assert.equal((await db.get('SELECT status FROM item_versions WHERE item_id = ?', [id])).status, 'draft');
  assert.ok(await db.get("SELECT id FROM audit_log WHERE action = 'item.withdraw' AND object_id = ?", [String(id)]));
  const s = await signedIn('upk-stranger@else.test');
  assert.equal((await s.post('/items/upk-wd/withdraw', { reason: 'x' }, '/')).status, 403);
  assert.equal((await o.post('/items/upk-none/withdraw', { reason: 'x' }, '/items/upk-wd/edit')).status, 404);
});

test('collections: an item is taken out again; only the catalogue team may', async () => {
  const id = await item('upk-col', 'template');
  const a = await signedIn('upk-admin@x.test');
  await a.post('/review/collections', { name: 'Upk picks', slug: 'upk-picks', summary: 'Upkeep picks.' }, '/review/collections');
  const c = await db.get("SELECT id FROM collections WHERE slug = 'upk-picks'");
  await a.post(`/review/collections/${c.id}/items`, { item: 'upk-col' }, `/review/collections/${c.id}`);
  assert.ok(await db.get('SELECT id FROM collection_items WHERE collection_id = ? AND item_id = ?', [c.id, id]));
  const o = await signedIn('upk-owner@upk.test');
  assert.equal((await o.post(`/review/collections/${c.id}/items/${id}/remove`, {}, '/')).status, 403);
  await a.post(`/review/collections/${c.id}/items/${id}/remove`, {}, `/review/collections/${c.id}`);
  assert.equal(await db.get('SELECT id FROM collection_items WHERE collection_id = ? AND item_id = ?', [c.id, id]), undefined);
  assert.match(await a.flash(`/review/collections/${c.id}`), /Removed/);
  assert.ok(await db.get("SELECT id FROM audit_log WHERE action = 'collection.remove' AND object_id = ?", [String(c.id)]));
});
