// Private catalogues (store phase 2): a publisher tied to an organisation (publishers.org_id, tier "private") publishes
// for that organisation only. Its items pass the same checks, reviews and approval, but only people of the organisation
// (and the store's reviewers) see and download them; they never appear in the public lists or the signed catalogues.

const PRIVATE_PUBS = 'SELECT id FROM publishers WHERE org_id IS NOT NULL';

/** SQL (items alias) for items anyone may see: those of publishers with no organisation. */
export const publicOnly = (alias = 'i') => `${alias}.publisher_id NOT IN (${PRIVATE_PUBS})`;

/** SQL and arguments (items alias) for the items this person may see in lists: public ones and their organisation's. */
export function visibleWhere(user, alias = 'i') {
  if (!user?.org_id) return { sql: publicOnly(alias), args: [] };
  return { sql: `(${publicOnly(alias)} OR ${alias}.publisher_id IN (SELECT id FROM publishers WHERE org_id = ?))`, args: [user.org_id] };
}

/** May this person see items of this publisher ({ org_id })? Reviewers see every item through their own pages. */
export const seesPublisher = (user, pub) => !pub?.org_id || Boolean(user?.org_id && Number(user.org_id) === Number(pub.org_id));
