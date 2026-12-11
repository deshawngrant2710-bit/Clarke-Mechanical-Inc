// Notes — the parts that don't draw anything:
//   • how notes are grouped in the list (Pinned, Today, Yesterday, Previous 7 Days,
//     Previous 30 Days, then months, then years)
//   • the title / preview / dates shown for a note
//   • cleaning note text before it goes on screen
//   • the copy kept on this device, so notes open and save with no signal and upload
//     by themselves when signal returns
import { idbGet, idbSet } from './idb';

/* ------------------------------ text ------------------------------ */
const decode = (s) => s.replace(/&nbsp;/g, ' ').replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&#39;/g, "'").replace(/&amp;/g, '&');
export function plainLines(html) {
  return decode(String(html || '').replace(/<br\s*\/?>/gi, '\n').replace(/<\/(div|p|h1|h2|h3|li|tr|pre|blockquote|ul|ol|table)>/gi, '\n').replace(/<\/(td|th)>/gi, ' ').replace(/<[^>]+>/g, ''))
    .split('\n').map(l => l.replace(/\s+/g, ' ').trim()).filter(Boolean);
}
export const plainText = (html) => plainLines(html).join('\n');
export function describe(html) {
  const l = plainLines(html);
  const photo = /<img\b/i.test(html || '');
  return { title: (l[0] || (photo ? 'Photo' : 'New Note')).slice(0, 140), preview: (l[1] || '').slice(0, 200), has_checklist: /<ul class="cl">/.test(html || ''), has_photo: photo, has_table: /<table/i.test(html || '') };
}

const OK_TAGS = new Set(['DIV', 'P', 'BR', 'B', 'STRONG', 'I', 'EM', 'U', 'S', 'STRIKE', 'DEL', 'H1', 'H2', 'H3', 'UL', 'OL', 'LI', 'PRE', 'BLOCKQUOTE', 'SPAN', 'TABLE', 'TBODY', 'TR', 'TD', 'TH', 'IMG']);
const DROP_WHOLE = new Set(['SCRIPT', 'STYLE', 'IFRAME', 'OBJECT', 'EMBED', 'NOSCRIPT', 'TEMPLATE', 'SVG', 'MATH', 'LINK', 'META']);
// Make note text safe and tidy before it is shown or saved: only plain formatting
// survives (this also strips the styling that pasting from a web page brings along).
export function cleanHtml(html) {
  if (typeof DOMParser === 'undefined') return String(html || '');
  const doc = new DOMParser().parseFromString(`<div id="r">${String(html || '')}</div>`, 'text/html');
  const root = doc.getElementById('r');
  const walk = (node) => {
    for (const el of [...node.children]) {
      const tag = el.tagName.toUpperCase();
      if (DROP_WHOLE.has(tag)) { el.remove(); continue; }
      walk(el);
      if (!OK_TAGS.has(tag)) { el.replaceWith(...el.childNodes); continue; }
      for (const a of [...el.attributes]) {
        const n = a.name.toLowerCase(), v = a.value;
        const keep = (tag === 'UL' && n === 'class' && (v === 'cl' || v === 'dash'))
          || (tag === 'LI' && n === 'data-done' && v === '1')
          || (tag === 'IMG' && n === 'data-file' && /^[a-zA-Z0-9-]{8,64}$/.test(v))
          || (tag === 'IMG' && n === 'src' && /^data:image\/(jpeg|jpg|png|webp|gif);base64,/.test(v));
        if (!keep) el.removeAttribute(a.name);
      }
      if (tag === 'IMG' && !el.getAttribute('data-file') && !el.getAttribute('src')) el.remove();
    }
  };
  walk(root);
  return root.innerHTML;
}

// What is sent to the server: photos already stored there travel as a reference only.
export function bodyForSave(html, savedFiles) {
  return String(html || '').replace(/<img\b[^>]*>/gi, (tag) => {
    const id = (tag.match(/data-file="([^"]+)"/) || [])[1];
    const src = (tag.match(/src="(data:image\/[^"]+)"/) || [])[1];
    if (id && savedFiles && savedFiles.has(id)) return `<img data-file="${id}">`;
    if (id && src) return `<img data-file="${id}" src="${src}">`;
    if (id) return `<img data-file="${id}">`;
    return src ? `<img src="${src}">` : '';
  });
}
// The same text with the photos' pictures left out (for comparing two versions).
export const bodyBare = (html) => bodyForSave(html, null).replace(/ src="[^"]*"/g, '');
// Put the pictures back into text that only has references.
export function withPhotos(html, files) {
  return String(html || '').replace(/<img data-file="([^"]+)"(?: src="[^"]*")?>/g, (m, id) => (files && files[id] ? `<img data-file="${id}" src="${files[id]}">` : m));
}

/* ------------------------------ dates ------------------------------ */
const dayStart = (d) => new Date(d.getFullYear(), d.getMonth(), d.getDate()).getTime();
const daysAgo = (iso, now) => Math.round((dayStart(now) - dayStart(new Date(iso))) / 864e5);
const valid = (iso) => !!iso && !Number.isNaN(new Date(iso).getTime());

// The short date on a note's row: a time today, "Yesterday", the weekday this week, else 11/3/26.
export function rowDate(iso, now = new Date()) {
  if (!valid(iso)) return '';
  const d = new Date(iso), ago = daysAgo(iso, now);
  if (ago <= 0) return d.toLocaleTimeString('en-US', { hour: 'numeric', minute: '2-digit' });
  if (ago === 1) return 'Yesterday';
  if (ago < 7) return d.toLocaleDateString('en-US', { weekday: 'long' });
  return d.toLocaleDateString('en-US', { month: 'numeric', day: 'numeric', year: '2-digit' });
}
// The line at the top of an open note: "December 11, 2026 at 3:42 PM".
export function longDate(iso) {
  if (!valid(iso)) return '';
  const d = new Date(iso);
  return `${d.toLocaleDateString('en-US', { month: 'long', day: 'numeric', year: 'numeric' })} at ${d.toLocaleTimeString('en-US', { hour: 'numeric', minute: '2-digit' })}`;
}

// Notes → sections, in the order the list shows them.
//   sort: 'edited' (default) | 'created' | 'title'
export function groupNotes(notes, { now = new Date(), sort = 'edited', pins = true } = {}) {
  const when = (n) => (sort === 'created' ? n.created_at : n.updated_at) || n.created_at || '';
  const sorted = [...notes].sort(sort === 'title'
    ? (a, b) => String(a.title || '').localeCompare(String(b.title || ''), 'en', { sensitivity: 'base', numeric: true })
    : (a, b) => String(when(b)).localeCompare(String(when(a))));
  const sections = [];
  const add = (key, label, n) => { let s = sections.find(x => x.key === key); if (!s) { s = { key, label, notes: [] }; sections.push(s); } s.notes.push(n); };
  const pinned = pins ? sorted.filter(n => n.pinned) : [];
  for (const n of pinned) add('pinned', 'Pinned', n);
  const rest = pins ? sorted.filter(n => !n.pinned) : sorted;
  if (sort === 'title') { for (const n of rest) add('notes', pinned.length ? 'Notes' : '', n); return sections; }
  for (const n of rest) {
    const iso = when(n);
    if (!valid(iso)) { add('older', 'Older', n); continue; }
    const d = new Date(iso), ago = daysAgo(iso, now);
    if (ago <= 0) add('today', 'Today', n);
    else if (ago === 1) add('yesterday', 'Yesterday', n);
    else if (ago <= 7) add('week', 'Previous 7 Days', n);
    else if (ago <= 30) add('month', 'Previous 30 Days', n);
    else if (d.getFullYear() === now.getFullYear()) add(`m${d.getMonth()}`, d.toLocaleDateString('en-US', { month: 'long' }), n);
    else add(`y${d.getFullYear()}`, String(d.getFullYear()), n);
  }
  return sections;
}

// Days left before a deleted note is removed for good.
export function daysLeft(deletedAt, keepDays = 30, now = new Date()) {
  if (!valid(deletedAt)) return keepDays;
  return Math.max(0, keepDays - Math.floor((now.getTime() - new Date(deletedAt).getTime()) / 864e5));
}

/* ------------------------ the copy on this device ------------------------ */
// Everything is kept per person, so two people sharing a phone never see each other's notes.
const K = (uid, what) => `notes:${uid || 'anon'}:${what}`;
export const newId = () => (typeof crypto !== 'undefined' && crypto.randomUUID ? crypto.randomUUID() : `n-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 12)}${Math.random().toString(36).slice(2, 8)}`);

export async function readLocal(uid) {
  const [list, drafts] = await Promise.all([idbGet('cache', K(uid, 'list')), idbGet('cache', K(uid, 'drafts'))]);
  return { notes: list?.notes || [], folders: list?.folders || [], at: list?.at || 0, drafts: drafts || {} };
}
export const writeList = (uid, notes, folders) => idbSet('cache', K(uid, 'list'), { notes: notes.map(n => ({ ...n, body: bodyBare(n.body) })), folders, at: Date.now() });
export const writeDrafts = (uid, drafts) => idbSet('cache', K(uid, 'drafts'), drafts);
export const readFiles = async (uid, noteId) => (await idbGet('cache', K(uid, `files:${noteId}`))) || null;
export const writeFiles = (uid, noteId, files) => idbSet('cache', K(uid, `files:${noteId}`), files);

// A draft = a note (or changes to one) that has not reached the server yet:
//   { id, is_new, body?, folder_id?, pinned?, created_at, edited_at (ms), tries }
// Lay the drafts over the server's list so the screen always shows the newest text.
export function mergeDrafts(serverNotes, drafts) {
  const out = serverNotes.map(n => {
    const d = drafts[n.id];
    if (!d) return n;
    const m = { ...n, _unsynced: true };
    if (typeof d.body === 'string') { Object.assign(m, describe(d.body), { body: d.body, updated_at: new Date(d.edited_at || Date.now()).toISOString() }); }
    if ('folder_id' in d) m.folder_id = d.folder_id;
    if ('pinned' in d) m.pinned = d.pinned;
    return m;
  });
  for (const d of Object.values(drafts)) {
    if (!d.is_new || serverNotes.some(n => n.id === d.id)) continue;
    const iso = new Date(d.edited_at || Date.now()).toISOString();
    out.push({ id: d.id, ...describe(d.body || ''), body: d.body || '', folder_id: d.folder_id || null, pinned: !!d.pinned, created_at: d.created_at || iso, updated_at: iso, deleted_at: null, file_ids: [], _unsynced: true, _new: true });
  }
  return out;
}

// Upload one draft. → the saved note, or null if it could not be sent right now.
// (Sending the same draft twice is harmless; an older copy never replaces newer text.)
export async function pushDraft(api, d, savedFiles) {
  const payload = { edited_at: d.edited_at };
  if (typeof d.body === 'string') payload.body = bodyForSave(d.body, savedFiles);
  if ('folder_id' in d) payload.folder_id = d.folder_id;
  if ('pinned' in d) payload.pinned = d.pinned;
  const heavy = /src="data:image/.test(payload.body || '');
  const cfg = { timeout: heavy ? 60000 : 20000 };
  const r = d.is_new
    ? await api.post('/notes', { id: d.id, created_at: d.created_at, body: '', ...payload }, cfg)
    : await api.put(`/notes/${d.id}`, payload, cfg);
  return r && r.data && r.data.id ? r.data : null;
}

// The server kept a newer version of this note (it was edited somewhere else after this
// copy was written). True when this copy's words differ, so they must not be thrown away.
export const lostRace = (d, saved) => !!(saved && saved.stale && typeof d.body === 'string' && bodyBare(d.body) !== bodyBare(saved.body));
// Keep a draft's words as a brand-new note (used when the original is gone, locked, or newer elsewhere).
export const asNewNote = (d) => ({ ...d, id: newId(), is_new: true, created_at: new Date().toISOString(), tries: (d.tries || 0) + 1 });

// Upload every waiting draft (called when the app opens, when signal returns, and on a timer).
let flushing = false;
export async function flushDrafts(api, uid) {
  if (flushing || !uid) return { sent: 0, left: 0 };
  flushing = true;
  let sent = 0;
  try {
    const drafts = (await idbGet('cache', K(uid, 'drafts'))) || {};
    const put = async (fn) => { const now = (await idbGet('cache', K(uid, 'drafts'))) || {}; fn(now); await writeDrafts(uid, now); };
    // The original can't take this copy — keep the words as a new note (at most twice), else stop retrying.
    const keepWords = (d, why) => put(now => {
      if (!now[d.id] || (now[d.id].edited_at || 0) > (d.edited_at || 0)) return;
      delete now[d.id];
      if (typeof d.body !== 'string' || !plainText(d.body)) return;
      if ((d.tries || 0) >= 2) now[d.id] = { ...d, rejected: why || 'Could not be saved' }; else { const n = asNewNote(d); now[n.id] = n; }
    });
    for (const d of Object.values(drafts)) {
      if (d.rejected) continue;
      if (d.is_new && typeof d.body === 'string' && !plainText(d.body) && !/<img\b|<table/i.test(d.body)) continue;   // empty new note
      try {
        const saved = await pushDraft(api, d, null);
        if (!saved) continue;
        if (lostRace(d, saved)) { await keepWords(d); continue; }
        // Only forget the draft if nothing newer was typed while it was uploading.
        await put(now => { if (now[d.id] && (now[d.id].edited_at || 0) <= (d.edited_at || 0)) delete now[d.id]; });
        sent += 1;
      } catch (e) {
        const status = e && e.response && e.response.status;
        const why = e && e.response && e.response.data && e.response.data.error;
        if (status === 413 || (status === 400 && d.is_new)) await put(now => { if (now[d.id]) now[d.id] = { ...now[d.id], rejected: why || 'Could not be saved' }; });
        else if (status === 404 || status === 409 || status === 400) await keepWords(d, why);
        else break;                                                                    // no signal — try again later
      }
    }
    const left = Object.values((await idbGet('cache', K(uid, 'drafts'))) || {}).filter(d => !d.rejected).length;
    return { sent, left };
  } finally { flushing = false; }
}
