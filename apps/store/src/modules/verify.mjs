// Verification (store phase 2): build from source, the test matrix and the plain-language summary of a version in
// review, done by outside services (lib/verify.mjs holds the rules and the protocol). Off until the server's settings
// file names a service: then a job hands each version in review to it, reads the answers back, and the review page
// shows them. A failed build or test run holds up final approval (setting store.verify_required).
import path from 'node:path';
import { readFile } from 'node:fs/promises';
import { need, int, notFound } from '@ooa-portals/portal-core/app.mjs';
import { now, table as tbl } from '@ooa-portals/portal-core/db.mjs';
import { KINDS, OPEN, MAX_ATTEMPTS, kindsFor, productsFor, readAnswer, client } from '../lib/verify.mjs';

/** The kinds that are on (setting not off). */
async function kindsOn(S) {
  return Object.fromEntries(await Promise.all(Object.entries(KINDS).map(async ([k, d]) => [k, (await S.settings.get(d.setting)) !== false])));
}

/**
 * One round: queue the kinds each version in review still needs, start the queued jobs, read the running ones.
 * fetchImpl stands in for fetch in the tests. Returns { queued, started, finished }.
 */
export async function runVerify(S, fetchImpl = fetch) {
  const db = S.db;
  const services = S.config.verify ?? {};
  const count = { queued: 0, started: 0, finished: 0 };
  if (!services.runner && !services.summary) return count;
  const on = await kindsOn(S);
  const inReview = await db.all("SELECT v.id, i.kind, i.source_url FROM item_versions v JOIN items i ON i.id = v.item_id WHERE v.status = 'in_review'");
  for (const v of inReview) {
    const have = new Set((await db.all('SELECT kind FROM version_verifications WHERE version_id = ?', [v.id])).map((r) => r.kind));
    for (const kind of kindsFor(services, on, v)) {
      if (have.has(kind)) continue;
      await db.insert('version_verifications', { version_id: v.id, kind, status: 'queued', attempts: 0, created_at: now(), updated_at: now() });
      count.queued++;
    }
  }
  const products = await S.settings.get('store.test_products');
  const open = await db.all(`SELECT r.*, v.version, v.sha256, v.min_product, v.notes, v.manifest, v.status AS version_status, f.path AS file_path,
    i.slug, i.name, i.kind AS item_kind, i.summary, i.description, i.source_url, i.declared_hosts, i.declared_data
    FROM version_verifications r JOIN item_versions v ON v.id = r.version_id JOIN items i ON i.id = v.item_id JOIN files f ON f.id = v.file_id
    WHERE r.status IN ('queued', 'running') ORDER BY r.id`);
  for (const r of open) {
    const service = services[KINDS[r.kind]?.service];
    if (!service) continue;
    const api = client(service, fetchImpl);
    try {
      if (r.status === 'queued') {
        if (r.version_status !== 'in_review') continue;
        const buf = await readFile(path.join(S.config.dataDir, 'files', r.file_path));
        const id = await api.start({
          kind: r.kind,
          item: { slug: r.slug, name: r.name, kind: r.item_kind, summary: r.summary, description: r.description, source_url: r.source_url, declared_hosts: r.declared_hosts, declared_data: r.declared_data },
          version: { version: r.version, sha256: r.sha256, min_product: r.min_product, notes: r.notes, manifest: r.manifest ? JSON.parse(r.manifest) : null },
          products: r.kind === 'tests' ? productsFor(products, r.min_product) : [],
          file: { name: `${r.slug}-${r.version}.${r.item_kind === 'toolkit' ? 'jar' : 'json'}`, base64: buf.toString('base64') },
        });
        await db.update('version_verifications', r.id, { status: 'running', job_id: id, updated_at: now() });
        count.started++;
      } else {
        const a = readAnswer(r.kind, await api.poll(r.job_id));
        if (a.status === 'running') continue;
        await db.update('version_verifications', r.id, { status: a.status, result: a, updated_at: now() });
        await S.audit(null, `verify.${a.status}`, 'item_version', r.version_id, { kind: r.kind, detail: a.detail });
        count.finished++;
      }
    } catch (e) {
      const attempts = Number(r.attempts ?? 0) + 1;
      const gaveUp = attempts >= MAX_ATTEMPTS;
      await db.update('version_verifications', r.id, { attempts, updated_at: now(), ...(gaveUp ? { status: 'error', result: { status: 'error', detail: `The service did not answer (${String(e.message).slice(0, 200)}).` } } : {}) });
    }
  }
  return count;
}

export const verifyModule = {
  id: 'verify',
  name: 'Verification services',
  depends: ['review'],
  migrations: [{
    id: '001',
    tables: [
      tbl('version_verifications', {
        id: 'id', version_id: 'ref!', kind: 'str:20!', status: "str:20!='queued'", job_id: 'str:100', attempts: 'int!=0', result: 'json', created_at: 'time!', updated_at: 'time!',
      }, { unique: [['version_id', 'kind']], indexes: [['status']] }),
    ],
  }],
  settings: [
    { key: 'store.verify_build', value: true, label: 'Build toolkits from their source code (when the runner is set up)', group: 'Store', type: 'bool' },
    { key: 'store.verify_tests', value: true, label: 'Run each version on the test product versions (when the runner is set up)', group: 'Store', type: 'bool' },
    { key: 'store.test_products', value: '', label: 'Product versions to test on, besides the version\'s own minimum (comma-separated)', group: 'Store', type: 'text' },
    { key: 'store.verify_summary', value: true, label: 'Write a plain-language summary of each version (when the summary service is set up)', group: 'Store', type: 'bool' },
    { key: 'store.verify_required', value: true, label: 'A failed build or test run holds up final approval', group: 'Store', type: 'bool' },
  ],
  jobs: [{ name: 'verify', every: 60000, run: (S) => runVerify(S) }],
  routes(r, S) {
    const db = S.db;
    // run one verification again (a service that could not run it, or after the publisher's source changed)
    r.post('/review/versions/:id/verify/:kind', need('items.review'), async (req, res) => {
      const ctx = req.ctx;
      const row = await db.get("SELECT r.* FROM version_verifications r JOIN item_versions v ON v.id = r.version_id WHERE r.version_id = ? AND r.kind = ? AND v.status = 'in_review'", [int(req.params.id), String(req.params.kind)]);
      if (!row) return notFound(ctx);
      const back = `/review/versions/${row.version_id}`;
      if (OPEN.includes(row.status)) return ctx.redirect(back, `${KINDS[row.kind].label} is running already.`, 'error');
      await db.update('version_verifications', row.id, { status: 'queued', job_id: null, attempts: 0, result: null, updated_at: now() });
      await ctx.audit('verify.again', 'item_version', row.version_id, { kind: row.kind });
      return ctx.redirect(back, `${KINDS[row.kind].label} runs again within a minute.`);
    });
  },
};
