// The writing area of a note: a rich-text box plus the formatting bar.
//   Aa        Title · Heading · Subheading · Body · Monostyled, bold / italic / underline /
//             strikethrough, bulleted / dashed / numbered lists, indent
//   ✓ list    checklist (tap the circle to tick an item)
//   table     2×2 table; add or delete rows and columns while the cursor is in it
//   camera    take a photo or choose one
// The box is "uncontrolled": the page hands over the starting text when a note is opened
// and is told about every change through onChange(html).
import { forwardRef, useEffect, useImperativeHandle, useRef, useState } from 'react';
import { ALargeSmall, ListChecks, Table as TableIcon, Camera, Image as ImageIcon, Bold, Italic, Underline, Strikethrough, List, ListOrdered, Minus, IndentIncrease, IndentDecrease, Undo2, Redo2, X } from 'lucide-react';
import toast from 'react-hot-toast';
import { cleanHtml, withPhotos, newId } from '../lib/notesStore';

const EMPTY = '<h1><br></h1>';
const MAX_PHOTOS = 12;

// Resize + compress a picked photo so a note with pictures stays small enough to save.
function shrinkPhoto(file) {
  return new Promise((resolve, reject) => {
    if (!file || !String(file.type).startsWith('image/')) return reject(new Error('Please choose a photo'));
    const img = new Image();
    const url = URL.createObjectURL(file);
    img.onload = () => {
      URL.revokeObjectURL(url);
      try {
        const s = Math.min(1, 1400 / Math.max(img.width, img.height));
        const c = document.createElement('canvas');
        c.width = Math.max(1, Math.round(img.width * s)); c.height = Math.max(1, Math.round(img.height * s));
        const x = c.getContext('2d');
        x.fillStyle = '#fff'; x.fillRect(0, 0, c.width, c.height);
        x.drawImage(img, 0, 0, c.width, c.height);
        let q = 0.72, data = c.toDataURL('image/jpeg', q);
        while (data.length > 850000 && q > 0.3) { q -= 0.12; data = c.toDataURL('image/jpeg', q); }
        if (data.length > 900000) return reject(new Error('That photo is too large to add'));
        resolve(data);
      } catch { reject(new Error('Could not read that photo')); }
    };
    img.onerror = () => { URL.revokeObjectURL(url); reject(new Error('Could not read that photo')); };
    img.src = url;
  });
}

const STYLES = [['h1', 'Title', 'text-[19px] font-bold'], ['h2', 'Heading', 'text-[16px] font-bold'], ['h3', 'Subheading', 'text-[14px] font-semibold'], ['div', 'Body', 'text-[14px]'], ['pre', 'Monostyled', 'text-[13px] font-mono']];

const keep = (e) => e.preventDefault();   // pressing a toolbar button must not take the cursor out of the note
function Tool({ label, on, active, children, wide }) {
  return (
    <button type="button" title={label} aria-label={label} aria-pressed={active ? 'true' : undefined} onMouseDown={keep} onClick={on}
      className={`${wide ? 'px-3' : 'w-10'} h-10 shrink-0 inline-flex items-center justify-center gap-1.5 rounded-lg text-sm font-medium ${active ? 'bg-amber-100 text-amber-700' : 'text-slate-700 hover:bg-slate-100'}`}>{children}</button>
  );
}

const NoteEditor = forwardRef(function NoteEditor({ noteId, html, files, readOnly = false, autoFocus = false, bar = 'top', dateLine, onChange, onFocusChange }, ref) {
  const box = useRef(null), saved = useRef(null), pick = useRef(null), cam = useRef(null);
  const [fmt, setFmt] = useState({});
  const [panel, setPanel] = useState(false);

  const emit = () => { if (onChange && box.current) onChange(box.current.innerHTML); };
  const inBox = (n) => !!n && !!box.current && box.current.contains(n);
  const anchor = () => { const s = window.getSelection(); if (!s || !s.rangeCount) return null; let n = s.anchorNode; if (n && n.nodeType === 3) n = n.parentNode; return inBox(n) ? n : null; };
  const closest = (sel) => { const n = anchor(); const c = n && n.closest ? n.closest(sel) : null; return c && c !== box.current && inBox(c) ? c : null; };
  const saveRange = () => { const s = window.getSelection(); if (s && s.rangeCount && inBox(s.anchorNode)) saved.current = s.getRangeAt(0).cloneRange(); };
  const caretInto = (el, atEnd = true) => { const r = document.createRange(); r.selectNodeContents(el); r.collapse(!atEnd); const s = window.getSelection(); s.removeAllRanges(); s.addRange(r); saved.current = r.cloneRange(); };
  const restoreRange = () => {
    const el = box.current; if (!el) return;
    // The cursor is already in the note: leave it alone. (Putting it back again would
    // cancel a Bold / Italic that was just switched on but not typed with yet.)
    const cur = window.getSelection();
    if (cur && cur.rangeCount && inBox(cur.anchorNode) && document.activeElement === el) return;
    el.focus();
    if (saved.current && inBox(saved.current.commonAncestorContainer)) { const s = window.getSelection(); s.removeAllRanges(); s.addRange(saved.current); }
    else caretInto(el);
  };

  const readFmt = () => {
    if (!anchor()) return;
    const q = (c) => { try { return document.queryCommandState(c); } catch { return false; } };
    const blockEl = closest('h1,h2,h3,pre'), list = closest('ul,ol');
    setFmt({
      bold: q('bold'), italic: q('italic'), underline: q('underline'), strike: q('strikeThrough'),
      block: blockEl ? blockEl.tagName.toLowerCase() : 'div',
      list: !list ? null : list.tagName === 'OL' ? 'number' : list.classList.contains('cl') ? 'check' : list.classList.contains('dash') ? 'dash' : 'bullet',
      table: !!closest('td,th'),
    });
  };

  // Put the note's text in the box when a note is opened (never while typing).
  useEffect(() => {
    const el = box.current; if (!el) return;
    const start = cleanHtml(withPhotos(html, files));
    el.innerHTML = start.replace(/<br>|\s/g, '') ? start : EMPTY;
    try { document.execCommand('defaultParagraphSeparator', false, 'div'); } catch { /* older browsers */ }
    saved.current = null; setPanel(false); setFmt({});
    if (autoFocus && !readOnly) { el.focus(); caretInto(el.lastElementChild || el); }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [noteId]);

  // Photos arrive after the text — drop them into place without disturbing the cursor.
  useEffect(() => {
    const el = box.current; if (!el || !files) return;
    el.querySelectorAll('img[data-file]').forEach(img => { const id = img.getAttribute('data-file'); if (!img.getAttribute('src') && files[id]) img.setAttribute('src', files[id]); });
  }, [files, noteId]);

  useEffect(() => {
    const on = () => { saveRange(); readFmt(); };
    document.addEventListener('selectionchange', on);
    return () => document.removeEventListener('selectionchange', on);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  useImperativeHandle(ref, () => ({
    focus: () => restoreRange(),
    blur: () => box.current && box.current.blur(),
    getHtml: () => (box.current ? box.current.innerHTML : ''),
  }));

  const run = (cmd, val) => { if (readOnly) return; restoreRange(); try { document.execCommand(cmd, false, val); } catch { /* unsupported */ } emit(); readFmt(); };
  const setBlock = (tag) => run('formatBlock', `<${tag}>`);

  const setList = (kind) => {
    if (readOnly) return;
    restoreRange();
    const cur = closest('ul,ol');
    const curKind = !cur ? null : cur.tagName === 'OL' ? 'number' : cur.classList.contains('cl') ? 'check' : cur.classList.contains('dash') ? 'dash' : 'bullet';
    try {
      if (kind === 'number') document.execCommand('insertOrderedList');
      else if (cur && cur.tagName === 'UL' && curKind === kind) document.execCommand('insertUnorderedList');     // same button again = turn the list off
      else {
        if (!cur || cur.tagName !== 'UL') document.execCommand('insertUnorderedList');
        const ul = closest('ul');
        if (ul) {
          if (kind === 'check') ul.className = 'cl'; else if (kind === 'dash') ul.className = 'dash'; else ul.removeAttribute('class');
          if (kind !== 'check') ul.querySelectorAll('li[data-done]').forEach(li => { if (li.parentNode === ul) li.removeAttribute('data-done'); });
        }
      }
    } catch { /* unsupported */ }
    emit(); readFmt();
  };

  // ---- tables ----
  const cell = () => { const c = document.createElement('td'); c.innerHTML = '<br>'; return c; };
  const insertTable = () => run('insertHTML', '<table><tbody><tr><td><br></td><td><br></td></tr><tr><td><br></td><td><br></td></tr></tbody></table><div><br></div>');
  const tableOp = (op) => {
    restoreRange();
    const td = closest('td,th'); if (!td) return;
    const tr = td.parentNode, table = td.closest('table'), idx = [...tr.children].indexOf(td), rows = [...table.querySelectorAll('tr')];
    if (op === 'row') { const r = document.createElement('tr'); for (let i = 0; i < tr.children.length; i++) r.appendChild(cell()); tr.after(r); caretInto(r.children[Math.min(idx, r.children.length - 1)], false); }
    else if (op === 'col') { rows.forEach(r => (r.children[idx] || r.lastElementChild).after(cell())); caretInto(tr.children[idx + 1], false); }
    else if (op === 'delrow') { if (rows.length <= 1) table.remove(); else { const go = tr.nextElementSibling || tr.previousElementSibling; tr.remove(); if (go) caretInto(go.children[Math.min(idx, go.children.length - 1)], false); } }
    else if (op === 'delcol') { if (tr.children.length <= 1) table.remove(); else { rows.forEach(r => r.children[idx] && r.children[idx].remove()); caretInto(tr.children[Math.max(0, idx - 1)], false); } }
    emit(); readFmt();
  };

  // ---- photos ----
  const addPhotos = async (list) => {
    const el = box.current; if (!el || readOnly) return;
    for (const f of [...list].slice(0, 6)) {
      if (el.querySelectorAll('img').length >= MAX_PHOTOS) { toast.error(`A note can hold up to ${MAX_PHOTOS} photos.`); break; }
      let data;
      try { data = await shrinkPhoto(f); } catch (e) { toast.error(e.message); continue; }
      const wrap = document.createElement('div');
      const img = document.createElement('img'); img.setAttribute('data-file', newId()); img.setAttribute('src', data); wrap.appendChild(img);
      const after = document.createElement('div'); after.innerHTML = '<br>';
      let blk = saved.current && inBox(saved.current.startContainer) ? saved.current.startContainer : null;
      while (blk && blk.parentNode !== el) blk = blk.parentNode;
      if (blk && blk.parentNode === el) { blk.after(wrap); if (!blk.textContent.trim() && !blk.querySelector('img,table') && blk.tagName !== 'H1') blk.remove(); }
      else el.appendChild(wrap);
      wrap.after(after);
      caretInto(after, false);
    }
    emit();
  };
  const onPick = (e) => { const fl = e.target.files; if (fl && fl.length) addPhotos(fl); e.target.value = ''; };

  // ---- typing ----
  const onPaste = (e) => {
    if (readOnly) return;
    const cd = e.clipboardData; if (!cd) return;
    const imgs = [...(cd.files || [])].filter(f => String(f.type).startsWith('image/'));
    e.preventDefault();
    if (imgs.length) { saveRange(); addPhotos(imgs); return; }
    const h = cd.getData('text/html'), t = cd.getData('text/plain');
    try {
      if (h) document.execCommand('insertHTML', false, cleanHtml(h).replace(/<img\b[^>]*>/gi, ''));
      else String(t || '').split(/\r?\n/).slice(0, 2000).forEach((line, i) => {        // plain text: typed in line by line, so it can never turn into markup
        if (i) document.execCommand('insertLineBreak');
        if (line) document.execCommand('insertText', false, line);
      });
    } catch { /* unsupported */ }
    emit();
  };
  const onKeyDown = (e) => {
    if (readOnly) return;
    if (e.key === 'Enter' && !e.shiftKey) {
      const h = closest('h1,h2,h3'), li = closest('ul.cl > li');
      if (h || li) setTimeout(() => {
        const nh = closest('h1,h2,h3');                      // a new line after a title starts as normal text
        if (h && nh && nh !== h && !nh.textContent.trim()) { try { document.execCommand('formatBlock', false, '<div>'); } catch { /* ignore */ } }
        const nli = closest('ul.cl > li');                   // a new checklist line starts unticked
        if (li && nli && nli !== li) nli.removeAttribute('data-done');
        emit();
      }, 0);
    } else if (e.key === 'Tab') {
      const td = closest('td,th');
      if (td) {
        e.preventDefault();
        const cells = [...td.closest('table').querySelectorAll('td,th')], i = cells.indexOf(td) + (e.shiftKey ? -1 : 1);
        if (cells[i]) caretInto(cells[i]); else if (!e.shiftKey) tableOp('row');
      } else if (closest('li')) { e.preventDefault(); run(e.shiftKey ? 'outdent' : 'indent'); }
    }
  };
  // Tapping the circle in front of a checklist line ticks it.
  const onClick = (e) => {
    if (readOnly) return;
    const li = e.target && e.target.closest ? e.target.closest('ul.cl > li') : null;
    if (!li || !inBox(li) || e.clientX - li.getBoundingClientRect().left > 32) return;
    e.preventDefault();
    if (li.getAttribute('data-done') === '1') li.removeAttribute('data-done'); else li.setAttribute('data-done', '1');
    emit();
  };

  const toolbar = !readOnly && (
    <div className={`shrink-0 bg-white ${bar === 'top' ? 'border-b' : 'border-t'} border-slate-200`}>
      {fmt.table && (
        <div className="flex items-center gap-1 px-2 py-1 overflow-x-auto border-b border-slate-100 text-sm">
          <span className="px-2 text-xs font-semibold text-slate-400 shrink-0">Table</span>
          <Tool wide label="Add a row below" on={() => tableOp('row')}>+ Row</Tool>
          <Tool wide label="Add a column to the right" on={() => tableOp('col')}>+ Column</Tool>
          <Tool wide label="Take out this row" on={() => tableOp('delrow')}>− Row</Tool>
          <Tool wide label="Take out this column" on={() => tableOp('delcol')}>− Column</Tool>
        </div>
      )}
      {panel && (
        <div className="px-2 pt-2 pb-1 border-b border-slate-100">
          <div className="flex items-center gap-1 overflow-x-auto pb-1">
            {STYLES.map(([tag, label, cls]) => (
              <button key={tag} type="button" onMouseDown={keep} onClick={() => setBlock(tag)} aria-pressed={fmt.block === tag ? 'true' : undefined}
                className={`shrink-0 h-10 px-3 rounded-lg ${cls} ${fmt.block === tag ? 'bg-amber-400 text-white' : 'text-slate-800 hover:bg-slate-100'}`}>{label}</button>
            ))}
            <button type="button" onMouseDown={keep} onClick={() => setPanel(false)} aria-label="Close formatting" className="ml-auto shrink-0 w-9 h-9 inline-flex items-center justify-center rounded-full bg-slate-100 text-slate-500"><X size={16} /></button>
          </div>
          <div className="flex items-center gap-1 overflow-x-auto">
            <Tool label="Bold" active={fmt.bold} on={() => run('bold')}><Bold size={18} /></Tool>
            <Tool label="Italic" active={fmt.italic} on={() => run('italic')}><Italic size={18} /></Tool>
            <Tool label="Underline" active={fmt.underline} on={() => run('underline')}><Underline size={18} /></Tool>
            <Tool label="Strikethrough" active={fmt.strike} on={() => run('strikeThrough')}><Strikethrough size={18} /></Tool>
            <span className="w-px h-6 bg-slate-200 mx-1 shrink-0" />
            <Tool label="Bulleted list" active={fmt.list === 'bullet'} on={() => setList('bullet')}><List size={18} /></Tool>
            <Tool label="Dashed list" active={fmt.list === 'dash'} on={() => setList('dash')}><Minus size={18} /></Tool>
            <Tool label="Numbered list" active={fmt.list === 'number'} on={() => setList('number')}><ListOrdered size={18} /></Tool>
            <span className="w-px h-6 bg-slate-200 mx-1 shrink-0" />
            <Tool label="Move line left" on={() => run('outdent')}><IndentDecrease size={18} /></Tool>
            <Tool label="Move line right" on={() => run('indent')}><IndentIncrease size={18} /></Tool>
          </div>
        </div>
      )}
      <div className="flex items-center gap-1 px-2 py-1 overflow-x-auto">
        <Tool label="Text styles" active={panel} on={() => setPanel(p => !p)}><ALargeSmall size={20} /></Tool>
        <Tool label="Checklist" active={fmt.list === 'check'} on={() => setList('check')}><ListChecks size={20} /></Tool>
        <Tool label="Table" active={fmt.table} on={insertTable}><TableIcon size={19} /></Tool>
        <Tool label="Take a photo" on={() => { saveRange(); cam.current && cam.current.click(); }}><Camera size={20} /></Tool>
        <Tool label="Choose a photo" on={() => { saveRange(); pick.current && pick.current.click(); }}><ImageIcon size={19} /></Tool>
        <span className="ml-auto flex items-center gap-1 shrink-0">
          <Tool label="Undo typing" on={() => run('undo')}><Undo2 size={18} /></Tool>
          <Tool label="Redo typing" on={() => run('redo')}><Redo2 size={18} /></Tool>
        </span>
      </div>
      <input ref={cam} type="file" accept="image/*" capture="environment" className="hidden" onChange={onPick} />
      <input ref={pick} type="file" accept="image/*" multiple className="hidden" onChange={onPick} />
    </div>
  );

  return (
    <div className="flex flex-col h-full min-h-0 bg-white">
      {bar === 'top' && toolbar}
      <div className="flex-1 min-h-0 overflow-y-auto overscroll-contain px-5 py-4" onClick={(e) => { if (e.target === e.currentTarget && !readOnly && box.current) { box.current.focus(); caretInto(box.current.lastElementChild || box.current); } }}>
        {dateLine && <p className="text-center text-xs text-slate-400 mb-3 select-none">{dateLine}</p>}
        <div ref={box} className="note-body" role="textbox" aria-multiline="true" aria-label="Note" contentEditable={!readOnly} suppressContentEditableWarning spellCheck
          onInput={emit} onKeyDown={onKeyDown} onClick={onClick} onPaste={onPaste}
          onFocus={() => onFocusChange && onFocusChange(true)} onBlur={() => { saveRange(); if (onFocusChange) onFocusChange(false); }} />
      </div>
      {bar === 'bottom' && toolbar}
    </div>
  );
});

export default NoteEditor;
