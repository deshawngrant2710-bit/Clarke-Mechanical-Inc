// Scheduled maintenance window.
//
// Every night at 11:00 PM Eastern the Clarke Mechanical Bot goes through the whole
// app slowly. While it does, the app shows an "Under maintenance" screen to everyone
// except:
//   • admins (they get a "Continue anyway" button),
//   • staff an admin has allowed to keep working (e.g. a technician on a late
//     emergency call) — managed on the Clarke Mechanical Bot page,
//   • the bot's own logins.
// The window is opened by the nightly check and closed when it finishes. It can NEVER
// get stuck on: it expires by itself after HARD_LIMIT_MIN, and an admin can end it.
//
// The screen is shown by the app; the server keeps accepting requests the whole time,
// so payments, incoming calls/texts and photos uploading from a phone are never lost.
const { getById, update } = require('./db');

const COLL = 'system_state', ID = 'maintenance';
const DEFAULT_MIN = 30, MIN_EST = 15, MAX_EST = 45, HARD_LIMIT_MIN = 60;
const RERUN_GUARD_MS = 6 * 3600 * 1000;      // never two nightly windows within 6 hours
let cache = null, cacheAt = 0;

async function read(fresh = false) {
  if (!fresh && cache && Date.now() - cacheAt < 10000) return cache;
  let s = null;
  try { s = await getById(COLL, ID); } catch { /* treat as no state */ }
  cache = s || { active: false, allow_user_ids: [] };
  cacheAt = Date.now();
  return cache;
}
async function write(patch) {
  await update(COLL, ID, patch);        // merge-write: creates the record the first time
  cache = null;
  return read(true);
}

// Is the window open right now? (Self-expires, so it can't be left on by accident.)
function isActive(s, now = Date.now()) {
  return !!(s && s.active && s.started_at && now < new Date(s.started_at).getTime() + HARD_LIMIT_MIN * 60000);
}

const estimateFor = (s) => {
  const last = Number(s?.last_duration_min) || 0;
  return last ? Math.min(MAX_EST, Math.max(MIN_EST, Math.ceil((last * 1.2) / 5) * 5)) : DEFAULT_MIN;
};

async function start({ reason = 'Nightly check' } = {}) {
  const s = await read(true);
  if (isActive(s)) return { started: false, already: true, state: s };
  if (s.started_at && Date.now() - new Date(s.started_at).getTime() < RERUN_GUARD_MS) return { started: false, ranRecently: true, state: s };
  const state = await write({ active: true, started_at: new Date().toISOString(), expected_minutes: estimateFor(s), ended_at: null, reason });
  return { started: true, state };
}

async function end({ by = 'Clarke Mechanical Bot' } = {}) {
  const s = await read(true);
  if (!s.active) return s;
  const mins = s.started_at ? Math.max(1, Math.round((Date.now() - new Date(s.started_at).getTime()) / 60000)) : null;
  const patch = { active: false, ended_at: new Date().toISOString(), ended_by: by };
  // Only learn the duration from runs that finished on their own.
  if (mins && mins < HARD_LIMIT_MIN && by === 'Clarke Mechanical Bot') patch.last_duration_min = mins;
  return write(patch);
}

async function setAllowed(ids) {
  const clean = [...new Set((Array.isArray(ids) ? ids : []).filter(x => typeof x === 'string' && x))].slice(0, 200);
  return write({ allow_user_ids: clean });
}

// What the app needs to know for the person asking (user may be null = not signed in).
async function statusFor(user) {
  const s = await read();
  const active = isActive(s);
  const isBot = !!user && String(user.id || '').startsWith('__diagnostic');
  const allowed = isBot || (!!user && (s.allow_user_ids || []).includes(user.id));
  const startMs = s.started_at ? new Date(s.started_at).getTime() : null;
  const exp = Number(s.expected_minutes) || DEFAULT_MIN;
  return {
    active,
    started_at: active ? s.started_at : null,
    expected_minutes: exp,
    expected_end: active && startMs ? new Date(startMs + exp * 60000).toISOString() : null,
    allowed: active ? allowed : true,                       // may keep working
    can_bypass: !!user && user.role === 'admin',            // gets "Continue anyway"
    message: 'Clarke Mechanical is doing its nightly system check.',
  };
}

module.exports = { read, start, end, setAllowed, statusFor, isActive, estimateFor, HARD_LIMIT_MIN, DEFAULT_MIN };
