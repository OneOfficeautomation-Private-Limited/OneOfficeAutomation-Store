// Fills a local database with sample people, a sample partner publisher and items for trying the store.
// Never run it against the server database. The sign-ins are written to data/sample-logins.txt (not committed).
// The sample publisher's signing key is made here and thrown away: it signs the sample toolkit only.
import { mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { randomBytes, generateKeyPairSync, sign, createHash } from 'node:crypto';
import { createDb, now } from '@ooa-portals/portal-core/db.mjs';
import { createApp } from '@ooa-portals/portal-core/app.mjs';
import { hashPassword } from '@ooa-portals/portal-core/auth.mjs';
import { grantRoles } from '@ooa-portals/portal-core/modules/accounts.mjs';
import { storeFiles } from '@ooa-portals/portal-core/files.mjs';
import { configFromEnv } from '../src/config.mjs';
import { modules } from '../src/modules/index.mjs';
import { checkTemplate, checkToolkit, bundleChecksum } from '../src/lib/checks.mjs';
import { writeZip } from '../src/lib/zip.mjs';
import { refreshLive } from '../src/modules/items.mjs';

const config = configFromEnv();
if (config.db.dialect !== 'sqlite') { console.error('Sample data goes only into a local SQLite database.'); process.exit(1); }
await mkdir(config.dataDir, { recursive: true });
const db = await createDb(config.db);
const { S } = await createApp({ db, config, modules, log: { info() {}, warn() {}, error: console.error } });
if (await db.get("SELECT id FROM users WHERE email LIKE '%@example.test' LIMIT 1")) { console.log('Sample data is already there.'); process.exit(0); }

const sha = (s) => createHash('sha256').update(s).digest('hex');
const password = `Sample-${randomBytes(6).toString('hex')}`;
const hash = await hashPassword(password);
const person = async (email, name, audience, roles) => {
  const id = await db.insert('users', { email, name, password_hash: hash, status: 'active', audience, email_verified: 1, created_at: now(), time_zone: 'UTC', locale: 'en' });
  await grantRoles(db, id, roles);
  return id;
};
const admin = await person('admin@example.test', 'Asha Admin', 'staff', ['admin']);
const reviewer = await person('reviewer@example.test', 'Rui Reviewer', 'staff', ['store_reviewer']);
const pubUser = await person('publisher@example.test', 'Pia Publisher', 'member', ['member', 'publisher']);
await person('member@example.test', 'Mo Member', 'member', ['member']);

const { publicKey, privateKey } = generateKeyPairSync('ed25519');
const pubKey = publicKey.export({ type: 'spki', format: 'der' }).toString('base64');
const ooa = (await db.get("SELECT id FROM publishers WHERE slug = 'oneofficeautomation'")).id;
await db.insert('publisher_members', { publisher_id: ooa, user_id: admin, owner: 1, created_at: now() });
const sample = await db.insert('publishers', { slug: 'sample-partner', name: 'Sample Partner Ltd', website: 'https://partner.example.test', about: 'A sample partner that publishes Excel and mail agents.', status: 'approved', tier: 'certified-partner', public_key: pubKey, created_by: pubUser, created_at: now(), decided_by: reviewer, decided_at: now() });
await db.insert('publisher_members', { publisher_id: sample, user_id: pubUser, owner: 1, created_at: now() });

const flow = (name, steps) => ({ id: `sample-${name.toLowerCase().replace(/\W+/g, '-')}`, name, variables: [{ name: 'inputFolder', type: 'string', default: 'C:\\Data\\In' }], steps });
const bundleOf = (flows) => {
  const agents = flows.map((f, n) => { const content = JSON.stringify(f, null, 2); return { path: `/Bots/Store samples/${f.name}`, bot_id: f.id, name: f.name, version: 1, production: true, included_as: 'chosen', sha256: sha(content), content }; });
  return Buffer.from(JSON.stringify({ format: 'ooa.bundle', format_version: 1, exported_at: new Date().toISOString(), exported_by: 'sample', source: 'Store samples', agents, checksum: bundleChecksum(agents) }, null, 2));
};
const tmp = path.join(config.dataDir, 'tmp');
await mkdir(tmp, { recursive: true });
const keep = async (buf, name) => {
  const t = path.join(tmp, `${Date.now()}-${randomBytes(4).toString('hex')}`);
  await writeFile(t, buf);
  const { kept } = await storeFiles(S, [{ name, mime: 'application/octet-stream', size: buf.length, sha256: sha(buf), tmp: t }], admin);
  return kept[0].id;
};
async function item(pub, kind, values, versions) {
  const id = await db.insert('items', { kind, publisher_id: pub, licence: 'free-change', support: 'support@example.test', status: 'draft', downloads: 0, created_at: now(), updated_at: now(), ...values });
  for (const v of versions) {
    const p = await db.get('SELECT * FROM publishers WHERE id = ?', [pub]);
    const checked = kind === 'toolkit' ? checkToolkit(v.file, p) : checkTemplate(v.file);
    const ok = v.status === 'approved';
    await db.insert('item_versions', {
      item_id: id, version: v.version, notes: v.notes ?? null, min_product: v.min ?? null, file_id: await keep(v.file, `${values.slug}.${kind === 'toolkit' ? 'jar' : 'json'}`),
      sha256: sha(v.file), size: v.file.length, file_name: `${values.slug}.${kind === 'toolkit' ? 'jar' : 'json'}`, status: v.status, checks: checked.results, manifest: checked.manifest,
      created_by: pubUser, created_at: now(), submitted_at: v.status === 'draft' ? null : now(), decided_by: ok ? reviewer : null, decided_at: ok ? now() : null,
    });
  }
  await refreshLive(db, id);
  if (values.downloads) await db.update('items', id, { downloads: values.downloads });
  return id;
}

await item(ooa, 'template', { slug: 'invoice-to-excel', name: 'Invoice lines to Excel', summary: 'Reads invoice files from a folder and writes their lines to a workbook.', category: 'finance', tags: 'invoices, excel', description: 'Watches a folder, reads each invoice with Document Automation and adds a row per line to a workbook.\n\nNeeds: a folder, a workbook, a document process for invoices.', downloads: 42 }, [
  { version: '1.0.0', min: '0.2.0', status: 'approved', notes: 'First version', file: bundleOf([flow('Invoice lines to Excel', [{ id: 's1', action: 'core/log', args: { text: 'Start' } }, { id: 's2', action: 'excel/open', args: { path: '$workbook' } }])]) },
  { version: '1.1.0', min: '0.2.0', status: 'approved', notes: 'Skips files already read', file: bundleOf([flow('Invoice lines to Excel', [{ id: 's1', action: 'core/log', args: { text: 'Start v1.1' } }, { id: 's2', action: 'excel/open', args: { path: '$workbook' } }])]) },
]);
await item(ooa, 'template', { slug: 'new-joiner-accounts', name: 'New joiner accounts', summary: 'Makes the accounts a new employee needs from one form.', category: 'human-resources', tags: 'onboarding', downloads: 17 }, [
  { version: '1.0.0', status: 'approved', file: bundleOf([flow('New joiner', [{ id: 's1', action: 'core/log', args: { text: 'Joiner' } }])]) },
]);
await item(sample, 'template', { slug: 'mail-triage', name: 'Mail triage', summary: 'Sorts a shared mailbox into folders by rules you set.', category: 'customer-service', tags: 'mail, outlook', downloads: 5, support: 'https://partner.example.test/help' }, [
  { version: '0.9.0', status: 'approved', file: bundleOf([flow('Mail triage', [{ id: 's1', action: 'core/log', args: { text: 'Mail' } }])]) },
  { version: '1.0.0', status: 'in_review', notes: 'Adds rules by sender', file: bundleOf([flow('Mail triage', [{ id: 's1', action: 'core/log', args: { text: 'Mail 1.0' } }])]) },
]);
const digest = sha('sample-partner:com.example.sample.PdfTools');
const jar = writeZip([
  { name: 'META-INF/MANIFEST.MF', data: 'Manifest-Version: 1.0\n' },
  { name: 'com/example/sample/PdfTools.class', data: Buffer.from([0xca, 0xfe, 0xba, 0xbe, 0, 0, 0, 52]) },
  { name: 'META-INF/ooa-toolkit.json', data: JSON.stringify({ class: 'com.example.sample.PdfTools', publisher: 'sample-partner', digest, signature: sign(null, Buffer.from(digest), privateKey).toString('base64') }) },
]);
await item(sample, 'toolkit', { slug: 'pdf-tools', name: 'PDF tools', summary: 'Split, join and stamp PDF files.', category: 'documents', toolkit_id: 'sample-partner.pdf', tags: 'pdf', downloads: 9 }, [
  { version: '1.0.0', min: '0.2.0', status: 'approved', file: jar },
]);
await item(sample, 'template', { slug: 'stock-check', name: 'Stock check', summary: 'Compares stock in two systems every morning.', category: 'operations' }, [
  { version: '0.1.0', status: 'draft', file: bundleOf([flow('Stock check', [{ id: 's1', action: 'core/log', args: { password: 'typed-in' } }])]) },
]);

await writeFile(path.join(config.dataDir, 'sample-logins.txt'), `Sample sign-ins (local only)\n${password}\nadmin@example.test, reviewer@example.test, publisher@example.test, member@example.test\n`);
console.log('Sample data added. Sign-ins: data/sample-logins.txt');
await db.close();
