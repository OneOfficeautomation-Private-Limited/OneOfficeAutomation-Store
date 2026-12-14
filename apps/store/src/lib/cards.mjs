// What the store's pages share: the areas (store categories) with their icons and a line about each, and the item card
// (picture or the area's icon, type, area, title, summary, publisher, works with).
import { html } from '@ooa-portals/portal-core/html.mjs';
import { icon, glyph } from '@ooa-portals/portal-core/ui.mjs';
import { tierLabel } from './trust.mjs';

export const KINDS = { template: 'Template', toolkit: 'Toolkit' };

/** The category axes besides the area (store_categories, the business function): each is an editable list, and an item
 *  may sit under several codes of each. Adding a code under Setup > Lists needs no release. */
export const AXES = [
  { axis: 'core', list: 'store_core', label: 'Core', help: 'What it works with in every company' },
  { axis: 'app', list: 'store_apps', label: 'Apps', help: 'The business apps it connects to' },
  { axis: 'industry', list: 'store_industries', label: 'Industry', help: 'Made for one industry' },
  { axis: 'region', list: 'store_regions', label: 'Region and law', help: 'Rules of one country or region' },
];

/** Icon and description of the starting areas; areas added under Setup > Lists get the grid icon and no line. */
const AREAS = {
  finance: ['coin', 'Invoices, payments, month-end'],
  'human-resources': ['users', 'Onboarding, leave, payroll'],
  sales: ['trend', 'Orders, quotes, customer records'],
  'customer-service': ['headset', 'Requests, replies, follow-up'],
  it: ['monitor', 'Accounts, access, reports'],
  operations: ['gear', 'Stock, suppliers, logistics'],
  documents: ['document', 'Read, check and file documents'],
  other: ['grid', 'Everything else'],
};
export const areaIcon = (code) => AREAS[code]?.[0] ?? 'grid';
export const areaDesc = (code) => AREAS[code]?.[1] ?? '';
export const worksWith = (min) => (min ? `Works with ${min} and later` : 'Works with any version');

/** An item card. The row needs: slug, kind, name, summary, category, category_label, publisher_name, publisher_slug, min_product, image_id. */
export const itemCard = (i) => html`<article class="item-card">
<a class="thumb${i.image_id ? '' : ' no-pic'}" href="/items/${i.slug}" tabindex="-1" aria-hidden="true">${i.image_id ? html`<img src="/items/${i.slug}/images/${i.image_id}" alt="" loading="lazy">` : icon(areaIcon(i.category), { cls: 'big' })}</a>
<div class="body"><div class="row tags"><span class="badge">${KINDS[i.kind]}</span>${i.publisher_org ? html`<span class="badge navy">Your company only</span>` : ''}<span class="muted small">${i.category_label ?? i.category}</span>${Number(i.featured) ? html`<span class="badge navy">Featured</span>` : ''}</div>
<h3><a href="/items/${i.slug}">${i.name}</a></h3><p class="summary">${i.summary}</p>
<div class="meta"><a href="/publishers/${i.publisher_slug}">${i.publisher_name}</a><span>${worksWith(i.min_product)}</span>${Number(i.rating_count) ? html`<span class="rating" aria-label="${Number(i.rating_avg).toFixed(1)} of 5 stars, ${i.rating_count} ratings">★ ${Number(i.rating_avg).toFixed(1)} (${i.rating_count})</span>` : ''}</div></div></article>`;

export const cardGrid = (rows) => html`<div class="cols-3 cards">${rows.map(itemCard)}</div>`;
/** The badge of an approved publisher: its tier (ONEOFFICEAUTOMATION, Certified partner, ...). */
export const verified = (tier) => html`<span class="badge ok">${glyph('check')} ${tier ? tierLabel(tier) : 'Verified publisher'}</span>`;
