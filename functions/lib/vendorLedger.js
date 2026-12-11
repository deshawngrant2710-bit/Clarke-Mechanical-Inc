// Vendor ledger — how much of each vendor bill has been paid and what is still owed.
//
// A bill keeps a list of payments: { id, amount, date, method, note, by, at, batch_id }.
//   paidOf(bill)     money already paid toward it
//   balanceOf(bill)  what is still owed on it (0 for estimates, statements, voided,
//                    refunds, and bills still waiting for review)
// Bills marked paid before payments were tracked have no payment list; they count as
// paid in full.
const { v4: uuid } = require('uuid');

const round2 = (n) => Math.round((Number(n) || 0) * 100) / 100;
const isPayable = (b) => b.type !== 'estimate' && b.type !== 'statement';
const paymentsOf = (b) => (Array.isArray(b.payments) ? b.payments : []);

function paidOf(b) {
  const amt = Number(b.amount) || 0;
  if (!isPayable(b) || amt <= 0) return 0;
  if (b.status === 'paid') return round2(amt);
  return Math.min(round2(amt), round2(paymentsOf(b).reduce((s, p) => s + (Number(p.amount) || 0), 0)));
}

// Still owed on an approved bill.
function balanceOf(b) {
  if (!isPayable(b) || b.status !== 'open') return 0;
  const amt = Number(b.amount) || 0;
  return amt <= 0 ? 0 : round2(amt - paidOf(b));
}

// What a bill waiting for review would add once approved.
function reviewAmountOf(b) {
  if (!isPayable(b) || b.status !== 'pending_review') return 0;
  const amt = Number(b.amount) || 0;
  return amt <= 0 ? 0 : round2(amt - paidOf(b));
}

const ageKey = (b) => `${String(b.due_date || b.bill_date || b.created_at || '9999').slice(0, 10)}|${b.created_at || ''}`;

// Spread a payment over bills, oldest first. Returns [{ bill, apply, paid_off }].
function allocate(bills, amount) {
  let left = round2(amount);
  const out = [];
  for (const bill of [...bills].sort((a, b) => ageKey(a).localeCompare(ageKey(b)))) {
    if (left <= 0) break;
    const owed = bill.status === 'pending_review' ? reviewAmountOf(bill) : balanceOf(bill);
    if (owed <= 0) continue;
    const apply = Math.min(owed, left);
    out.push({ bill, apply: round2(apply), paid_off: apply >= owed - 0.004 });
    left = round2(left - apply);
  }
  return out;
}

const cleanDate = (d) => (/^\d{4}-\d{2}-\d{2}$/.test(String(d || '')) ? String(d) : null);

function newPayment({ amount, date, method, note, by, batch_id }, today) {
  return {
    id: uuid(), amount: round2(amount), date: cleanDate(date) || today,
    method: String(method || '').trim().slice(0, 40) || null,
    note: String(note || '').trim().slice(0, 300) || null,
    by: by || null, at: new Date().toISOString(), batch_id: batch_id || null,
  };
}

// The fields to save on a bill after adding a payment to it.
function patchWithPayment(bill, pay) {
  const payments = [...paymentsOf(bill), pay];
  const paid = round2(payments.reduce((s, p) => s + (Number(p.amount) || 0), 0));
  const full = paid >= round2(bill.amount) - 0.004;
  const patch = { payments, amount_paid: Math.min(paid, round2(bill.amount)), status: full ? 'paid' : 'open' };
  if (full) { patch.paid_at = `${pay.date}T12:00:00.000Z`; patch.paid_method = pay.method; patch.paid_by = pay.by; }
  // Paying toward a bill that was still waiting for review approves it.
  if (bill.status === 'pending_review' && !bill.approved_at) { patch.approved_at = pay.at; patch.approved_by = pay.by; }
  return patch;
}

// The fields to save after payments were removed or the amount was edited.
function patchAfterChange(bill, payments, amount = bill.amount) {
  const paid = round2(payments.reduce((s, p) => s + (Number(p.amount) || 0), 0));
  const amt = round2(amount);
  const full = amt > 0 && paid >= amt - 0.004;
  const patch = { payments, amount_paid: Math.min(paid, Math.max(amt, 0)) };
  if (full) { if (bill.status === 'open') { patch.status = 'paid'; patch.paid_at = bill.paid_at || new Date().toISOString(); } }
  else if (bill.status === 'paid' && amt > 0) { patch.status = 'open'; patch.paid_at = null; patch.paid_method = null; }
  return patch;
}

// Adds amount_paid + balance for the client.
function withBalance(b) {
  return { ...b, amount_paid: paidOf(b), balance: b.status === 'pending_review' ? reviewAmountOf(b) : balanceOf(b) };
}

// Totals used by the Vendor Bills page, the dashboard and the reports.
function totals(bills, today) {
  let outstanding = 0, overdue = 0, toReview = 0, toReviewAmount = 0, openCount = 0;
  for (const b of bills) {
    if (!isPayable(b)) continue;
    if (b.status === 'pending_review') { toReview += 1; toReviewAmount += reviewAmountOf(b); continue; }
    const bal = balanceOf(b);
    if (bal <= 0) continue;
    openCount += 1; outstanding += bal;
    if (b.due_date && String(b.due_date).slice(0, 10) < today) overdue += bal;
  }
  return { outstanding: round2(outstanding), overdue: round2(overdue), to_review: toReview, to_review_amount: round2(toReviewAmount), open_count: openCount };
}

module.exports = { round2, isPayable, paymentsOf, paidOf, balanceOf, reviewAmountOf, allocate, newPayment, patchWithPayment, patchAfterChange, withBalance, totals };
