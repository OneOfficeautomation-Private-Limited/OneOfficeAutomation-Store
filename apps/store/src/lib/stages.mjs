// The review stages of a version (store phase 1): the reviews its lane needs, then a final approval by someone who did
// not review it. Pure functions: what the version still needs, and why a person may not act on it now (null: they may).
// The rules:
//  - nobody reviews or approves an item of a publisher they belong to;
//  - with the two-person rule on (setting store.two_person_rule, on by default) the approver did none of the reviews;
//  - a Deep version needs two approvals by two different people.
import { LANES, REVIEWS } from './trust.mjs';

/** The lane of a version; versions sent before lanes existed take the Standard lane. */
export const laneOf = (v) => (LANES[v?.lane] ? v.lane : 'standard');

/**
 * Where a version in review stands. reviews: [{ kind, user_id, ... }] (passed reviews), approvals: [{ user_id, ... }].
 * Returns { lane, needed, done: { kind: review }, missing, approvals, approvalsNeeded, readyToApprove, complete }.
 */
export function stageOf(v, reviews, approvals) {
  const lane = laneOf(v);
  const needed = LANES[lane].reviews;
  const done = {};
  for (const r of reviews) if (needed.includes(r.kind) && !done[r.kind]) done[r.kind] = r;
  const missing = needed.filter((k) => !done[k]);
  const approvalsNeeded = LANES[lane].approvals;
  return { lane, needed, done, missing, approvals, approvalsNeeded, readyToApprove: !missing.length, complete: !missing.length && approvals.length >= approvalsNeeded };
}

/** Why the person may not do this review now, or null. who: { id, may(perm), member } */
export function reviewBlock(who, stage, kind, { twoPerson = true } = {}) {
  const r = REVIEWS[kind];
  if (!r) return 'There is no such review.';
  if (!who.may(r.perm)) return `${r.label} needs the ${r.perm} permission.`;
  if (who.member) return 'You belong to the publisher of this item: someone outside it reviews it.';
  if (!stage.needed.includes(kind)) return `The ${LANES[stage.lane].label} lane does not need a ${r.label.toLowerCase()}.`;
  if (stage.done[kind]) return `${r.label} is done.`;
  if (twoPerson && stage.approvals.some((a) => a.user_id === who.id)) return 'You approved this version, so others review it.';
  return null;
}

/** Why the person may not approve now, or null. */
export function approveBlock(who, stage, reviews, { twoPerson = true } = {}) {
  if (!who.may('items.approve')) return 'Final approval needs the items.approve permission.';
  if (who.member) return 'You belong to the publisher of this item: someone outside it approves it.';
  if (stage.missing.length) return `Waiting for: ${stage.missing.map((k) => REVIEWS[k].label.toLowerCase()).join(', ')}.`;
  if (twoPerson && reviews.some((r) => r.user_id === who.id)) return 'You reviewed this version, so another person approves it.';
  if (stage.approvals.some((a) => a.user_id === who.id)) return 'You approved it already: a second person approves it too.';
  return null;
}
