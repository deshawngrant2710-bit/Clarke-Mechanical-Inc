// Notes — a personal notepad for each staff member, laid out like the notes app on a
// phone: folders → list of notes (Pinned, Today, Yesterday, Previous 7 Days, Previous
// 30 Days, then months and years) → the note itself.
//   • Notes are private to the person signed in.
//   • Every change is kept on the device first and uploaded when there is signal, so the
//     notepad works in a basement. (See lib/notesStore.js.)
import { useEffect, useMemo, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import api from '../api/client';
import { useAuth } from '../context/AuthContext';
import NoteEditor from '../components/NoteEditor';
import { Spinner } from '../components/UI';
import {
  NotebookPen, SquarePen, Folder, FolderPlus, FolderInput, Trash2, Pin, PinOff, Search, ChevronLeft, ChevronRight, Ellipsis, Share,
  LayoutGrid, List as ListIcon, ArrowUpDown, Check, CloudOff, RotateCcw, Pencil, ListChecks, Image as ImageIcon, X,
} from 'lucide-react';
import toast from 'react-hot-toast';
import {
  groupNotes, rowDate, longDate, daysLeft, plainText, plainLines, describe, bodyForSave, mergeDrafts,
  readLocal, writeList, writeDrafts, readFiles, writeFiles, pushDraft, newId, lostRace, asNewNote,
} from '../lib/notesStore';

const KEEP_DAYS = 30;
const hasContent = (html) => !!plainText(html) || /<img\b|<table/i.test(html || '');
const upsert = (s, n) => ({ ...s, notes: s.notes.some(x => x.id === n.id) ? s.notes.map(x => (x.id === n.id ? n : x)) : [n, ...s.notes] });
const prefs = (uid) => { try { return JSON.parse(localStorage.getItem(`notes-prefs:${uid}`) || '{}'); } catch { return {}; } };

function useDesktop() {
  const q = '(min-width: 1024px)';
  const [d, setD] = useState(() => (typeof window !== 'undefined' && window.matchMedia ? window.matchMedia(q).matches : true));
  useEffect(() => {
    if (!window.matchMedia) return undefined;
    const m = window.matchMedia(q), on = () => setD(m.matches);
    m.addEventListener ? m.addEventListener('change', on) : m.addListener(on);
    return () => (m.removeEventListener ? m.removeEventListener('change', on) : m.removeListener(on));
  }, []);
  return d;
}

// A menu that slides up from the bottom on a phone (a small card in the middle on a computer).
function Sheet({ title, onClose, children }) {
  return createPortal(
    <div className="fixed inset-0 z-[70] flex items-end lg:items-center justify-center">
      <div className="absolute inset-0 bg-slate-900/40" onClick={onClose} />
      <div className="modal-surface relative w-full lg:w-[22rem] max-h-[80dvh] overflow-y-auto bg-white rounded-t-2xl lg:rounded-2xl shadow-2xl" style={{ paddingBottom: 'max(0.5rem, env(safe-area-inset-bottom))' }} role="dialog" aria-label={title}>
        <div className="flex items-center justify-between px-4 pt-3 pb-2">
          <p className="font-bold text-slate-900 truncate">{title}</p>
          <button type="button" onClick={onClose} aria-label="Close" className="w-9 h-9 inline-flex items-center justify-center rounded-full bg-slate-100 text-slate-500"><X size={16} /></button>
        </div>
        {children}
      </div>
    </div>, document.body);
}
const SheetItem = ({ icon, label, onClick, danger, right }) => (
  <button type="button" onClick={onClick} className={`w-full flex items-center gap-3 px-4 py-3 text-left text-[15px] border-t border-slate-100 hover:bg-slate-50 ${danger ? 'text-red-600' : 'text-slate-800'}`}>
    <span className="shrink-0 w-5 flex justify-center">{icon}</span><span className="flex-1 min-w-0 truncate">{label}</span>{right}
  </button>
);

export default function Notes() {
  const { user } = useAuth();
  const uid = user?.id;
  const desktop = useDesktop();
  const [server, setServer] = useState({ notes: [], folders: [] });
  const [drafts, setDrafts] = useState({});
  const [loaded, setLoaded] = useState(false);
  const [offline, setOffline] = useState(false);
  const [savingId, setSavingId] = useState(null);
  const [view, setView] = useState('all');           // all | none (the main "Notes" folder) | <folder id> | deleted
  const [pane, setPane] = useState('list');          // phones: folders | list
  const [openId, setOpenId] = useState(null);
  const [fresh, setFresh] = useState(null);          // id of a note just created (put the cursor in it)
  const [q, setQ] = useState('');
  const [sort, setSort] = useState(() => prefs(uid).sort || 'edited');
  const [gallery, setGallery] = useState(() => !!prefs(uid).gallery);
  const [files, setFiles] = useState({ id: null, map: null });
  const [sheet, setSheet] = useState(null);          // { kind: 'note' | 'move' | 'list' | 'folder' | 'name', … }
  const [typingFocus, setTypingFocus] = useState(false);

  const draftsRef = useRef({}), serverRef = useRef(server), savedFiles = useRef({}), editor = useRef(null);
  const ctl = useRef({ busy: false, queue: new Set(), timers: {}, typing: null, typeTimer: null, persist: null, rev: 0 });
  serverRef.current = server;

  useEffect(() => { try { localStorage.setItem(`notes-prefs:${uid}`, JSON.stringify({ sort, gallery })); } catch { /* private mode */ } }, [uid, sort, gallery]);

  /* ---------------- drafts: the copy on this device ---------------- */
  const persistSoon = (now = false) => {
    const c = ctl.current; clearTimeout(c.persist);
    if (now) writeDrafts(uid, draftsRef.current); else c.persist = setTimeout(() => writeDrafts(uid, draftsRef.current), 300);
  };
  const commitDrafts = (next) => { draftsRef.current = next; setDrafts(next); persistSoon(); };
  const updateDraft = (id, patch) => {
    const prev = draftsRef.current[id];
    const onServer = serverRef.current.notes.find(n => n.id === id);
    const next = { id, is_new: prev ? !!prev.is_new : !onServer, created_at: prev?.created_at || onServer?.created_at || new Date().toISOString(), ...prev, ...patch, rev: ++ctl.current.rev };
    delete next.rejected;
    commitDrafts({ ...draftsRef.current, [id]: next });
    return next;
  };
  const removeDraft = (id) => { if (!draftsRef.current[id]) return; const next = { ...draftsRef.current }; delete next[id]; commitDrafts(next); };

  /* ---------------- uploading ---------------- */
  const pump = async () => {
    const c = ctl.current;
    if (c.busy) return;
    c.busy = true;
    try {
      while (c.queue.size) {
        const id = c.queue.values().next().value; c.queue.delete(id);
        const d = draftsRef.current[id];
        if (!d || d.rejected) continue;
        if (d.is_new && !hasContent(d.body)) continue;                 // an empty new note is never uploaded
        setSavingId(id);
        try {
          const saved = await pushDraft(api, d, savedFiles.current[id] || null);
          if (!saved) throw new Error('no answer');
          if (lostRace(d, saved)) throw Object.assign(new Error('newer elsewhere'), { response: { status: 409 } });   // edited somewhere else since — keep these words as their own note
          savedFiles.current[id] = new Set(saved.file_ids || []);
          setServer(s => { const n = upsert(s, saved); writeList(uid, n.notes, n.folders); return n; });
          setOffline(false);
          const cur = draftsRef.current[id];
          if (cur && cur.rev === d.rev) removeDraft(id);               // nothing newer was typed while it uploaded
          else if (cur) { commitDrafts({ ...draftsRef.current, [id]: { ...cur, is_new: false } }); c.queue.add(id); }
        } catch (e) {
          const st = e?.response?.status;
          if (st === 413 || (st === 400 && d.is_new)) {                // the server will not take it as it is
            commitDrafts({ ...draftsRef.current, [id]: { ...draftsRef.current[id], rejected: e.response?.data?.error || 'Could not be saved' } });
            toast.error(e.response?.data?.error || 'This note could not be saved.');
          } else if (st === 404 || st === 409 || st === 400) {         // the note is gone or locked on the server — keep the words as a new note
            const cur = draftsRef.current[id]; const next = { ...draftsRef.current }; delete next[id];
            if (cur && typeof cur.body === 'string' && hasContent(cur.body)) {
              if ((cur.tries || 0) >= 2) next[id] = { ...cur, rejected: e.response?.data?.error || 'Could not be saved' };
              else { const n = { ...asNewNote(cur), rev: ++c.rev }; next[n.id] = n; c.queue.add(n.id); setOpenId(o => (o === id ? n.id : o)); }
            }
            commitDrafts(next);
          } else {                                                     // no signal: keep it here and try again later
            setOffline(true);
            clearTimeout(c.retry); c.retry = setTimeout(syncAll, 15000);
            break;
          }
        }
      }
    } finally { c.busy = false; setSavingId(null); }
  };
  const saveNow = (id) => { clearTimeout(ctl.current.timers[id]); ctl.current.queue.add(id); pump(); };
  const saveSoon = (id) => { const c = ctl.current; clearTimeout(c.timers[id]); c.timers[id] = setTimeout(() => saveNow(id), 1200); };
  const syncAll = () => { Object.keys(draftsRef.current).forEach(id => ctl.current.queue.add(id)); pump(); };

  const refresh = async () => {
    try {
      const r = await api.get('/notes', { timeout: 15000 });
      const next = { notes: r.data.notes || [], folders: r.data.folders || [] };
      next.notes.forEach(n => { savedFiles.current[n.id] = new Set(n.file_ids || []); });
      setServer(next); writeList(uid, next.notes, next.folders); setOffline(false);
      return true;
    } catch { setOffline(true); return false; }
  };

  useEffect(() => {
    if (!uid) return undefined;
    let dead = false;
    (async () => {
      const local = await readLocal(uid);
      if (dead) return;
      draftsRef.current = local.drafts || {}; setDrafts(draftsRef.current);
      Object.values(draftsRef.current).forEach(d => { ctl.current.rev = Math.max(ctl.current.rev, d.rev || 0); });
      if (local.at) { local.notes.forEach(n => { savedFiles.current[n.id] = new Set(n.file_ids || []); }); setServer({ notes: local.notes, folders: local.folders }); setLoaded(true); }
      await refresh();
      if (dead) return;
      setLoaded(true); syncAll();
    })();
    const online = () => { refresh().then(ok => ok && syncAll()); };
    const hidden = () => { if (document.visibilityState === 'hidden') { flushTyping(); persistSoon(true); } };
    const tick = setInterval(() => { if (Object.keys(draftsRef.current).length) syncAll(); }, 30000);
    window.addEventListener('online', online); document.addEventListener('visibilitychange', hidden); window.addEventListener('pagehide', hidden);
    return () => { dead = true; clearInterval(tick); flushTyping(); persistSoon(true); window.removeEventListener('online', online); document.removeEventListener('visibilitychange', hidden); window.removeEventListener('pagehide', hidden); };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [uid]);

  /* ---------------- the list ---------------- */
  const notes = useMemo(() => mergeDrafts(server.notes, drafts), [server.notes, drafts]);
  const byId = useMemo(() => Object.fromEntries(notes.map(n => [n.id, n])), [notes]);
  const live = useMemo(() => notes.filter(n => !n.deleted_at), [notes]);
  const deleted = useMemo(() => notes.filter(n => n.deleted_at), [notes]);
  const folderName = (id) => server.folders.find(f => f.id === id)?.name || 'Notes';
  const realFolder = (id) => (id && server.folders.some(f => f.id === id) ? id : null);
  const counts = useMemo(() => {
    const c = { all: live.length, none: 0, deleted: deleted.length };
    for (const n of live) { const f = realFolder(n.folder_id); if (f) c[f] = (c[f] || 0) + 1; else c.none += 1; }
    return c;
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [live, deleted, server.folders]);
  const viewTitle = view === 'all' ? 'All Notes' : view === 'none' ? 'Notes' : view === 'deleted' ? 'Recently Deleted' : folderName(view);
  const shown = useMemo(() => {
    const needle = q.trim().toLowerCase();
    let list = view === 'deleted' ? deleted : live;
    if (needle) list = list.filter(n => `${n.title}\n${plainText(n.body)}`.toLowerCase().includes(needle));       // searching looks in every folder
    else if (view === 'none') list = list.filter(n => !realFolder(n.folder_id));
    else if (view !== 'all' && view !== 'deleted') list = list.filter(n => n.folder_id === view);
    return list;
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [live, deleted, view, q, server.folders]);
  const sections = useMemo(() => (view === 'deleted'
    ? [{ key: 'deleted', label: '', notes: [...shown].sort((a, b) => String(b.deleted_at).localeCompare(String(a.deleted_at))) }].filter(s => s.notes.length)
    : groupNotes(shown, { sort })), [shown, sort, view]);
  const open = openId ? byId[openId] : null;
  useEffect(() => { if (view !== 'all' && view !== 'none' && view !== 'deleted' && loaded && !server.folders.some(f => f.id === view)) setView('all'); }, [view, server.folders, loaded]);

  /* ---------------- opening / typing ---------------- */
  const flushTyping = () => {
    const c = ctl.current; clearTimeout(c.typeTimer);
    const t = c.typing; c.typing = null;
    if (!t) return;
    updateDraft(t.id, { body: bodyForSave(t.html, savedFiles.current[t.id] || null), edited_at: Date.now() });
    saveSoon(t.id);
  };
  const onType = (html) => {
    if (!openId) return;
    const c = ctl.current; c.typing = { id: openId, html };
    clearTimeout(c.typeTimer); c.typeTimer = setTimeout(flushTyping, 250);
  };
  const closeNote = () => {
    flushTyping();
    const id = openId, d = id && draftsRef.current[id];
    if (d && d.is_new && !hasContent(d.body)) removeDraft(id);          // an empty new note is thrown away, as on a phone
    else if (d) saveNow(id);
    setOpenId(null); setFresh(null); setTypingFocus(false);
  };
  const openNote = (id) => { if (openId && openId !== id) closeNote(); setOpenId(id); };
  const newNote = () => {
    if (openId) closeNote();
    const id = newId(), nowIso = new Date().toISOString();
    updateDraft(id, { is_new: true, body: '', folder_id: realFolder(view), created_at: nowIso, edited_at: Date.now() });
    if (view === 'deleted') setView('all');
    setQ(''); setFresh(id); setOpenId(id);
  };

  // The open note's photos: the copy on this device first, then the server's.
  useEffect(() => {
    const id = openId, n = id && serverRef.current.notes.find(x => x.id === id);
    if (!id || !n || !(n.file_ids || []).length) { setFiles({ id, map: null }); return undefined; }
    let dead = false;
    setFiles({ id, map: null });
    readFiles(uid, id).then(m => { if (!dead && m) setFiles(f => (f.id === id && !f.map ? { id, map: m } : f)); });
    api.get(`/notes/${id}/files`, { timeout: 45000 }).then(r => { if (dead) return; setFiles({ id, map: r.data.files || {} }); writeFiles(uid, id, r.data.files || {}); }).catch(() => {});
    return () => { dead = true; };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [openId, uid]);
  useEffect(() => { if (openId && loaded && !byId[openId]) { setOpenId(null); } }, [openId, byId, loaded]);

  /* ---------------- actions ---------------- */
  const noSignal = (what) => toast.error(`No signal — could not ${what}. Try again when you are back in range.`);
  const togglePin = (n) => { updateDraft(n.id, { pinned: !n.pinned }); saveNow(n.id); setSheet(null); };
  const moveTo = (n, folderId) => { updateDraft(n.id, { folder_id: folderId }); saveNow(n.id); setSheet(null); toast.success(`Moved to ${folderId ? folderName(folderId) : 'Notes'}`); };
  const removeNote = async (n) => {
    setSheet(null);
    if (openId === n.id) { ctl.current.typing = null; setOpenId(null); }
    if (n._new) { removeDraft(n.id); return; }
    try {
      const r = await api.delete(`/notes/${n.id}`, { timeout: 15000 });
      removeDraft(n.id);
      setServer(s => { const next = r.data && r.data.id ? upsert(s, r.data) : { ...s, notes: s.notes.filter(x => x.id !== n.id) }; writeList(uid, next.notes, next.folders); return next; });
      if (r.data && r.data.id) toast.success(`Moved to Recently Deleted. It stays there for ${KEEP_DAYS} days.`);
    } catch { noSignal('delete the note'); }
  };
  const deleteForever = (n) => { if (window.confirm('Delete this note for good? This cannot be undone.')) removeNote(n); else setSheet(null); };
  const restore = async (n) => {
    setSheet(null);
    try { const r = await api.post(`/notes/${n.id}/restore`, {}, { timeout: 15000 }); setServer(s => { const next = upsert(s, r.data); writeList(uid, next.notes, next.folders); return next; }); toast.success('Note recovered.'); }
    catch { noSignal('recover the note'); }
  };
  const share = async (n) => {
    setSheet(null);
    const text = plainLines(openId === n.id && editor.current ? editor.current.getHtml() : n.body).join('\n');
    try {
      if (navigator.share) await navigator.share({ title: n.title, text });
      else { await navigator.clipboard.writeText(text); toast.success('Note copied — paste it anywhere.'); }
    } catch (e) { if (e && e.name !== 'AbortError') toast.error('Could not share this note.'); }
  };
  const saveFolder = async (name, folder) => {
    try {
      const r = folder ? await api.put(`/notes/folders/${folder.id}`, { name }, { timeout: 15000 }) : await api.post('/notes/folders', { name }, { timeout: 15000 });
      setServer(s => { const folders = (folder ? s.folders.map(f => (f.id === folder.id ? r.data : f)) : [...s.folders, r.data]).sort((a, b) => a.name.localeCompare(b.name, 'en', { sensitivity: 'base' })); writeList(uid, s.notes, folders); return { ...s, folders }; });
      if (!folder) { setView(r.data.id); setPane('list'); }
      setSheet(null);
    } catch (e) { if (e?.response?.data?.error) toast.error(e.response.data.error); else noSignal('save the folder'); }
  };
  const deleteFolder = async (folder) => {
    setSheet(null);
    if (!window.confirm(`Delete the folder “${folder.name}”? Its notes are kept — they move to Notes.`)) return;
    try { await api.delete(`/notes/folders/${folder.id}`, { timeout: 15000 }); if (view === folder.id) setView('all'); await refresh(); }
    catch { noSignal('delete the folder'); }
  };

  /* ---------------- pieces of the screen ---------------- */
  const pickFolder = (v) => { setView(v); setPane('list'); setQ(''); };
  const folderRow = ({ v, icon, label, count, folder }) => (
    <div key={v} className={`group flex items-center rounded-lg ${view === v ? 'bg-amber-100' : 'hover:bg-slate-100'}`}>
      <button type="button" onClick={() => pickFolder(v)} aria-pressed={desktop && view === v ? 'true' : undefined} className="flex-1 min-w-0 flex items-center gap-2.5 px-3 py-2.5 text-left">
        <span className="shrink-0 text-amber-500">{icon}</span>
        <span className="flex-1 min-w-0 truncate text-[15px] text-slate-900">{label}</span>
        <span className="shrink-0 text-sm text-slate-400">{count || 0}</span>
        {!desktop && <ChevronRight size={16} className="shrink-0 text-slate-300" />}
      </button>
      {folder && <button type="button" onClick={() => setSheet({ kind: 'folder', folder })} aria-label={`Folder options: ${folder.name}`} className="shrink-0 w-9 h-9 inline-flex items-center justify-center text-slate-400 hover:text-slate-700"><Ellipsis size={18} /></button>}
    </div>
  );
  const foldersPane = (
    <div className="flex flex-col h-full min-h-0">
      <div className="px-4 pt-4 pb-2 flex items-center justify-between">
        <h2 className="text-2xl font-extrabold text-slate-900">Folders</h2>
      </div>
      <div className="flex-1 min-h-0 overflow-y-auto px-2 pb-2 space-y-0.5">
        {folderRow({ v: 'all', icon: <NotebookPen size={18} />, label: 'All Notes', count: counts.all })}
        {folderRow({ v: 'none', icon: <Folder size={18} />, label: 'Notes', count: counts.none })}
        {server.folders.map(f => folderRow({ v: f.id, icon: <Folder size={18} />, label: f.name, count: counts[f.id], folder: f }))}
        {(counts.deleted > 0 || view === 'deleted') && folderRow({ v: 'deleted', icon: <Trash2 size={18} />, label: 'Recently Deleted', count: counts.deleted })}
      </div>
      <div className="shrink-0 border-t border-slate-200 p-2">
        <button type="button" onClick={() => setSheet({ kind: 'name' })} className="w-full flex items-center gap-2 px-3 py-2.5 rounded-lg text-amber-600 hover:bg-amber-50 text-[15px] font-medium"><FolderPlus size={18} /> New Folder</button>
      </div>
    </div>
  );

  const press = useRef({ timer: null, fired: false });
  // Holding a finger on a note (or right-clicking it) opens its menu.
  const holdProps = (n) => {
    const stop = () => clearTimeout(press.current.timer);
    return {
      onTouchStart: () => { press.current.fired = false; stop(); press.current.timer = setTimeout(() => { press.current.fired = true; setSheet({ kind: 'note', id: n.id }); }, 550); },
      onTouchEnd: stop, onTouchMove: stop, onTouchCancel: stop,
      onContextMenu: (e) => { e.preventDefault(); setSheet({ kind: 'note', id: n.id }); },
      onClick: () => { if (press.current.fired) { press.current.fired = false; return; } openNote(n.id); },
    };
  };
  const row = (n) => {
    const when = view === 'deleted' ? n.deleted_at : (sort === 'created' ? n.created_at : n.updated_at);
    return (
      <div key={n.id} className={`group flex items-stretch ${openId === n.id ? 'bg-amber-100' : 'hover:bg-slate-50'}`} style={{ WebkitTouchCallout: 'none' }}>
        <button type="button" {...holdProps(n)} className="flex-1 min-w-0 text-left pl-4 pr-1 py-2.5 select-none">
          <p className="font-semibold text-[15px] text-slate-900 truncate">{n.title}</p>
          <p className="text-sm text-slate-500 truncate"><span className="text-slate-700">{rowDate(when)}</span>{'  '}{view === 'deleted' ? `${daysLeft(n.deleted_at, KEEP_DAYS)} days left` : (n.preview || 'No additional text')}</p>
          <p className="text-xs text-slate-400 flex items-center gap-2 mt-0.5 min-h-[16px]">
            {(view === 'all' || q) && view !== 'deleted' && <span className="inline-flex items-center gap-1 min-w-0"><Folder size={12} className="shrink-0" /><span className="truncate">{folderName(realFolder(n.folder_id))}</span></span>}
            {n.has_checklist && <ListChecks size={12} className="shrink-0" aria-label="Has a checklist" />}
            {n.has_photo && <ImageIcon size={12} className="shrink-0" aria-label="Has a photo" />}
            {n._unsynced && offline && <span className="inline-flex items-center gap-1 text-amber-600"><CloudOff size={12} /> on this device</span>}
          </p>
        </button>
        <button type="button" onClick={() => setSheet({ kind: 'note', id: n.id })} aria-label={`Note options: ${n.title}`} className="shrink-0 w-10 inline-flex items-center justify-center text-slate-400 hover:text-slate-700"><Ellipsis size={18} /></button>
      </div>
    );
  };
  const tile = (n) => (
    <button key={n.id} type="button" {...holdProps(n)} className="text-left min-w-0 select-none" style={{ WebkitTouchCallout: 'none' }}>
      <span className={`block h-32 rounded-xl border bg-white p-2.5 overflow-hidden text-[11px] leading-snug text-slate-600 whitespace-pre-line ${openId === n.id ? 'border-amber-400 ring-2 ring-amber-200' : 'border-slate-200'}`}>{plainLines(n.body).slice(0, 9).join('\n') || 'No text'}</span>
      <span className="block mt-1.5 text-[13px] font-semibold text-slate-900 truncate text-center">{n.pinned && <Pin size={11} className="inline mr-1 -mt-0.5 text-amber-500" />}{n.title}</span>
      <span className="block text-xs text-slate-400 text-center">{rowDate(sort === 'created' ? n.created_at : n.updated_at)}</span>
    </button>
  );

  const listPane = (
    <div className="flex flex-col h-full min-h-0">
      <div className="px-4 pt-3 pb-2">
        <div className="flex items-center justify-between gap-2 min-h-[40px]">
          {!desktop ? <button type="button" onClick={() => setPane('folders')} className="inline-flex items-center gap-0.5 -ml-1.5 py-2 pr-2 text-amber-600 font-medium"><ChevronLeft size={20} /> Folders</button> : <span />}
          <div className="flex items-center gap-1">
            <button type="button" onClick={() => setSheet({ kind: 'list' })} aria-label="View and sort options" className="w-10 h-10 inline-flex items-center justify-center rounded-full text-amber-600 hover:bg-amber-50"><Ellipsis size={22} /></button>
            {desktop && view !== 'deleted' && <button type="button" onClick={newNote} aria-label="New note" className="w-10 h-10 inline-flex items-center justify-center rounded-full text-amber-600 hover:bg-amber-50"><SquarePen size={21} /></button>}
          </div>
        </div>
        <h2 className="text-2xl font-extrabold text-slate-900 truncate">{q ? 'Search' : viewTitle}</h2>
        <div className="relative mt-2">
          <Search size={16} className="absolute left-3 top-1/2 -translate-y-1/2 text-slate-400 pointer-events-none" />
          <input value={q} onChange={e => setQ(e.target.value)} placeholder="Search" aria-label="Search notes" className="w-full h-10 pl-9 pr-9 rounded-xl bg-slate-100 border border-transparent text-[15px] outline-none focus:bg-white focus:border-amber-300" />
          {q && <button type="button" onClick={() => setQ('')} aria-label="Clear search" className="absolute right-1 top-1/2 -translate-y-1/2 w-8 h-8 inline-flex items-center justify-center text-slate-400"><X size={16} /></button>}
        </div>
        {view === 'deleted' && !q && <p className="text-xs text-slate-500 mt-2">Notes stay here for {KEEP_DAYS} days, then they are deleted for good.</p>}
      </div>
      <div className="flex-1 min-h-0 overflow-y-auto pb-24 lg:pb-2">
        {!loaded ? <div className="py-10"><Spinner /></div> : sections.length === 0 ? (
          <div className="text-center px-6 py-14">
            <NotebookPen size={30} className="mx-auto text-slate-300" />
            <p className="mt-3 font-semibold text-slate-700">{q ? 'No results' : view === 'deleted' ? 'Nothing deleted' : 'No notes yet'}</p>
            <p className="text-sm text-slate-500 mt-1">{q ? `Nothing matches “${q}”.` : view === 'deleted' ? 'Deleted notes show up here.' : 'Tap the pencil to write your first note.'}</p>
          </div>
        ) : sections.map(s => (
          <section key={s.key}>
            {s.label && <h3 className="px-4 pt-4 pb-1 text-[13px] font-bold text-slate-900 flex items-center gap-1.5">{s.key === 'pinned' && <Pin size={13} className="text-amber-500" />}{s.label}</h3>}
            {gallery && view !== 'deleted'
              ? <div className="grid grid-cols-2 sm:grid-cols-3 lg:grid-cols-2 gap-x-3 gap-y-4 px-4 py-2">{s.notes.map(tile)}</div>
              : <div className="divide-y divide-slate-100 border-y border-slate-100">{s.notes.map(row)}</div>}
          </section>
        ))}
      </div>
      <div className="shrink-0 hidden lg:flex items-center justify-center h-10 border-t border-slate-200 text-xs text-slate-500">{shown.length} {shown.length === 1 ? 'Note' : 'Notes'}{offline ? ' · no signal' : ''}</div>
    </div>
  );

  const status = !open ? '' : open.deleted_at ? '' : drafts[open.id]?.rejected ? 'Not saved' : savingId === open.id ? 'Saving…' : drafts[open.id] ? (offline ? 'Saved on this device' : 'Saving…') : 'Saved';
  const notePane = open && (
    <div className="flex flex-col h-full min-h-0 bg-white">
      <div className="shrink-0 flex items-center gap-1 px-2 h-12 border-b border-slate-200" style={desktop ? undefined : { marginTop: 'env(safe-area-inset-top)' }}>
        {!desktop && <button type="button" onClick={closeNote} className="inline-flex items-center gap-0.5 py-2 pr-2 text-amber-600 font-medium"><ChevronLeft size={20} /> {view === 'all' || q ? 'Notes' : viewTitle}</button>}
        <span className={`ml-2 text-xs truncate ${status === 'Saved' ? 'text-slate-400' : status === 'Not saved' ? 'text-red-600' : 'text-amber-600'}`} aria-live="polite">{status}</span>
        <span className="ml-auto flex items-center">
          {open.deleted_at ? (
            <>
              <button type="button" onClick={() => restore(open)} className="h-10 px-3 inline-flex items-center gap-1.5 text-amber-600 font-medium"><RotateCcw size={17} /> Recover</button>
              <button type="button" onClick={() => deleteForever(open)} aria-label="Delete for good" className="w-10 h-10 inline-flex items-center justify-center text-red-600"><Trash2 size={19} /></button>
            </>
          ) : (
            <>
              <button type="button" onClick={() => share(open)} aria-label="Share note" className="w-10 h-10 inline-flex items-center justify-center rounded-full text-amber-600 hover:bg-amber-50"><Share size={19} /></button>
              <button type="button" onClick={() => togglePin(open)} aria-label={open.pinned ? 'Unpin note' : 'Pin note'} className="w-10 h-10 inline-flex items-center justify-center rounded-full text-amber-600 hover:bg-amber-50">{open.pinned ? <PinOff size={19} /> : <Pin size={19} />}</button>
              <button type="button" onClick={() => setSheet({ kind: 'note', id: open.id })} aria-label="More note options" className="w-10 h-10 inline-flex items-center justify-center rounded-full text-amber-600 hover:bg-amber-50"><Ellipsis size={22} /></button>
              {!desktop && typingFocus && <button type="button" onClick={() => { editor.current && editor.current.blur(); flushTyping(); }} className="h-10 px-2 text-amber-600 font-bold">Done</button>}
            </>
          )}
        </span>
      </div>
      {drafts[open.id]?.rejected && <p className="shrink-0 px-4 py-2 text-sm bg-red-50 text-red-700 border-b border-red-100">{drafts[open.id].rejected} Your text is still here on this device.</p>}
      <div className="flex-1 min-h-0">
        <NoteEditor ref={editor} key={open.id} noteId={open.id} html={open.body} files={files.id === open.id ? files.map : null} readOnly={!!open.deleted_at}
          autoFocus={fresh === open.id} bar={desktop ? 'top' : 'bottom'} dateLine={longDate(open.updated_at)} onChange={onType} onFocusChange={setTypingFocus} />
      </div>
    </div>
  );

  /* ---------------- menus ---------------- */
  const target = sheet?.id ? byId[sheet.id] : null;
  const sheets = sheet && (
    sheet.kind === 'note' && target ? (
      <Sheet title={target.title} onClose={() => setSheet(null)}>
        {target.deleted_at ? (
          <>
            <SheetItem icon={<RotateCcw size={18} />} label="Recover" onClick={() => restore(target)} />
            <SheetItem icon={<Trash2 size={18} />} label="Delete for good" danger onClick={() => deleteForever(target)} />
          </>
        ) : (
          <>
            <SheetItem icon={target.pinned ? <PinOff size={18} /> : <Pin size={18} />} label={target.pinned ? 'Unpin Note' : 'Pin Note'} onClick={() => togglePin(target)} />
            <SheetItem icon={<Share size={18} />} label="Share Note" onClick={() => share(target)} />
            <SheetItem icon={<FolderInput size={18} />} label="Move to Folder" onClick={() => setSheet({ kind: 'move', id: target.id })} />
            <SheetItem icon={<Trash2 size={18} />} label="Delete" danger onClick={() => removeNote(target)} />
          </>
        )}
      </Sheet>
    ) : sheet.kind === 'move' && target ? (
      <Sheet title="Move to Folder" onClose={() => setSheet(null)}>
        <SheetItem icon={<Folder size={18} className="text-amber-500" />} label="Notes" right={!realFolder(target.folder_id) && <Check size={18} className="text-amber-600" />} onClick={() => moveTo(target, null)} />
        {server.folders.map(f => <SheetItem key={f.id} icon={<Folder size={18} className="text-amber-500" />} label={f.name} right={target.folder_id === f.id && <Check size={18} className="text-amber-600" />} onClick={() => moveTo(target, f.id)} />)}
        <SheetItem icon={<FolderPlus size={18} />} label="New Folder" onClick={() => setSheet({ kind: 'name' })} />
      </Sheet>
    ) : sheet.kind === 'list' ? (
      <Sheet title={viewTitle} onClose={() => setSheet(null)}>
        <SheetItem icon={gallery ? <ListIcon size={18} /> : <LayoutGrid size={18} />} label={gallery ? 'View as List' : 'View as Gallery'} onClick={() => { setGallery(g => !g); setSheet(null); }} />
        <p className="px-4 pt-3 pb-1 text-xs font-semibold text-slate-400 border-t border-slate-100 flex items-center gap-1.5"><ArrowUpDown size={12} /> Sort notes by</p>
        {[['edited', 'Date Edited'], ['created', 'Date Created'], ['title', 'Title']].map(([k, lbl]) => (
          <SheetItem key={k} icon={sort === k ? <Check size={18} className="text-amber-600" /> : null} label={lbl} onClick={() => { setSort(k); setSheet(null); }} />
        ))}
      </Sheet>
    ) : sheet.kind === 'folder' ? (
      <Sheet title={sheet.folder.name} onClose={() => setSheet(null)}>
        <SheetItem icon={<Pencil size={18} />} label="Rename" onClick={() => setSheet({ kind: 'name', folder: sheet.folder })} />
        <SheetItem icon={<Trash2 size={18} />} label="Delete Folder" danger onClick={() => deleteFolder(sheet.folder)} />
      </Sheet>
    ) : sheet.kind === 'name' ? (
      <FolderNameSheet folder={sheet.folder} onClose={() => setSheet(null)} onSave={saveFolder} />
    ) : null
  );

  /* ---------------- layout ---------------- */
  if (!uid) return null;
  if (desktop) {
    return (
      <div>
        <div className="h-[calc(100dvh-7rem)] min-h-[520px] flex rounded-2xl border border-slate-200 bg-white overflow-hidden shadow-sm">
          <div className="w-60 shrink-0 bg-slate-50 border-r border-slate-200">{foldersPane}</div>
          <div className="w-80 shrink-0 border-r border-slate-200">{listPane}</div>
          <div className="flex-1 min-w-0">
            {notePane || (
              <div className="h-full flex flex-col items-center justify-center text-center px-6">
                <NotebookPen size={34} className="text-slate-300" />
                <p className="mt-3 font-semibold text-slate-700">Pick a note, or start a new one</p>
                <button type="button" onClick={newNote} className="mt-4 inline-flex items-center gap-2 h-10 px-4 rounded-lg bg-amber-500 hover:bg-amber-600 text-white font-semibold"><SquarePen size={17} /> New Note</button>
              </div>
            )}
          </div>
        </div>
        {sheets}
      </div>
    );
  }
  return (
    <div className="-mx-4 -mt-2 sm:mx-0 bg-white sm:rounded-2xl sm:border sm:border-slate-200 min-h-[70dvh]">
      {pane === 'folders' ? foldersPane : listPane}
      {pane === 'list' && view !== 'deleted' && !openId && (
        <button type="button" onClick={newNote} aria-label="New note" className="fixed right-4 bottom-[calc(5.5rem+env(safe-area-inset-bottom))] z-40 w-14 h-14 rounded-full bg-amber-500 text-white shadow-lg inline-flex items-center justify-center active:scale-95"><SquarePen size={24} /></button>
      )}
      {pane === 'list' && <p className="text-center text-xs text-slate-500 py-3">{shown.length} {shown.length === 1 ? 'Note' : 'Notes'}{offline ? ' · no signal — changes are kept on this device' : ''}</p>}
      {notePane && <NoteScreen>{notePane}</NoteScreen>}
      {sheets}
    </div>
  );
}

// On a phone an open note takes the whole screen and stays above the keyboard.
function NoteScreen({ children }) {
  const [box, setBox] = useState(null);
  useEffect(() => {
    document.documentElement.classList.add('modal-open');
    const vv = window.visualViewport;
    const update = () => vv && setBox({ top: Math.max(0, vv.offsetTop), height: vv.height });
    if (vv) { update(); vv.addEventListener('resize', update); vv.addEventListener('scroll', update); }
    return () => { document.documentElement.classList.remove('modal-open'); if (vv) { vv.removeEventListener('resize', update); vv.removeEventListener('scroll', update); } };
  }, []);
  return createPortal(<div className="modal-surface fixed inset-x-0 z-[60] bg-white flex flex-col" style={box ? { top: box.top, height: box.height } : { top: 0, bottom: 0 }}>{children}</div>, document.body);
}

function FolderNameSheet({ folder, onClose, onSave }) {
  const [name, setName] = useState(folder?.name || '');
  const [busy, setBusy] = useState(false);
  const go = async () => { const n = name.trim(); if (!n || busy) return; setBusy(true); await onSave(n, folder); setBusy(false); };
  return (
    <Sheet title={folder ? 'Rename Folder' : 'New Folder'} onClose={onClose}>
      <div className="px-4 pb-3 pt-1">
        <input autoFocus value={name} onChange={e => setName(e.target.value)} onKeyDown={e => { if (e.key === 'Enter') go(); }} maxLength={60} placeholder="Name" aria-label="Folder name" className="w-full h-11 px-3 rounded-xl bg-slate-100 border border-transparent text-[16px] outline-none focus:bg-white focus:border-amber-300" />
        <div className="flex gap-2 mt-3">
          <button type="button" onClick={onClose} className="flex-1 h-11 rounded-xl bg-slate-100 text-slate-700 font-semibold">Cancel</button>
          <button type="button" onClick={go} disabled={!name.trim() || busy} className="flex-1 h-11 rounded-xl bg-amber-500 text-white font-semibold disabled:opacity-50">Save</button>
        </div>
      </div>
    </Sheet>
  );
}
