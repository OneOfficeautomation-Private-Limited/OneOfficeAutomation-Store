// Similarity (store phase 2): a new upload that holds the same agents, or the same jar or toolkit class, as another
// publisher's item is flagged. The publisher then confirms they hold the rights before sending it for review, and the
// reviewers see what it matches. Pure functions; the items module feeds them the versions it has.

/** What identifies a version's content: each agent's SHA-256 for a template; the file and the class for a toolkit. */
export function fingerprints(kind, manifest, sha256) {
  if (kind === 'toolkit') return [`file:${sha256}`, ...(manifest?.class ? [`class:${manifest.class}`] : [])];
  return [...new Set((manifest?.agents ?? []).map((a) => `agent:${a.sha256}`))];
}

/**
 * The other items this version matches. mine: fingerprints(...); others: [{ item_id, slug, name, publisher_name, prints }]
 * (one entry per version; versions of one item are merged). Returns [{ slug, name, publisher_name, shared, of }] where
 * shared is how many of mine it holds, most first.
 */
export function matches(mine, others) {
  if (!mine.length) return [];
  const set = new Set(mine);
  const byItem = new Map();
  for (const o of others) {
    const hit = o.prints.filter((p) => set.has(p));
    if (!hit.length) continue;
    const m = byItem.get(o.item_id) ?? { slug: o.slug, name: o.name, publisher_name: o.publisher_name, hits: new Set() };
    for (const h of hit) m.hits.add(h);
    byItem.set(o.item_id, m);
  }
  return [...byItem.values()].map(({ hits, ...m }) => ({ ...m, shared: hits.size, of: mine.length })).sort((a, b) => b.shared - a.shared || a.slug.localeCompare(b.slug));
}

/** The warning the checks carry (code "similar": the publisher confirms their rights before sending). */
export function similarWarning(found) {
  if (!found.length) return null;
  const list = found.slice(0, 3).map((m) => `${m.name} by ${m.publisher_name} (${m.shared} of ${m.of})`).join('; ');
  return { level: 'warning', code: 'similar', text: `The same content is in another publisher's item: ${list}${found.length > 3 ? '; …' : ''}. Confirm you hold the rights to it when you send it for review.` };
}
export const isSimilar = (checks) => checks.some((c) => c.code === 'similar');
