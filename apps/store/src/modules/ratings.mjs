// Ratings and reviews (store phase 2): people who downloaded an item give it 1 to 5 stars and may write a few words;
// one rating per person and item, which they can change. The publisher replies in public; a store reviewer hides a
// review that breaks the rules (the reason is kept and logged). The item keeps its average and count of shown ratings
// (items.rating_avg, items.rating_count) for the cards and the item page.
import { html, field, select } from '@ooa-portals/portal-core/html.mjs';
import { need, str, int, notFound, forbidden } from '@ooa-portals/portal-core/app.mjs';
import { now, table as tbl } from '@ooa-portals/portal-core/db.mjs';
import { has } from '@ooa-portals/portal-core/rbac.mjs';
import { form, input, button, textarea, when, badge } from '@ooa-portals/portal-core/ui.mjs';
import { canPublishFor, membersOf } from './publishers.mjs';
import { seesPublisher } from '../lib/visibility.mjs';

export const STARS = [5, 4, 3, 2, 1];
/** "★★★★☆" for a whole or half number of stars, with the number for screen readers. */
export const stars = (n) => {
  const full = Math.round(Number(n) || 0);
  return html`<span class="stars" aria-label="${Number(n).toFixed(1)} of 5 stars">${'★'.repeat(full)}${'☆'.repeat(5 - full)}</span>`;
};
/** The short form for cards and the item page: ★ 4.5 (12). */
export const ratingShort = (i) => (Number(i.rating_count) ? html`<span class="rating">${stars(i.rating_avg)} <span class="muted small">${Number(i.rating_avg).toFixed(1)} (${i.rating_count})</span></span>` : '');

const isMember = async (db, userId, publisherId) => Boolean(userId && await db.get('SELECT id FROM publisher_members WHERE publisher_id = ? AND user_id = ?', [publisherId, userId]));
const downloaded = async (db, userId, itemId) => Boolean(userId && await db.get('SELECT id FROM downloads WHERE user_id = ? AND item_id = ?', [userId, itemId]));

/** Average and count of the shown ratings, kept on the item. */
async function recount(db, itemId) {
  const r = await db.get("SELECT COUNT(*) AS n, AVG(stars) AS avg FROM item_ratings WHERE item_id = ? AND status = 'shown'", [itemId]);
  await db.run('UPDATE items SET rating_avg = ?, rating_count = ? WHERE id = ?', [Number(r.n) ? Math.round(Number(r.avg) * 10) / 10 : null, Number(r.n), itemId]);
}

/** The Ratings section of the item page. */
export async function ratingsSection(ctx, item, { manage = false } = {}) {
  const db = ctx.S.db;
  const reviewer = has(ctx.user, 'items.review');
  const rows = await db.all(`SELECT r.*, u.name AS user_name FROM item_ratings r JOIN users u ON u.id = r.user_id
    WHERE r.item_id = ?${reviewer ? '' : " AND (r.status = 'shown' OR r.user_id = ?)"} ORDER BY r.updated_at DESC LIMIT 50`, reviewer ? [item.id] : [item.id, ctx.user?.id ?? 0]);
  const me = ctx.user ? rows.find((r) => r.user_id === ctx.user.id) : null;
  const member = await isMember(db, ctx.user?.id, item.publisher_id);
  const mayRate = ctx.user && item.status === 'live' && !member && await downloaded(db, ctx.user.id, item.id);
  const one = (r) => html`<li class="review"><p>${stars(r.stars)} <strong>${r.title ?? ''}</strong> <span class="muted small">${r.user_name}, ${when(ctx, r.updated_at)}${r.version ? `, version ${r.version}` : ''}</span>${r.status === 'hidden' ? html` ${badge('Hidden', 'warn')} <span class="muted small">${r.hidden_reason ?? ''}</span>` : ''}</p>
${r.body ? html`<p>${r.body}</p>` : ''}
${r.reply ? html`<div class="reply"><p class="small"><strong>Reply from the publisher</strong> <span class="muted">${when(ctx, r.reply_at)}</span></p><p>${r.reply}</p></div>` : ''}
${manage && r.status === 'shown' ? html`<details><summary class="small">${r.reply ? 'Change the reply' : 'Reply'}</summary>${form(ctx, `/items/${item.slug}/ratings/${r.id}/reply`, html`${textarea('reply', r.reply ?? '', { rows: 3, max: 2000 })}<p>${button('Save reply', { kind: 'secondary' })}</p>`)}</details>` : ''}
${reviewer ? form(ctx, `/items/${item.slug}/ratings/${r.id}/hide`, r.status === 'shown'
    ? html`<div class="row">${input('reason', '', { max: 300, placeholder: 'Why it breaks the rules' })} ${button('Hide', { kind: 'secondary', name: 'hide', value: 'yes' })}</div>`
    : button('Show again', { kind: 'secondary', name: 'hide', value: 'no' })) : ''}</li>`;
  return html`<section id="ratings" class="section" aria-labelledby="h-ratings"><h2 id="h-ratings">Ratings</h2>
${Number(item.rating_count) ? html`<p>${ratingShort(item)}</p>` : html`<p class="muted">No ratings yet.</p>`}
${mayRate ? html`<details${me ? '' : ' open'}><summary>${me ? 'Change your rating' : 'Rate this item'}</summary>${form(ctx, `/items/${item.slug}/ratings`, html`<div class="row">
${field('Stars', select('stars', STARS.map((n) => ({ value: String(n), label: `${n} star${n === 1 ? '' : 's'}` })), String(me?.stars ?? 5)))}
${field('Title', input('title', me?.title ?? '', { max: 120 }))}</div>
${field('Your review (optional; no customer data)', textarea('body', me?.body ?? '', { rows: 3, max: 2000 }))}<p>${button(me ? 'Save' : 'Send')}</p>`)}</details>`
    : ctx.user && !member && item.status === 'live' ? html`<p class="muted small">Download the item to rate it.</p>` : ''}
${rows.length ? html`<ul class="reviews">${rows.map(one)}</ul>` : ''}</section>`;
}

export const ratingsModule = {
  id: 'ratings',
  name: 'Ratings and reviews',
  depends: ['items'],
  migrations: [{
    id: '001',
    tables: [
      tbl('item_ratings', {
        id: 'id', item_id: 'ref!', user_id: 'ref!', version: 'str:40', stars: 'int!', title: 'str:120', body: 'text', status: "str:20!='shown'",
        reply: 'text', reply_by: 'ref', reply_at: 'time', hidden_by: 'ref', hidden_reason: 'str:300', created_at: 'time!', updated_at: 'time!',
      }, { unique: [['item_id', 'user_id']], indexes: [['item_id', 'status']] }),
    ],
    sql: (d) => (d === 'mysql'
      ? ['ALTER TABLE items ADD COLUMN rating_avg DECIMAL(3,1) NULL, ADD COLUMN rating_count INTEGER NOT NULL DEFAULT 0']
      : ['ALTER TABLE items ADD COLUMN rating_avg REAL', 'ALTER TABLE items ADD COLUMN rating_count INTEGER NOT NULL DEFAULT 0']),
  }],
  templates: [
    { key: 'rating.new', label: 'New rating of an item (to the publisher)', subject: '{{stars}} stars for {{item}}', body: '{{name}} rated {{item}} {{stars}} of 5.\n\n{{title}}\n{{body}}\n\nReply on the item page: {{site}}/items/{{slug}}#ratings\n' },
  ],
  routes(r, S) {
    const db = S.db;
    const liveFor = async (ctx, slug) => {
      const item = await db.get("SELECT * FROM items WHERE slug = ? AND status = 'live'", [str(slug, 60)]);
      if (!item) return null;
      const pub = await db.get('SELECT org_id FROM publishers WHERE id = ?', [item.publisher_id]);
      return seesPublisher(ctx.user, pub) || has(ctx.user, 'items.review') ? item : null;
    };

    r.post('/items/:slug/ratings', need('items.download'), async (req, res) => {
      const ctx = req.ctx;
      const item = await liveFor(ctx, req.params.slug);
      if (!item) return notFound(ctx);
      const back = `/items/${item.slug}#ratings`;
      if (await isMember(db, ctx.user.id, item.publisher_id)) return ctx.redirect(back, 'You belong to the publisher of this item.', 'error');
      if (!(await downloaded(db, ctx.user.id, item.id))) return ctx.redirect(back, 'Download the item before you rate it.', 'error');
      const n = int(req.body.stars);
      if (!(n >= 1 && n <= 5)) return ctx.redirect(back, 'Choose 1 to 5 stars.', 'error');
      const values = { stars: n, title: str(req.body.title, 120) || null, body: str(req.body.body, 2000) || null, updated_at: now() };
      const live = await db.get('SELECT version FROM item_versions WHERE id = ?', [item.live_version_id]);
      const had = await db.get('SELECT id FROM item_ratings WHERE item_id = ? AND user_id = ?', [item.id, ctx.user.id]);
      if (had) await db.update('item_ratings', had.id, { ...values, version: live?.version ?? null });
      else await db.insert('item_ratings', { ...values, item_id: item.id, user_id: ctx.user.id, version: live?.version ?? null, status: 'shown', created_at: now() });
      await recount(db, item.id);
      if (!had) {
        for (const m of await membersOf(db, item.publisher_id)) {
          await S.mail.queue({ to: m.email, template: 'rating.new', locale: m.locale, vars: { item: item.name, slug: item.slug, stars: String(n), name: ctx.user.name, title: values.title ?? '', body: values.body ?? '' } });
        }
      }
      await ctx.audit(had ? 'rating.change' : 'rating.add', 'item', item.id, { stars: n });
      return ctx.redirect(back, had ? 'Your rating is changed.' : 'Thank you for rating it.');
    });

    r.post('/items/:slug/ratings/:id/reply', need(), async (req, res) => {
      const ctx = req.ctx;
      const item = await liveFor(ctx, req.params.slug);
      if (!item) return notFound(ctx);
      if (!(await canPublishFor(ctx, item.publisher_id))) return forbidden(ctx);
      const rating = await db.get("SELECT * FROM item_ratings WHERE id = ? AND item_id = ? AND status = 'shown'", [int(req.params.id), item.id]);
      if (!rating) return notFound(ctx);
      const reply = str(req.body.reply, 2000);
      await db.update('item_ratings', rating.id, reply ? { reply, reply_by: ctx.user.id, reply_at: now() } : { reply: null, reply_by: null, reply_at: null });
      await ctx.audit('rating.reply', 'item', item.id, { rating: rating.id });
      return ctx.redirect(`/items/${item.slug}#ratings`, reply ? 'Reply saved.' : 'Reply removed.');
    });

    r.post('/items/:slug/ratings/:id/hide', need('items.review'), async (req, res) => {
      const ctx = req.ctx;
      const item = await liveFor(ctx, req.params.slug);
      if (!item) return notFound(ctx);
      const rating = await db.get('SELECT * FROM item_ratings WHERE id = ? AND item_id = ?', [int(req.params.id), item.id]);
      if (!rating) return notFound(ctx);
      const hide = req.body.hide === 'yes';
      const reason = str(req.body.reason, 300);
      if (hide && !reason) return ctx.redirect(`/items/${item.slug}#ratings`, 'Say why it is hidden.', 'error');
      await db.update('item_ratings', rating.id, hide ? { status: 'hidden', hidden_by: ctx.user.id, hidden_reason: reason } : { status: 'shown', hidden_by: null, hidden_reason: null });
      await recount(db, item.id);
      await ctx.audit(hide ? 'rating.hide' : 'rating.show', 'item', item.id, { rating: rating.id, reason });
      return ctx.redirect(`/items/${item.slug}#ratings`, hide ? 'Review hidden.' : 'Review shown again.');
    });
  },
};
