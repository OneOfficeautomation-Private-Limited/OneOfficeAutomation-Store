// Automatic checks on what publishers upload, matching what the product itself checks when it installs:
//  - a template is an agent bundle as the product exports it (format "ooa.bundle"): each agent's SHA-256, the bundle
//    checksum, readable agents, and no passwords, tokens or keys typed into steps (the product's "hardcoded_secrets" rule);
//  - a toolkit is a jar signed with `ooa toolkit sign`: META-INF/ooa-toolkit.json names the class, the publisher, the
//    digest and an Ed25519 signature of the digest, which must check out with the publisher's registered key. (The product
//    also recomputes the digest from the class when it installs; that needs Java, so the store does not.)
//  - the template catalogue uploaded after signing on the vendor's PC: signed with the vendor key, and holding exactly
//    the approved templates.
// Each check gives results [{ level: 'error' | 'warning' | 'info', text }]; any error stops the version being sent for review.
import { createHash, createPublicKey, verify } from 'node:crypto';
import { readZip, ZipError } from './zip.mjs';
import { hostsIn } from './trust.mjs';

export const sha256 = (s) => createHash('sha256').update(s).digest('hex');

/** "1.2.3" style versions: numbers compared one by one; a missing part counts as 0. */
export const VERSION_RE = /^\d{1,6}(\.\d{1,6}){0,3}$/;
export function compareVersions(a, b) {
  const x = String(a).split('.').map(Number);
  const y = String(b).split('.').map(Number);
  for (let i = 0; i < Math.max(x.length, y.length); i++) {
    const d = (x[i] ?? 0) - (y[i] ?? 0);
    if (d) return d < 0 ? -1 : 1;
  }
  return 0;
}

/** The product's bundle checksum: SHA-256 of "path:version:sha256\n" for each agent, in order. */
export function bundleChecksum(agents) {
  return sha256(agents.map((a) => `${a.path}:${a.version}:${a.sha256}\n`).join(''));
}

/** Names that hold secrets (the product's CodeAnalysis.SECRET_NAME). */
export const SECRET_NAME = /(password|passwd|pwd|secret|token|api_?key|apikey|client_secret|private_key)/i;

/** Every step of a flow: anything with an "action", wherever it is nested (steps, children, branches, catch, subflows). */
export function stepsOf(node, out = []) {
  if (Array.isArray(node)) { for (const n of node) stepsOf(n, out); return out; }
  if (node && typeof node === 'object') {
    if (typeof node.action === 'string') out.push(node);
    for (const [k, v] of Object.entries(node)) if (k !== 'args' && v && typeof v === 'object') stepsOf(v, out);
  }
  return out;
}

/** Values typed into a step under a secret-looking name (a $variable or a vault credential is fine). */
function typedSecrets(args, prefix = '', out = []) {
  if (!args || typeof args !== 'object' || Array.isArray(args)) return out;
  for (const [k, v] of Object.entries(args)) {
    if (v && typeof v === 'object' && !Array.isArray(v)) { if (!('$credential' in v)) typedSecrets(v, `${prefix}${k}.`, out); continue; }
    if (typeof v === 'string' && v.trim() && !v.startsWith('$') && SECRET_NAME.test(k)) out.push(prefix + k);
  }
  return out;
}

/** Toolkits a flow uses: the part before "/" of each action, other than core. */
export function toolkitsOf(flow) {
  const ids = new Set();
  for (const s of stepsOf(flow)) { const i = s.action.indexOf('/'); if (i > 0 && !s.action.startsWith('core/')) ids.add(s.action.slice(0, i)); }
  return [...ids].sort();
}

/** Checks an uploaded template (an agent bundle file). Returns { results, manifest, bundle }. */
export function checkTemplate(buf) {
  const results = [];
  const err = (text) => results.push({ level: 'error', text });
  const warn = (text) => results.push({ level: 'warning', text });
  const info = (text) => results.push({ level: 'info', text });
  let bundle;
  try { bundle = JSON.parse(buf.toString('utf8').replace(/^﻿/, '')); } catch { err('The file is not JSON. Upload the file that Export gives (Build > Agents, Public tab).'); return { results, manifest: null }; }
  if (!bundle || bundle.format !== 'ooa.bundle' || !Array.isArray(bundle.agents)) { err('This is not an agent bundle (format "ooa.bundle"). Upload the file that Export gives.'); return { results, manifest: null }; }
  if (typeof bundle.format_version !== 'number' || bundle.format_version > 1) err('The bundle was made by a newer version of the product than the store knows (format_version).');
  if (!bundle.agents.length) err('The bundle holds no agents.');
  if (bundle.agents.length > 200) err('The bundle holds more than 200 agents.');
  const agents = [];
  const toolkits = new Set();
  const actions = new Set();
  const hosts = new Set();
  for (const a of bundle.agents) {
    const label = typeof a?.path === 'string' ? a.path : '(no path)';
    if (typeof a?.path !== 'string' || !a.path || typeof a.content !== 'string') { err(`Agent ${label}: path or content missing.`); continue; }
    if (sha256(a.content) !== a.sha256) err(`Agent ${label}: its content does not match its SHA-256 (it was changed after export).`);
    let flow;
    try { flow = JSON.parse(a.content); } catch { err(`Agent ${label}: the content is not readable.`); continue; }
    if (!Array.isArray(flow.steps)) warn(`Agent ${label}: no steps.`);
    for (const s of stepsOf(flow)) {
      for (const k of typedSecrets(s.args)) err(`Agent ${label}, step ${s.id ?? s.action}: "${k}" is typed into the step. Use a credential from the vault instead, then export again.`);
    }
    for (const v of Array.isArray(flow.variables) ? flow.variables : []) {
      if (v && typeof v.default === 'string' && v.default && SECRET_NAME.test(String(v.name))) err(`Agent ${label}: variable $${v.name} has a secret-looking default value. Make it a credential from the vault.`);
    }
    for (const t of toolkitsOf(flow)) toolkits.add(t);
    for (const s of stepsOf(flow)) actions.add(s.action);
    for (const h of hostsIn(a.content)) hosts.add(h);
    agents.push({ path: a.path, name: a.name ?? flow.name ?? a.path, version: a.version, sha256: a.sha256, includedAs: a.included_as ?? 'chosen' });
  }
  if (bundle.agents.every((a) => typeof a?.path === 'string') && bundleChecksum(bundle.agents) !== bundle.checksum) err('The bundle checksum does not match: the file was changed after export. Export it again.');
  const docProcesses = Array.isArray(bundle.document_processes) ? bundle.document_processes.length : 0;
  info(`${agents.length} agent${agents.length === 1 ? '' : 's'}${docProcesses ? `, ${docProcesses} document process${docProcesses === 1 ? '' : 'es'}` : ''}.`);
  if (toolkits.size) info(`Toolkits used: ${[...toolkits].join(', ')}.`);
  info(hosts.size ? `Calls these hosts: ${[...hosts].sort().join(', ')}.` : 'Calls no web address written in its steps.');
  if (docProcesses) warn('Document processes are kept in the download, but the signed catalogue (Get from Store) carries the agents only for now.');
  return { results, manifest: { agents, toolkits: [...toolkits], documentProcesses: docProcesses, source: String(bundle.source ?? '').slice(0, 200), actions: [...actions].sort(), hosts: [...hosts].sort() }, bundle };
}

/** A publisher key as `ooa toolkit keygen` writes it (Base64 X.509 Ed25519), or null. */
export function publicKeyOf(b64) {
  try {
    const k = createPublicKey({ key: Buffer.from(String(b64).trim(), 'base64'), format: 'der', type: 'spki' });
    return k.asymmetricKeyType === 'ed25519' ? k : null;
  } catch { return null; }
}
export const keyFingerprint = (b64) => sha256(Buffer.from(String(b64).trim(), 'base64')).slice(0, 16).replace(/(.{4})(?!$)/g, '$1 ');

/**
 * Known-bad library versions, from the list store_blocked_libraries: each label reads
 * "group:artifact < version — reason" (the group may be *; the reason is optional).
 */
export function parseBlocked(labels) {
  const out = [];
  for (const l of labels ?? []) {
    const m = /^\s*([^\s:]+):([^\s<]+)\s*<\s*(\d[\w.]*)\s*(?:(?:—|-{1,2})\s*(.+))?$/.exec(String(l));
    if (m) out.push({ group: m[1], artifact: m[2], below: m[3], reason: m[4]?.trim() || null });
  }
  return out;
}
const numericPart = (v) => /^\d+(\.\d+)*/.exec(String(v ?? ''))?.[0] ?? null;

/** The libraries inside a jar: Maven's pom.properties, then nested jars named artifact-version.jar. */
export function librariesIn(entries) {
  const libs = new Map();
  for (const e of entries) {
    const m = /^META-INF\/maven\/([^/]+)\/([^/]+)\/pom\.properties$/.exec(e.name);
    if (!m || e.size > 65536) continue;
    let text = '';
    try { text = e.read().toString('utf8'); } catch { continue; }
    const prop = (k) => new RegExp(`^${k}=(.*)$`, 'm').exec(text)?.[1]?.trim();
    const lib = { group: prop('groupId') ?? m[1], artifact: prop('artifactId') ?? m[2], version: prop('version') ?? null, from: e.name };
    libs.set(`${lib.group}:${lib.artifact}`, lib);
  }
  for (const e of entries) {
    const m = /(?:^|\/)([A-Za-z][\w.-]*?)-(\d[\w.-]*)\.jar$/.exec(e.name);
    if (!m || [...libs.values()].some((l) => l.artifact === m[1])) continue;
    libs.set(`*:${m[1]}`, { group: null, artifact: m[1], version: m[2], from: e.name });
  }
  return [...libs.values()].sort((a, b) => a.artifact.localeCompare(b.artifact));
}

/** Licences that may not fit an item given or sold through the store (found in a jar's licence files). */
const LICENCE_FLAGS = [['AGPL', /GNU AFFERO GENERAL PUBLIC LICENSE/i], ['GPL', /GNU GENERAL PUBLIC LICENSE/i], ['SSPL', /SERVER SIDE PUBLIC LICENSE/i]];
export function licenceFlags(entries) {
  const out = new Set();
  for (const e of entries) {
    if (!/(^|\/)(LICEN[CS]E|COPYING|NOTICE)[\w.-]*$/i.test(e.name) || e.size > 1048576) continue;
    let text = '';
    try { text = e.read().toString('utf8'); } catch { continue; }
    for (const [name, re] of LICENCE_FLAGS) if (re.test(text)) { out.add(`${name} (${e.name})`); break; }
  }
  return [...out];
}

/** Checks an uploaded toolkit jar against its publisher ({ slug, public_key }). Returns { results, manifest }.
 * blocked: parseBlocked(...) of the list store_blocked_libraries. */
export function checkToolkit(buf, publisher, { blocked = [] } = {}) {
  const results = [];
  const err = (text) => results.push({ level: 'error', text });
  const warn = (text) => results.push({ level: 'warning', text });
  const info = (text) => results.push({ level: 'info', text });
  let entries;
  try { entries = readZip(buf); } catch (e) { err(e instanceof ZipError ? e.message : 'The file is not a jar.'); return { results, manifest: null }; }
  const byName = new Map(entries.map((e) => [e.name, e]));
  const bad = entries.filter((e) => e.name.startsWith('/') || e.name.split(/[\\/]/).includes('..'));
  if (bad.length) err(`The jar has entries with unsafe paths (${bad.slice(0, 3).map((e) => e.name).join(', ')}).`);
  const desc = byName.get('META-INF/ooa-toolkit.json');
  if (!desc) { err('The jar is not signed: META-INF/ooa-toolkit.json is missing. Sign it with: ooa toolkit sign --jar FILE --class CLASS --key KEY'); return { results, manifest: null }; }
  let d;
  try { d = JSON.parse(desc.read().toString('utf8')); } catch (e) { err(`META-INF/ooa-toolkit.json is not readable (${e.message}).`); return { results, manifest: null }; }
  const cls = typeof d.class === 'string' ? d.class : '';
  if (!/^[A-Za-z_$][\w$]*(\.[A-Za-z_$][\w$]*)+$/.test(cls)) err('The jar does not name its toolkit class.');
  else if (!byName.has(`${cls.replace(/\./g, '/')}.class`)) err(`The toolkit class ${cls} is not in the jar.`);
  if (String(d.publisher).toLowerCase() === 'oneofficeautomation') err('The publisher name "oneofficeautomation" is reserved for the toolkits that come with the product. Sign it with your own publisher name.');
  if (d.publisher !== publisher.slug) err(`The jar is signed as publisher "${d.publisher}", not "${publisher.slug}". Sign it with this publisher's key.`);
  if (!/^[0-9a-f]{64}$/.test(String(d.digest ?? ''))) err('The jar has no valid digest.');
  if (!publisher.public_key) err('This publisher has no public key yet. Add it on the publisher page first.');
  else {
    const key = publicKeyOf(publisher.public_key);
    let ok = false;
    try { ok = Boolean(key) && verify(null, Buffer.from(String(d.digest), 'utf8'), key, Buffer.from(String(d.signature ?? ''), 'base64')); } catch { ok = false; }
    if (!ok) err("The signature does not check out with the publisher's key: the jar was changed after signing, or signed with another key.");
    else info(`Signed by ${publisher.slug} (key ${keyFingerprint(publisher.public_key)}).`);
  }
  const classes = entries.filter((e) => e.name.endsWith('.class')).length;
  info(`${classes} class file${classes === 1 ? '' : 's'}, ${entries.length} entries.`);
  if (entries.some((e) => /\.(exe|dll|so|dylib|bat|cmd|ps1|sh)$/i.test(e.name))) warn('The jar holds programs or scripts besides Java classes. Check them in review.');
  // web addresses written in the classes and resources (a class file keeps its strings as plain text)
  const hosts = new Set();
  for (const e of entries) {
    if (e.size > 8 * 1048576 || /\.(png|jpe?g|gif|ico|woff2?)$/i.test(e.name)) continue;
    try { for (const h of hostsIn(e.read().toString('latin1'))) hosts.add(h); } catch { /* an entry that does not read: the zip checks above report it */ }
  }
  info(hosts.size ? `Web addresses in the jar: ${[...hosts].sort().join(', ')}.` : 'No web address written in the jar.');
  // libraries inside the jar: known-bad versions stop it; licences that may not fit go to the reviewer
  const libraries = librariesIn(entries);
  if (libraries.length) info(`Libraries: ${libraries.map((l) => `${l.artifact} ${l.version ?? '(no version)'}`).join(', ')}.`);
  for (const l of libraries) {
    const v = numericPart(l.version);
    const bad = blocked.find((b) => b.artifact === l.artifact && (b.group === '*' || !l.group || b.group === l.group) && v && compareVersions(v, b.below) < 0);
    if (bad) err(`Library ${l.group ? `${l.group}:` : ''}${l.artifact} ${l.version} has a known security problem${bad.reason ? ` (${bad.reason})` : ''}. Use ${bad.below} or later, then sign and upload again.`);
  }
  const licences = licenceFlags(entries);
  if (licences.length) warn(`A licence in the jar may not fit an item in the store: ${licences.join(', ')}. The reviewer checks it.`);
  return { results, manifest: { class: cls, publisher: d.publisher, digest: d.digest, classes, hosts: [...hosts].sort(), libraries, licences } };
}

/**
 * Checks a signed template catalogue (format "ooa-templates-1") against the vendor key and the approved templates
 * ([{ slug, agents: [{ path, sha256 }] }]). Returns { results, templates } where templates are the ids in the catalogue.
 */
export function checkCatalogue(text, vendorKeyB64, approved) {
  const results = [];
  const err = (t) => results.push({ level: 'error', text: t });
  const warn = (t) => results.push({ level: 'warning', text: t });
  let m;
  try { m = JSON.parse(String(text).trim()); } catch { err('The file is not JSON.'); return { results, templates: [] }; }
  if (m?.format !== 'ooa-templates-1' || typeof m.payload !== 'string' || typeof m.signature !== 'string') { err('This is not a signed template catalogue (format "ooa-templates-1").'); return { results, templates: [] }; }
  const payload = Buffer.from(m.payload, 'base64');
  const key = publicKeyOf(vendorKeyB64);
  let ok = false;
  try { ok = Boolean(key) && verify(null, payload, key, Buffer.from(m.signature, 'base64')); } catch { ok = false; }
  if (!ok) { err('The signature does not check out with the ONEOFFICEAUTOMATION key. Sign it with the vendor key, unchanged.'); return { results, templates: [] }; }
  let body;
  try { body = JSON.parse(payload.toString('utf8')); } catch { err('The signed content is not readable.'); return { results, templates: [] }; }
  const list = Array.isArray(body.templates) ? body.templates : [];
  const byId = new Map(approved.map((a) => [a.slug, a]));
  for (const t of list) {
    const a = byId.get(t.id);
    if (!a) { err(`The catalogue holds "${t.id}", which is not an approved template in the store.`); continue; }
    const want = new Map(a.agents.map((x) => [x.path, x.sha256]));
    const got = Array.isArray(t.bundle?.agents) ? t.bundle.agents : [];
    const same = got.length === want.size && got.every((g) => want.get(g.path) === g.sha256 && sha256(String(g.content ?? '')) === g.sha256);
    if (!same) err(`"${t.id}" holds other agents than the approved version. Download the folder again and sign that.`);
    if (String(t.version) !== String(a.version)) err(`"${t.id}" is version ${t.version} in the catalogue, but ${a.version} is approved.`);
  }
  const inFeed = new Set(list.map((t) => t.id));
  const missing = approved.filter((a) => !inFeed.has(a.slug)).map((a) => a.slug);
  if (missing.length) warn(`Approved but not in this catalogue: ${missing.join(', ')}. They stay out of Get from Store until the next signing.`);
  return { results, templates: [...inFeed], created: body.created ?? null };
}
