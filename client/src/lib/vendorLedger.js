// Vendor ledger helpers for the Vendor Bills page: what's paid and owed on each bill,
// and the bills grouped under their vendor. (Mirrors functions/lib/vendorLedger.js.)
export const round2 = (n) => Math.round((Number(n) || 0) * 100) / 100;
export const isEstimate = (b) => b.type === 'estimate';
export const isStatement = (b) => b.type === 'statement';
export const isPayable = (b) => !isEstimate(b) && !isStatement(b);
export const isRefund = (b) => isPayable(b) && (b.type === 'refund' || (Number(b.amount) || 0) < 0);
export const paymentsOf = (b) => (Array.isArray(b.payments) ? b.payments : []);

export function paidOf(b) {
  const amt = Number(b.amount) || 0;
  if (!isPayable(b) || amt <= 0) return 0;
  if (b.status === 'paid') return round2(amt);
  return Math.min(round2(amt), round2(paymentsOf(b).reduce((s, p) => s + (Number(p.amount) || 0), 0)));
}

// Still owed on a bill (approved bills and ones waiting for review; 0 for the rest).
export function balanceOf(b) {
  if (!isPayable(b) || !['open', 'pending_review'].includes(b.status)) return 0;
  const amt = Number(b.amount) || 0;
  return amt <= 0 ? 0 : round2(amt - paidOf(b));
}

const ageKey = (b) => `${String(b.due_date || b.bill_date || b.created_at || '9999').slice(0, 10)}|${b.created_at || ''}`;
export const oldestFirst = (bills) => [...bills].sort((a, b) => ageKey(a).localeCompare(ageKey(b)));

// Spread a payment over bills, oldest first → [{ bill, apply, paid_off, left }].
export function allocate(bills, amount) {
  let left = round2(amount);
  const out = [];
  for (const bill of oldestFirst(bills)) {
    if (left <= 0) break;
    const owed = balanceOf(bill);
    if (owed <= 0) continue;
    const apply = round2(Math.min(owed, left));
    out.push({ bill, apply, paid_off: apply >= owed - 0.004, left: round2(owed - apply) });
    left = round2(left - apply);
  }
  return out;
}

// "H&L Supply", "H & L Supply Co." and "h and l supply, inc" are the same vendor.
export function normName(s) {
  const raw = String(s || '').toLowerCase().replace(/&/g, ' and ').replace(/[^a-z0-9]+/g, ' ').trim();
  const cut = raw.replace(/\b(inc|incorporated|llc|corp|corporation|co|company|ltd|the)\b/g, ' ').replace(/\s+/g, '');
  return cut || raw.replace(/\s+/g, '');
}

// Bills grouped under their vendor. Voided records, estimates and statements are left out.
//   → [{ key, name, vendor_id, open[], review[], paid[], owed, overdue, overdueCount, reviewAmount, paidTotal, payments[] }]
export function groupByVendor(bills, vendors = [], today = '') {
  const byId = new Map(vendors.map(v => [v.id, v]));
  const byNorm = new Map(vendors.filter(v => v.name).map(v => [normName(v.name), v]));
  const groups = new Map();
  for (const b of bills || []) {
    if (!isPayable(b) || b.status === 'void') continue;
    const v = byId.get(b.vendor_id) || byNorm.get(normName(b.vendor_name));
    const key = v ? `v:${v.id}` : `n:${normName(b.vendor_name) || 'unknown'}`;
    let g = groups.get(key);
    if (!g) { g = { key, name: v?.name || (b.vendor_name || '').trim() || 'Unknown vendor', vendor_id: v?.id || null, open: [], review: [], paid: [], owed: 0, overdue: 0, overdueCount: 0, reviewAmount: 0, paidTotal: 0, payments: [] }; groups.set(key, g); }
    if (b.status === 'pending_review') { g.review.push(b); g.reviewAmount += balanceOf(b); }
    else if (b.status === 'open' && balanceOf(b) > 0) {
      g.open.push(b); g.owed += balanceOf(b);
      if (b.due_date && String(b.due_date).slice(0, 10) < today) { g.overdue += balanceOf(b); g.overdueCount += 1; }
    } else g.paid.push(b);
    if (!isRefund(b)) g.paidTotal += paidOf(b);
    // Payments recorded on this bill, gathered per payment (one payment can cover several bills).
    for (const p of paymentsOf(b)) {
      const pk = p.batch_id || p.id;
      let row = g.payments.find(x => x.key === pk);
      if (!row) { row = { key: pk, batch_id: p.batch_id || null, bill_id: b.id, payment_id: p.id, date: p.date, method: p.method, note: p.note, by: p.by, at: p.at, amount: 0, bills: [] }; g.payments.push(row); }
      row.amount = round2(row.amount + (Number(p.amount) || 0));
      row.bills.push(b.invoice_number ? `#${b.invoice_number}` : 'bill');
    }
  }
  const list = [...groups.values()];
  for (const g of list) {
    g.owed = round2(g.owed); g.overdue = round2(g.overdue); g.reviewAmount = round2(g.reviewAmount); g.paidTotal = round2(g.paidTotal);
    g.open = oldestFirst(g.open);
    g.review.sort((a, b) => (b.created_at || '').localeCompare(a.created_at || ''));
    g.paid.sort((a, b) => String(b.paid_at || b.bill_date || '').localeCompare(String(a.paid_at || a.bill_date || '')));
    g.payments.sort((a, b) => `${b.date || ''}|${b.at || ''}`.localeCompare(`${a.date || ''}|${a.at || ''}`));
  }
  return list;
}

export function sortGroups(groups, by = 'name') {
  const byName = (a, b) => a.name.localeCompare(b.name, 'en', { sensitivity: 'base', numeric: true });
  return [...groups].sort(by === 'owed' ? (a, b) => (b.owed - a.owed) || (b.reviewAmount - a.reviewAmount) || byName(a, b) : byName);
}

const usd = (v) => `$${Number(v || 0).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;

// The sums behind the payment screen. `total` is what is owed now; `mode` is
//   full    "I paid in full"
//   amount  "I paid this much"            → the rest stays owed
//   owe     "I now owe this much"         → the difference is recorded as paid (or, when
//                                            it is MORE than the bills on file, added on)
// → { has, typed, pay, extra, after, problem, nothing, ready }
export function payMath({ total, mode, amount, single = false }) {
  total = round2(total);
  const has = amount !== '' && amount != null && Number.isFinite(Number(amount)) && Number(amount) >= 0;
  const typed = has ? round2(amount) : 0;
  const pay = mode === 'full' ? total : !has ? 0 : mode === 'amount' ? typed : Math.max(0, round2(total - typed));
  const extra = mode === 'owe' && has && typed > total ? round2(typed - total) : 0;
  const after = mode === 'full' ? 0 : !has ? total : mode === 'amount' ? round2(total - typed) : typed;
  let problem = '';
  if (mode === 'amount' && has && typed > total) problem = total > 0 ? `That is more than you owe (${usd(total)}). To pay it all, choose “I paid in full”.` : 'Nothing is owed right now.';
  else if (mode === 'amount' && has && typed === 0) problem = 'Enter how much you paid.';
  else if (mode === 'owe' && extra > 0 && single) problem = `That is more than this bill (${usd(total)}). To raise a bill, edit its amount.`;
  const nothing = mode === 'owe' && has && typed === total;
  const ready = !problem && !nothing && (mode === 'full' ? total > 0 : has);
  return { has, typed, pay: problem ? 0 : pay, extra: problem ? 0 : extra, after: problem ? total : after, problem, nothing, ready };
}
