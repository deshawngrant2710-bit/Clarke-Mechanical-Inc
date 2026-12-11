// Vendor Bills, grouped by vendor: one card per vendor with what you owe them, every
// invoice underneath, and a screen to say "I paid in full / I paid this much / I now
// owe this much" — the system does the subtraction.
import { useMemo, useState } from 'react';
import api from '../api/client';
import { Btn, Modal, Input, Select } from './UI';
import { ChevronDown, ChevronRight, Check, FileText, Pencil, Ban, Trash2, Eye, Plus, RotateCcw, ShieldCheck, Wallet } from 'lucide-react';
import toast from 'react-hot-toast';
import { todayLocal } from '../lib/dates';
import { round2, balanceOf, paidOf, allocate, isRefund, payMath } from '../lib/vendorLedger';

export const money = (v) => `$${Number(v || 0).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
export const fmtDate = (d) => {
  if (!d) return '—';
  const dt = new Date(String(d).length <= 10 ? String(d) + 'T00:00:00' : d);
  return isNaN(dt) ? d : dt.toLocaleDateString('en-US', { month: 'short', day: 'numeric', year: 'numeric' });
};
const billName = (b) => (b.source === 'balance' ? 'Previous balance' : b.invoice_number ? `Invoice #${b.invoice_number}` : 'Bill (no number)');
const METHODS = ['Check', 'Cash', 'Card', 'Bank transfer', 'Zelle', 'Melio', 'Other'];

/* ------------------------------------------------------------------ */
/*  Record a payment — for a whole vendor, or for one bill             */
/* ------------------------------------------------------------------ */
// target: { name, vendor_id, vendor_name, bills: [bills still owed], single?: true, mode?: 'full'|'amount'|'owe' }
export function PayModal({ target, onClose, onSaved }) {
  const bills = target.bills || [];
  const total = useMemo(() => round2(bills.reduce((s, b) => s + balanceOf(b), 0)), [bills]);
  const [mode, setMode] = useState(total > 0 ? (target.mode || 'amount') : 'owe');
  const [amount, setAmount] = useState('');
  const [date, setDate] = useState(todayLocal());
  const [method, setMethod] = useState('');
  const [note, setNote] = useState('');
  const [busy, setBusy] = useState(false);

  const { has, typed, pay, extra, after, problem, nothing, ready } = payMath({ total, mode, amount, single: !!target.single });
  const plan = useMemo(() => allocate(bills, pay), [bills, pay]);

  const save = async () => {
    if (!ready || busy) return;
    setBusy(true);
    try {
      if (target.single) {
        await api.post(`/vendor-bills/${bills[0].id}/pay`, { ...(mode === 'full' ? { full: true } : { amount: pay }), date, method, note });
      } else {
        await api.post('/vendor-bills/pay-vendor', {
          bill_ids: bills.map(b => b.id), mode, amount: mode === 'full' ? undefined : typed,
          date, method, note, vendor_id: target.vendor_id || undefined, vendor_name: target.vendor_name || target.name,
        });
      }
      toast.success(extra > 0 ? `${target.name}: you now owe ${money(after)}.` : after > 0 ? `Recorded ${money(pay)}. You still owe ${target.name} ${money(after)}.` : `Recorded ${money(pay)}. ${target.name} is paid in full.`);
      onSaved();
    } catch (e) { toast.error(e.response?.data?.error || 'Could not save the payment'); } finally { setBusy(false); }
  };

  const choice = (k, title, sub) => (
    <button type="button" key={k} onClick={() => { setMode(k); setAmount(''); }} aria-pressed={mode === k}
      className={`w-full text-left rounded-xl border-2 px-4 py-3 transition-colors ${mode === k ? 'border-blue-600 bg-blue-50' : 'border-slate-200 bg-white hover:border-slate-300'}`}>
      <span className="flex items-center gap-2 font-semibold text-slate-800">
        <span className={`w-5 h-5 rounded-full border-2 flex items-center justify-center shrink-0 ${mode === k ? 'border-blue-600 bg-blue-600 text-white' : 'border-slate-300'}`}>{mode === k && <Check size={12} strokeWidth={3} />}</span>
        {title}
      </span>
      <span className="block text-xs text-slate-500 mt-0.5 pl-7">{sub}</span>
    </button>
  );

  return (
    <Modal open onClose={onClose} size="md"
      title={target.single ? `${target.name} — ${billName(bills[0])}` : target.name}
      subtitle={total > 0 ? `You owe ${money(total)}${target.single ? ' on this bill' : bills.length > 1 ? ` across ${bills.length} invoices` : ''}` : 'Nothing owed right now'}
      footer={<div className="flex justify-end gap-2"><Btn variant="outline" onClick={onClose}>Cancel</Btn><Btn onClick={save} loading={busy} disabled={!ready}><Check size={15} /> Save</Btn></div>}>
      <div className="space-y-4">
        <div className="space-y-2">
          {total > 0 && choice('full', 'I paid in full', `Records ${money(total)} as paid. Nothing left owing.`)}
          {total > 0 && choice('amount', 'I paid part of it', 'Type what you paid. The rest stays owed.')}
          {choice('owe', 'Set what I owe now', total > 0 ? 'Type what you still owe. The system works out the rest.' : 'Type what you owe this vendor.')}
        </div>

        {mode !== 'full' && (
          <Input label={mode === 'amount' ? 'How much did you pay?' : 'How much do you owe now?'} type="number" step="0.01" min="0" inputMode="decimal" autoFocus
            value={amount} onChange={e => setAmount(e.target.value)} placeholder="0.00" error={problem || undefined} />
        )}

        {/* The subtraction, shown before saving */}
        {(mode === 'full' || (has && !problem)) && (
          <div className="rounded-xl bg-slate-50 border border-slate-200 px-4 py-3 text-sm space-y-1">
            <div className="flex justify-between"><span className="text-slate-500">You owe now</span><span className="text-slate-700">{money(total)}</span></div>
            {pay > 0 && <div className="flex justify-between"><span className="text-slate-500">Paid</span><span className="text-emerald-700">− {money(pay)}</span></div>}
            {extra > 0 && <div className="flex justify-between"><span className="text-slate-500">Previous balance added</span><span className="text-orange-700">+ {money(extra)}</span></div>}
            <div className="flex justify-between border-t border-slate-200 pt-1.5 mt-1.5 font-bold"><span className="text-slate-800">You will owe</span><span className={after > 0 ? 'text-orange-600' : 'text-emerald-600'}>{money(after)}{after <= 0 ? ' ✓' : ''}</span></div>
            {nothing && <p className="text-xs text-slate-500 pt-1">That is what you already owe — nothing to change.</p>}
            {extra > 0 && <p className="text-xs text-slate-500 pt-1">That is {money(extra)} more than the bills on file, so a “Previous balance” line of {money(extra)} will be added for {target.name}.</p>}
          </div>
        )}

        {!target.single && plan.length > 0 && (
          <div>
            <p className="text-xs font-semibold uppercase tracking-wide text-slate-400 mb-1">Goes to the oldest invoices first</p>
            <ul className="text-sm divide-y divide-slate-100 rounded-lg border border-slate-200">
              {plan.map(p => (
                <li key={p.bill.id} className="flex items-center justify-between gap-3 px-3 py-2">
                  <span className="min-w-0 text-slate-700 break-words">{billName(p.bill)}</span>
                  <span className="shrink-0 text-right whitespace-nowrap">
                    <span className="font-semibold text-slate-800">{money(p.apply)}</span>
                    <span className={`ml-2 text-xs ${p.paid_off ? 'text-emerald-600' : 'text-orange-600'}`}>{p.paid_off ? 'paid off' : `${money(p.left)} left`}</span>
                  </span>
                </li>
              ))}
            </ul>
          </div>
        )}

        {pay > 0 && (
          <div className="grid grid-cols-2 gap-3">
            <Input label="Date paid" type="date" value={date} onChange={e => setDate(e.target.value)} />
            <Select label="How" value={method} onChange={e => setMethod(e.target.value)}>
              <option value="">Not sure</option>
              {METHODS.map(m => <option key={m} value={m}>{m}</option>)}
            </Select>
            <Input className="col-span-2" label="Check # or note (optional)" value={note} onChange={e => setNote(e.target.value)} placeholder="e.g. Check 1042" />
          </div>
        )}
      </div>
    </Modal>
  );
}

/* ------------------------------------------------------------------ */
/*  One vendor                                                         */
/* ------------------------------------------------------------------ */
const IconBtn = ({ title, onClick, children, tone = 'hover:text-blue-600' }) => (
  <button type="button" title={title} aria-label={title} onClick={onClick}
    className={`w-9 h-9 inline-flex items-center justify-center rounded-lg text-slate-400 hover:bg-slate-100 ${tone}`}>{children}</button>
);

function BillRow({ b, today, a }) {
  const owed = balanceOf(b), paid = paidOf(b), amt = Number(b.amount) || 0;
  const review = b.status === 'pending_review';
  const refund = isRefund(b);
  const overdue = owed > 0 && !review && b.due_date && String(b.due_date).slice(0, 10) < today;
  const part = owed > 0 && paid > 0;
  return (
    <div className="px-4 py-3 flex flex-wrap items-center gap-x-3 gap-y-2">
      <div className="min-w-0 flex-1 basis-44">
        <p className="font-medium text-slate-800 break-words">{billName(b)}</p>
        <p className="text-xs text-slate-500">
          {fmtDate(b.bill_date)}
          {b.due_date && owed > 0 && <span className={overdue ? 'text-red-600 font-semibold' : ''}> · Due {fmtDate(b.due_date)}{overdue ? ' — overdue' : ''}</span>}
          {b.status === 'paid' && !refund && b.paid_at && <span> · Paid {fmtDate(b.paid_at)}{b.paid_method ? ` (${b.paid_method})` : ''}</span>}
        </p>
        {part && <p className="text-xs text-emerald-700 mt-0.5">Paid {money(paid)} of {money(amt)}</p>}
        {(review || refund || b.doc_kind === 'receipt' || b.doc_kind === 'credit' || b.unknown_sender) && (
          <div className="flex flex-wrap gap-1 mt-1">
            {review && <span className="text-[10px] font-semibold px-1.5 py-0.5 rounded bg-amber-100 text-amber-700">To review — not counted yet</span>}
            {refund && <span className="text-[10px] font-semibold px-1.5 py-0.5 rounded bg-violet-100 text-violet-700">Refund / credit</span>}
            {b.doc_kind === 'receipt' && <span className="text-[10px] font-semibold px-1.5 py-0.5 rounded bg-teal-100 text-teal-700">Payment receipt</span>}
            {b.doc_kind === 'credit' && !refund && <span className="text-[10px] font-semibold px-1.5 py-0.5 rounded bg-violet-100 text-violet-700">Credit</span>}
            {b.unknown_sender && <span className="text-[10px] font-semibold px-1.5 py-0.5 rounded bg-amber-100 text-amber-700">New sender</span>}
          </div>
        )}
        {b.approved_by && b.approval_signature && (
          <button type="button" onClick={() => a.onSig(b)} className="text-[11px] text-emerald-600 hover:text-emerald-700 inline-flex items-center gap-1 mt-1"><ShieldCheck size={11} /> Signed off by {b.approved_by} · view</button>
        )}
      </div>
      <div className="text-right shrink-0">
        <p className={`font-bold whitespace-nowrap ${review ? 'text-slate-500' : owed > 0 ? 'text-slate-900' : refund ? 'text-violet-700' : 'text-emerald-700'}`}>{money(owed > 0 ? owed : amt)}</p>
        <p className="text-[11px] text-slate-400">{review ? 'to review' : owed > 0 ? (part ? 'still owed' : 'owed') : refund ? 'refunded' : 'paid'}</p>
      </div>
      <div className="flex items-center gap-0.5 shrink-0 ml-auto">
        {review && <Btn size="sm" onClick={() => a.onReview(b)}><Eye size={14} /> Review</Btn>}
        {!review && owed > 0 && <Btn size="sm" variant="outline" onClick={() => a.onPayBill(b)}>Record payment</Btn>}
        {b.status === 'paid' && !refund && <IconBtn title="Not paid after all — put it back to owed" tone="hover:text-amber-600" onClick={() => a.onUnpay(b)}><RotateCcw size={16} /></IconBtn>}
        {b.attachment?.has_data && !review && <IconBtn title="View PDF" onClick={() => a.onPdf(b.id)}><FileText size={16} /></IconBtn>}
        <IconBtn title="Edit" onClick={() => a.onEdit(b)}><Pencil size={16} /></IconBtn>
        <IconBtn title="Void" tone="hover:text-amber-600" onClick={() => a.onVoid(b)}><Ban size={16} /></IconBtn>
        <IconBtn title="Delete" tone="hover:text-red-600" onClick={() => a.onDelete(b)}><Trash2 size={16} /></IconBtn>
      </div>
    </div>
  );
}

// g: a group from groupByVendor(). a: the actions (onPayVendor, onPayBill, onReview, onEdit, …).
export function VendorCard({ g, open, onToggle, today, a }) {
  const [showPaid, setShowPaid] = useState(false);
  const [showPays, setShowPays] = useState(false);
  const bits = [];
  if (g.open.length) bits.push(`${g.open.length} unpaid invoice${g.open.length === 1 ? '' : 's'}`);
  if (g.overdueCount) bits.push(`${g.overdueCount} overdue`);
  if (g.review.length) bits.push(`${g.review.length} to review`);
  if (!g.open.length && !g.review.length) bits.push(`${g.paid.length} paid`);
  return (
    <section className="bg-white rounded-2xl border border-slate-200 shadow-sm overflow-hidden" data-vendor={g.name}>
      <div className="px-4 py-3.5 flex flex-wrap items-center gap-x-4 gap-y-3">
        <button type="button" onClick={onToggle} aria-expanded={open} className="min-w-0 flex-1 basis-48 flex items-start gap-2 text-left">
          <span className="mt-1 text-slate-400 shrink-0">{open ? <ChevronDown size={18} /> : <ChevronRight size={18} />}</span>
          <span className="min-w-0">
            <span className="block text-base font-bold text-slate-900 break-words">{g.name}</span>
            <span className="block text-xs text-slate-500">{bits.join(' · ')}{g.overdueCount ? <span className="text-red-600 font-semibold"> ({money(g.overdue)})</span> : null}</span>
          </span>
        </button>
        <div className="text-right shrink-0">
          <p className="text-[11px] uppercase tracking-wide text-slate-400 font-semibold">{g.owed > 0 ? 'You owe' : 'Balance'}</p>
          <p className={`text-xl font-extrabold whitespace-nowrap ${g.owed > 0 ? 'text-orange-600' : 'text-emerald-600'}`}>{g.owed > 0 ? money(g.owed) : 'Paid up ✓'}</p>
          {g.reviewAmount > 0 && <p className="text-[11px] text-amber-700">+ {money(g.reviewAmount)} to review</p>}
        </div>
        <div className="flex flex-wrap gap-2 basis-full sm:basis-auto sm:ml-auto">
          {g.owed > 0 && <Btn size="sm" onClick={() => a.onPayVendor(g, 'amount')}><Wallet size={14} /> Record payment</Btn>}
          {g.owed > 0 && <Btn size="sm" variant="outline" onClick={() => a.onPayVendor(g, 'full')}><Check size={14} /> Paid in full</Btn>}
          {g.owed <= 0 && <Btn size="sm" variant="outline" onClick={() => a.onPayVendor(g, 'owe')}>Set what I owe</Btn>}
        </div>
      </div>

      {open && (
        <div className="border-t border-slate-100">
          {g.open.length > 0 && <div className="divide-y divide-slate-100">{g.open.map(b => <BillRow key={b.id} b={b} today={today} a={a} />)}</div>}
          {g.review.length > 0 && (
            <div className="border-t border-slate-100 bg-amber-50/40">
              <p className="px-4 pt-2.5 text-[11px] font-semibold uppercase tracking-wide text-amber-700">Waiting for your review</p>
              <div className="divide-y divide-amber-100">{g.review.map(b => <BillRow key={b.id} b={b} today={today} a={a} />)}</div>
            </div>
          )}
          {g.open.length === 0 && g.review.length === 0 && <p className="px-4 py-3 text-sm text-slate-500">Nothing owed to {g.name}.</p>}

          <div className="border-t border-slate-100 px-4 py-2 flex flex-wrap items-center gap-x-4 gap-y-1 text-sm">
            <button type="button" onClick={() => a.onAdd(g)} className="py-1.5 inline-flex items-center gap-1 text-blue-600 hover:text-blue-700 font-medium"><Plus size={14} /> Add a bill</button>
            {g.paid.length > 0 && <button type="button" onClick={() => setShowPaid(v => !v)} aria-expanded={showPaid} className="py-1.5 text-slate-600 hover:text-slate-900">{showPaid ? 'Hide' : 'Show'} paid invoices ({g.paid.length})</button>}
            {g.payments.length > 0 && <button type="button" onClick={() => setShowPays(v => !v)} aria-expanded={showPays} className="py-1.5 text-slate-600 hover:text-slate-900">{showPays ? 'Hide' : 'Show'} payments made ({g.payments.length})</button>}
          </div>

          {showPaid && g.paid.length > 0 && <div className="border-t border-slate-100 divide-y divide-slate-100 bg-slate-50/60">{g.paid.map(b => <BillRow key={b.id} b={b} today={today} a={a} />)}</div>}

          {showPays && g.payments.length > 0 && (
            <div className="border-t border-slate-100 bg-slate-50/60">
              <p className="px-4 pt-2.5 text-[11px] font-semibold uppercase tracking-wide text-slate-400">Payments made to {g.name}</p>
              <ul className="divide-y divide-slate-100">
                {g.payments.map(p => (
                  <li key={p.key} className="px-4 py-2.5 flex flex-wrap items-center gap-x-3 gap-y-1 text-sm">
                    <div className="min-w-0 flex-1 basis-44">
                      <p className="text-slate-800"><span className="font-semibold">{money(p.amount)}</span> · {fmtDate(p.date)}{p.method ? ` · ${p.method}` : ''}</p>
                      <p className="text-xs text-slate-500 break-words">Went to {p.bills.join(', ')}{p.note ? ` · ${p.note}` : ''}{p.by ? ` · entered by ${p.by}` : ''}</p>
                    </div>
                    <button type="button" onClick={() => a.onUndo(g, p)} className="shrink-0 py-1.5 px-2 text-xs font-medium text-slate-500 hover:text-red-600 inline-flex items-center gap-1"><RotateCcw size={13} /> Undo</button>
                  </li>
                ))}
              </ul>
            </div>
          )}
        </div>
      )}
    </section>
  );
}
