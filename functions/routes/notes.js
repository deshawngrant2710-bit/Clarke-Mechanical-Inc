// Notes — each staff member's own notepad (like the Notes app on a phone).
//   • Notes are PRIVATE: every route only ever touches the signed-in person's notes.
//   • Folders, pinning, and a Recently Deleted bin that empties itself after 30 days.
//   • Photos in a note are stored separately (collection note_files) and sent only when
//     the note is opened.
const express = require('express');
const { v4: uuid } = require('uuid');
const { getById, findWhere, create, update, remove } = require('../lib/db');
const { authMiddleware, requireRole } = require('../middleware/auth');
const { sanitize, describe, ID_RE } = require('../lib/noteHtml');

const router = express.Router();
router.use(authMiddleware, requireRole('admin', 'office', 'technician', 'leads'));

const KEEP_DELETED_DAYS = 30;
const DAY = 864e5;
const nowIso = () => new Date().toISOString();

// A time the phone reports (for notes written with no signal) is used only if it is
// believable: not in the future, not more than 60 days old.
function deviceTime(v) {
  const t = typeof v === 'number' ? v : Date.parse(v);
  if (!Number.isFinite(t)) return null;
  const now = Date.now();
  return t <= now + 5 * 60000 && t >= now - 60 * DAY ? new Date(t).toISOString() : null;
}

const mine = (req, r) => !!r && r.owner_id === req.user.id;
// What the list gets: everything except internal fields.
const shape = (n) => ({
  id: n.id, title: n.title, preview: n.preview, body: n.body || '', folder_id: n.folder_id || null,
  pinned: !!n.pinned, pinned_at: n.pinned_at || null, created_at: n.created_at, updated_at: n.edited_at || n.created_at,
  deleted_at: n.deleted_at || null, has_checklist: !!n.has_checklist, has_photo: !!n.has_photo, has_table: !!n.has_table,
  file_ids: n.file_ids || [],
});

async function removeForever(note) {
  for (const f of await findWhere('note_files', 'note_id', note.id)) await remove('note_files', f.id);
  await remove('notes', note.id);
}

async function folderOf(req, id) {
  if (!id) return null;
  const f = await getById('note_folders', String(id));
  return mine(req, f) ? f.id : null;
}

// Store the text + any new photos; returns the fields to save on the note.
async function storeBody(req, noteId, html, previousIds = []) {
  const clean = sanitize(html);
  for (const f of clean.files) {
    const existing = await getById('note_files', f.id);
    if (existing && !(existing.owner_id === req.user.id && existing.note_id === noteId)) continue;   // never overwrite someone else's
    if (existing) await update('note_files', f.id, { data: f.data });
    else await create('note_files', f.id, { note_id: noteId, owner_id: req.user.id, data: f.data, created_at: nowIso() });
  }
  // A photo reference only counts if that photo really exists on this note.
  const stored = new Set((await findWhere('note_files', 'note_id', noteId)).filter(f => f.owner_id === req.user.id).map(f => f.id));
  const fileIds = clean.fileIds.filter(id => stored.has(id));
  const body = clean.html.replace(/<img data-file="([^"]+)">/g, (m, id) => (stored.has(id) ? m : ''));
  for (const id of previousIds) if (!fileIds.includes(id) && stored.has(id)) await remove('note_files', id);   // photo was taken out of the note
  return { body, file_ids: fileIds, ...describe(body, fileIds) };
}

// GET /api/notes → { notes, folders }. Notes come newest first and include their text
// (so they can be read with no signal); photos are fetched per note.
router.get('/', async (req, res) => {
  const [all, folders] = await Promise.all([findWhere('notes', 'owner_id', req.user.id), findWhere('note_folders', 'owner_id', req.user.id)]);
  const cutoff = new Date(Date.now() - KEEP_DELETED_DAYS * DAY).toISOString();
  const keep = [];
  for (const n of all) {
    if (n.deleted_at && n.deleted_at < cutoff) { try { await removeForever(n); } catch { /* next time */ } continue; }
    keep.push(n);
  }
  keep.sort((a, b) => String(b.edited_at || b.created_at || '').localeCompare(String(a.edited_at || a.created_at || '')));
  folders.sort((a, b) => String(a.name || '').localeCompare(String(b.name || ''), 'en', { sensitivity: 'base' }));
  res.json({ notes: keep.map(shape), folders: folders.map(f => ({ id: f.id, name: f.name })), keep_deleted_days: KEEP_DELETED_DAYS });
});

// ---- folders (declared before /:id) ----
const folderName = (v) => String(v || '').replace(/\s+/g, ' ').trim().slice(0, 60);
router.post('/folders', async (req, res) => {
  const name = folderName(req.body?.name);
  if (!name) return res.status(400).json({ error: 'Give the folder a name' });
  const existing = await findWhere('note_folders', 'owner_id', req.user.id);
  if (existing.length >= 100) return res.status(400).json({ error: 'That is a lot of folders — delete one first' });
  if (existing.some(f => f.name.toLowerCase() === name.toLowerCase())) return res.status(400).json({ error: 'You already have a folder with that name' });
  const f = await create('note_folders', uuid(), { owner_id: req.user.id, name, created_at: nowIso() });
  res.status(201).json({ id: f.id, name: f.name });
});
router.put('/folders/:id', async (req, res) => {
  const f = await getById('note_folders', req.params.id);
  if (!mine(req, f)) return res.status(404).json({ error: 'Folder not found' });
  const name = folderName(req.body?.name);
  if (!name) return res.status(400).json({ error: 'Give the folder a name' });
  await update('note_folders', f.id, { name });
  res.json({ id: f.id, name });
});
// Deleting a folder never deletes notes — they move back to the main "Notes" folder.
router.delete('/folders/:id', async (req, res) => {
  const f = await getById('note_folders', req.params.id);
  if (!mine(req, f)) return res.status(404).json({ error: 'Folder not found' });
  let moved = 0;
  for (const n of await findWhere('notes', 'folder_id', f.id)) if (mine(req, n)) { await update('notes', n.id, { folder_id: null }); moved += 1; }
  await remove('note_folders', f.id);
  res.json({ ok: true, moved });
});

// ---- notes ----
async function saveNote(req, res, existing) {
  const b = req.body || {};
  const patch = {};
  if (typeof b.body === 'string') {
    // (A phone whose clock is set ahead must not make every later edit look "older".)
    const edited = Math.min(Number(b.edited_at) || 0, Date.now());
    // An older copy arriving late (written offline, uploaded after a newer edit) never
    // replaces the newer text.
    if (existing && edited && existing.client_edited_at && edited < existing.client_edited_at) return res.json({ ...shape(existing), stale: true });
    Object.assign(patch, await storeBody(req, existing ? existing.id : req.noteId, b.body, existing?.file_ids || []));
    if (!existing || patch.body !== existing.body) patch.edited_at = deviceTime(b.edited_at) || nowIso();   // pinning or moving a note does not change its date
    if (edited) patch.client_edited_at = edited;
  }
  if ('folder_id' in b) patch.folder_id = await folderOf(req, b.folder_id);
  if ('pinned' in b) { patch.pinned = !!b.pinned; patch.pinned_at = b.pinned ? nowIso() : null; }
  if (existing) return res.json(shape(await update('notes', existing.id, patch)));
  const created = deviceTime(b.created_at) || nowIso();
  const saved = await create('notes', req.noteId, {
    owner_id: req.user.id, owner_name: req.user.name || null,
    body: '', title: 'New Note', preview: '', file_ids: [], folder_id: null, pinned: false, pinned_at: null,
    ...patch, created_at: created, edited_at: patch.edited_at || created, deleted_at: null,
  });
  res.status(201).json(shape(saved));
}

// POST /api/notes { id?, body, folder_id?, pinned?, edited_at?, created_at? }
// The phone picks the id, so a note written with no signal can be uploaded later (and
// uploading it twice changes nothing).
router.post('/', async (req, res, next) => {
  try {
    const id = ID_RE.test(String(req.body?.id || '')) ? String(req.body.id) : uuid();
    const existing = await getById('notes', id);
    if (existing && !mine(req, existing)) return res.status(409).json({ error: 'Could not save this note — try again' });
    req.noteId = id;
    await saveNote(req, res, existing || null);
  } catch (e) { next(e); }
});

router.put('/:id', async (req, res, next) => {
  try {
    const n = await getById('notes', req.params.id);
    if (!mine(req, n)) return res.status(404).json({ error: 'Note not found' });
    if (n.deleted_at && typeof req.body?.body === 'string') return res.status(400).json({ error: 'This note is in Recently Deleted. Recover it to edit it.' });
    await saveNote(req, res, n);
  } catch (e) { next(e); }
});

// GET /api/notes/:id/files → { files: { id: 'data:image/…' } } — the note's photos.
router.get('/:id/files', async (req, res) => {
  const n = await getById('notes', req.params.id);
  if (!mine(req, n)) return res.status(404).json({ error: 'Note not found' });
  const files = {};
  for (const f of await findWhere('note_files', 'note_id', n.id)) if (f.owner_id === req.user.id) files[f.id] = f.data;
  res.json({ files });
});

// DELETE /api/notes/:id — moves it to Recently Deleted. A note already there (or
// ?forever=1) is deleted for good.
router.delete('/:id', async (req, res) => {
  const n = await getById('notes', req.params.id);
  if (!mine(req, n)) return res.json({ ok: true, gone: true });          // already gone — nothing to do
  if (n.deleted_at || req.query.forever === '1') { await removeForever(n); return res.json({ ok: true, forever: true }); }
  res.json(shape(await update('notes', n.id, { deleted_at: nowIso(), pinned: false, pinned_at: null })));
});

router.post('/:id/restore', async (req, res) => {
  const n = await getById('notes', req.params.id);
  if (!mine(req, n)) return res.status(404).json({ error: 'Note not found' });
  res.json(shape(await update('notes', n.id, { deleted_at: null, folder_id: await folderOf(req, n.folder_id) })));
});

router.use((err, req, res, next) => {   // eslint-disable-line no-unused-vars
  if (err && err.status) return res.status(err.status).json({ error: err.message });
  console.error('[notes]', err);
  res.status(500).json({ error: 'Could not save the note' });
});

module.exports = router;
