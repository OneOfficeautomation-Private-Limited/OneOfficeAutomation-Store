// Publisher reputation (store phase 2): badges earned from what the store sees, shown on the publisher page and the
// item page. Pure: the publishers module feeds in the dates.
//  - Updates regularly: two or more approved versions in the last year, the latest within 120 days;
//  - Replies quickly: at least three written reviews in the last year, four in five answered, half of them within 3 days;
//  - Certified developer: set by the store when the publisher's developers passed the ONEOFFICEAUTOMATION certification.
const DAY = 86400000;
const t = (x) => (x ? new Date(x).getTime() : NaN);

export const BADGES = {
  updates: { label: 'Updates regularly', text: 'Two or more approved versions in the last year, the latest within 120 days.' },
  replies: { label: 'Replies quickly', text: 'Answers most written reviews, half of them within 3 days.' },
  certified: { label: 'Certified developer', text: 'Its developers passed the ONEOFFICEAUTOMATION developer certification.' },
};

/** in: { approved: [decided_at], reviews: [{ created_at, reply_at }], certified: bool, at: ms }. Returns badge codes. */
export function reputation({ approved = [], reviews = [], certified = false, at = Date.now() }) {
  const out = [];
  const year = approved.map(t).filter((x) => x > at - 365 * DAY);
  if (year.length >= 2 && Math.max(...year) > at - 120 * DAY) out.push('updates');
  const recent = reviews.filter((r) => t(r.created_at) > at - 365 * DAY);
  const answered = recent.filter((r) => r.reply_at).map((r) => t(r.reply_at) - t(r.created_at)).sort((a, b) => a - b);
  if (recent.length >= 3 && answered.length >= 0.8 * recent.length && answered[Math.floor((answered.length - 1) / 2)] <= 3 * DAY) out.push('replies');
  if (certified) out.push('certified');
  return out;
}
