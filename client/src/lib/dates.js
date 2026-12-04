// Calendar dates on the device, in the device's own time zone.
//
// `new Date().toISOString().slice(0, 10)` gives the UTC date, which flips to
// "tomorrow" at 7 PM (8 PM in summer) Eastern — after that, "today's jobs" were
// really tomorrow's. Always use these for "what day is it".
export const localISO = (d = new Date()) => {
  const x = d instanceof Date ? d : new Date(d);
  return `${x.getFullYear()}-${String(x.getMonth() + 1).padStart(2, '0')}-${String(x.getDate()).padStart(2, '0')}`;
};
export const todayLocal = () => localISO(new Date());

// "Nov 30, 2026" from a stored YYYY-MM-DD (no time-zone shifting).
export const prettyDate = (ymd, opts = { month: 'short', day: 'numeric', year: 'numeric' }) => {
  if (!ymd) return '';
  const m = /^(\d{4})-(\d{2})-(\d{2})/.exec(String(ymd));
  if (!m) return String(ymd);
  return new Date(Number(m[1]), Number(m[2]) - 1, Number(m[3])).toLocaleDateString('en-US', opts);
};
// "10:30 PM" from a stored HH:MM.
export const prettyTime = (hm) => {
  const m = /^(\d{1,2}):(\d{2})/.exec(String(hm || ''));
  if (!m) return hm || '';
  const h = Number(m[1]);
  return `${((h + 11) % 12) + 1}:${m[2]} ${h < 12 ? 'AM' : 'PM'}`;
};
