// What changed between two versions of an item (store phase 2, update channels): from the manifests the checks wrote.
// For a template: agents added, removed or changed, hosts, steps (actions) and the toolkits it needs; for a toolkit:
// the class, hosts and libraries. Risky steps are flagged with the list store_risky_actions. Pure: data in, data out.
import { riskyActions } from './trust.mjs';

const diffSets = (a = [], b = []) => {
  const x = new Set(a);
  const y = new Set(b);
  return { added: [...y].filter((v) => !x.has(v)).sort(), removed: [...x].filter((v) => !y.has(v)).sort() };
};

/**
 * from, to: { version, min_product, manifest } (manifest parsed). patterns: risky-step patterns.
 * Returns { rows: [{ what, added: [], removed: [], changed: [] }], riskyAdded: [], minProduct: { from, to } | null, same }.
 */
export function diffVersions(kind, from, to, patterns = []) {
  const a = from.manifest ?? {};
  const b = to.manifest ?? {};
  const rows = [];
  const push = (what, d, changed = []) => { if (d.added.length || d.removed.length || changed.length) rows.push({ what, ...d, changed }); };
  if (kind === 'toolkit') {
    if (a.class !== b.class) rows.push({ what: 'Toolkit class', added: [b.class].filter(Boolean), removed: [a.class].filter(Boolean), changed: [] });
    const libs = (m) => new Map((m.libraries ?? []).map((l) => [`${l.group ? `${l.group}:` : ''}${l.artifact}`, l.version ?? '']));
    const la = libs(a);
    const lb = libs(b);
    const changed = [...lb].filter(([k, v]) => la.has(k) && la.get(k) !== v).map(([k, v]) => `${k} ${la.get(k)} → ${v}`);
    push('Libraries', { added: [...lb.keys()].filter((k) => !la.has(k)).map((k) => `${k} ${lb.get(k)}`.trim()), removed: [...la.keys()].filter((k) => !lb.has(k)).map((k) => `${k} ${la.get(k)}`.trim()) }, changed);
  } else {
    const agents = (m) => new Map((m.agents ?? []).map((x) => [x.path, x.sha256]));
    const xa = agents(a);
    const xb = agents(b);
    push('Agents', { added: [...xb.keys()].filter((p) => !xa.has(p)), removed: [...xa.keys()].filter((p) => !xb.has(p)) }, [...xb].filter(([p, s]) => xa.has(p) && xa.get(p) !== s).map(([p]) => p));
    push('Steps (actions)', diffSets(a.actions, b.actions));
    push('Toolkits it needs', diffSets(a.toolkits, b.toolkits));
  }
  push('Hosts it calls', diffSets(a.hosts, b.hosts));
  const riskyAdded = kind === 'toolkit' ? [] : riskyActions(diffSets(a.actions, b.actions).added, patterns);
  const minProduct = (from.min_product ?? null) !== (to.min_product ?? null) ? { from: from.min_product ?? null, to: to.min_product ?? null } : null;
  return { rows, riskyAdded, minProduct, same: !rows.length && !minProduct };
}
