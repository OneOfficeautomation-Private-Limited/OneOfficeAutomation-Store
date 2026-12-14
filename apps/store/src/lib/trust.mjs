// Trust: how much the store trusts a version, and so how it is reviewed (design: "Upload approval workflow", phase 1).
//  - publisher tiers: who is behind it (first party, certified partner, ...); only the tiers in store.open_tiers may be given;
//  - declared needs: the hosts it calls and the data it reads, written by the publisher on the listing; the checks compare
//    them with the hosts found in the file;
//  - risky steps: steps whose action matches a pattern of the editable list store_risky_actions (delete, run code, send);
//  - risk score and lane: Fast, Standard or Deep. The lane decides which reviews a version needs and how many people
//    approve it. Everything here is data in, data out, so a new rule is one function and a test.

/** Publisher tiers. The order is the order of trust; the points go into the risk score. */
export const TIERS = {
  'first-party': { label: 'ONEOFFICEAUTOMATION', points: 0 },
  'certified-partner': { label: 'Certified partner', points: 10 },
  'technology-vendor': { label: 'Technology vendor', points: 15 },
  customer: { label: 'Customer', points: 20 },
  community: { label: 'Community developer', points: 30 },
  private: { label: 'Private publisher', points: 20 },
};
export const DEFAULT_OPEN_TIERS = 'first-party,certified-partner,private';
/** Tiers whose versions never take the Fast lane. */
export const NEVER_FAST = new Set(['customer', 'community']);
export const tierLabel = (t) => TIERS[t]?.label ?? 'Approved publisher';
/** The tiers a reviewer may give now (setting store.open_tiers, comma-separated codes). */
export const openTiers = (setting) => String(setting ?? DEFAULT_OPEN_TIERS).split(',').map((s) => s.trim()).filter((t) => TIERS[t]);

/** The review kinds, the permission each needs, and the list that holds its checklist. */
export const REVIEWS = {
  technical: { label: 'Technical review', perm: 'reviews.technical', list: 'review_checklist' },
  content: { label: 'Content review', perm: 'reviews.content', list: 'review_checklist_content' },
  security: { label: 'Security review', perm: 'reviews.security', list: 'review_checklist_security' },
};

/** The lanes: the reviews each needs and how many different people approve. */
export const LANES = {
  fast: { label: 'Fast', reviews: ['technical'], approvals: 1, text: 'An update from a trusted publisher with no new hosts and its source given.' },
  standard: { label: 'Standard', reviews: ['technical', 'content'], approvals: 1, text: 'The full path.' },
  deep: { label: 'Deep', reviews: ['technical', 'content', 'security'], approvals: 2, text: 'Adds a security review and a second approver. The source must be given.' },
};

// ---- hosts ----
const HOST_RE = /\bhttps?:\/\/([a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)+)(?::\d+)?/gi;
/** Hosts that are never counted: examples and the local machine. */
const IGNORED_HOSTS = /(^|\.)(example\.(com|org|net)|localhost|test|invalid)$/;
/** Host names in a text (lower case, sorted, no duplicates). */
export function hostsIn(text) {
  const out = new Set();
  for (const m of String(text).matchAll(HOST_RE)) { const h = m[1].toLowerCase(); if (!IGNORED_HOSTS.test(h)) out.add(h); }
  return [...out].sort();
}
/** The hosts a publisher declared: one per line or comma-separated; "*.acme.com" covers its sub-domains. */
export function parseHosts(text) {
  return [...new Set(String(text ?? '').split(/[\s,]+/).map((h) => h.trim().toLowerCase().replace(/^https?:\/\//, '').replace(/[/:].*$/, '')).filter(Boolean))].sort();
}
export const HOST_OK = /^(\*\.)?[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)+$/;
const covered = (host, declared) => declared.some((d) => (d.startsWith('*.') ? host === d.slice(2) || host.endsWith(d.slice(1)) : host === d));
/** Hosts found in the file that the listing does not declare. */
export const undeclaredHosts = (found, declared) => (found ?? []).filter((h) => !covered(h, declared ?? []));

// ---- risky steps ----
/** "ooa.file/delete*" style patterns: * matches anything, the rest is literal. */
const patternRe = (p) => new RegExp(`^${String(p).trim().replace(/[.+?^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '.*')}$`, 'i');
/** The actions in the list that match one of the patterns (sorted, no duplicates). */
export function riskyActions(actions, patterns) {
  const res = patterns.filter((p) => String(p).trim()).map(patternRe);
  return [...new Set(actions.filter((a) => res.some((re) => re.test(a))))].sort();
}

/**
 * The risk score of a version (0-100) and the lane it takes.
 * in: { tier, kind, warnings, undeclared: [host], risky: [action], source: bool, hasApproved: bool, newHosts: bool, similar: bool }
 * out: { score, lane, reasons: [text] }
 */
export function assessRisk(x) {
  const reasons = [];
  let score = 0;
  const add = (n, why) => { if (n) { score += n; reasons.push(`${why} (+${n})`); } };
  add(TIERS[x.tier]?.points ?? 30, `Publisher: ${tierLabel(x.tier)}`);
  add(x.kind === 'toolkit' ? 25 : 10, x.kind === 'toolkit' ? 'A toolkit runs its own code' : 'A template runs product steps');
  add(Math.min(20, 5 * (x.warnings ?? 0)), `${x.warnings ?? 0} warning(s) from the checks`);
  add(Math.min(40, 20 * (x.undeclared?.length ?? 0)), `Hosts not declared: ${(x.undeclared ?? []).join(', ')}`);
  add(Math.min(30, 10 * (x.risky?.length ?? 0)), `Risky steps: ${(x.risky ?? []).join(', ')}`);
  if (!x.source) add(10, 'No source code given');
  if (x.similar) add(15, "Holds content found in another publisher's item");
  score = Math.min(100, score);
  let lane = score >= 50 ? 'deep' : 'standard';
  // Fast: only an update (an approved version exists) with no new hosts, its source given and a low score
  if (lane === 'standard' && score < 25 && x.hasApproved && !x.newHosts && x.source) lane = 'fast';
  // customer and community publishers (phase 2): never Fast; a community developer's first version of an item goes Deep
  if (lane === 'fast' && NEVER_FAST.has(x.tier)) lane = 'standard';
  if (x.tier === 'community' && !x.hasApproved && lane !== 'deep') { lane = 'deep'; reasons.push("A community developer's first version of this item: Deep lane"); }
  return { score, lane, reasons };
}
