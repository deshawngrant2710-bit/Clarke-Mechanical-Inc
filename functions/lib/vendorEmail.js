// Supplier email import — reads the office inbox and files every invoice, statement,
// estimate, receipt and credit it finds under Vendor Bills (always "to review" first;
// nothing counts as owed until a person approves it).
//
// How it reads the inbox:
//   1. Looks back to the last successful check (so nothing is missed after an outage),
//      at emails from known vendors AND at any email carrying a PDF that mentions an
//      invoice / statement / receipt / quote — so a supplier who isn't in the vendor
//      list yet is still caught.
//   2. Reads EVERY PDF on each email (not just the first) plus the email's own text,
//      and lets the AI decide what each one is. Things that aren't billing documents
//      (marketing, spec sheets, shipping notices, our own invoices) are skipped.
//   3. Remembers each email it has handled and why, so nothing is filed twice and the
//      office can see what was skipped (Vendor Bills → Email check log).
//
// It runs by itself: every 2 hours while the server is awake, when the Vendor Bills
// page is opened, and in the nightly health check. If the inbox connection breaks
// (Google sign-in expired), that is recorded, shown on the page, and alerted — instead
// of silently importing nothing.
const { v4: uuid } = require('uuid');
const { list, getById, create, update, remove } = require('./db');
const gmail = require('./gmail');
const { readDocument } = require('./invoiceExtract');
const { todayNY } = require('./dates');
let notify; try { ({ notify } = require('./notify')); } catch { notify = async () => {}; }

const DAY = 86400000;
const MIN_DAYS = 3, MAX_DAYS = 60, FIRST_DAYS = 45;
const MAX_PDFS_PER_EMAIL = 5;
const MAX_PDF_STORE = 6 * 1024 * 1024;         // don't store very large PDFs inline
const MAX_PDF_READ = 14 * 1024 * 1024;         // don't send enormous PDFs to the AI
const KEYWORDS = /(invoice|statement|receipt|quote|quotation|estimate|proposal|amount due|balance due|past due|payment|paid|credit memo|order confirmation|purchase order|remittance|account summary)/i;
const TYPE_FOR = { invoice: 'bill', statement: 'statement', estimate: 'estimate', receipt: 'bill', credit: 'bill' };
const RETRY_MAX = 3, RETRY_GAP_MS = 30 * 60 * 1000;
const lc = (s) => String(s || '').toLowerCase().trim();
const norm = (s) => lc(s).replace(/[^a-z0-9]+/g, ' ').replace(/\b(inc|llc|corp|co|company|corporation|ltd)\b/g, '').trim();

let running = false;

// Sender → vendor lookup (exact addresses, plus whole domains a vendor has listed).
function vendorIndex(vendors) {
  const byEmail = new Map(), byDomain = new Map();
  for (const v of vendors) {
    [v.email, ...String(v.invoice_emails || '').split(/[,;\s]+/)].map(lc).filter(Boolean).forEach(e => byEmail.set(e, v));
    String(v.invoice_domains || '').split(/[,;\s]+/).map(d => lc(d).replace(/^@/, '')).filter(Boolean).forEach(d => byDomain.set(d, v));
  }
  const bySender = (email) => byEmail.get(lc(email)) || byDomain.get(lc(email).split('@')[1] || '') || null;
  const byName = (name) => {
    const n = norm(name);
    if (n.length < 3) return null;
    return vendors.find(v => { const vn = norm(v.name); return vn.length >= 3 && (vn === n || vn.includes(n) || n.includes(vn)); }) || null;
  };
  return { byEmail, byDomain, bySender, byName };
}

// The Gmail searches for this run.
function queries(idx, days, ownEmails) {
  const notUs = ['-from:me', '-in:chats', '-in:spam', '-in:trash', ...ownEmails.map(e => `-from:${e}`)].join(' ');
  const senders = [...idx.byEmail.keys(), ...idx.byDomain.keys()].slice(0, 60).map(x => `from:${x}`).join(' OR ');
  const q = [];
  if (senders) q.push(`newer_than:${days}d ${notUs} (${senders})`);                               // anything from a known vendor
  q.push(`newer_than:${days}d ${notUs} has:attachment filename:pdf`);                              // any PDF from anyone else (pre-filtered before it is read)
  return q;
}

async function fail(conn, e) {
  const msg = String(e?.message || e || 'Unknown error');
  const needsReconnect = /invalid_grant|expired|revoked|unauthorized_client|invalid_client|not connected|GMAIL_TOKEN_KEY/i.test(msg);
  const firstFailure = !conn?.last_error;
  await gmail.noteCheck({ last_error: msg.slice(0, 300), last_error_at: new Date().toISOString(), needs_reconnect: needsReconnect });
  if (firstFailure) {
    try {
      await notify({ type: 'alert', title: 'Supplier emails are not being imported', roles: ['admin'], link: '/vendor-bills',
        body: needsReconnect ? 'The inbox connection expired. Open Vendor Bills and reconnect the inbox so invoices and statements import again.' : `The inbox could not be checked: ${msg.slice(0, 120)}` });
    } catch { /* ignore */ }
  }
  return { ok: false, connected: true, error: msg, needs_reconnect: needsReconnect };
}

// File one document as a vendor bill / statement / estimate (to review).
async function fileDocument({ doc, vendor, msgId, attIndex, fromEmail, fromName, subject, pdf, b64, fromBody }) {
  const kind = doc.doc_type;
  const tooBig = b64 ? (b64.length * 0.75) > MAX_PDF_STORE : false;
  const noteBits = [`Auto-imported from email: "${String(subject || '').slice(0, 120)}"`];
  if (doc.summary) noteBits.push(doc.summary);
  if (kind === 'receipt') noteBits.push('This is a payment RECEIPT — if the bill it pays is already listed, mark that bill paid and void this one.');
  if (kind === 'credit') noteBits.push('This is a CREDIT / refund from the vendor — record it as a refund when you review it.');
  if (fromBody) noteBits.push('No PDF was attached — the details were read from the email text, so check them.');
  if (!vendor) noteBits.push('Sender is not in your vendor list yet.');
  if (doc.confidence === 'low') noteBits.push('The AI was not sure about this one — please check the amounts.');
  return create('vendor_bills', uuid(), {
    vendor_id: vendor?.id || null,
    vendor_name: vendor?.name || doc.vendor_name || fromName || fromEmail || null,
    invoice_number: doc.invoice_number || null,
    amount: Number(doc.amount) || 0,
    bill_date: doc.bill_date || todayNY(),
    due_date: doc.due_date || null,
    line_items: doc.line_items || [],
    notes: noteBits.join(' · '),
    type: TYPE_FOR[kind] || 'bill', doc_kind: kind,
    status: 'pending_review', source: 'email',
    email_message_id: msgId, email_key: `${msgId}:${attIndex}`, email_from: fromEmail, email_subject: subject || null,
    unknown_sender: !vendor, ai_confidence: doc.confidence,
    attachment: pdf ? (tooBig ? { filename: pdf.filename, mimeType: 'application/pdf', data: null } : { filename: pdf.filename, mimeType: 'application/pdf', data: b64 }) : null,
    created_by: 'Email import', created_at: new Date().toISOString(),
  });
}

// Read one email end to end. Returns { result: 'imported'|'skipped'|'retry', reason, bills: [] }.
async function handleMessage(token, id, ctx, { force = false, fileUnread = false } = {}) {
  const msg = await gmail.getMessage(token, id);
  const { fromEmail, fromName, subject, date, pdfs, text } = gmail.parseHeadersAndParts(msg);
  const base = { from: fromEmail, from_name: fromName, subject: String(subject || '').slice(0, 200), date };
  if (ctx.own.has(lc(fromEmail))) return { ...base, result: 'skipped', reason: 'Sent from our own address' };
  const senderVendor = ctx.idx.bySender(fromEmail);
  const bills = [], reasons = [];
  let aiErrors = 0;

  // Has this exact document already been filed (same vendor + number + amount)?
  const duplicate = (doc, vendor) => {
    if (!doc.invoice_number || doc.doc_type === 'statement') return false;
    const vname = norm(vendor?.name || doc.vendor_name);
    return ctx.bills.some(b => b.status !== 'void' && lc(b.invoice_number) === lc(doc.invoice_number)
      && (TYPE_FOR[doc.doc_type] || 'bill') === (b.type || 'bill')
      && (!vname || norm(b.vendor_name) === vname || (vendor && b.vendor_id === vendor.id))
      && Math.abs((Number(b.amount) || 0) - (Number(doc.amount) || 0)) < 0.01);
  };

  const usePdfs = pdfs.slice(0, MAX_PDFS_PER_EMAIL);
  // A PDF from someone who isn't a listed vendor is only opened when something about
  // the email says "billing" (subject, text or file name) — so customers' own
  // paperwork, spec sheets and the like are never sent off to be read.
  if (usePdfs.length && !senderVendor && !force) {
    const names = usePdfs.map(p => p.filename).join(' ');
    const looksBilling = KEYWORDS.test(`${subject} ${text} ${names}`) || /(^|[^a-z])(inv|stmt|rcpt|rec|po|quote|est|bill|cm)[-_ #.]?\d/i.test(names);
    if (!looksBilling) return { ...base, result: 'skipped', reason: 'PDF from a sender who is not a listed vendor, with no sign of an invoice, statement or receipt' };
  }
  for (let i = 0; i < usePdfs.length; i++) {
    const pdf = usePdfs[i];
    const key = `${id}:${i}`;
    if (ctx.keys.has(key)) { reasons.push(`${pdf.filename}: already filed`); continue; }
    let b64;
    try { b64 = await gmail.getAttachment(token, id, pdf.attachmentId); }
    catch (e) { aiErrors++; reasons.push(`${pdf.filename}: could not download`); continue; }
    let doc = null;
    if ((b64.length * 0.75) <= MAX_PDF_READ) {
      try { doc = await readDocument({ pdfBase64: b64, text, subject, from: `${fromName || ''} <${fromEmail}>` }); }
      catch (e) { aiErrors++; console.error('[vendor-email] read failed:', e.message); }
    }
    if (!doc) {
      // The AI couldn't read it. From a known vendor (or when forced) it is still filed —
      // blank, with the PDF attached — so a real invoice is never lost.
      if (senderVendor || force || fileUnread) doc = { doc_type: 'invoice', issued_by_us: false, vendor_name: null, invoice_number: null, amount: 0, bill_date: null, due_date: null, line_items: [], summary: 'Could not be read automatically — open the PDF and enter the details.', confidence: 'low' };
      else { reasons.push(`${pdf.filename}: could not be read`); continue; }
    }
    if (doc.issued_by_us && !force) { reasons.push(`${pdf.filename}: our own document, not a supplier's`); continue; }
    if (doc.doc_type === 'other') {
      if (!force) { reasons.push(`${pdf.filename}: not a billing document${doc.summary ? ` (${doc.summary})` : ''}`); continue; }
      doc.doc_type = 'invoice';
    }
    const vendor = senderVendor || ctx.idx.byName(doc.vendor_name);
    if (duplicate(doc, vendor) && !force) { reasons.push(`${pdf.filename}: already in the system (${doc.invoice_number})`); continue; }
    const saved = await fileDocument({ doc, vendor, msgId: id, attIndex: i, fromEmail, fromName, subject, pdf, b64 });
    ctx.bills.push(saved); ctx.keys.add(key); bills.push(saved);
  }

  // No PDF at all: a known vendor's email may carry the statement/receipt in its text.
  if (!usePdfs.length) {
    if (!senderVendor && !force) return { ...base, result: 'skipped', reason: 'No PDF attached and the sender is not a listed vendor' };
    if (!KEYWORDS.test(`${subject} ${text}`) && !force) return { ...base, result: 'skipped', reason: 'No PDF attached and it does not mention an invoice, statement or receipt' };
    let doc = null;
    try { doc = await readDocument({ text, subject, from: `${fromName || ''} <${fromEmail}>` }); }
    catch (e) { aiErrors++; console.error('[vendor-email] read failed:', e.message); }
    if (doc && !doc.issued_by_us && (doc.doc_type !== 'other' || force) && !(Number(doc.amount) <= 0 && !force)) {
      if (doc.doc_type === 'other') doc.doc_type = 'invoice';
      if (!duplicate(doc, senderVendor) || force) {
        const saved = await fileDocument({ doc, vendor: senderVendor, msgId: id, attIndex: 'body', fromEmail, fromName, subject, pdf: null, b64: null, fromBody: true });
        ctx.bills.push(saved); ctx.keys.add(`${id}:body`); bills.push(saved);
      } else reasons.push(`already in the system (${doc.invoice_number})`);
    } else if (doc) reasons.push(doc.doc_type === 'other' ? `not a billing document${doc.summary ? ` (${doc.summary})` : ''}` : 'no amount found in the email text');
  }

  if (bills.length) return { ...base, result: 'imported', reason: bills.map(b => `${b.doc_kind} ${b.invoice_number || ''} $${b.amount}`.replace(/\s+/g, ' ')).join('; ') + (reasons.length ? ` · skipped: ${reasons.join('; ')}` : ''), bills };
  // Nothing filed. If that was only because the AI/network failed, try again next run.
  if (aiErrors && !reasons.some(r => /not a billing|our own|already/.test(r))) return { ...base, result: 'retry', reason: reasons.join('; ') || 'could not be read' };
  return { ...base, result: 'skipped', reason: reasons.join('; ') || 'nothing to file' };
}

async function loadContext() {
  const [vendors, bills, seenRows, settings] = await Promise.all([
    list('vendors'), list('vendor_bills'), list('vendor_email_seen').catch(() => []),
    require('./settings').getAll().catch(() => ({})),
  ]);
  const conn = await gmail.getConn();
  const own = new Set([conn?.email, settings.business_email, settings.email_reply_to, (String(settings.email_from || '').match(/<([^>]+)>/) || [])[1]].map(lc).filter(Boolean));
  const keys = new Set(bills.map(b => b.email_key).filter(Boolean));
  // Records filed by the older importer only stored the message id (first PDF only).
  bills.filter(b => b.email_message_id && !b.email_key).forEach(b => keys.add(`${b.email_message_id}:0`));
  const done = new Map(seenRows.map(r => [r.id, r]));
  const legacy = new Set(bills.filter(b => b.email_message_id && !b.email_key).map(b => b.email_message_id));
  return { conn, idx: vendorIndex(vendors), bills, keys, done, legacy, own };
}

/**
 * Check the inbox. Safe to call often.
 *   max      – most emails to READ this run (each one costs an AI call); the rest wait for the next run
 *   minGapMs – skip if the inbox was checked more recently than this
 *   days     – override how far back to look
 */
async function scan({ max = 12, minGapMs = 0, days = null, trigger = 'timer' } = {}) {
  const conn0 = await gmail.getConn();
  if (!conn0) return { ok: true, connected: false, skipped: 'gmail_not_connected' };
  if (running) return { ok: true, connected: true, skipped: 'already_running' };
  if (minGapMs && conn0.last_check && !conn0.last_error && Date.now() - new Date(conn0.last_check).getTime() < minGapMs) {
    return { ok: true, connected: true, skipped: 'checked_recently', last_check: conn0.last_check, last_result: conn0.last_result || null };
  }
  running = true;
  try {
    let token;
    try { token = await gmail.getAccessToken(); } catch (e) { return await fail(conn0, e); }

    const ctx = await loadContext();
    const since = conn0.last_success ? Math.ceil((Date.now() - new Date(conn0.last_success).getTime()) / DAY) + 2 : FIRST_DAYS;
    const lookback = Math.min(MAX_DAYS, Math.max(MIN_DAYS, Number(days) || since));

    const ids = [];
    try {
      for (const q of queries(ctx.idx, lookback, [...ctx.own])) {
        for (const m of await gmail.listMessages(token, q, 200)) if (!ids.includes(m.id)) ids.push(m.id);
      }
    } catch (e) { return await fail(conn0, e); }

    // Emails that could not be read last time (AI or network trouble) are tried again
    // on a later check — at most 3 times, at least 30 minutes apart — whether or not
    // they still fall inside the look-back window.
    const retryDue = (d) => d.result === 'retry' && (d.attempts || 0) < RETRY_MAX && Date.now() - new Date(d.at || 0).getTime() > RETRY_GAP_MS;
    const retryIds = [...ctx.done.values()].filter(retryDue).map(d => d.id);
    // Oldest first, so a backlog is worked through in order and nothing is starved.
    const fresh = ids.reverse().filter(id => !ctx.done.has(id));
    const todo = [...retryIds, ...fresh.filter(id => !retryIds.includes(id))];
    const waitingRetry = [...ctx.done.values()].filter(d => d.result === 'retry' && (d.attempts || 0) < RETRY_MAX && !retryDue(d)).length;

    let imported = 0, skipped = 0, failed = 0, read = 0;
    const filed = [];
    for (const id of todo) {
      if (read >= max) break;
      read++;
      let r;
      const prev = ctx.done.get(id);
      // Last attempt: file it unread (blank, PDF attached) rather than give up on it.
      const lastTry = (prev?.attempts || 0) + 1 >= RETRY_MAX;
      try { r = await handleMessage(token, id, ctx, { fileUnread: lastTry }); }
      catch (e) { r = { result: lastTry ? 'skipped' : 'retry', reason: String(e.message || e).slice(0, 200) }; }
      if (prev) { r.from = r.from || prev.from; r.from_name = r.from_name || prev.from_name; r.subject = r.subject || prev.subject; r.date = r.date || prev.email_date; }
      const row = { from: r.from || null, from_name: r.from_name || null, subject: r.subject || null, email_date: r.date || null,
        result: r.result, reason: String(r.reason || '').slice(0, 500), bill_ids: (r.bills || []).map(b => b.id), attempts: (prev?.attempts || 0) + 1, at: new Date().toISOString() };
      try { if (prev) await update('vendor_email_seen', id, row); else await create('vendor_email_seen', id, row); } catch { /* ignore */ }
      ctx.done.set(id, { id, ...row });
      if (r.result === 'imported') { imported += r.bills.length; filed.push(...r.bills); }
      else if (r.result === 'retry') failed++;
      else skipped++;
    }
    const remaining = Math.max(0, todo.length - read);
    const result = { at: new Date().toISOString(), trigger, lookback_days: lookback, found: ids.length, read, imported, skipped, failed, remaining, retry_later: failed + waitingRetry };
    // "Caught up" = every email in the window has been handled. (Ones waiting for a
    // retry are tracked separately, so they don't hold the window open.)
    await gmail.noteCheck({ last_error: null, last_error_at: null, needs_reconnect: false, last_result: result, ...(remaining === 0 ? { last_success: result.at } : {}) });

    if (imported > 0) {
      const kinds = filed.reduce((m, b) => (m[b.doc_kind] = (m[b.doc_kind] || 0) + 1, m), {});
      const label = Object.entries(kinds).map(([k, n]) => `${n} ${k}${n > 1 ? 's' : ''}`).join(', ');
      try { await notify({ type: 'payment', title: 'New supplier documents to review', body: `Captured from email: ${label}. Review them in Vendor Bills.`, link: '/vendor-bills', roles: ['admin', 'office'] }); } catch { /* ignore */ }
    }
    // Keep the "handled emails" log bounded.
    try {
      const cutoff = new Date(Date.now() - 150 * DAY).toISOString();
      for (const r of [...ctx.done.values()].filter(r => (r.at || '') < cutoff).slice(0, 50)) await remove('vendor_email_seen', r.id);
    } catch { /* ignore */ }
    return { ok: true, connected: true, ...result };
  } finally { running = false; }
}

// File an email the import skipped ("it IS a bill").
async function importAnyway(id) {
  const token = await gmail.getAccessToken();
  const ctx = await loadContext();
  const r = await handleMessage(token, id, ctx, { force: true });
  const prev = ctx.done.get(id);
  const row = { from: r.from || null, from_name: r.from_name || null, subject: r.subject || null, email_date: r.date || null, result: r.result, reason: `Filed by hand · ${String(r.reason || '').slice(0, 400)}`,
    bill_ids: [...(prev?.bill_ids || []), ...(r.bills || []).map(b => b.id)], attempts: (prev?.attempts || 0) + 1, at: new Date().toISOString() };
  if (prev) await update('vendor_email_seen', id, row); else await create('vendor_email_seen', id, row);
  return { result: r.result, reason: r.reason, bills: (r.bills || []).map(b => b.id) };
}

// What the page shows about the connection.
async function status() {
  const conn = await gmail.getConn();
  return {
    configured: gmail.configured(), connected: !!conn, email: conn?.email || null, connected_at: conn?.connected_at || null,
    last_check: conn?.last_check || null, last_success: conn?.last_success || null,
    last_error: conn?.last_error || null, last_error_at: conn?.last_error_at || null, needs_reconnect: !!conn?.needs_reconnect,
    last_result: conn?.last_result || null,
  };
}

// One line for the nightly health report.
async function healthRow() {
  const row = (status, detail) => ({ group: 'Supplier emails', name: 'Invoices, statements & receipts imported from email', status, detail, ms: 0 });
  if (!gmail.configured()) return row('skip', 'Email import is not set up');
  const r = await scan({ max: 25, trigger: 'nightly' });
  if (!r.connected) return row('warn', 'The office inbox is not connected — open Vendor Bills and connect it');
  if (!r.ok) return row('fail', r.needs_reconnect ? 'The inbox connection has EXPIRED, so nothing is being imported — open Vendor Bills and reconnect the inbox' : `The inbox could not be checked: ${r.error}`);
  if (r.skipped) return row('pass', 'A check was already running');
  const bits = [`${r.read} new email${r.read === 1 ? '' : 's'} read`, `${r.imported} filed`, `${r.skipped} not billing documents`];
  if (r.failed) bits.push(`${r.failed} could not be read yet (will retry)`);
  if (r.remaining) bits.push(`${r.remaining} still waiting — they are read on the next check`);
  if (!r.failed && r.retry_later) bits.push(`${r.retry_later} waiting to be re-read`);
  return row(r.failed > 3 ? 'warn' : 'pass', bits.join(' · '));
}

module.exports = { scan, importAnyway, status, healthRow, vendorIndex, queries, handleMessage };
