// Clarke Mechanical Bot — housekeeping (runs with every sweep — nightly).
//
// Removes the empty "Phone caller" customer records the AI phone line (Sona) used to
// create when a caller gave no name and no contact details. A record is removed ONLY
// when ALL of these are true — anything else is left alone for a person to decide:
//   • the name is exactly "Phone caller"
//   • it was created by the AI phone line (its note says so)
//   • it has no phone, no email and no address
//   • nothing in the system points at it — no job, invoice, estimate, proposal,
//     contract, inspection, installation, lead, receipt, to-do, message, login…
//   • it is at least 30 minutes old (so a call still being processed is never touched)
// Removed records are kept in a recycle bin (cleanup_trash) for 30 days.
const { v4: uuid } = require('uuid');
const { list, create, remove } = require('./db');

const SONA_NOTE = /created from an ai phone call/i;
const MIN_AGE_MS = 30 * 60 * 1000;
const TRASH_DAYS = 30;
// Every collection that can point at a customer.
const LINKED = ['jobs', 'invoices', 'quotes', 'proposals', 'boiler_contracts', 'inspections', 'installations',
  'leads', 'users', 'portal_links', 'receipts', 'tasks', 'office_tasks', 'support_chats', 'comm_messages',
  'comm_calls', 'reviews', 'referrals', 'payment_methods', 'payment_requests'];

const blank = (v) => v == null || String(v).trim() === '';
const isEmptyPhoneCaller = (c, now = Date.now()) =>
  /^\s*phone caller\s*$/i.test(c.name || '') && SONA_NOTE.test(c.notes || '')
  && blank(c.phone) && blank(c.email) && blank(c.address) && blank(c.city) && blank(c.zip)
  && c.created_at && (now - new Date(c.created_at).getTime()) > MIN_AGE_MS;

async function cleanPhoneCallers() {
  const result = { found: 0, removed: 0, keptLinked: 0, failed: 0 };
  const candidates = (await list('customers')).filter(c => isEmptyPhoneCaller(c));
  result.found = candidates.length;
  if (!candidates.length) return result;

  // Anything referenced anywhere is NOT empty — keep it.
  const ids = new Set(candidates.map(c => c.id));
  const linked = new Set();
  for (const coll of LINKED) {
    let rows = [];
    try { rows = await list(coll); } catch { continue; }
    for (const r of rows) if (r.customer_id && ids.has(r.customer_id)) linked.add(r.customer_id);
  }
  const removedAt = new Date().toISOString();
  for (const c of candidates) {
    if (linked.has(c.id)) { result.keptLinked++; continue; }
    try {
      await create('cleanup_trash', uuid(), { collection: 'customers', record_id: c.id, record: c, reason: 'Empty "Phone caller" record', removed_at: removedAt, removed_by: 'Clarke Mechanical Bot' });
      await remove('customers', c.id);
      result.removed++;
    } catch (e) { result.failed++; console.error('[housekeeping] could not remove', c.id, e.message); }
  }
  return result;
}

// Completion dates used to be stamped in UTC, so a job closed in the evening (after
// 7 PM Eastern, 8 PM in summer) was dated the NEXT day. Fix exactly those: a completed
// job whose date equals the UTC date of its sign-off but not the New York date.
async function fixCompletionDates() {
  const { isoNY } = require('./dates');
  const { update } = require('./db');
  let fixed = 0;
  for (const j of await list('jobs')) {
    if (j.status !== 'completed' || !j.completed_date || !j.signed_at) continue;
    const t = new Date(j.signed_at);
    if (Number.isNaN(t.getTime())) continue;
    const utc = t.toISOString().slice(0, 10), ny = isoNY(t);
    if (utc !== ny && j.completed_date === utc) {
      // Write only the date (not updated_at-sensitive fields) — nothing else about the job changes.
      try { await update('jobs', j.id, { completed_date: ny }); fixed++; } catch { /* next sweep */ }
    }
  }
  return fixed;
}

// Empty the recycle bin of anything older than 30 days.
async function purgeTrash() {
  let purged = 0;
  try {
    const cutoff = new Date(Date.now() - TRASH_DAYS * 86400000).toISOString();
    for (const t of (await list('cleanup_trash')).filter(t => (t.removed_at || '') < cutoff)) { await remove('cleanup_trash', t.id); purged++; }
  } catch { /* ignore */ }
  return purged;
}

// Put a removed record back (admin use).
async function restore(trashId) {
  const { getById } = require('./db');
  const t = await getById('cleanup_trash', trashId);
  if (!t || !t.record) return null;
  const { id, ...data } = t.record;
  await create(t.collection, t.record_id, data);
  await remove('cleanup_trash', trashId);
  return { collection: t.collection, id: t.record_id };
}

// One row per task for the health report.
async function run() {
  const rows = [];
  const row = (name, status, detail) => rows.push({ group: 'Housekeeping', name, status, detail, ms: 0 });
  try {
    const r = await cleanPhoneCallers();
    const bits = [];
    if (r.removed) bits.push(`${r.removed} empty "Phone caller" record${r.removed === 1 ? '' : 's'} removed (kept in the recycle bin for ${TRASH_DAYS} days)`);
    if (r.keptLinked) bits.push(`${r.keptLinked} left alone because a job or other record is attached`);
    if (r.failed) bits.push(`${r.failed} could not be removed`);
    row('Empty "Phone caller" records', r.failed ? 'warn' : 'pass', bits.join(' · ') || 'none found — nothing to clean');
  } catch (e) { row('Empty "Phone caller" records', 'warn', `cleanup could not run: ${e.message}`); }
  try {
    const n = await fixCompletionDates();
    row('Completion dates', 'pass', n ? `${n} job${n === 1 ? '' : 's'} closed in the evening had tomorrow's date — corrected` : 'all correct');
  } catch (e) { row('Completion dates', 'warn', `could not check: ${e.message}`); }
  await purgeTrash();
  return rows;
}

module.exports = { run, cleanPhoneCallers, fixCompletionDates, purgeTrash, restore, isEmptyPhoneCaller };
