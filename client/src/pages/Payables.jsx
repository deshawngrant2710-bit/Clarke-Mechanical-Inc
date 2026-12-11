import { useEffect, useMemo, useRef, useState } from 'react';
import api from '../api/client';
import PageHeader from '../components/PageHeader';
import { Card, StatCard, Btn, Spinner, Empty, Modal, Input, Select, Textarea, SearchInput } from '../components/UI';
import SignaturePad from '../components/SignaturePad';
import { VendorCard, PayModal, money, fmtDate } from '../components/VendorLedger';
import { FileStack, Plus, Check, DollarSign, AlertTriangle, Trash2, Pencil, Ban, Clock, Mail, FileText, ShieldCheck, Eye, Loader2, FileCheck2, ClipboardList, RotateCcw, X, Search } from 'lucide-react';
import toast from 'react-hot-toast';
import { todayLocal } from '../lib/dates';
import { isEstimate, isStatement, isPayable, balanceOf, paidOf, groupByVendor, sortGroups, normName, round2 } from '../lib/vendorLedger';

// "Dec 1, 9:14 PM" for a timestamp (or an email's Date header).
const fmtWhen = (v) => { const d = new Date(v); return Number.isNaN(d.getTime()) ? '' : d.toLocaleString('en-US', { month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' }); };
const today = () => todayLocal();
const blank = () => ({ type: 'bill', vendor_id: '', vendor_name: '', invoice_number: '', amount: '', bill_date: today(), due_date: '', notes: '' });

const STATUS = {
  pending_review: { label: 'To review', cls: 'bg-amber-100 text-amber-700' },
  open: { label: 'Owed', cls: 'bg-blue-100 text-blue-700' },
  paid: { label: 'Paid', cls: 'bg-emerald-100 text-emerald-700' },
  void: { label: 'Void', cls: 'bg-slate-100 text-slate-500' },
  approved: { label: 'Approved', cls: 'bg-emerald-100 text-emerald-700' },
  declined: { label: 'Declined', cls: 'bg-rose-100 text-rose-700' },
  cleared: { label: 'Cleared', cls: 'bg-emerald-100 text-emerald-700' },
};
const Seg = ({ value, onChange, options }) => (
  <div className="inline-flex rounded-lg border border-slate-200 bg-white p-0.5">
    {options.map(([k, lbl]) => (
      <button key={k} type="button" onClick={() => onChange(k)} aria-pressed={value === k}
        className={`px-3 py-1.5 rounded-md text-sm font-medium whitespace-nowrap ${value === k ? 'bg-slate-800 text-white' : 'text-slate-600 hover:bg-slate-50'}`}>{lbl}</button>
    ))}
  </div>
);

export default function Payables() {
  const [bills, setBills] = useState(null);
  const [vendors, setVendors] = useState([]);
  const [tab, setTab] = useState('vendors'); // vendors | review | estimates | statements | paid | void
  const [q, setQ] = useState('');
  const [only, setOnly] = useState('all');   // all | owe
  const [sort, setSort] = useState('name');  // name | owed
  const [cards, setCards] = useState({});    // vendor key → opened/closed by hand
  const [pay, setPay] = useState(null);      // what the payment screen is recording for
  const [modal, setModal] = useState(null);
  const [saving, setSaving] = useState(false);
  const [err, setErr] = useState('');
  const [gmail, setGmail] = useState(null);
  const [review, setReview] = useState(null);
  const [sigView, setSigView] = useState(null);
  const [decide, setDecide] = useState(null); // estimate approve/decline modal
  const [isAdmin] = useState(() => { try { return JSON.parse(localStorage.getItem('user') || '{}').role === 'admin'; } catch { return false; } });

  const load = () => { api.get('/vendor-bills').then(r => setBills(r.data)).catch(() => setBills(b => b || [])); };
  const loadGmail = () => api.get('/vendor-bills/email-status').then(r => { setGmail(r.data); return r.data; }).catch(() => { setGmail(null); return null; });
  useEffect(load, []);

  // Supplier email import: check the inbox (in rounds, so a backlog is worked through)
  // and say exactly what happened. `auto` = the quiet check when the page opens.
  const [checking, setChecking] = useState(null);     // null | { read, imported }
  const [emailLog, setEmailLog] = useState(null);     // null | [] (the "what did it do with each email" list)
  const [filing, setFiling] = useState(null);
  const checkEmail = async (auto = false) => {
    if (checking) return;
    setChecking({ read: 0, imported: 0 });
    let read = 0, imported = 0, skipped = 0, last = null;
    try {
      for (let round = 0; round < 12; round++) {
        const { data } = await api.post('/vendor-bills/scan-email', auto && round === 0 ? { auto: true } : {}, { timeout: 120000 });
        last = data;
        if (!data.ok || data.skipped || !data.connected) break;
        read += data.read || 0; imported += data.imported || 0; skipped += data.skipped || 0;
        setChecking({ read, imported });
        if (imported) load();
        if (!data.remaining) break;
      }
      if (last && last.ok === false) { if (!auto) toast.error(last.needs_reconnect ? 'The inbox connection has expired — reconnect it to import again.' : `Could not check the inbox: ${last.error || 'unknown error'}`); }
      else if (!auto || imported) {
        if (last?.skipped === 'checked_recently' || last?.skipped === 'already_running') { if (!auto) toast('The inbox was checked a moment ago.'); }
        else toast.success(imported ? `${imported} new document${imported === 1 ? '' : 's'} filed from email — see To review, Estimates and Statements.` : read ? `Checked ${read} new email${read === 1 ? '' : 's'} — nothing new to file.` : 'Inbox checked — nothing new.');
      }
    } catch (e) { if (!auto) toast.error(e.response?.data?.error || 'Could not check the inbox right now.'); }
    finally { setChecking(null); loadGmail(); load(); }
  };
  const openEmailLog = () => { setEmailLog([]); api.get('/vendor-bills/email-log').then(r => setEmailLog(r.data || [])).catch(() => { toast.error('Could not load the email log'); setEmailLog(null); }); };
  const fileAnyway = async (row) => {
    setFiling(row.id);
    try { await api.post(`/vendor-bills/email-log/${row.id}/import`, {}, { timeout: 120000 }); toast.success('Filed — it is under To review.'); load(); openEmailLog(); }
    catch (e) { toast.error(e.response?.data?.error || 'Could not file that email.'); }
    finally { setFiling(null); }
  };
  useEffect(() => {
    api.get('/purchasing/vendors').then(r => setVendors(r.data)).catch(() => {});
    loadGmail().then(g => { if (g?.connected && !g.needs_reconnect) checkEmail(true); });
  }, []);

  // Returning from the Google authorization flow.
  useEffect(() => {
    const p = new URLSearchParams(window.location.search);
    if (p.get('gmail') === 'connected') { toast.success('Gmail connected — vendor invoices will import automatically.'); loadGmail(); }
    else if (p.get('gmail') === 'error') toast.error('Could not connect Gmail. Please try again.');
    if (p.get('gmail')) { try { window.history.replaceState({}, '', window.location.pathname); } catch {} }
  }, []);

  const connectGmail = async () => {
    try { const { data } = await api.get('/gmail/connect'); window.location.href = data.url; }
    catch (e) { toast.error(e.response?.data?.error || 'Could not start Gmail connection.'); }
  };
  const disconnectGmail = async () => {
    if (!window.confirm('Disconnect Gmail? Invoices will stop importing automatically.')) return;
    try { await api.post('/gmail/disconnect'); loadGmail(); } catch { toast.error('Could not disconnect.'); }
  };
  const viewPdf = async (id) => {
    try {
      const r = await api.get(`/vendor-bills/${id}/attachment`, { responseType: 'blob' });
      window.open(URL.createObjectURL(r.data), '_blank', 'noopener');
    } catch { toast.error('Could not open the PDF.'); }
  };

  // Every bill under its vendor, with what is owed to each.
  const groups = useMemo(() => groupByVendor(bills || [], vendors, today()), [bills, vendors]);
  const totals = useMemo(() => ({
    owed: round2(groups.reduce((s, g) => s + g.owed, 0)),
    overdue: round2(groups.reduce((s, g) => s + g.overdue, 0)),
    review: groups.reduce((s, g) => s + g.review.length, 0),
    reviewAmount: round2(groups.reduce((s, g) => s + g.reviewAmount, 0)),
    owing: groups.filter(g => g.owed > 0).length,
  }), [groups]);
  const groupsShown = useMemo(() => {
    const needle = normName(q);
    let list = groups;
    if (only === 'owe') list = list.filter(g => g.owed > 0);
    if (needle) list = list.filter(g => normName(g.name).includes(needle));
    return sortGroups(list, sort);
  }, [groups, q, only, sort]);
  const isOpen = (g) => (g.key in cards ? cards[g.key] : (g.owed > 0 || g.review.length > 0));

  const shown = useMemo(() => {
    const b = bills || [];
    if (tab === 'review') return b.filter(x => isPayable(x) && x.status === 'pending_review');
    if (tab === 'estimates') return b.filter(isEstimate);
    if (tab === 'statements') return b.filter(isStatement);
    if (tab === 'paid') return b.filter(x => isPayable(x) && x.status === 'paid');
    if (tab === 'void') return b.filter(x => x.status === 'void');
    return [];
  }, [bills, tab]);

  // What is still owed to the vendor a statement came from.
  const vendorRemaining = (b) => {
    const v = vendors.find(x => x.id === b.vendor_id);
    const k = normName(v?.name || b.vendor_name);
    return groups.find(g => (b.vendor_id && g.vendor_id === b.vendor_id) || normName(g.name) === k)?.owed || 0;
  };

  const setField = (k, v) => setModal(m => ({ ...m, form: { ...m.form, [k]: v } }));
  const openNew = (g) => { setErr(''); setModal({ id: null, form: { ...blank(), ...(g ? { vendor_id: g.vendor_id || '', vendor_name: g.vendor_id ? '' : g.name } : {}) } }); };
  const openEdit = (b) => { setErr(''); setModal({ id: b.id, form: { type: b.type === 'refund' || (b.amount || 0) < 0 ? 'refund' : 'bill', vendor_id: b.vendor_id || '', vendor_name: b.vendor_name || '', invoice_number: b.invoice_number || '', amount: Math.abs(b.amount ?? 0) || '', bill_date: (b.bill_date || '').slice(0, 10) || today(), due_date: (b.due_date || '').slice(0, 10), notes: b.notes || '' } }); };

  const save = async () => {
    const f = { ...modal.form };
    if (f.vendor_id) f.vendor_name = vendors.find(v => v.id === f.vendor_id)?.name || f.vendor_name;
    if (!(Number(f.amount) > 0)) { setErr('Enter an amount greater than zero'); return; }
    if (!f.vendor_id && !f.vendor_name.trim()) { setErr('Choose or name a vendor'); return; }
    setSaving(true); setErr('');
    try {
      if (modal.id) await api.put(`/vendor-bills/${modal.id}`, f); else await api.post('/vendor-bills', f);
      setModal(null); load();
    } catch (e) { setErr(e.response?.data?.error || 'Could not save'); } finally { setSaving(false); }
  };
  const act = async (url, body) => { try { await api.post(url, body || {}); load(); return true; } catch (e) { toast.error(e.response?.data?.error || 'That did not go through'); return false; } };
  const del = async (b) => { if (!window.confirm('Delete this bill for good? (Use Void if you only want it out of the totals.)')) return; try { await api.delete(`/vendor-bills/${b.id}`); load(); } catch { toast.error('Could not delete'); } };

  // What the vendor cards can do.
  const cardActions = {
    onPayVendor: (g, mode) => setPay({ name: g.name, vendor_id: g.vendor_id, vendor_name: g.name, bills: g.open, mode }),
    onPayBill: (b) => setPay({ name: b.vendor_name || 'Vendor', bills: [b], single: true }),
    onReview: (b) => setReview(b),
    onEdit: openEdit,
    onPdf: viewPdf,
    onSig: (b) => setSigView(b),
    onAdd: (g) => openNew(g),
    onVoid: (b) => { if (window.confirm('Void this bill? It comes out of what you owe. You can bring it back from the Voided tab.')) act(`/vendor-bills/${b.id}/void`); },
    onDelete: del,
    onUnpay: (b) => { if (window.confirm(`Put ${b.invoice_number ? `invoice #${b.invoice_number}` : 'this bill'} (${money(b.amount)}) back to owed? Any payments recorded on it are removed.`)) act(`/vendor-bills/${b.id}/unpay`).then(ok => ok && toast.success('Back to owed.')); },
    onUndo: (g, p) => { if (window.confirm(`Undo the ${money(p.amount)} payment to ${g.name} from ${fmtDate(p.date)}? That money goes back to owed.`)) act('/vendor-bills/undo-payment', p.batch_id ? { batch_id: p.batch_id } : { bill_id: p.bill_id, payment_id: p.payment_id }).then(ok => ok && toast.success('Payment removed.')); },
  };

  const TABS = [['vendors', 'Vendors'], ['review', `To review${totals.review ? ` (${totals.review})` : ''}`], ['estimates', 'Estimates'], ['statements', 'Statements'], ['paid', 'Paid'], ['void', 'Voided']];

  return (
    <div className="animate-fade-in">
      <PageHeader title="Vendor Bills" subtitle="What you owe each vendor, and what you've paid" icon={<FileStack size={20} />}>
        <Btn onClick={() => openNew()}><Plus size={16} /> Add bill</Btn>
      </PageHeader>

      {/* Supplier email import: connection + when it last checked + what it found */}
      {gmail && (gmail.connected && (gmail.needs_reconnect || gmail.last_error) ? (
        <div className="mb-5 rounded-xl border border-red-300 bg-red-50 px-4 py-3">
          <div className="flex flex-wrap items-center justify-between gap-3">
            <div className="flex items-start gap-2 text-sm text-red-800 min-w-0">
              <AlertTriangle size={18} className="shrink-0 mt-0.5" />
              <div>
                <p className="font-semibold">Supplier emails are NOT being imported{gmail.last_error_at ? ` (since ${fmtWhen(gmail.last_success || gmail.last_error_at)})` : ''}.</p>
                <p className="text-red-700">{gmail.needs_reconnect ? `The connection to ${gmail.email || 'the inbox'} has expired. Reconnect it and the system will catch up on every invoice, statement and receipt it missed.` : `The inbox could not be checked: ${gmail.last_error}`}</p>
              </div>
            </div>
            <div className="flex gap-2 shrink-0">
              {isAdmin ? <Btn size="sm" onClick={connectGmail}><Mail size={14} /> Reconnect inbox</Btn> : <span className="text-xs text-red-700">Ask an admin to reconnect.</span>}
              <Btn size="sm" variant="outline" onClick={() => checkEmail(false)} loading={!!checking}>Try again</Btn>
            </div>
          </div>
        </div>
      ) : gmail.connected ? (
        <div className="mb-5 rounded-xl border border-emerald-200 bg-emerald-50 px-4 py-3 flex flex-wrap items-center justify-between gap-3">
          <div className="flex items-start gap-2 text-sm text-emerald-800 min-w-0">
            <ShieldCheck size={16} className="shrink-0 mt-0.5" />
            <div>
              <p>Inbox connected{gmail.email ? ` (${gmail.email})` : ''} — invoices, statements, estimates and receipts are filed here automatically.</p>
              <p className="text-xs text-emerald-700">
                {checking ? `Reading the inbox… ${checking.read} email${checking.read === 1 ? '' : 's'} read, ${checking.imported} filed`
                  : gmail.last_check ? `Last checked ${fmtWhen(gmail.last_check)}${gmail.last_result ? ` · ${gmail.last_result.imported} filed, ${gmail.last_result.skipped} skipped${gmail.last_result.remaining ? `, ${gmail.last_result.remaining} still to read` : ''}` : ''}`
                    : 'Not checked yet'}
              </p>
            </div>
          </div>
          <div className="flex items-center gap-2 shrink-0">
            <Btn size="sm" onClick={() => checkEmail(false)} loading={!!checking}><Mail size={14} /> Check email now</Btn>
            <Btn size="sm" variant="outline" onClick={openEmailLog}>What was read</Btn>
            {isAdmin && <button onClick={disconnectGmail} className="text-xs text-slate-500 hover:text-red-600 px-1">Disconnect</button>}
          </div>
        </div>
      ) : gmail.configured ? (
        <div className="mb-5 rounded-xl border border-blue-200 bg-blue-50/60 px-4 py-3 flex items-center justify-between gap-3">
          <div className="flex items-center gap-2 text-sm text-slate-700"><Mail size={16} className="text-blue-600" /> Auto-capture vendor invoices from your inbox — connect Gmail (read-only).</div>
          {isAdmin ? <Btn size="sm" onClick={connectGmail}><Mail size={14} /> Connect Gmail</Btn> : <span className="text-xs text-slate-400">Ask an admin to connect.</span>}
        </div>
      ) : isAdmin ? (
        <div className="mb-5 rounded-xl border border-slate-200 bg-slate-50 px-4 py-3 text-sm text-slate-500 flex items-center gap-2"><Mail size={16} /> Email auto-import needs the Google keys added in Render first (see DEPLOY.md).</div>
      ) : null)}

      {/* What the import did with each email */}
      <Modal open={!!emailLog} onClose={() => setEmailLog(null)} title="Emails the system has read" subtitle="Newest first. If it skipped something that IS a bill, file it from here." size="xl">
        {emailLog && emailLog.length === 0 ? <p className="text-sm text-slate-500 py-6 text-center">Nothing read yet — tap “Check email now”.</p> : (
          <div className="divide-y divide-slate-100">
            {(emailLog || []).map(r => (
              <div key={r.id} className="py-3 flex flex-wrap items-start gap-x-3 gap-y-1.5">
                <span className={`shrink-0 mt-0.5 text-[11px] font-semibold px-2 py-0.5 rounded-full ${r.result === 'imported' ? 'bg-emerald-100 text-emerald-700' : r.result === 'retry' ? 'bg-amber-100 text-amber-700' : 'bg-slate-100 text-slate-600'}`}>{r.result === 'imported' ? `Filed${r.filed > 1 ? ` (${r.filed})` : ''}` : r.result === 'retry' ? 'Will retry' : 'Skipped'}</span>
                <div className="min-w-0 flex-1 basis-56">
                  <p className="text-sm font-medium text-slate-800 break-words">{r.subject || '(no subject)'}</p>
                  <p className="text-xs text-slate-500 break-words">{r.from || r.from_email}{r.email_date ? ` · ${fmtWhen(r.email_date)}` : ''}</p>
                  {r.reason && <p className="text-xs text-slate-400 mt-0.5 break-words">{r.reason}</p>}
                </div>
                {r.result !== 'imported' && <Btn size="sm" variant="outline" className="shrink-0 whitespace-nowrap" loading={filing === r.id} onClick={() => fileAnyway(r)}>File it anyway</Btn>}
              </div>
            ))}
          </div>
        )}
      </Modal>

      <div className="grid grid-cols-3 gap-3 sm:gap-4 mb-5">
        <StatCard label="You owe" value={totals.owed} prefix="$" decimals={2} icon={<DollarSign size={18} />} color="orange" sub={totals.owing ? `${totals.owing} vendor${totals.owing === 1 ? '' : 's'}` : 'all paid up'} />
        <StatCard label="Overdue" value={totals.overdue} prefix="$" decimals={2} icon={<AlertTriangle size={18} />} color="red" />
        <StatCard label="To review" value={totals.review} icon={<Clock size={18} />} color="blue" animate={false} sub={totals.reviewAmount ? `${money(totals.reviewAmount)} not counted yet` : undefined} onClick={totals.review ? () => setTab('review') : undefined} />
      </div>

      <div className="flex flex-wrap gap-2 mb-4">
        {TABS.map(([k, lbl]) => (
          <button key={k} onClick={() => setTab(k)} aria-pressed={tab === k} className={`px-3 py-1.5 rounded-lg text-sm font-medium ${tab === k ? 'bg-blue-600 text-white' : 'bg-white border border-slate-200 text-slate-600 hover:bg-slate-50'}`}>{lbl}</button>
        ))}
      </div>

      {bills === null ? <Spinner /> : tab === 'vendors' ? (
        groups.length === 0 ? (
          <Empty icon={<FileStack size={22} />} title="No vendor bills yet" message="Add a bill, or connect the inbox and supplier invoices will be filed here under each vendor."
            action={<Btn onClick={() => openNew()}><Plus size={16} /> Add bill</Btn>} />
        ) : (
          <>
            <div className="flex flex-wrap items-center gap-2 mb-4">
              <SearchInput className="flex-1 basis-56" value={q} onChange={e => setQ(e.target.value)} placeholder="Find a vendor…" icon={<Search size={16} />} />
              <Seg value={only} onChange={setOnly} options={[['all', `All vendors (${groups.length})`], ['owe', `I owe (${totals.owing})`]]} />
              <Seg value={sort} onChange={setSort} options={[['name', 'A–Z'], ['owed', 'Most owed']]} />
            </div>
            {groupsShown.length === 0 ? (
              <p className="text-sm text-slate-500 py-8 text-center">{q ? `No vendor matches “${q}”.` : 'You don’t owe any vendor right now.'}</p>
            ) : (
              <div className="space-y-3">
                {groupsShown.map(g => <VendorCard key={g.key} g={g} today={today()} open={isOpen(g)} onToggle={() => setCards(c => ({ ...c, [g.key]: !isOpen(g) }))} a={cardActions} />)}
              </div>
            )}
          </>
        )
      ) : shown.length === 0 ? (
        <Empty icon={<FileStack size={22} />} title={tab === 'estimates' ? 'No estimates here' : tab === 'statements' ? 'No statements here' : 'Nothing here'}
          message={tab === 'review' ? 'Nothing is waiting for your review.'
            : tab === 'estimates' ? 'Vendor quotes you move here from the review screen will show up here to approve or decline.'
            : tab === 'statements' ? 'Vendor statements you move here from the review screen will show up here to reconcile.'
            : tab === 'void' ? 'Nothing voided.' : 'No paid bills yet.'} />
      ) : (
        <Card>
          <div className="overflow-x-auto">
            <table className="w-full text-sm">
              <thead>
                <tr className="text-left text-[11px] uppercase tracking-wide text-slate-400 border-b border-slate-100">
                  <th className="px-5 py-2.5 font-semibold">Vendor</th>
                  <th className="px-5 py-2.5 font-semibold">{tab === 'estimates' ? 'Ref #' : tab === 'statements' ? 'Statement' : 'Invoice #'}</th>
                  <th className="px-5 py-2.5 font-semibold">{tab === 'statements' ? 'Date' : tab === 'paid' ? 'Paid' : 'Due'}</th>
                  <th className="px-5 py-2.5 font-semibold">Status</th>
                  <th className="px-5 py-2.5 font-semibold text-right">{tab === 'statements' ? 'Remaining' : 'Amount'}</th>
                  <th className="px-5 py-2.5"></th>
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-100">
                {shown.map(b => {
                  const est = isEstimate(b), stm = isStatement(b);
                  const overdue = !est && !stm && ['open', 'pending_review'].includes(b.status) && b.due_date && b.due_date < today();
                  const isRefundBill = b.type === 'refund' || (!est && !stm && (b.amount || 0) < 0);
                  const st = (isRefundBill && b.status === 'paid') ? { label: 'Refunded', cls: 'bg-violet-100 text-violet-700' } : (STATUS[b.status] || STATUS.open);
                  const remaining = stm ? vendorRemaining(b) : 0;
                  const partPaid = !est && !stm && balanceOf(b) > 0 && paidOf(b) > 0;
                  return (
                    <tr key={b.id} className="hover:bg-slate-50">
                      <td className="px-5 py-3">
                        <div className="text-slate-800 font-medium">{b.vendor_name || 'Vendor'}</div>
                        {stm && <div className="text-[11px] text-slate-400 mt-0.5">Statement total {money(b.amount)}</div>}
                        {(b.doc_kind === 'receipt' || b.doc_kind === 'credit' || b.unknown_sender) && (
                          <div className="flex flex-wrap gap-1 mt-1">
                            {b.doc_kind === 'receipt' && <span className="text-[10px] font-semibold px-1.5 py-0.5 rounded bg-teal-100 text-teal-700">Payment receipt</span>}
                            {b.doc_kind === 'credit' && <span className="text-[10px] font-semibold px-1.5 py-0.5 rounded bg-violet-100 text-violet-700">Credit / refund</span>}
                            {b.unknown_sender && <span className="text-[10px] font-semibold px-1.5 py-0.5 rounded bg-amber-100 text-amber-700" title={b.email_from || ''}>New sender — not in vendor list</span>}
                          </div>
                        )}
                        {b.approved_by && (
                          <button onClick={() => setSigView(b)} className="text-[11px] text-emerald-600 hover:text-emerald-700 inline-flex items-center gap-1 mt-0.5">
                            <ShieldCheck size={11} /> Signed off by {b.approved_by}{b.approval_signature ? ' · view' : ''}
                          </button>
                        )}
                      </td>
                      <td className="px-5 py-3 text-slate-500">{b.invoice_number || '—'}</td>
                      <td className={`px-5 py-3 ${overdue ? 'text-red-600 font-semibold' : 'text-slate-500'}`}>{fmtDate(stm ? b.bill_date : tab === 'paid' ? (b.paid_at || b.bill_date) : b.due_date)}</td>
                      <td className="px-5 py-3"><span className={`text-xs font-semibold px-2 py-0.5 rounded-full ${st.cls}`}>{st.label}</span></td>
                      <td className="px-5 py-3 text-right font-semibold whitespace-nowrap">
                        {stm
                          ? <span className={remaining > 0 ? 'text-orange-600' : 'text-emerald-600'}>{money(remaining)}{remaining <= 0 ? ' ✓' : ''}</span>
                          : <span className="text-slate-900">{money(partPaid ? balanceOf(b) : b.amount)}{partPaid && <span className="block text-[11px] font-normal text-emerald-700">paid {money(paidOf(b))} of {money(b.amount)}</span>}</span>}
                      </td>
                      <td className="px-5 py-3 text-right whitespace-nowrap">
                        {/* Estimates: approve / decline */}
                        {est && b.status === 'pending_review' && <button title="Approve or decline estimate" onClick={() => setDecide(b)} className="text-blue-600 hover:text-blue-700 p-1"><FileCheck2 size={16} /></button>}
                        {est && (b.status === 'approved' || b.status === 'declined') && <button title="Change decision" onClick={() => setDecide(b)} className="text-slate-400 hover:text-blue-600 p-1"><Pencil size={15} /></button>}
                        {/* Statements: mark cleared / reopen */}
                        {stm && b.status !== 'cleared' && <button title="Mark statement cleared" onClick={() => { if (window.confirm(`Confirm this ${b.vendor_name || 'vendor'} statement is cleared / reconciled?`)) act(`/vendor-bills/${b.id}/statement-clear`, { cleared: true }); }} className="text-slate-400 hover:text-emerald-600 p-1"><Check size={16} /></button>}
                        {stm && b.status === 'cleared' && <button title="Reopen statement" onClick={() => act(`/vendor-bills/${b.id}/statement-clear`, { cleared: false })} className="text-slate-400 hover:text-amber-600 p-1"><RotateCcw size={15} /></button>}
                        {/* Bills: review / record a payment / put back to owed */}
                        {!est && !stm && b.status === 'pending_review' && <button title="Review invoice" onClick={() => setReview(b)} className="text-blue-600 hover:text-blue-700 p-1"><Eye size={16} /></button>}
                        {!est && !stm && balanceOf(b) > 0 && <button title="Record a payment" onClick={() => cardActions.onPayBill(b)} className="text-slate-400 hover:text-emerald-600 p-1"><DollarSign size={16} /></button>}
                        {!est && !stm && b.status === 'paid' && !isRefundBill && <button title="Not paid after all — put it back to owed" onClick={() => cardActions.onUnpay(b)} className="text-slate-400 hover:text-amber-600 p-1"><RotateCcw size={15} /></button>}
                        {/* View PDF (any type that has one, except while in the review modal path) */}
                        {b.attachment?.has_data && !(!est && !stm && b.status === 'pending_review') && <button title="View PDF" onClick={() => viewPdf(b.id)} className="text-slate-400 hover:text-blue-600 p-1"><FileText size={15} /></button>}
                        <button title="Edit" onClick={() => openEdit(b)} className="text-slate-400 hover:text-blue-600 p-1"><Pencil size={15} /></button>
                        {b.status === 'void'
                          ? <button title="Unvoid" onClick={() => act(`/vendor-bills/${b.id}/unvoid`)} className="text-slate-400 hover:text-emerald-600 p-1"><RotateCcw size={15} /></button>
                          : <button title="Void" onClick={() => { if (window.confirm('Void this record?')) act(`/vendor-bills/${b.id}/void`); }} className="text-slate-400 hover:text-amber-600 p-1"><Ban size={15} /></button>}
                        <button title="Delete" onClick={() => del(b)} className="text-slate-400 hover:text-red-600 p-1"><Trash2 size={15} /></button>
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        </Card>
      )}

      {pay && <PayModal target={pay} onClose={() => setPay(null)} onSaved={() => { setPay(null); load(); }} />}

      <Modal open={!!modal} onClose={() => setModal(null)} title={modal?.id ? 'Edit bill' : 'Add vendor bill'}
        footer={<><Btn variant="outline" onClick={() => setModal(null)}>Cancel</Btn><Btn onClick={save} loading={saving}>{modal?.id ? 'Save' : 'Add bill'}</Btn></>}>
        {modal && (
          <div className="space-y-4">
            {err && <div className="rounded-lg bg-red-50 border border-red-200 text-red-700 text-sm px-3 py-2">{err}</div>}
            {!modal.id && (
              <Select label="Type" value={modal.form.type} onChange={e => setField('type', e.target.value)}>
                <option value="bill">Bill — we owe this vendor</option>
                <option value="refund">Refund / credit — vendor paid us back</option>
              </Select>
            )}
            <Select label="Vendor" value={modal.form.vendor_id} onChange={e => setField('vendor_id', e.target.value)}>
              <option value="">Select a vendor…</option>
              {vendors.map(v => <option key={v.id} value={v.id}>{v.name}</option>)}
            </Select>
            {!modal.form.vendor_id && <Input label="Or type vendor name" value={modal.form.vendor_name} onChange={e => setField('vendor_name', e.target.value)} placeholder="Vendor name" />}
            <div className="grid grid-cols-2 gap-3">
              <Input label="Invoice #" value={modal.form.invoice_number} onChange={e => setField('invoice_number', e.target.value)} placeholder="Optional" />
              <Input label="Amount" type="number" step="0.01" min="0" inputMode="decimal" value={modal.form.amount} onChange={e => setField('amount', e.target.value)} placeholder="0.00" />
            </div>
            <div className="grid grid-cols-2 gap-3">
              <Input label="Bill date" type="date" value={modal.form.bill_date} onChange={e => setField('bill_date', e.target.value)} />
              <Input label="Due date" type="date" value={modal.form.due_date} onChange={e => setField('due_date', e.target.value)} />
            </div>
            <Textarea label="Notes (optional)" value={modal.form.notes} onChange={e => setField('notes', e.target.value)} placeholder="What this bill is for" />
            {modal.id && <p className="text-xs text-slate-400">To move this bill under a different vendor, pick that vendor above and save.</p>}
          </div>
        )}
      </Modal>

      {review && <ReviewModal bill={review} vendors={vendors} onClose={() => setReview(null)} onSaved={() => { setReview(null); load(); }} />}

      {decide && <EstimateDecisionModal bill={decide} onClose={() => setDecide(null)} onSaved={() => { setDecide(null); load(); }} />}

      {sigView && (
        <Modal open onClose={() => setSigView(null)} title="Management sign-off" size="md"
          footer={<Btn variant="outline" onClick={() => setSigView(null)}>Close</Btn>}>
          <div className="space-y-4">
            <div className="rounded-xl border border-slate-200 p-4 text-sm space-y-1.5">
              <div className="flex justify-between"><span className="text-slate-500">Vendor</span><span className="font-semibold text-slate-800">{sigView.vendor_name || 'Vendor'}</span></div>
              <div className="flex justify-between"><span className="text-slate-500">Amount</span><span className="font-semibold text-slate-900">{money(sigView.amount)}</span></div>
              <div className="flex justify-between"><span className="text-slate-500">Approved by</span><span className="font-semibold text-slate-800">{sigView.approved_by}</span></div>
              {sigView.approved_at && <div className="flex justify-between"><span className="text-slate-500">Date</span><span className="text-slate-700">{fmtDate(sigView.approved_at)}</span></div>}
            </div>
            <div>
              <p className="text-xs uppercase tracking-wide text-slate-400 font-semibold mb-1">Signature</p>
              {sigView.approval_signature
                ? <img src={sigView.approval_signature} alt="Approval signature" className="w-full max-h-48 object-contain border border-slate-200 rounded-lg bg-white" />
                : <p className="text-sm text-slate-400">Approved without a signature (e.g. a refund).</p>}
            </div>
          </div>
        </Modal>
      )}
    </div>
  );
}

// Side-by-side review: the real invoice PDF next to the AI-extracted fields, so you
// verify (and fix) the amount/dates against the invoice, then approve.
function ReviewModal({ bill, vendors, onClose, onSaved }) {
  const [form, setForm] = useState({
    vendor_id: bill.vendor_id || '', vendor_name: bill.vendor_name || '',
    invoice_number: bill.invoice_number || '', amount: bill.amount ?? '',
    bill_date: (bill.bill_date || '').slice(0, 10), due_date: (bill.due_date || '').slice(0, 10), notes: bill.notes || '',
  });
  const [pdfUrl, setPdfUrl] = useState(null);
  const [busy, setBusy] = useState(false);
  const [signing, setSigning] = useState(false);
  const [signer, setSigner] = useState(() => { try { return JSON.parse(localStorage.getItem('user') || '{}').name || ''; } catch { return ''; } });
  const sigRef = useRef(null);
  const set = (k, v) => setForm(f => ({ ...f, [k]: v }));
  const isRefund = Number(form.amount) < 0;

  useEffect(() => {
    let url;
    if (bill.attachment?.has_data) {
      api.get(`/vendor-bills/${bill.id}/attachment`, { responseType: 'blob' })
        .then(r => { url = URL.createObjectURL(r.data); setPdfUrl(url); }).catch(() => {});
    }
    return () => { if (url) URL.revokeObjectURL(url); };
  }, [bill.id]);

  const saveFields = async () => {
    const f = { ...form };
    if (f.vendor_id) f.vendor_name = vendors.find(v => v.id === f.vendor_id)?.name || f.vendor_name;
    await api.put(`/vendor-bills/${bill.id}`, f);
  };
  const startApprove = () => {
    if (!form.amount || Number(form.amount) === 0) return toast.error('Enter the amount before approving');
    setSigning(true);
  };
  const confirmApprove = async () => {
    // Signature is optional — management can approve with or without signing.
    setBusy(true);
    try {
      await saveFields();
      const sig = sigRef.current && !sigRef.current.isEmpty() ? sigRef.current.toDataURL() : undefined;
      const body = { signer: signer.trim() || undefined, signature: sig };
      if (isRefund) { await api.post(`/vendor-bills/${bill.id}/mark-paid`, { method: 'refund', ...body }); toast.success('Refund approved & recorded.'); }
      else { await api.post(`/vendor-bills/${bill.id}/approve`, body); toast.success('Approved by management.'); }
      onSaved();
    } catch (e) { toast.error(e.response?.data?.error || 'Could not approve'); } finally { setBusy(false); }
  };
  const justSave = async () => {
    setBusy(true);
    try { await saveFields(); toast.success('Saved'); onSaved(); } catch { toast.error('Could not save'); } finally { setBusy(false); }
  };
  const moveTo = async (type) => {
    setBusy(true);
    try {
      await saveFields();
      await api.post(`/vendor-bills/${bill.id}/reclassify`, { type });
      toast.success(type === 'estimate' ? 'Moved to Estimates.' : 'Moved to Statements.');
      onSaved();
    } catch { toast.error('Could not move this document'); } finally { setBusy(false); }
  };

  if (signing) {
    return (
      <Modal open onClose={onClose} title="Management authorization" subtitle={`Sign to ${isRefund ? 'record this refund' : 'approve this bill'}`} size="md"
        footer={<>
          <Btn variant="outline" onClick={() => setSigning(false)}>Back</Btn>
          <Btn onClick={confirmApprove} loading={busy}><Check size={15} /> {isRefund ? 'Confirm refund' : 'Confirm & approve'}</Btn>
        </>}>
        <div className="space-y-4">
          <div className="rounded-xl border border-slate-200 p-3 text-sm flex items-center justify-between">
            <span className="text-slate-500">{isRefund ? 'Refund from' : 'Bill from'} {form.vendor_name || vendors.find(v => v.id === form.vendor_id)?.name || 'vendor'}</span>
            <span className="font-bold text-slate-900">${Math.abs(Number(form.amount) || 0).toFixed(2)}</span>
          </div>
          <Input label="Approved by (manager)" value={signer} onChange={e => setSigner(e.target.value)} placeholder="Manager name" />
          <div>
            <div className="flex items-center justify-between mb-1">
              <label className="text-sm font-medium text-slate-700">Signature (optional)</label>
              <button type="button" onClick={() => sigRef.current?.clear()} className="text-xs text-slate-400 hover:text-slate-600">Clear</button>
            </div>
            <div className="border border-slate-300 rounded-lg overflow-hidden"><SignaturePad ref={sigRef} height={180} /></div>
          </div>
          <p className="text-[11px] text-slate-400">Your signature and name are stored on this bill as the approval record.</p>
        </div>
      </Modal>
    );
  }

  return (
    <Modal open onClose={onClose} title="Review vendor document" subtitle="Check it against the PDF. If it's a quote or statement, move it; otherwise approve it as a bill." size="xl"
      footer={<>
        <Btn variant="outline" onClick={onClose}>Close</Btn>
        <Btn variant="outline" onClick={() => moveTo('estimate')} loading={busy}><FileCheck2 size={15} /> It's an estimate</Btn>
        <Btn variant="outline" onClick={() => moveTo('statement')} loading={busy}><ClipboardList size={15} /> It's a statement</Btn>
        <Btn onClick={startApprove} loading={busy}><Check size={15} /> Approve as bill</Btn>
      </>}>
      <div className="grid md:grid-cols-2 gap-4">
        <div className="bg-slate-100 rounded-xl overflow-hidden">
          {bill.attachment?.has_data ? (
            pdfUrl
              ? <iframe src={pdfUrl} title="Invoice PDF" className="w-full h-[300px] md:h-[520px] bg-white" />
              : <div className="flex items-center justify-center h-[300px] md:h-[520px] text-slate-400"><Loader2 size={18} className="animate-spin" /></div>
          ) : (
            <div className="flex items-center justify-center h-[200px] text-slate-400 text-sm p-4 text-center">No PDF on this bill — enter the details manually.</div>
          )}
        </div>
        <div className="space-y-3">
          <p className="text-xs text-slate-500">The AI filled these in — fix anything that doesn't match the invoice, then Approve.</p>
          <Select label="Vendor" value={form.vendor_id} onChange={e => set('vendor_id', e.target.value)}>
            <option value="">{form.vendor_name ? `${form.vendor_name} (unlinked)` : 'Select a vendor…'}</option>
            {vendors.map(v => <option key={v.id} value={v.id}>{v.name}</option>)}
          </Select>
          <div className="grid grid-cols-2 gap-3">
            <Input label="Invoice #" value={form.invoice_number} onChange={e => set('invoice_number', e.target.value)} />
            <Input label="Amount" type="number" step="0.01" min="0" inputMode="decimal" value={form.amount} onChange={e => set('amount', e.target.value)} />
          </div>
          <div className="grid grid-cols-2 gap-3">
            <Input label="Bill date" type="date" value={form.bill_date} onChange={e => set('bill_date', e.target.value)} />
            <Input label="Due date" type="date" value={form.due_date} onChange={e => set('due_date', e.target.value)} />
          </div>
          <Textarea label="Notes" value={form.notes} onChange={e => set('notes', e.target.value)} />
          {bill.email_from && <p className="text-[11px] text-slate-400">From: {bill.email_from}{bill.email_subject ? ` · ${bill.email_subject}` : ''}</p>}
        </div>
      </div>
    </Modal>
  );
}

// Approve or decline a vendor estimate (quote), with an optional management signature.
function EstimateDecisionModal({ bill, onClose, onSaved }) {
  const [pdfUrl, setPdfUrl] = useState(null);
  const [busy, setBusy] = useState(false);
  const [amount, setAmount] = useState(bill.amount ?? '');
  const [signer, setSigner] = useState(() => { try { return JSON.parse(localStorage.getItem('user') || '{}').name || ''; } catch { return ''; } });
  const sigRef = useRef(null);

  useEffect(() => {
    let url;
    if (bill.attachment?.has_data) {
      api.get(`/vendor-bills/${bill.id}/attachment`, { responseType: 'blob' })
        .then(r => { url = URL.createObjectURL(r.data); setPdfUrl(url); }).catch(() => {});
    }
    return () => { if (url) URL.revokeObjectURL(url); };
  }, [bill.id]);

  const decide = async (decision) => {
    setBusy(true);
    try {
      const sig = sigRef.current && !sigRef.current.isEmpty() ? sigRef.current.toDataURL() : undefined;
      await api.post(`/vendor-bills/${bill.id}/estimate-decision`, {
        decision, signer: signer.trim() || undefined, signature: sig,
        amount: amount === '' ? undefined : Number(amount),
      });
      toast.success(decision === 'approved' ? 'Estimate approved.' : 'Estimate declined.');
      onSaved();
    } catch (e) { toast.error(e.response?.data?.error || 'Could not save decision'); } finally { setBusy(false); }
  };

  return (
    <Modal open onClose={onClose} title="Review vendor estimate" subtitle="Approve the quote or decline it" size="xl"
      footer={<>
        <Btn variant="outline" onClick={onClose}>Close</Btn>
        <Btn variant="danger" onClick={() => decide('declined')} loading={busy}><X size={15} /> Decline</Btn>
        <Btn onClick={() => decide('approved')} loading={busy}><Check size={15} /> Approve estimate</Btn>
      </>}>
      <div className="grid md:grid-cols-2 gap-4">
        <div className="bg-slate-100 rounded-xl overflow-hidden">
          {bill.attachment?.has_data ? (
            pdfUrl
              ? <iframe src={pdfUrl} title="Estimate PDF" className="w-full h-[300px] md:h-[460px] bg-white" />
              : <div className="flex items-center justify-center h-[300px] md:h-[460px] text-slate-400"><Loader2 size={18} className="animate-spin" /></div>
          ) : (
            <div className="flex items-center justify-center h-[200px] text-slate-400 text-sm p-4 text-center">No PDF on this estimate.</div>
          )}
        </div>
        <div className="space-y-3">
          <div className="rounded-xl border border-slate-200 p-3 text-sm space-y-1.5">
            <div className="flex justify-between"><span className="text-slate-500">Vendor</span><span className="font-semibold text-slate-800">{bill.vendor_name || 'Vendor'}</span></div>
            {bill.invoice_number && <div className="flex justify-between"><span className="text-slate-500">Ref #</span><span className="text-slate-700">{bill.invoice_number}</span></div>}
          </div>
          <Input label="Quoted amount" type="number" step="0.01" min="0" inputMode="decimal" value={amount} onChange={e => setAmount(e.target.value)} placeholder="0.00" />
          <Input label="Decided by (manager)" value={signer} onChange={e => setSigner(e.target.value)} placeholder="Manager name" />
          <div>
            <div className="flex items-center justify-between mb-1">
              <label className="text-sm font-medium text-slate-700">Signature (optional)</label>
              <button type="button" onClick={() => sigRef.current?.clear()} className="text-xs text-slate-400 hover:text-slate-600">Clear</button>
            </div>
            <div className="border border-slate-300 rounded-lg overflow-hidden"><SignaturePad ref={sigRef} height={150} /></div>
          </div>
          <p className="text-[11px] text-slate-400">Approving records that management authorized this quote. It does not add money owed — convert it to a bill when the invoice arrives.</p>
        </div>
      </div>
    </Modal>
  );
}
