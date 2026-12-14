// The sample-data script as it is run by hand: only into a local SQLite database (it refuses MySQL, so it can never
// fill the server's database), made once (a second run changes nothing), sign-ins written to a file, only example.test
// addresses, and items whose checks match what they show (the signed toolkit passes, a typed password fails).
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdtemp, rm, readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createDb } from '@ooa-portals/portal-core/db.mjs';

const appDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
// Node 20 (the MySQL CI job) has no built-in SQLite, which the script needs
const noSqlite = await import('node:sqlite').then(() => false, () => true);
let dir;

/** Runs the script with only the given settings (none of the test run's settings leak in). */
const run = (env) => new Promise((ok) => {
  execFile(process.execPath, ['scripts/seed-sample.mjs'], { cwd: appDir, env: { PATH: process.env.PATH, ...env }, timeout: 120000 }, (err, stdout, stderr) => {
    ok({ code: err ? err.code : 0, stdout, stderr });
  });
});

before(async () => { dir = await mkdtemp(path.join(tmpdir(), 'ooa-store-seed-')); });
after(async () => { await rm(dir, { recursive: true, force: true }); });

test('refuses any database but a local SQLite file', async () => {
  const r = await run({ STORE_DATA_DIR: path.join(dir, 'never'), DB_DIALECT: 'mysql', DB_HOST: '127.0.0.1', DB_NAME: 'never_used' });
  assert.equal(r.code, 1);
  assert.match(r.stderr, /Sample data goes only into a local SQLite database/);
});

test('fills a local database once: people, publishers, items with their checks; the sign-ins in a file', { skip: noSqlite && 'no built-in SQLite in this Node version' }, async () => {
  const data = path.join(dir, 'data');
  const first = await run({ STORE_DATA_DIR: data });
  assert.equal(first.code, 0, first.stderr);
  assert.match(first.stdout, /Sample data added\. Sign-ins: data\/sample-logins\.txt/);
  const logins = await readFile(path.join(data, 'sample-logins.txt'), 'utf8');
  assert.match(logins, /^Sample-[0-9a-f]{12}$/m, 'a made-up password, different each time');
  assert.match(logins, /admin@example\.test, reviewer@example\.test, publisher@example\.test, member@example\.test/);

  const db = await createDb({ dialect: 'sqlite', file: path.join(data, 'store.sqlite') });
  try {
    const emails = (await db.all('SELECT email FROM users ORDER BY email')).map((r) => r.email);
    assert.deepEqual(emails, ['admin@example.test', 'member@example.test', 'publisher@example.test', 'reviewer@example.test']);
    assert.equal((await db.get("SELECT status FROM publishers WHERE slug = 'sample-partner'")).status, 'approved');
    const items = new Map((await db.all('SELECT slug, status, live_version_id FROM items')).map((r) => [r.slug, r]));
    assert.deepEqual([...items.keys()].sort(), ['invoice-to-excel', 'mail-triage', 'new-joiner-accounts', 'pdf-tools', 'stock-check']);
    for (const slug of ['invoice-to-excel', 'new-joiner-accounts', 'mail-triage', 'pdf-tools']) assert.ok(items.get(slug).live_version_id, `${slug} is live`);
    assert.equal(items.get('stock-check').live_version_id, null, 'only a draft: not live');
    const live = await db.get("SELECT v.version FROM items i JOIN item_versions v ON v.id = i.live_version_id WHERE i.slug = 'invoice-to-excel'");
    assert.equal(live.version, '1.1.0', 'the higher approved version is the current one');
    const checks = async (slug) => JSON.parse((await db.get('SELECT v.checks FROM item_versions v JOIN items i ON i.id = v.item_id WHERE i.slug = ? ORDER BY v.id DESC', [slug])).checks);
    const failed = (list) => list.filter((c) => c.level === 'error');
    assert.equal(failed(await checks('pdf-tools')).length, 0, 'the sample toolkit is signed with the sample publisher key');
    assert.ok(failed(await checks('stock-check')).length > 0, 'the typed password in the draft is caught');
  } finally { await db.close(); }

  const second = await run({ STORE_DATA_DIR: data });
  assert.equal(second.code, 0, second.stderr);
  assert.match(second.stdout, /Sample data is already there/);
  const again = await createDb({ dialect: 'sqlite', file: path.join(data, 'store.sqlite') });
  try {
    assert.equal(Number((await again.get('SELECT COUNT(*) AS n FROM users')).n), 4, 'nothing made twice');
  } finally { await again.close(); }
});
