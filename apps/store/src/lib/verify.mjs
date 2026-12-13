// Verification (store phase 2): work the store hands to outside services while a version is in review.
//  - build: a toolkit with its source code is built again from that source in a sandbox, and the result is compared
//    with the uploaded jar;
//  - tests: the item is imported and run on each chosen product version in a sandbox;
//  - summary: a plain-language account of what the item does, written by a model from the file and the listing.
// Each kind is a plug-in: it runs only when its service is set in the server's settings file (STORE_RUNNER_URL for
// build and tests, STORE_SUMMARY_URL for the summary, each with its token), so an installation without them works as
// before. The services are never the web server itself. The protocol (README, "Verification services"):
//   POST {url}/jobs   { kind, item, version, products, file: { name, base64 } }  ->  { id }
//   GET  {url}/jobs/{id}                                                        ->  { status, ... }
// status: running | passed | failed | error. A finished job may add detail (text), log_url, results
// ([{ product, status, note }] for tests) and summary, does, touches (for the summary).

export const KINDS = {
  build: { label: 'Built from source', service: 'runner', setting: 'store.verify_build', gate: true },
  tests: { label: 'Test matrix', service: 'runner', setting: 'store.verify_tests', gate: true },
  summary: { label: 'Plain-language summary', service: 'summary', setting: 'store.verify_summary', gate: false },
};
export const OPEN = ['queued', 'running'];
export const MAX_ATTEMPTS = 5;

/** The verification services from the environment: { runner, summary }, each { url, token } or null. */
export function servicesFromEnv(env = process.env) {
  const one = (url, token) => (url && /^https?:\/\//.test(url) ? { url: url.replace(/\/$/, ''), token: token || null } : null);
  return { runner: one(env.STORE_RUNNER_URL, env.STORE_RUNNER_TOKEN), summary: one(env.STORE_SUMMARY_URL, env.STORE_SUMMARY_TOKEN) };
}

/** Product versions for the test matrix, from the setting (comma-separated); the version's own minimum comes first. */
export function productsFor(setting, minProduct) {
  const list = String(setting ?? '').split(/[\s,]+/).map((s) => s.trim()).filter((s) => /^\d+(\.\d+){1,3}$/.test(s));
  return [...new Set([minProduct, ...list].filter(Boolean))];
}

/**
 * The kinds a version gets. services: servicesFromEnv(); on: { kind: setting value }; item: { kind, source_url }.
 * A kind runs when its service is set and its setting is not off; build only for a toolkit with source code.
 */
export function kindsFor(services, on, item) {
  return Object.entries(KINDS).filter(([k, d]) => services?.[d.service] && on?.[k] !== false && (k !== 'build' || (item.kind === 'toolkit' && item.source_url))).map(([k]) => k);
}

/** Why final approval must wait, or null. rows: the version's verifications. Only build and tests hold it up. */
export function verifyBlock(rows, { required = true } = {}) {
  if (!required) return null;
  const gate = rows.filter((r) => KINDS[r.kind]?.gate);
  const open = gate.filter((r) => OPEN.includes(r.status));
  if (open.length) return `Waiting for: ${open.map((r) => KINDS[r.kind].label.toLowerCase()).join(', ')}.`;
  const bad = gate.filter((r) => r.status === 'failed' || r.status === 'error');
  if (bad.length) return `${bad.map((r) => KINDS[r.kind].label).join(', ')}: ${bad.some((r) => r.status === 'failed') ? 'failed, so it goes back to the publisher' : 'could not run; run it again'}.`;
  return null;
}

/** A job's answer, cut down to what the store keeps. */
export function readAnswer(kind, a) {
  const status = ['running', 'passed', 'failed', 'error'].includes(a?.status) ? a.status : 'error';
  const text = (x, n) => (typeof x === 'string' ? x.slice(0, n) : null);
  const list = (x, n) => (Array.isArray(x) ? x.filter((s) => typeof s === 'string').slice(0, 20).map((s) => s.slice(0, n)) : []);
  const out = { status, detail: text(a?.detail, 4000) ?? (status === 'error' && !a?.status ? 'The service gave no status.' : null), log_url: /^https:\/\//.test(a?.log_url ?? '') ? text(a.log_url, 500) : null };
  if (kind === 'tests') out.results = (Array.isArray(a?.results) ? a.results : []).slice(0, 50).map((r) => ({ product: text(r?.product, 40), status: r?.status === 'passed' ? 'passed' : 'failed', note: text(r?.note, 500) }));
  if (kind === 'summary') Object.assign(out, { summary: text(a?.summary, 2000), does: list(a?.does, 300), touches: list(a?.touches, 300) });
  return out;
}

/** The service client: fetch is passed in so tests can stand in for it. */
export function client(service, fetchImpl = fetch) {
  const headers = { 'Content-Type': 'application/json', ...(service.token ? { Authorization: `Bearer ${service.token}` } : {}) };
  const call = async (method, p, body) => {
    const res = await fetchImpl(`${service.url}${p}`, { method, headers, body: body ? JSON.stringify(body) : undefined, signal: AbortSignal.timeout(30000), redirect: 'error' });
    if (!res.ok) throw new Error(`${method} ${p}: ${res.status}`);
    return res.json();
  };
  return {
    start: async (job) => { const a = await call('POST', '/jobs', job); if (!a?.id) throw new Error('POST /jobs: no id'); return String(a.id).slice(0, 100); },
    poll: (id) => call('GET', `/jobs/${encodeURIComponent(id)}`),
  };
}
