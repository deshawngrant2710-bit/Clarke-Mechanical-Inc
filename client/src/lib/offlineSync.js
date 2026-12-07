// ---------------------------------------------------------------------------
//  Offline sync engine (Phase 1).
//
//  Installed onto the axios instance. It:
//   - caches whitelisted GET responses so the tech can read their day offline
//   - queues whitelisted MUTATIONS (status, notes, parts, photos, signoff,
//     inspections, time) when offline / on network failure, then uploads them
//     in the background when the connection returns
//   - exposes a small store (subscribe/getState) for the offline banner
//
//  Deliberately EXCLUDED from offline (high-risk): payments, invoice
//  finalization, customer/job deletion, scheduling changes, and any office
//  billing action. Those still require a live connection.
//
//  Each queued action carries a unique opId (idempotency key), the device id,
//  technician id, and original creation time. Successful items are removed from
//  the queue after the server confirms (2xx). Server errors mark the item
//  'failed' (tap to retry); a 409 marks it 'conflict' for admin review.
// ---------------------------------------------------------------------------
import axios from 'axios';
import { idbGet, idbAll, idbDel, idbSet, idbPutStrict } from './idb';
import { localISO } from './dates';

const DEVICE_KEY = 'cm_device_id';
function deviceId() {
  let d = localStorage.getItem(DEVICE_KEY);
  if (!d) { d = 'dev-' + Math.random().toString(36).slice(2) + Date.now().toString(36); localStorage.setItem(DEVICE_KEY, d); }
  return d;
}
function currentTech() {
  try { return JSON.parse(localStorage.getItem('user') || 'null')?.id || null; } catch { return null; }
}
const opId = () => 'op-' + Date.now().toString(36) + '-' + Math.random().toString(36).slice(2, 10);

// temp-id → real-id map, built as offline-created records sync. Persisted so it
// survives app restarts while dependents are still queued.
let idMap = {};
async function loadIdMap() { try { const c = await idbGet('cache', '__idmap'); if (c?.data) idMap = c.data; } catch { /* ignore */ } }
async function persistIdMap() { try { await idbSet('cache', '__idmap', { data: idMap, at: Date.now() }); } catch { /* ignore */ } }
const remapUrl = (url) => { let u = url || ''; for (const t in idMap) if (u.includes(t)) u = u.split(t).join(idMap[t]); return u; };
function remapDeep(v) {
  if (v == null) return v;
  if (typeof v === 'string') return idMap[v] || v;
  if (Array.isArray(v)) return v.map(remapDeep);
  if (typeof v === 'object') { const o = {}; for (const k in v) o[k] = remapDeep(v[k]); return o; }
  return v;
}
function hasTmp(v) {
  if (v == null) return false;
  if (typeof v === 'string') return v.startsWith('tmp-');
  if (Array.isArray(v)) return v.some(hasTmp);
  if (typeof v === 'object') return Object.values(v).some(hasTmp);
  return false;
}

// By the time a request FAILS, axios has already turned its body into a JSON
// string. Queueing that string (and later re-sending it) made the server receive
// an empty form instead of the photo/status — so queued work never saved. Always
// turn the body back into the original object before queueing or re-sending.
function bodyOf(data) {
  if (typeof data !== 'string') return data ?? null;
  const t = data.trim();
  if (!t) return null;
  if (t[0] === '{' || t[0] === '[') { try { return JSON.parse(t); } catch { return data; } }
  return data;
}
const QUEUE_V = 2;            // queue item format; older items are repaired on launch
const MAX_AUTO_RETRIES = 6;   // server-rejected items stop auto-retrying after this (manual Retry still works)

// Timeouts — without these a weak signal leaves every screen spinning forever.
const T_READ = 45000;         // nothing saved → give a sleeping server time to wake
const T_READ_WEAK = 8000;     // nothing saved AND signal already known to be bad → don't hang
const T_WRITE_SMALL = 10000;  // status / notes / clock: if it hasn't gone through by now, save it on the device
const T_WRITE_PHOTO = 20000;  // photo / signature: same, with a little more room
const T_WRITE = 60000;
const T_SLOW = 120000;        // AI + background re-uploads on a slow link
const T_PROBE = 10000;
// Weak signal ("one bar" in a basement) is worse than none: requests don't fail, they
// crawl. So the app never waits on the network when it has a saved copy:
const RACE_MS = 2500;         // saved copy exists + no answer within this → show the copy, refresh in the background
const FAST_MS = 2000;         // a server answer quicker than this counts as "good signal"
const BG_REFRESH_EVERY = 60000;

// --- observable state for the UI ---
const listeners = new Set();
// online = signal is GOOD (screens use the network). slow = server reachable but crawling
// (screens use saved copies; uploads still trickle out in the background).
let state = { online: navigator.onLine !== false, slow: false, pending: 0, failed: 0, syncing: false, lastSync: null, lastWarm: null, warming: false, items: [] };
function emit() { state = { ...state }; listeners.forEach(l => l(state)); }
export function subscribe(fn) { listeners.add(fn); fn(state); return () => listeners.delete(fn); }
export function getState() { return state; }

async function refreshCounts() {
  const q = (await idbAll('queue')).sort((a, b) => (a.createdAt || '').localeCompare(b.createdAt || ''));
  state.pending = q.filter(x => x.status === 'pending' || x.status === 'syncing').length;
  state.failed = q.filter(x => x.status === 'failed' || x.status === 'conflict').length;
  state.items = q;
  emit();
}

// --- what may be cached / queued ---
const CACHE_GET = [
  /^\/jobs(\?|$)/, /^\/jobs\/[^/]+$/,
  /^\/customers(\?|$)/, /^\/customers\/[^/]+$/,
  /^\/employees(\?|$)/,
  /^\/inspections(\?|$)/, /^\/inspections\/[^/]+$/,
  /^\/billing\/quotes(\?|$)/, /^\/billing\/invoices(\?|$)/, /^\/billing\/invoices\/[^/]+$/,
  /^\/pricebook(\?|$)/, /^\/settings(\?|$)/, /^\/dashboard(\?|$)/,
  /^\/auth\/me$/, /^\/auth\/public-info$/,
  /^\/time(\?|$)/, /^\/time\/active$/,
];
const isCacheableGet = (url) => CACHE_GET.some(r => r.test((url || '').split('#')[0]));

// Bump this whenever an API response shape changes. Cached entries stamped with
// an older version are ignored (and overwritten), so a payload saved by a previous
// release can never be replayed into a newer page that expects more fields.
const CACHE_SCHEMA = 2;

// Only cache real payloads. An error body, an empty object, or an HTML error page
// must never be stored — otherwise it gets replayed later as a "successful"
// response and crashes whichever page expects the real shape.
function isCacheableBody(data, url) {
  if (data === null && url === '/time/active') return true;   // "not clocked in" is a real answer
  if (data == null) return false;
  if (typeof data === 'string') return false;          // HTML/text error pages
  if (Array.isArray(data)) return true;                // list endpoints (empty list is valid)
  if (typeof data !== 'object') return false;
  if (data.error || data.message === 'Quota exceeded') return false;
  return Object.keys(data).length > 0;                 // reject {}
}

// New-record creates that may happen offline (Phase 2). Each maps to the list
// cache to optimistically insert into.
const CREATE_LISTS = { '/customers': true, '/jobs': true, '/billing/quotes': true };
const isCreate = (cfg) => (cfg.method || '').toLowerCase() === 'post' && CREATE_LISTS[cfg.url] === true;

function isQueueable(cfg) {
  const m = (cfg.method || 'get').toLowerCase();
  const url = cfg.url || '';
  if (isCreate(cfg)) return true;
  if (m === 'put' && /^\/jobs\/[^/]+$/.test(url)) {
    // only field edits offline — never scheduling / customer / assignment changes
    const allowed = ['status', 'notes', 'description', 'work_started_at', 'work_ended_at', 'clock_location', 'work_order'];
    const body = bodyOf(cfg.data);
    const keys = body && typeof body === 'object' ? Object.keys(body) : [];
    return keys.length > 0 && keys.every(k => allowed.includes(k));
  }
  if (m === 'put' && /^\/customers\/[^/]+$/.test(url)) return true; // edit customer contact offline
  if (m === 'post' && /^\/jobs\/[^/]+\/(parts|photos|signoff|en-route)$/.test(url)) return url.indexOf('en-route') === -1; // en-route emails; keep online
  if (m === 'delete' && /^\/jobs\/[^/]+\/(parts|photos)\/[^/]+$/.test(url)) return true;
  if ((m === 'post' || m === 'put') && /^\/inspections(\/[^/]+)?$/.test(url)) return true;
  if (m === 'post' && /^\/time\//.test(url)) return true;
  return false;
}

// --- optimistic cache patch so offline reads reflect the change ---
// A save that carries nothing but the work-order form. These arrive every time typing
// pauses, so they are kept as light as possible (see enqueue + applyOptimistic).
const onlyWorkOrder = (d) => !!d && typeof d === 'object' && Object.keys(d).length === 1 && 'work_order' in d;

async function patchCachedRecord(listKey, id, patch) {
  const single = await idbGet('cache', `${listKey}/${id}`);
  if (single?.data) { single.data = { ...single.data, ...patch, _pending: true }; await idbSet('cache', `${listKey}/${id}`, single); }
  const list = await idbGet('cache', listKey);
  if (list && Array.isArray(list.data)) { list.data = list.data.map(r => (r.id === id ? { ...r, ...patch, _pending: true } : r)); await idbSet('cache', listKey, list); }
}
async function applyOptimistic(item) {
  try {
    const m = item.method.toLowerCase();
    const url = item.url;
    if (m === 'put') {
      const j = url.match(/^\/jobs\/([^/]+)$/);
      // Work-order saves don't rewrite the saved job (which can be megabytes with photos)
      // every time typing pauses — the waiting copy is laid over the job when it's read.
      if (j && onlyWorkOrder(item.data)) return;
      if (j) { await patchCachedRecord('/jobs', j[1], item.data || {}); return; }
      const c = url.match(/^\/customers\/([^/]+)$/);
      if (c) { await patchCachedRecord('/customers', c[1], item.data || {}); return; }
      return;
    }
  } catch { /* ignore */ }
}

async function addToListCache(url, entity) {
  const c = await idbGet('cache', url);
  if (c && Array.isArray(c.data)) { c.data = [entity, ...c.data]; await idbSet('cache', url, c); }
}

async function enqueue(cfg) {
  const create = isCreate(cfg);
  const data = bodyOf(cfg.data);
  // Work-order saves with no signal: keep ONE waiting copy per job and overwrite it,
  // instead of queueing a new upload every time typing pauses.
  if ((cfg.method || '').toLowerCase() === 'put' && onlyWorkOrder(data)) {
    const prev = state.items.find(it => it.status === 'pending' && (it.method || '').toLowerCase() === 'put' && it.url === cfg.url && onlyWorkOrder(bodyOf(it.data)));
    if (prev) {
      const item = { ...prev, data, error: null, attempts: 0 };
      try { await idbPutStrict('queue', item); }
      catch (e) { const err = new Error('Could not save this on the device (storage may be full). Free up space or reconnect, then try again.'); err.offlineSaveFailed = true; throw err; }
      try { await applyOptimistic(item); } catch { /* display only */ }
      await refreshCounts();
      if (reachable) setTimeout(() => { processQueue(); }, 50);
      return item;
    }
  }
  const item = {
    v: QUEUE_V,
    opId: cfg.__opId || opId(), method: cfg.method || 'post', url: cfg.url, data,
    status: 'pending', attempts: 0, error: null, force: false, tmpId: null, createListKey: null,
    createdAt: new Date().toISOString(), deviceId: deviceId(), technician: currentTech(),
  };
  if (create) {
    item.tmpId = 'tmp-' + item.opId;
    item.createListKey = cfg.url;
    item.optimistic = { id: item.tmpId, ...(data && typeof data === 'object' ? data : {}), _pending: true };
  } else {
    item.optimistic = { queued: true, opId: item.opId, id: 'tmp-' + item.opId, _pending: true };
  }
  // Save to the device FIRST and make sure it really landed. If the phone's storage
  // is full we must say so — never report "saved" for work that isn't.
  try { await idbPutStrict('queue', item); }
  catch (e) {
    const err = new Error('Could not save this on the device (storage may be full). Free up space or reconnect, then try again.');
    err.offlineSaveFailed = true; err.cause = e;
    throw err;
  }
  try { if (create) await addToListCache(cfg.url, item.optimistic); else await applyOptimistic(item); } catch { /* display only */ }
  await refreshCounts();
  if (reachable) setTimeout(() => { processQueue(); }, 50);   // weak signal: start trickling it out right away
  return item;
}

// --- show queued work on screen until it reaches the server -------------------
// Photos, parts and time-clock actions waiting in the queue are laid over whatever
// the server (or the saved copy) returns, so the tech always sees their own work.
const queuedFor = (re, method = 'post') => state.items.filter(it =>
  it.status !== 'conflict' && (it.method || '').toLowerCase() === method && re.test(it.url || ''));
function overlayPending(url, data) {
  try {
    const u = (url || '').split('?')[0];
    const jm = u.match(/^\/jobs\/([^/]+)$/);
    if (jm && data && typeof data === 'object' && !Array.isArray(data)) {
      const live = new Set(state.items.map(it => 'tmp-' + it.opId));
      const keep = (arr) => (arr || []).filter(x => !(typeof x?.id === 'string' && x.id.startsWith('tmp-')));  // rebuilt below
      const photos = keep(data.photos), parts = keep(data.parts);
      for (const it of queuedFor(new RegExp(`^/jobs/${jm[1]}/photos$`))) {
        const d = bodyOf(it.data) || {};
        if (live.has('tmp-' + it.opId)) photos.push({ id: 'tmp-' + it.opId, proof: d.proof || null, proof_type: d.proof_type || 'image', caption: d.caption || null, created_at: it.createdAt, _pending: true, _failed: it.status === 'failed' });
      }
      for (const it of queuedFor(new RegExp(`^/jobs/${jm[1]}/parts$`))) {
        const d = bodyOf(it.data) || {};
        parts.push({ id: 'tmp-' + it.opId, ...d, created_at: it.createdAt, _pending: true, _failed: it.status === 'failed' });
      }
      // A work order still waiting to upload shows as the job's work order.
      const wo = queuedFor(new RegExp(`^/jobs/${jm[1]}$`), 'put').map(it => bodyOf(it.data)).filter(onlyWorkOrder).pop();
      return { ...data, photos, parts, ...(wo ? { work_order: wo.work_order } : {}) };
    }
    if (u === '/time/active') {
      // Replay everything still waiting to upload, in order, over the server's answer.
      // The job runs the clock: starting a job clocks in, completing it clocks out.
      let active = data && typeof data === 'object' ? data : null;
      for (const it of state.items) {
        if (it.status === 'conflict') continue;
        const m = (it.method || '').toLowerCase(), url = it.url || '', d = bodyOf(it.data) || {}, at = it.createdAt;
        const jm2 = url.match(/^\/jobs\/([^/]+)$/);
        if (m === 'put' && jm2) {
          if (d.status === 'in-progress' && active?.job_id !== jm2[1]) active = { id: 'tmp-' + it.opId, technician_id: it.technician, job_id: jm2[1], job_title: null, clock_in: at, clock_out: null, breaks: [], _pending: true };
          else if ((d.status === 'completed' || d.status === 'cancelled') && active?.job_id === jm2[1]) active = null;
          continue;
        }
        const sm = url.match(/^\/jobs\/([^/]+)\/signoff$/);
        if (m === 'post' && sm) { if (active?.job_id === sm[1]) active = null; continue; }
        if (m !== 'post') continue;
        if (url === '/time/clock-in') { if (!active) active = { id: 'tmp-' + it.opId, technician_id: it.technician, job_id: d.job_id || null, clock_in: at, clock_out: null, breaks: [], _pending: true }; }
        else if (!active) continue;
        else if (url === '/time/clock-out') active = null;
        else if (url === '/time/break/start') active = { ...active, breaks: [...(active.breaks || []), { start: at, end: null }], _pending: true };
        else if (url === '/time/break/end') active = { ...active, breaks: (active.breaks || []).map((b, i, a) => (i === a.length - 1 && !b.end ? { ...b, end: at } : b)), _pending: true };
      }
      return active;
    }
  } catch { /* never break a read over this */ }
  return data;
}

// --- connectivity ---
// Two separate questions:
//   reachable — does the server answer at all?  → background uploads may run
//   online    — does it answer FAST?            → screens may wait on the network
// A weak signal is reachable but not online: the app works from saved copies and
// saves new work on the device instantly, while uploads go out in the background.
let reachable = navigator.onLine !== false;
let fastStreak = 0;
function setOnline(v) {
  if (v) fastStreak = Math.max(fastStreak, 2); else fastStreak = 0;
  const slow = !v && reachable;
  if (state.online !== v || state.slow !== slow) { state.online = v; state.slow = slow; emit(); }
  if (v) { reachable = true; processQueue(); }
}
function setReachable(v) {
  const was = reachable; reachable = v;
  const slow = v && !state.online;
  if (state.slow !== slow) { state.slow = slow; emit(); }
  if (v && !was) processQueue();
}
// Count a server answer: quick answers build towards "good signal" (it takes two in a
// row, so one lucky packet in a basement doesn't flip the app back to waiting on the network).
function sawAnswer(ms) {
  setReachable(true);
  if (ms <= FAST_MS) { fastStreak++; if (fastStreak >= 2 && !state.online) setOnline(true); }
  else if (!state.online) fastStreak = 0;
}
// While signal is bad, quietly check for the server every few seconds. The phone's own
// "online" indicator can't be trusted on weak service, so this is what brings the app
// back and starts the uploads — no need to close and reopen it.
let probing = false, slowProbes = 0;
async function probe() {
  if (probing || !_api) return;
  probing = true;
  const t = Date.now();
  try { await _api.get('/health', { _probe: true, timeout: T_PROBE, params: { t } }); slowProbes = 0; sawAnswer(Date.now() - t); }
  catch (e) {
    if (e?.response) { slowProbes = 0; sawAnswer(Date.now() - t); }
    else {
      fastStreak = 0;
      // A check that merely timed out may just be a very slow link — uploads can still
      // get through, so only call it "no signal" after two in a row. A hard network
      // error means no signal right now.
      const timedOut = e?.code === 'ECONNABORTED' || /timeout/i.test(e?.message || '');
      if (!timedOut || ++slowProbes >= 2) setReachable(false);
    }
  }
  finally { probing = false; }
  // One quick answer → confirm with a second check shortly, so good signal is picked up in seconds.
  if (!state.online && fastStreak === 1) setTimeout(probe, 2500);
}
if (typeof window !== 'undefined') {
  window.addEventListener('online', () => { probe(); });
  window.addEventListener('offline', () => { setReachable(false); setOnline(false); });
  setInterval(() => {
    if (state.online === false) probe();
    if (reachable && (state.pending > 0 || state.items.some(it => it.status === 'failed' && (it.attempts || 0) < MAX_AUTO_RETRIES))) processQueue();
  }, 8000);
  // Coming back to the app (unlocking the phone) is the most common moment signal returns.
  document.addEventListener?.('visibilitychange', () => { if (document.visibilityState === 'visible') { if (state.online === false) probe(); else processQueue(); } });
}

// A saved copy was shown; fetch the fresh one quietly and tell open screens if it changed.
const announce = (name, detail) => { try { window.dispatchEvent(new CustomEvent(name, { detail })); } catch { /* ignore */ } };
const sameData = (a, b) => { try { return JSON.stringify(a) === JSON.stringify(b); } catch { return false; } };
async function storeFresh(url, fresh, previous) {
  if (!isCacheableBody(fresh, url)) return;
  try { await idbSet('cache', url, { data: fresh, at: Date.now(), v: CACHE_SCHEMA }); } catch { /* ignore */ }
  if (!sameData(fresh, previous)) announce('cm-refreshed', { url });
}
const lastBg = new Map();
function bgRefresh(url, previous, force = false) {
  if (!_api || !reachable || (typeof navigator !== 'undefined' && navigator.onLine === false)) return;
  const now = Date.now();
  if (!force && now - (lastBg.get(url) || 0) < BG_REFRESH_EVERY) return;
  lastBg.set(url, now);
  if (lastBg.size > 200) lastBg.clear();
  _api.get(url, { _bg: true, timeout: T_READ, __previous: previous }).catch(() => {});
}

// Something saved on the phone just reached the server. Put the server's version into
// the saved copies straight away, so the photo/part/status never "disappears" from the
// screen in the moment between "uploaded" and "screen refreshed" on a slow connection.
async function afterSynced(item, url, resp) {
  try {
    const m = (item.method || '').toLowerCase();
    const d = bodyOf(item.data) || {};
    const ph = url.match(/^\/jobs\/([^/]+)\/photos$/), pt = url.match(/^\/jobs\/([^/]+)\/parts$/), jb = url.match(/^\/jobs\/([^/]+)$/);
    const jobId = (ph || pt || jb || url.match(/^\/jobs\/([^/]+)\//) || [])[1];
    if (m === 'post' && (ph || pt) && resp?.data?.id) {
      const c = await idbGet('cache', `/jobs/${jobId}`);
      if (c?.data) {
        const entry = ph
          ? { id: resp.data.id, job_id: jobId, caption: resp.data.caption ?? d.caption ?? null, proof_type: resp.data.proof_type || d.proof_type || 'image', created_at: resp.data.created_at || item.createdAt, ...(d.thumb ? { thumb: d.thumb, has_full: true } : { proof: d.proof }) }
          : resp.data;
        const key = ph ? 'photos' : 'parts';
        c.data = { ...c.data, [key]: [...(c.data[key] || []).filter(x => x.id !== entry.id && x.id !== 'tmp-' + item.opId), entry] };
        await idbSet('cache', `/jobs/${jobId}`, c);
      }
    }
    if (m === 'put' && jb && resp?.data && typeof resp.data === 'object') {
      const { photos: _p, parts: _q, ...fields } = resp.data;
      await patchCachedRecord('/jobs', jobId, { ...fields, _pending: false });
    }
    // …and fetch the authoritative copies in the background (no throttle).
    if (jobId) { bgRefresh(`/jobs/${jobId}`, (await idbGet('cache', `/jobs/${jobId}`))?.data, true); }
    if ((jb && d.status) || /^\/time\//.test(url) || /\/signoff$/.test(url)) {
      bgRefresh('/time/active', (await idbGet('cache', '/time/active'))?.data, true);
      if (jb) bgRefresh('/jobs', (await idbGet('cache', '/jobs'))?.data, true);
    }
  } catch { /* display only */ }
}

// Read from the network, but never keep the screen waiting when a saved copy exists:
// if the server hasn't answered within RACE_MS, hand back the copy now and let the
// real request finish in the background.
let netAdapter = null;
function raceAdapter(copy) {
  return (cfg) => new Promise((resolve, reject) => {
    let done = false;
    const t0 = Date.now();
    const real = netAdapter(cfg);
    const timer = setTimeout(async () => {
      if (done) return; done = true;
      setOnline(false);                                   // crawling → switch to "work from this device"
      await ready;
      resolve({ data: overlayPending(cfg.url, copy), status: 200, statusText: 'OK (saved copy)', headers: {}, config: cfg, request: null, fromCache: true });
      real.then((r) => { setReachable(true); return storeFresh(cfg.url, bodyOf(r.data), copy); }).catch(() => {});
    }, RACE_MS);
    real.then(
      (r) => { if (done) return; done = true; clearTimeout(timer); sawAnswer(Date.now() - t0); resolve(r); },
      (e) => { if (done) return; done = true; clearTimeout(timer); reject(e); },
    );
  });
}

// --- background upload ---
let _api = null;
let ready = Promise.resolve();   // resolves once the saved queue has been loaded
let processing = false;
export async function processQueue() {
  if (processing || !reachable || !_api) return;
  processing = true;
  try {
    // 'syncing' is included: an upload interrupted by the app closing must be retried,
    // not left stuck forever. (Only one pass runs at a time, so nothing double-sends,
    // and the server ignores a repeat of an op it already completed.)
    const q = (await idbAll('queue'))
      .filter(x => x.status === 'pending' || x.status === 'syncing' || (x.status === 'failed' && (x.attempts || 0) < MAX_AUTO_RETRIES))
      .sort((a, b) => (a.createdAt || '').localeCompare(b.createdAt || ''));
    if (q.length) { state.syncing = true; emit(); }
    let done = 0;
    for (const item of q) {
      const url = remapUrl(item.url);
      const data = remapDeep(bodyOf(item.data));
      // A dependency (e.g. an offline-created customer) hasn't synced yet — hold
      // this item and try again on a later pass so we never send a temp id.
      if (url.includes('tmp-') || hasTmp(data)) { item.status = 'pending'; await idbSet('queue', null, item); continue; }
      item.status = 'syncing'; await idbSet('queue', null, item); await refreshCounts();
      try {
        const resp = await _api.request({
          method: item.method, url, data, _skipQueue: true, timeout: T_SLOW,
          __opId: item.opId, __force: !!item.force, __queuedAt: item.createdAt,
        });
        // A create just got its real id — record it and fix the cached list entry.
        if (item.tmpId && resp?.data?.id) {
          idMap[item.tmpId] = resp.data.id; await persistIdMap();
          if (item.createListKey) {
            const c = await idbGet('cache', item.createListKey);
            if (c && Array.isArray(c.data)) {
              c.data = c.data.map(e => (e.id === item.tmpId ? { ...e, id: resp.data.id, _pending: false } : e));
              await idbSet('cache', item.createListKey, c);
            }
          }
        }
        await afterSynced(item, url, resp);      // server's version goes into the saved copies first…
        await idbDel('queue', item.opId);        // …then the queued item is dropped (confirmed by server)
        done++;
      } catch (err) {
        if (err && err.response) {                // server answered → real error
          item.status = err.response.status === 409 ? 'conflict' : 'failed';
          item.error = err.response.data?.error || `HTTP ${err.response.status}`;
          item.attempts += 1; await idbSet('queue', null, item);
        } else {                                  // no answer → stop, keep pending, wait for the next check
          item.status = 'pending'; await idbSet('queue', null, item); setReachable(false); break;
        }
      }
    }
    if (done && typeof window !== 'undefined') announce('cm-synced', { count: done });
  } finally {
    processing = false; state.syncing = false; state.lastSync = new Date().toISOString();
    await refreshCounts();
  }
}

// One-time repair on launch: items saved by the old (broken) format get their body
// restored and a fresh set of retries, and anything stuck mid-upload is released.
// This is what rescues photos that were taken offline before this fix.
async function repairQueue() {
  try {
    for (const it of await idbAll('queue')) {
      let changed = false;
      if (it.v !== QUEUE_V) {
        it.data = bodyOf(it.data); it.v = QUEUE_V; changed = true;
        if (it.status === 'failed') { it.status = 'pending'; it.attempts = 0; it.error = null; }
      }
      if (it.status === 'syncing') { it.status = 'pending'; changed = true; }
      if (changed) await idbSet('queue', null, it);
    }
  } catch { /* ignore */ }
  try { navigator.storage?.persist?.(); } catch { /* ignore */ }   // ask the phone not to evict offline work
}

// Proactively pull down the datasets a technician needs, so they can go offline
// having loaded everything (not just the screens they happened to open). Reads
// go through the GET interceptor, which caches them.
export async function warmCache() {
  if (!_api || !localStorage.getItem('token')) return { ok: 0, failed: 0 };
  state.warming = true; emit();
  // Everyone-who-can-go-offline needs these. Quotes + settings are office/admin
  // only (they 403 for a technician), so only warm them for those roles —
  // otherwise every technician session spams the console with 403s on launch.
  const role = (() => { try { return JSON.parse(localStorage.getItem('user') || 'null')?.role || null; } catch { return null; } })();
  const core = ['/jobs', '/customers', '/employees', '/inspections', '/pricebook'];
  if (role === 'admin' || role === 'office') core.push('/billing/quotes', '/settings');
  let ok = 0, failed = 0;
  for (const u of core) { try { await _api.get(u); ok++; } catch { failed++; } }
  try {
    const me = currentTech();
    const list = (await idbGet('cache', '/jobs'))?.data || [];
    // Today and the next two days, so tomorrow's first job opens fully in a basement too.
    const day = (n) => { const d = new Date(); d.setDate(d.getDate() + n); return localISO(d); };
    const from = day(-1), to = day(2);
    const mine = list.filter(j => (j.technician_id === me || (j.additional_technician_ids || []).includes(me))
      && !['completed', 'cancelled'].includes(j.status) && j.scheduled_date >= from && j.scheduled_date <= to).slice(0, 12);
    for (const j of mine) { try { await _api.get(`/jobs/${j.id}`); ok++; } catch { failed++; } }
  } catch { /* ignore */ }
  state.warming = false; state.lastWarm = new Date().toISOString(); emit();
  return { ok, failed };
}

export async function retryFailed() {
  const q = await idbAll('queue');
  for (const it of q) if (it.status === 'failed') { it.status = 'pending'; it.attempts = 0; it.error = null; await idbSet('queue', null, it); }
  await refreshCounts();
  processQueue();
}

// Sync-review actions.
export async function discardItem(id) { await idbDel('queue', id); await refreshCounts(); }
export async function forceItem(id) {   // "keep mine" — resend, overriding a conflict
  const q = await idbAll('queue');
  const it = q.find(x => x.opId === id);
  if (it) { it.status = 'pending'; it.force = true; it.error = null; await idbSet('queue', null, it); }
  await refreshCounts();
  processQueue();
}

// --- install onto axios ---
export function installOffline(api) {
  _api = api;

  // Attach an idempotency key (reused across the first send + any retry), the
  // device id, and — for job edits — the base version for conflict detection.
  api.interceptors.request.use(async (cfg) => {
    const method = (cfg.method || 'get').toLowerCase();
    const queueable = isQueueable(cfg);
    const cacheable = method === 'get' && isCacheableGet(cfg.url);
    cfg.__t0 = Date.now();
    let copy;                                  // the saved copy of this screen's data, if any
    if (cacheable) { try { const c = await idbGet('cache', cfg.url); if (c && c.v === CACHE_SCHEMA && isCacheableBody(c.data, cfg.url)) copy = c; } catch { /* ignore */ } }
    // A job never opened on this phone still has its row in the saved job list — good
    // enough to show immediately while the full job loads in the background.
    if (!copy && method === 'get') {
      const jm0 = (cfg.url || '').match(/^\/jobs\/([^/?]+)$/);
      if (jm0) {
        try {
          const lc = await idbGet('cache', '/jobs');
          const row = Array.isArray(lc?.data) ? lc.data.find(j => j.id === jm0[1]) : null;
          if (row) copy = { data: { photos: [], parts: [], ...row, _partial: true }, partial: true };
        } catch { /* ignore */ }
      }
    }
    const hasCopy = !!copy;
    const background = !!(cfg._skipQueue || cfg._probe || cfg._bg);
    const knownOffline = state.online === false || (typeof navigator !== 'undefined' && navigator.onLine === false);

    // Never wait forever on a weak signal.
    if (!cfg.timeout) {
      const slow = /^\/(assistant|ai)\b/.test(cfg.url || '');
      const heavy = !!(cfg.data && typeof cfg.data === 'object' && (cfg.data.proof || cfg.data.signature));
      cfg.timeout = slow ? T_SLOW : queueable ? (heavy ? T_WRITE_PHOTO : T_WRITE_SMALL)
        : method === 'get' ? (knownOffline && !background ? T_READ_WEAK : T_READ) : T_WRITE;
    }
    if (!background) {
      if (knownOffline && ((cacheable && hasCopy) || queueable)) {
        // Signal already known to be bad → don't touch the network for things the device
        // can answer itself (saved copy / save-for-later). Instant, no spinner.
        cfg.adapter = () => Promise.reject(Object.assign(new Error('Offline'), { config: cfg, code: 'ERR_NETWORK', isOfflineShortcut: true }));
        if (cacheable && hasCopy) bgRefresh(cfg.url, copy.data);      // …but keep the copy fresh when the server is reachable
      } else if (cacheable && hasCopy && netAdapter) {
        // Signal looks fine → ask the server, but fall back to the saved copy after RACE_MS.
        cfg.timeout = T_READ;
        cfg.adapter = raceAdapter(copy.data);
      }
    }

    if (queueable) {
      cfg.__opId = cfg.__opId || opId();
      cfg.headers = { ...(cfg.headers || {}), 'X-Op-Id': cfg.__opId, 'X-Device-Id': deviceId() };
      if (cfg.__force) cfg.headers['X-Force'] = 'true';
      if (cfg.__queuedAt) cfg.headers['X-Queued-At'] = cfg.__queuedAt;   // when it really happened (offline)
      const jm = (cfg.method || '').toLowerCase() === 'put' && !onlyWorkOrder(bodyOf(cfg.data)) && (cfg.url || '').match(/^\/jobs\/([^/]+)$/);
      if (jm) {
        try { const c = await idbGet('cache', `/jobs/${jm[1]}`); if (c?.data?.updated_at) cfg.headers['X-Base-Updated-At'] = c.data.updated_at; } catch { /* ignore */ }
      }
    }
    return cfg;
  });

  api.interceptors.response.use(
    async (resp) => {
      const cfg = resp.config || {};
      if (resp.fromCache) return resp;                    // a saved copy, already prepared — not news from the server
      if ((cfg.method || 'get').toLowerCase() === 'get' && isCacheableGet(cfg.url) && isCacheableBody(resp.data, cfg.url)) {
        if (cfg._bg) await storeFresh(cfg.url, resp.data, cfg.__previous);
        else { try { await idbSet('cache', cfg.url, { data: resp.data, at: Date.now(), v: CACHE_SCHEMA }); } catch { /* ignore */ } }
        await ready;
        resp.data = overlayPending(cfg.url, resp.data);
      }
      // Background uploads/refreshes prove the server is reachable, but say nothing about
      // speed (a big photo is slow on any signal) — only ordinary requests are timed.
      if (cfg._bg || cfg._skipQueue) setReachable(true);
      else if (!cfg._probe) sawAnswer(Date.now() - (cfg.__t0 || Date.now()));
      return resp;
    },
    async (error) => {
      const cfg = error?.config || {};
      if (cfg._skipQueue || cfg._probe || cfg._bg) return Promise.reject(error);   // background work — don't re-queue
      if (error?.response) sawAnswer(Date.now() - (cfg.__t0 || Date.now()));        // the server answered (even with an error)
      const isNetwork = !error?.response;                 // no response → offline / timeout / network
      if (isNetwork) {
        // A timeout means the server is there but crawling; anything else means no signal at all.
        if (!error.isOfflineShortcut && !(error.code === 'ECONNABORTED' || /timeout/i.test(error.message || ''))) setReachable(false);
        setOnline(false);
        const m = (cfg.method || 'get').toLowerCase();
        if (m === 'get' && isCacheableGet(cfg.url)) {
          const c = await idbGet('cache', cfg.url);
          // Serve the cache only if it holds a real payload — a previously stored
          // error/partial body must not be replayed as a success.
          if (c && c.v === CACHE_SCHEMA && isCacheableBody(c.data, cfg.url)) {
            await ready;
            return { data: overlayPending(cfg.url, c.data), status: 200, statusText: 'OK (cache)', headers: {}, config: cfg, fromCache: true };
          }
          // This exact job was never opened on this phone — but it IS in the saved job
          // list, so show what we have (details, address, status) instead of an error.
          const jm = (cfg.url || '').match(/^\/jobs\/([^/?]+)$/);
          if (jm) {
            const listCopy = await idbGet('cache', '/jobs');
            const row = Array.isArray(listCopy?.data) ? listCopy.data.find(j => j.id === jm[1]) : null;
            if (row) {
              await ready;
              return { data: overlayPending(cfg.url, { photos: [], parts: [], ...row, _partial: true }), status: 200, statusText: 'OK (from job list)', headers: {}, config: cfg, fromCache: true };
            }
          }
        }
        if (isQueueable(cfg)) {
          const item = await enqueue(cfg);                // throws (clearly) if the device couldn't save it
          return { data: item.optimistic, status: 202, statusText: 'Queued', headers: {}, config: cfg, queued: true };
        }
        if (!error.message || /Network Error|timeout/i.test(error.message)) {
          error.message = m === 'get' ? 'No connection — this screen has not been saved for offline use yet.' : 'No connection — this action needs the internet.';
        }
        error.offline = true;
      }
      return Promise.reject(error);
    }
  );
  try { netAdapter = axios.getAdapter(api.defaults.adapter); } catch { netAdapter = null; }
  ready = loadIdMap().then(repairQueue).then(refreshCounts).catch(() => {});
  ready.finally(() => {
    processQueue();
    // Warm the cache shortly after load (best-effort) so an unplanned signal
    // drop still leaves the tech with a usable copy of their day.
    if (state.online !== false) setTimeout(() => { warmCache(); }, 4000);
  });
}
