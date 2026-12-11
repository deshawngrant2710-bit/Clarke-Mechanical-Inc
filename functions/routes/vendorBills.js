// Vendor bills / accounts payable — what Clarke owes its vendors. Phase 1 is
// manual + status tracking; Phase 2 adds auto-import from email (status
// 'pending_review' until approved).
const express = require('express');
const { todayNY, isoNY } = require('../lib/dates');
const { v4: uuid } = require('uuid');
const { list, getById, create, update, remove } = require('../lib/db');
const { authMiddleware, requireRole } = require('../middleware/auth');
const { extractInvoice } = require('../lib/invoiceExtract');
const ledger = require('../lib/vendorLedger');
let notify; try { ({ notify } = require('../lib/notify')); } catch { notify = async () => {}; }

const router = express.Router();
router.use(authMiddleware, requireRole('admin', 'office'));

const round2 = (n) => Math.round((Number(n) || 0) * 100) / 100;
const today = () => todayNY();
const OWED = ['open', 'pending_review']; // counts as outstanding
// Estimates (quotes) and statements are NOT money owed — they're separate
// documents, so they never count toward A/P totals or the P&L.
const PAYABLE = (b) => b.type !== 'estimate' && b.type !== 'statement';

function clean(b) {
  return {
    vendor_id: b.vendor_id || null,
    vendor_name: (b.vendor_name || '').trim() || null,
    invoice_number: (b.invoice_number || '').trim() || null,
    amount: round2(b.amount),
    bill_date: b.bill_date || today(),
    due_date: b.due_date || null,
    notes: (b.notes || '').trim() || null,
    line_items: Array.isArray(b.line_items) ? b.line_items : [],
  };
}

// GET /api/vendor-bills?status=  — list (newest first). The heavy PDF base64 is
// stripped here; fetch it via /:id/attachment only when viewing.
router.get('/', async (req, res) => {
  let items = await list('vendor_bills');
  if (req.query.status) items = items.filter(b => b.status === req.query.status);
  items.sort((a, b) => (b.created_at || '').localeCompare(a.created_at || ''));
  res.json(items.map(b => ({ ...ledger.withBalance(b), attachment: b.attachment ? { filename: b.attachment.filename, has_data: !!b.attachment.data } : null })));
});

// GET /api/vendor-bills/summary — totals for dashboard + reports. "Outstanding" is
// what is still owed on approved bills (after part-payments); bills waiting for
// review are counted separately until someone approves them.
router.get('/summary', async (req, res) => {
  res.json(ledger.totals(await list('vendor_bills'), today()));
});

// ---- payments ------------------------------------------------------------------
const money = (n) => `$${round2(n).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
const billLabel = (b) => (b.invoice_number ? `#${b.invoice_number}` : 'a bill');

// POST /api/vendor-bills/pay-vendor — record money paid to ONE vendor and spread it
// over that vendor's approved bills, oldest first.
//   { bill_ids, mode: 'full' | 'amount' | 'owe', amount, date, method, note, vendor_id, vendor_name }
//   full    pay off everything owed on those bills
//   amount  "I paid them this much"
//   owe     "I now owe them this much" — the difference is recorded as paid; if the
//           figure is HIGHER than the bills on file, a "Previous balance" bill is added.
router.post('/pay-vendor', async (req, res) => {
  const body = req.body || {};
  const ids = Array.isArray(body.bill_ids) ? [...new Set(body.bill_ids.map(String))].slice(0, 500) : [];
  const mode = ['full', 'amount', 'owe'].includes(body.mode) ? body.mode : 'amount';
  const bills = (await Promise.all(ids.map(id => getById('vendor_bills', id)))).filter(b => b && ledger.balanceOf(b) > 0);
  const total = round2(bills.reduce((s, b) => s + ledger.balanceOf(b), 0));
  const typed = round2(body.amount);
  if (mode !== 'full' && !(Number.isFinite(Number(body.amount)) && typed >= 0)) return res.status(400).json({ error: 'Enter an amount' });

  let pay = 0, added = null;
  if (mode === 'full') pay = total;
  else if (mode === 'amount') {
    if (!(typed > 0)) return res.status(400).json({ error: 'Enter an amount greater than zero' });
    if (typed > total + 0.004) return res.status(400).json({ error: total > 0 ? `That is more than you owe this vendor (${money(total)}). To pay it all, choose Paid in full.` : 'Nothing is owed to this vendor right now.' });
    pay = typed;
  } else if (typed < total - 0.004) pay = round2(total - typed);
  else if (typed > total + 0.004) {
    const vendorName = String(body.vendor_name || '').trim() || bills[0]?.vendor_name || null;
    if (!body.vendor_id && !vendorName) return res.status(400).json({ error: 'Choose a vendor' });
    added = await create('vendor_bills', uuid(), {
      vendor_id: body.vendor_id || bills[0]?.vendor_id || null, vendor_name: vendorName,
      invoice_number: null, amount: round2(typed - total), bill_date: today(), due_date: null, line_items: [],
      notes: `Previous balance — added when the amount owed was set to ${money(typed)}${String(body.note || '').trim() ? ` · ${String(body.note).trim().slice(0, 200)}` : ''}`,
      type: 'bill', status: 'open', source: 'balance',
      approved_at: new Date().toISOString(), approved_by: req.user.name,
      created_by: req.user.name, created_at: new Date().toISOString(),
    });
  }
  if (mode === 'full' && !(pay > 0)) return res.status(400).json({ error: 'Nothing is owed to this vendor right now.' });

  const applied = [];
  if (pay > 0) {
    const batch = uuid();
    const note = mode === 'owe' ? [`Balance set to ${money(typed)}`, String(body.note || '').trim()].filter(Boolean).join(' · ') : body.note;
    for (const part of ledger.allocate(bills, pay)) {
      const p = ledger.newPayment({ amount: part.apply, date: body.date, method: body.method, note, by: req.user.name, batch_id: batch }, today());
      await update('vendor_bills', part.bill.id, ledger.patchWithPayment(part.bill, p));
      applied.push({ id: part.bill.id, invoice_number: part.bill.invoice_number || null, amount: part.apply, paid_off: part.paid_off });
    }
  }
  res.json({ ok: true, paid: round2(applied.reduce((s, a) => s + a.amount, 0)), owed_before: total, owed_after: mode === 'owe' ? typed : round2(total - pay), applied, added: added ? { id: added.id, amount: added.amount } : null });
});

// POST /api/vendor-bills/undo-payment { bill_id, payment_id } or { batch_id } — take a
// recorded payment back off (the bills it paid go back to owed).
router.post('/undo-payment', async (req, res) => {
  const { bill_id, payment_id, batch_id } = req.body || {};
  if (!batch_id && !(bill_id && payment_id)) return res.status(400).json({ error: 'Which payment?' });
  const bills = batch_id
    ? (await list('vendor_bills')).filter(b => ledger.paymentsOf(b).some(p => p.batch_id === batch_id))
    : [await getById('vendor_bills', bill_id)].filter(Boolean);
  let removed = 0;
  for (const b of bills) {
    const keep = ledger.paymentsOf(b).filter(p => (batch_id ? p.batch_id !== batch_id : p.id !== payment_id));
    if (keep.length === ledger.paymentsOf(b).length) continue;
    removed += ledger.paymentsOf(b).length - keep.length;
    await update('vendor_bills', b.id, ledger.patchAfterChange(b, keep));
  }
  if (!removed) return res.status(404).json({ error: 'That payment was not found' });
  res.json({ ok: true, removed });
});

// ---- supplier email import -----------------------------------------------------
// GET /api/vendor-bills/email-status — is the inbox connected, when was it last
// checked, and did the last check work? (Office can see this; only admins connect.)
router.get('/email-status', async (req, res) => {
  try { res.json(await require('../lib/vendorEmail').status()); } catch (e) { res.status(500).json({ error: e.message }); }
});

// POST /api/vendor-bills/scan-email { auto?: true } — check the inbox now. With
// auto:true (sent when the page opens) it only runs if the last check is 20+ min old.
router.post('/scan-email', async (req, res) => {
  try {
    const r = await require('../lib/vendorEmail').scan({ max: 8, minGapMs: req.body?.auto ? 20 * 60 * 1000 : 0, trigger: req.body?.auto ? 'page' : 'button' });
    res.json(r);
  } catch (e) { console.error('[vendor-bills] scan-email:', e.message); res.status(500).json({ ok: false, error: 'The inbox check could not finish' }); }
});

// GET /api/vendor-bills/email-log — the emails the import has handled and what it did
// with each (filed / skipped and why), newest first.
router.get('/email-log', async (req, res) => {
  try {
    const rows = (await list('vendor_email_seen')).sort((a, b) => (b.at || '').localeCompare(a.at || '')).slice(0, 80);
    res.json(rows.map(r => ({ id: r.id, from: r.from_name || r.from, from_email: r.from, subject: r.subject, email_date: r.email_date, result: r.result, reason: r.reason, at: r.at, filed: (r.bill_ids || []).length })));
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// POST /api/vendor-bills/email-log/:id/import — "this one IS a bill": file a skipped email anyway.
router.post('/email-log/:id/import', async (req, res) => {
  try {
    const r = await require('../lib/vendorEmail').importAnyway(req.params.id);
    if (!r.bills.length) return res.status(422).json({ error: `Nothing could be filed from that email (${r.reason || 'no PDF or amount found'})` });
    res.json({ ok: true, ...r });
  } catch (e) { res.status(500).json({ error: /not connected|invalid_grant|expired/i.test(e.message) ? 'The inbox needs to be reconnected first' : 'Could not file that email' }); }
});

// POST /api/vendor-bills/upload — upload an invoice PDF; AI extracts the details
// and files it as a pending-review bill with the PDF attached.
router.post('/upload', async (req, res) => {
  const { filename, data, vendor_id } = req.body || {};
  if (!data) return res.status(400).json({ error: 'No PDF provided' });
  const b64 = String(data).replace(/^data:[^,]*,/, ''); // strip any data: URL prefix
  let ex = {};
  try { ex = await extractInvoice(b64); } catch (e) { console.error('[vendor-bills] extract:', e.message); }

  let vendor = null;
  const vendors = await list('vendors');
  if (vendor_id) vendor = vendors.find(v => v.id === vendor_id);
  if (!vendor && ex.vendor_name) {
    const n = ex.vendor_name.toLowerCase();
    vendor = vendors.find(v => v.name && (v.name.toLowerCase() === n || v.name.toLowerCase().includes(n) || n.includes(v.name.toLowerCase())));
  }

  const saved = await create('vendor_bills', uuid(), {
    vendor_id: vendor?.id || null, vendor_name: vendor?.name || ex.vendor_name || null,
    invoice_number: ex.invoice_number || null, amount: round2(ex.amount),
    bill_date: ex.bill_date || today(), due_date: ex.due_date || null,
    line_items: ex.line_items || [], notes: 'Uploaded invoice',
    status: 'pending_review', source: 'upload',
    attachment: { filename: filename || 'invoice.pdf', mimeType: 'application/pdf', data: b64 },
    created_by: req.user.name, created_at: new Date().toISOString(),
  });
  res.status(201).json(saved);
});

router.post('/', async (req, res) => {
  const data = clean(req.body);
  const isRefund = req.body.type === 'refund';
  if (!(Math.abs(data.amount) > 0)) return res.status(400).json({ error: 'Enter an amount greater than zero' });
  if (!data.vendor_name && !data.vendor_id) return res.status(400).json({ error: 'Choose or name a vendor' });
  // A refund/credit from a vendor is stored as a negative, already-settled bill so
  // it nets against expenses and isn't shown as money we owe.
  if (isRefund) { data.amount = -Math.abs(data.amount); }
  const saved = await create('vendor_bills', uuid(), {
    ...data, type: isRefund ? 'refund' : 'bill',
    status: isRefund ? 'paid' : 'open', source: 'manual',
    paid_at: isRefund ? new Date().toISOString() : undefined,
    created_by: req.user.name, created_at: new Date().toISOString(),
  });
  res.status(201).json(saved);
});

router.put('/:id', async (req, res) => {
  const existing = await getById('vendor_bills', req.params.id);
  if (!existing) return res.status(404).json({ error: 'Bill not found' });
  const data = clean(req.body);
  // A refund / credit is stored as a negative amount — keep it that way when edited.
  if (existing.type === 'refund' || (Number(existing.amount) || 0) < 0) data.amount = -Math.abs(data.amount);
  // If payments were recorded on it, a changed amount can change whether it's paid off.
  const pays = ledger.paymentsOf(existing);
  const extra = pays.length && ledger.isPayable(existing) && ['open', 'paid'].includes(existing.status) ? ledger.patchAfterChange(existing, pays, data.amount) : {};
  res.json(ledger.withBalance(await update('vendor_bills', req.params.id, { ...data, ...extra })));
});

// Approve an imported (pending_review) bill → it now counts as owed.
router.post('/:id/approve', async (req, res) => {
  const b = await getById('vendor_bills', req.params.id);
  if (!b) return res.status(404).json({ error: 'Bill not found' });
  const patch = {
    status: 'open', approved_at: new Date().toISOString(),
    approved_by: (req.body?.signer || '').trim() || req.user.name,
    approval_signature: req.body?.signature || null,
  };
  if (req.body?.amount != null) patch.amount = round2(req.body.amount); // let them fix the amount on approve
  res.json(await update('vendor_bills', req.params.id, patch));
});

// POST /api/vendor-bills/:id/pay { full?: true, amount, date, method, note } — record a
// payment toward ONE bill. Part-payments leave the rest owed.
router.post('/:id/pay', async (req, res) => {
  const b = await getById('vendor_bills', req.params.id);
  if (!b) return res.status(404).json({ error: 'Bill not found' });
  if (!ledger.isPayable(b) || !['open', 'pending_review'].includes(b.status)) return res.status(400).json({ error: 'This one is not waiting to be paid' });
  const owed = b.status === 'open' ? ledger.balanceOf(b) : ledger.reviewAmountOf(b);
  if (!(owed > 0)) return res.status(400).json({ error: 'Nothing is owed on this bill' });
  const amount = req.body?.full ? owed : round2(req.body?.amount);
  if (!(amount > 0)) return res.status(400).json({ error: 'Enter an amount greater than zero' });
  if (amount > owed + 0.004) return res.status(400).json({ error: `That is more than what is owed on ${billLabel(b)} (${money(owed)})` });
  const p = ledger.newPayment({ amount, date: req.body?.date, method: req.body?.method, note: req.body?.note, by: req.user.name }, today());
  res.json(ledger.withBalance(await update('vendor_bills', b.id, ledger.patchWithPayment(b, p))));
});

// POST /api/vendor-bills/:id/unpay — "this was not actually paid": removes every
// payment recorded on the bill and puts it back to owed.
router.post('/:id/unpay', async (req, res) => {
  const b = await getById('vendor_bills', req.params.id);
  if (!b) return res.status(404).json({ error: 'Bill not found' });
  if (!ledger.isPayable(b) || (Number(b.amount) || 0) <= 0 || !['open', 'paid'].includes(b.status)) return res.status(400).json({ error: 'This one cannot be reopened' });
  res.json(ledger.withBalance(await update('vendor_bills', b.id, {
    payments: [], amount_paid: 0, status: 'open', paid_at: null, paid_method: null,
    reopened_by: req.user.name, reopened_at: new Date().toISOString(),
  })));
});

// Mark a bill paid in full (kept for older app versions; records the rest as one payment).
router.post('/:id/mark-paid', async (req, res) => {
  const b = await getById('vendor_bills', req.params.id);
  if (!b) return res.status(404).json({ error: 'Bill not found' });
  const sign = req.body?.signature ? { approval_signature: req.body.signature, approved_by: (req.body?.signer || '').trim() || req.user.name, approved_at: new Date().toISOString() } : {};
  const isRefund = (Number(b.amount) || 0) < 0 || req.body?.method === 'refund';
  const owed = b.status === 'open' ? ledger.balanceOf(b) : ledger.reviewAmountOf(b);
  if (!isRefund && owed > 0) {
    const p = ledger.newPayment({ amount: owed, date: String(req.body?.paid_at || '').slice(0, 10), method: req.body?.method, by: req.user.name }, today());
    return res.json(await update('vendor_bills', b.id, { ...ledger.patchWithPayment(b, p), ...sign }));
  }
  res.json(await update('vendor_bills', req.params.id, {
    status: 'paid', paid_at: req.body?.paid_at || new Date().toISOString(),
    paid_method: (req.body?.method || '').trim() || null, paid_by: req.user.name,
    ...(isRefund ? { type: 'refund' } : {}),
    ...sign,
  }));
});

router.post('/:id/void', async (req, res) => {
  const b = await getById('vendor_bills', req.params.id);
  if (!b) return res.status(404).json({ error: 'Bill not found' });
  res.json(await update('vendor_bills', req.params.id, {
    status: 'void', prev_status: b.status !== 'void' ? b.status : (b.prev_status || 'open'),
    voided_by: req.user.name, voided_at: new Date().toISOString(),
  }));
});

// Un-void — bring a voided record back so it can be reviewed again. Restores the
// status it had before it was voided (falls back to open / to-review).
router.post('/:id/unvoid', async (req, res) => {
  const b = await getById('vendor_bills', req.params.id);
  if (!b) return res.status(404).json({ error: 'Bill not found' });
  const restored = b.prev_status || (b.source && b.source !== 'manual' && !b.approved_at ? 'pending_review' : 'open');
  res.json(await update('vendor_bills', req.params.id, {
    status: restored, prev_status: null, unvoided_by: req.user.name, unvoided_at: new Date().toISOString(),
  }));
});

// Reclassify a record as a bill, estimate (quote) or statement. Used from the
// review screen when an imported PDF turns out to be a quote or a statement
// rather than an invoice we owe.
router.post('/:id/reclassify', async (req, res) => {
  const b = await getById('vendor_bills', req.params.id);
  if (!b) return res.status(404).json({ error: 'Bill not found' });
  const type = ['bill', 'estimate', 'statement', 'refund'].includes(req.body?.type) ? req.body.type : 'bill';
  // Estimates await an approve/decline; statements await reconciliation; a plain
  // bill goes back to open (or stays to-review if it was imported & unapproved).
  let status = b.status;
  if (type === 'estimate') status = 'pending_review';
  else if (type === 'statement') status = 'pending_review';
  else if (type === 'bill') status = b.approved_at ? 'open' : (b.source && b.source !== 'manual' ? 'pending_review' : 'open');
  const patch = { type, status };
  if (type === 'refund') { patch.amount = -Math.abs(Number(b.amount) || 0); patch.status = 'paid'; patch.paid_at = b.paid_at || new Date().toISOString(); }
  res.json(await update('vendor_bills', req.params.id, patch));
});

// Approve or decline a vendor estimate (quote). Stores who decided + signature.
router.post('/:id/estimate-decision', async (req, res) => {
  const b = await getById('vendor_bills', req.params.id);
  if (!b) return res.status(404).json({ error: 'Bill not found' });
  const decision = req.body?.decision === 'declined' ? 'declined' : 'approved';
  res.json(await update('vendor_bills', req.params.id, {
    type: 'estimate', status: decision, decided_at: new Date().toISOString(),
    approved_by: (req.body?.signer || '').trim() || req.user.name,
    approval_signature: req.body?.signature || null, approved_at: new Date().toISOString(),
    ...(req.body?.amount != null ? { amount: round2(req.body.amount) } : {}),
  }));
});

// Mark a vendor statement cleared (reconciled) or back to open. Optionally records
// the balance the statement showed + who confirmed it.
router.post('/:id/statement-clear', async (req, res) => {
  const b = await getById('vendor_bills', req.params.id);
  if (!b) return res.status(404).json({ error: 'Bill not found' });
  const cleared = req.body?.cleared !== false;
  res.json(await update('vendor_bills', req.params.id, {
    type: 'statement', status: cleared ? 'cleared' : 'pending_review',
    ...(cleared ? { cleared_at: new Date().toISOString(), cleared_by: (req.body?.signer || '').trim() || req.user.name } : { cleared_at: null }),
    ...(req.body?.statement_balance != null ? { statement_balance: round2(req.body.statement_balance) } : {}),
    ...(req.body?.signature ? { approval_signature: req.body.signature, approved_by: (req.body?.signer || '').trim() || req.user.name } : {}),
  }));
});

// GET /api/vendor-bills/:id/attachment — the imported invoice PDF (inline view).
router.get('/:id/attachment', async (req, res) => {
  const b = await getById('vendor_bills', req.params.id);
  if (!b || !b.attachment?.data) return res.status(404).json({ error: 'No attachment' });
  const buf = Buffer.from(b.attachment.data, 'base64');
  res.setHeader('Content-Type', b.attachment.mimeType || 'application/pdf');
  res.setHeader('Content-Disposition', `inline; filename="${(b.attachment.filename || 'invoice.pdf').replace(/"/g, '')}"`);
  res.send(buf);
});

router.delete('/:id', async (req, res) => {
  await remove('vendor_bills', req.params.id);
  res.json({ success: true });
});

module.exports = router;
module.exports.OWED = OWED;
