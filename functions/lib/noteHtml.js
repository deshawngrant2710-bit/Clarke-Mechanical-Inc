// Notes are written in a rich-text box, so what arrives is HTML. Before it is stored:
//   • only plain formatting tags are kept (headings, bold, lists, checklists, tables…)
//   • every attribute is dropped except the few the notepad itself uses
//   • photos are pulled OUT of the text and stored on their own (a note with photos
//     would otherwise be too big to save); the text keeps <img data-file="ID">
const { v4: uuid } = require('uuid');

const ALLOWED = new Set(['div', 'p', 'br', 'b', 'strong', 'i', 'em', 'u', 's', 'strike', 'del', 'h1', 'h2', 'h3', 'ul', 'ol', 'li', 'pre', 'blockquote', 'span', 'table', 'tbody', 'tr', 'td', 'th', 'img']);
const VOID = new Set(['br', 'img']);
const LIST_CLASSES = new Set(['cl', 'dash']);
const ID_RE = /^[a-zA-Z0-9-]{8,64}$/;
const IMG_RE = /^data:image\/(jpeg|jpg|png|webp|gif);base64,[A-Za-z0-9+/=]+$/;
const MAX_HTML = 300000, MAX_IMAGES = 12, MAX_IMAGE = 950000;

function attrsOf(raw) {
  const out = {};
  const re = /([a-zA-Z-]+)\s*=\s*(?:"([^"]*)"|'([^']*)')/g;
  let m;
  while ((m = re.exec(raw || ''))) out[m[1].toLowerCase()] = m[2] != null ? m[2] : m[3];
  return out;
}

// → { html, files: [{ id, data }] (new photos to store), fileIds: [every photo in the note] }
function sanitize(input) {
  let src = String(input || '');
  src = src.replace(/<(script|style|iframe|object|embed|noscript|template|svg|math)\b[\s\S]*?<\/\1\s*>/gi, '').replace(/<!--[\s\S]*?-->/g, '');
  const files = [], fileIds = [];
  let out = '', last = 0, m;
  const tagRe = /<(\/?)([a-zA-Z][a-zA-Z0-9]*)\b((?:"[^"]*"|'[^']*'|[^>"'])*)>/g;
  const text = (s) => s.replace(/</g, '&lt;');
  while ((m = tagRe.exec(src))) {
    out += text(src.slice(last, m.index));
    last = tagRe.lastIndex;
    const close = m[1] === '/', tag = m[2].toLowerCase();
    if (!ALLOWED.has(tag)) continue;                    // unknown tag: drop it, keep what's inside
    if (close) { if (!VOID.has(tag)) out += `</${tag}>`; continue; }
    const a = attrsOf(m[3]);
    if (tag === 'img') {
      let id = ID_RE.test(a['data-file'] || '') ? a['data-file'] : null;
      const data = IMG_RE.test(a.src || '') && a.src.length <= MAX_IMAGE ? a.src : null;
      if (!id && !data) continue;
      if (fileIds.length >= MAX_IMAGES) continue;
      if (!id) id = uuid();
      if (fileIds.includes(id)) { if (!data) { out += `<img data-file="${id}">`; } continue; }
      if (data) files.push({ id, data });
      fileIds.push(id);
      out += `<img data-file="${id}">`;
    } else if (tag === 'ul' && LIST_CLASSES.has(a.class)) out += `<ul class="${a.class}">`;
    else if (tag === 'li' && a['data-done'] === '1') out += '<li data-done="1">';
    else out += `<${tag}>`;
  }
  out += text(src.slice(last));
  if (out.length > MAX_HTML) { const e = new Error('This note is too long to save. Split it into two notes.'); e.status = 413; throw e; }
  return { html: out, files, fileIds };
}

const decode = (s) => s.replace(/&nbsp;/g, ' ').replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&#39;/g, "'").replace(/&amp;/g, '&');

// The note's lines of plain text (used for the title and the one-line preview).
function lines(html) {
  return decode(String(html || '').replace(/<br\s*\/?>/gi, '\n').replace(/<\/(div|p|h1|h2|h3|li|tr|pre|blockquote|ul|ol|table)>/gi, '\n').replace(/<\/(td|th)>/gi, ' ').replace(/<[^>]+>/g, ''))
    .split('\n').map(l => l.replace(/\s+/g, ' ').trim()).filter(Boolean);
}

// What the list shows for a note.
function describe(html, fileIds = []) {
  const l = lines(html);
  return {
    title: (l[0] || (fileIds.length ? 'Photo' : 'New Note')).slice(0, 140),
    preview: (l[1] || '').slice(0, 200),
    has_checklist: /<ul class="cl">/.test(html),
    has_photo: fileIds.length > 0,
    has_table: /<table>/.test(html),
  };
}

module.exports = { sanitize, describe, lines, ID_RE };
