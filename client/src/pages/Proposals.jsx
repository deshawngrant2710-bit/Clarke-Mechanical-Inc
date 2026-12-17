import { useEffect, useMemo, useState } from 'react';
import { useNavigate } from 'react-router-dom';
import api from '../api/client';
import PageHeader from '../components/PageHeader';
import PriceItemInput from '../components/PriceItemInput';
import RichTextInput from '../components/RichTextInput';
import {
  Card, Btn, Badge, Input, Select, Empty, SkeletonPage, StatCard, SearchInput, Table, Row, Cell, Modal,
} from '../components/UI';
import {
  FileSignature, Plus, Search, Trash2, PlusCircle, MinusCircle, Send, Printer, Mail, Download,
  FileText, Save, BookMarked, ArrowLeft, CheckCircle2, Eye, Briefcase, X, Ban,
} from 'lucide-react';
import { printDocument, downloadPdf, buildDocumentHtml } from '../lib/printDoc';
import VoidDialog from '../components/VoidDialog';
import { BUILTIN_PROPOSAL_TEMPLATES } from '../lib/contractTemplates';
import { PAYMENT_INFO } from '../lib/paymentInfo';
import toast from 'react-hot-toast';
import { todayLocal } from '../lib/dates';

const money = (v) => `$${Number(v || 0).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
const today = () => todayLocal();
const emptyItem = () => ({ description: '', note: '', quantity: 1, unit_price: 0 });
const emptyMilestone = () => ({ label: '', percent: '', amount: '', due: '' });
const blank = () => ({
  customer_id: '', title: '', status: 'draft', issue_date: today(), expiry_date: '',
  prepared_by: '', service_address: '', body: '', items: [], milestones: [],
  tax_rate: 0.08875, discount: 0, discount_pct: 0, deposit: 0,
});

function paymentLines() {
  const p = PAYMENT_INFO || {};
  const out = [];
  if (p.zelle?.enabled && p.zelle.email) out.push(`Zelle: ${p.zelle.email}`);
  if (p.bank?.enabled && p.bank.bankName) out.push(`Bank: ${p.bank.bankName}`);
  if (p.bank?.enabled && p.bank.accountNumber) out.push(`Account number: ${p.bank.accountNumber}`);
  if (p.check?.enabled && p.check.payableTo) out.push(`Checks payable to: ${p.check.payableTo}`);
  return out;
}

export default function Proposals() {
  const navigate = useNavigate();
  const [rows, setRows] = useState(null);
  const [customers, setCustomers] = useState([]);
  const [templates, setTemplates] = useState([]);
  const [search, setSearch] = useState('');
  const [editing, setEditing] = useState(null); // form object when editing/creating
  const [editId, setEditId] = useState(null);
  const [busy, setBusy] = useState('');
  const [tplModal, setTplModal] = useState(false);
  const [custPreview, setCustPreview] = useState(null); // branded HTML shown in the "Preview as customer" modal
  const [sendModal, setSendModal] = useState(false);     // "Send as PDF" email dialog
  const [extraEmails, setExtraEmails] = useState([]);    // additional recipients (CC'd)
  const [emailDraft, setEmailDraft] = useState('');
  const [voidOpen, setVoidOpen] = useState(false);       // void-with-signature dialog
  const [voidRow, setVoidRow] = useState(null);          // list-row target when voiding from the list

  function load() {
    Promise.all([api.get('/proposals'), api.get('/customers'), api.get('/proposals/templates/all')])
      .then(([p, c, t]) => { setRows(p.data); setCustomers(c.data); setTemplates(t.data); })
      .catch(() => setRows([]));
  }
  useEffect(load, []);

  const filtered = useMemo(() => {
    if (!rows) return [];
    const q = search.trim().toLowerCase();
    return rows.filter(r => !q || [r.proposal_number, r.title, r.customer_name].some(v => String(v || '').toLowerCase().includes(q)));
  }, [rows, search]);

  const stats = useMemo(() => ({
    total: (rows || []).length,
    signed: (rows || []).filter(r => r.status === 'accepted').length,
    pending: (rows || []).filter(r => r.status === 'sent').length,
    value: (rows || []).filter(r => r.status === 'accepted').reduce((s, r) => s + (r.total || 0), 0),
  }), [rows]);

  async function openNew() { setEditId(null); setEditing(blank()); }
  async function openEdit(r) {
    setBusy('open');
    try { const { data } = await api.get(`/proposals/${r.id}`); setEditId(r.id); setEditing({
      proposal_number: data.proposal_number || '',
      void_reason: data.void_reason || '', void_signature: data.void_signature || '', voided_by: data.voided_by || '', voided_at: data.voided_at || '',
      customer_id: data.customer_id || '', title: data.title || '', status: data.status || 'draft',
      issue_date: data.issue_date || today(), expiry_date: data.expiry_date || '', prepared_by: data.prepared_by || '',
      service_address: data.service_address || '', body: data.body || '',
      items: (data.items || []).map(i => ({ description: i.description || '', note: i.note || '', quantity: i.quantity ?? 1, unit_price: i.unit_price ?? 0 })),
      milestones: (data.milestones || []).map(m => ({ label: m.label || '', percent: m.percent ?? '', amount: m.amount ?? '', due: m.due || '' })),
      tax_rate: data.tax_rate ?? 0.08875, discount: data.discount || 0, deposit: data.deposit || 0,
      // The discount is typed as a percent (like invoices and quotes) and saved as an amount.
      discount_pct: data.subtotal > 0 && data.discount ? Math.round((data.discount / data.subtotal) * 10000) / 100 : 0,
      signature: data.signature || null,
    }); }
    catch { toast.error('Could not open proposal'); }
    finally { setBusy(''); }
  }
  function closeEditor() { setEditing(null); setEditId(null); }

  // Live totals
  const subtotal = (editing?.items || []).reduce((s, i) => s + (Number(i.quantity) || 0) * (Number(i.unit_price) || 0), 0);
  const discountPct = Math.min(Math.max(Number(editing?.discount_pct) || 0, 0), 100);
  const discount = +(subtotal * discountPct / 100).toFixed(2);
  const tax = (subtotal - discount) * (Number(editing?.tax_rate) || 0);
  const total = subtotal - discount + tax;

  function setField(k, v) { setEditing(e => ({ ...e, [k]: v })); }
  function setItem(i, k, v) { setEditing(e => { const items = [...e.items]; items[i] = { ...items[i], [k]: (k === 'description' || k === 'note') ? v : Number(v) }; return { ...e, items }; }); }
  function setMs(i, k, v) { setEditing(e => { const milestones = [...e.milestones]; milestones[i] = { ...milestones[i], [k]: v }; return { ...e, milestones }; }); }

  async function save({ send, recipients } = {}) {
    if (!editing.customer_id) return toast.error('Choose a customer');
    if (!editing.title.trim()) return toast.error('Give the proposal a title');
    setBusy(send ? 'send' : 'save');
    try {
      const payload = { ...editing, discount };
      delete payload.discount_pct;
      let id = editId;
      if (id) { await api.put(`/proposals/${id}`, payload); }
      else { const { data } = await api.post('/proposals', payload); id = data.id; setEditId(id); }
      if (send) {
        const extra = (recipients || []).filter(Boolean);
        await api.post(`/proposals/${id}/send`, { recipients: extra });
        toast.success(extra.length ? `Proposal sent to the customer + ${extra.length} more` : 'Proposal sent to the customer');
      } else {
        toast.success('Proposal saved');
      }
      load();
      if (send) closeEditor();
    } catch (e) { toast.error(e.response?.data?.error || 'Could not save'); }
    finally { setBusy(''); }
  }

  async function saveAsTemplate() {
    const name = window.prompt('Template name (e.g. "Standard install contract")');
    if (!name) return;
    try {
      await api.post('/proposals/templates', { name, body: editing.body, items: editing.items, milestones: editing.milestones });
      const { data } = await api.get('/proposals/templates/all'); setTemplates(data);
      toast.success('Saved as template');
    } catch { toast.error('Could not save template'); }
  }
  function applyTemplate(t) {
    if (!t) return;
    setEditing(e => ({
      ...e,
      title: (e.title && e.title.trim()) ? e.title : (t.name || e.title),
      body: t.body || e.body,
      items: (t.items && t.items.length) ? t.items.map(i => ({ description: i.description || '', note: i.note || '', quantity: i.quantity ?? 1, unit_price: i.unit_price ?? 0 })) : e.items,
      milestones: (t.milestones && t.milestones.length) ? t.milestones.map(m => ({ label: m.label || '', percent: m.percent ?? '', amount: m.amount ?? '', due: m.due || '' })) : e.milestones,
    }));
    toast.success(`Loaded template: ${t.name}`);
  }

  async function docPayload() {
    let b = {};
    try { b = (await api.get('/auth/public-info')).data || {}; } catch { /* defaults ok */ }
    const c = customers.find(x => x.id === editing.customer_id) || {};
    // Build a doc object matching what the server stores (with computed totals + milestone amounts).
    const items = editing.items.map(i => ({ ...i, total: (Number(i.quantity) || 0) * (Number(i.unit_price) || 0) }));
    const milestones = editing.milestones.map(m => ({
      label: m.label, percent: m.percent === '' ? null : Number(m.percent),
      amount: m.percent !== '' && m.percent != null ? Math.round(total * Number(m.percent)) / 100 : Number(m.amount) || 0,
      due: m.due || null,
    }));
    return {
      kind: 'proposal',
      doc: { ...editing, items, milestones, subtotal, discount, tax_amount: tax, total },
      business: { name: b.business_name, phone: b.business_phone, email: b.business_email, address: b.business_address, website: b.business_website, paymentLines: paymentLines() },
      customer: { name: c.name, email: c.email, phone: c.phone, address: c.address, city: c.city, state: c.state, zip: c.zip },
    };
  }
  async function doPrint() { printDocument(await docPayload()); }
  // Show the customer-facing proposal document (exactly what they'll see) in a modal.
  async function previewAsCustomer() {
    try { setCustPreview(buildDocumentHtml(await docPayload(), { autoPrint: false })); }
    catch { toast.error('Could not build the preview'); }
  }
  async function doDownload() { await downloadPdf(await docPayload()); toast.success('PDF saved to downloads'); }

  // "Send as PDF" — email the proposal (PDF attached) to the customer, with an
  // optional list of extra recipients the office can add before sending.
  const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
  const currentCustomer = customers.find(c => c.id === editing?.customer_id) || {};
  function openSendModal() {
    if (!editing?.customer_id) return toast.error('Choose a customer first');
    if (!currentCustomer.email) return toast.error('This customer has no email address on file');
    setExtraEmails([]); setEmailDraft(''); setSendModal(true);
  }
  function addEmail() {
    const e = emailDraft.trim();
    if (!e) return;
    if (!EMAIL_RE.test(e)) return toast.error('Enter a valid email address');
    const dupe = e.toLowerCase() === String(currentCustomer.email || '').toLowerCase()
      || extraEmails.some(x => x.toLowerCase() === e.toLowerCase());
    if (dupe) { setEmailDraft(''); return; }
    setExtraEmails(list => [...list, e]); setEmailDraft('');
  }
  function removeEmail(e) { setExtraEmails(list => list.filter(x => x !== e)); }
  async function confirmSend() {
    // Fold any half-typed address into the list before sending.
    const pending = emailDraft.trim();
    let recipients = extraEmails;
    if (pending && EMAIL_RE.test(pending) && !recipients.some(x => x.toLowerCase() === pending.toLowerCase())) {
      recipients = [...recipients, pending];
    }
    await save({ send: true, recipients });
    setSendModal(false);
  }

  async function del(e, r) {
    e.stopPropagation();
    if (!window.confirm(`Delete proposal ${r.proposal_number}?`)) return;
    try { await api.delete(`/proposals/${r.id}`); toast.success('Deleted'); load(); }
    catch { toast.error('Could not delete'); }
  }
  async function convert(e, r) {
    e.stopPropagation();
    try { const { data } = await api.post(`/proposals/${r.id}/convert-to-invoice`); toast.success('Invoice created'); navigate(`/invoices/${data.id}`); }
    catch (err) { toast.error(err.response?.data?.error || 'Could not convert'); }
  }
  async function convertToJob(e, r) {
    e.stopPropagation();
    try {
      const { data } = await api.post(`/proposals/${r.id}/convert-to-job`);
      toast.success(data.already ? 'Opening the linked job' : 'Job created from proposal');
      navigate(`/jobs/${data.job_id || data.id}`);
    } catch (err) { toast.error(err.response?.data?.error || 'Could not convert to job'); }
  }
  // Void requires the reason + signature collected by VoidDialog. `target` is the
  // proposal being voided (the row from the list, or the one open in the editor).
  async function submitVoid({ reason, signature }) {
    const id = voidRow ? voidRow.id : editId;
    await api.post(`/proposals/${id}/void`, { reason, signature });
    toast.success('Proposal voided');
    setVoidOpen(false); setVoidRow(null);
    if (!voidRow && editing) setEditing(e => ({ ...e, status: 'void' }));
    load();
  }
  function openVoidFromList(e, r) { e.stopPropagation(); setVoidRow(r); setVoidOpen(true); }

  if (!rows) return <SkeletonPage stats={4} />;

  /* ---------------- Editor ---------------- */
  if (editing) {
    const signed = editing.signature;
    const isVoided = editing.status === 'void';
    return (
      <div className="animate-fade-in max-w-4xl">
        <button onClick={closeEditor} className="flex items-center gap-1.5 text-sm text-slate-500 hover:text-slate-800 mb-4">
          <ArrowLeft size={15} /> Back to proposals
        </button>

        <Card className="p-6 space-y-5">
          <div className="flex items-center justify-between gap-3 flex-wrap">
            <h2 className="text-lg font-bold text-slate-900">{editId ? 'Edit Proposal' : 'New Proposal'}</h2>
            {isVoided
              ? <span className="inline-flex items-center gap-1.5 text-sm font-semibold text-rose-700 bg-rose-50 px-3 py-1 rounded-full"><Ban size={15} /> Voided</span>
              : signed && <span className="inline-flex items-center gap-1.5 text-sm font-semibold text-emerald-700 bg-emerald-50 px-3 py-1 rounded-full"><CheckCircle2 size={15} /> Signed by {signed.name}</span>}
          </div>

          {isVoided && (
            <div className="rounded-lg border border-rose-200 bg-rose-50 px-4 py-3">
              <p className="text-sm font-semibold text-rose-800 flex items-center gap-1.5"><Ban size={15} /> This proposal has been voided and is locked.</p>
              {editing.void_reason && <p className="text-sm text-rose-700 mt-1"><span className="font-medium">Reason:</span> {editing.void_reason}</p>}
              {(editing.voided_by || editing.voided_at) && (
                <p className="text-xs text-rose-600/90 mt-1">
                  {editing.voided_by ? `By ${editing.voided_by}` : ''}{editing.voided_by && editing.voided_at ? ' · ' : ''}
                  {editing.voided_at ? new Date(editing.voided_at).toLocaleString() : ''}
                </p>
              )}
              {editing.void_signature && <img src={editing.void_signature} alt="Void signature" className="mt-2 h-16 bg-white rounded border border-rose-200" />}
            </div>
          )}

          <div className="grid sm:grid-cols-2 gap-3">
            <Select label="Customer" value={editing.customer_id} onChange={e => setField('customer_id', e.target.value)}>
              <option value="">Select customer</option>
              {customers.map(c => <option key={c.id} value={c.id}>{c.name}</option>)}
            </Select>
            <Input label="Title" value={editing.title} onChange={e => setField('title', e.target.value)} placeholder="e.g. Rooftop HVAC Replacement — 1577 E 17th St" />
            <Input label="Date" type="date" value={editing.issue_date} onChange={e => setField('issue_date', e.target.value)} />
            <Input label="Valid until" type="date" value={editing.expiry_date} onChange={e => setField('expiry_date', e.target.value)} />
            <Input label="Prepared by" value={editing.prepared_by} onChange={e => setField('prepared_by', e.target.value)} placeholder="Andre D Clarke" />
            <Input label="Service address" value={editing.service_address} onChange={e => setField('service_address', e.target.value)} placeholder="If different from customer" />
          </div>

          {/* Templates (built-in contracts + any the office has saved) */}
          <div className="flex items-center gap-2 flex-wrap text-sm">
            <span className="text-slate-500 flex items-center gap-1"><BookMarked size={14} /> Start from template:</span>
            {BUILTIN_PROPOSAL_TEMPLATES.map(t => (
              <button key={t.id} onClick={() => applyTemplate(t)} title="Built-in contract template"
                className="px-2.5 py-1 rounded-lg border border-blue-200 bg-blue-50 text-blue-700 hover:bg-blue-100">{t.name}</button>
            ))}
            {templates.map(t => (
              <button key={t.id} onClick={() => applyTemplate(t)} className="px-2.5 py-1 rounded-lg border border-slate-200 hover:bg-slate-50 text-slate-700">{t.name}</button>
            ))}
          </div>

          {/* Body — blank contract sheet */}
          <div>
            <label className="block text-sm font-medium text-slate-700 mb-1.5">Contract body</label>
            <p className="text-[11px] text-slate-400 mb-2">Your blank contract sheet — type or paste anything and change the wording however you like. Bold your section titles; they carry through to the PDF. It can be as long as you need.</p>
            <RichTextInput value={editing.body} onChange={v => setField('body', v)} placeholder="Start typing your contract here — scope of work, terms, code path, stipulations, anything…" className="min-h-[460px]" />
          </div>

          {/* Line items */}
          <div>
            <div className="flex items-center justify-between mb-2">
              <label className="text-sm font-medium text-slate-700">Priced items (optional)</label>
              <button onClick={() => setField('items', [...editing.items, emptyItem()])} className="flex items-center gap-1 text-xs font-semibold text-blue-600 hover:text-blue-700"><PlusCircle size={14} /> Add line</button>
            </div>
            <div className="space-y-2">
              {editing.items.map((item, i) => (
                <div key={i} className="grid grid-cols-12 gap-2 items-center">
                  <PriceItemInput className="col-span-12 sm:col-span-6" value={item.description} items={[]} onChange={v => setItem(i, 'description', v)}
                    onPick={(it) => setEditing(e => { const items = [...e.items]; items[i] = { ...items[i], description: it.name || '', unit_price: Number(it.unit_price) || 0 }; return { ...e, items }; })} />
                  <input placeholder="Qty" type="number" min="0" value={item.quantity} onChange={e => setItem(i, 'quantity', e.target.value)} className="col-span-4 sm:col-span-2 px-2.5 py-2 border border-slate-300 rounded-lg text-sm text-right" />
                  <div className="col-span-4 sm:col-span-2 relative">
                    <span className="absolute left-2.5 top-1/2 -translate-y-1/2 text-slate-400 text-sm">$</span>
                    <input placeholder="0.00" type="number" min="0" step="0.01" value={item.unit_price} onChange={e => setItem(i, 'unit_price', e.target.value)} className="w-full pl-6 pr-2 py-2 border border-slate-300 rounded-lg text-sm text-right" />
                  </div>
                  <div className="col-span-3 sm:col-span-1 text-right text-sm font-medium text-slate-700 tabular-nums">{money((Number(item.quantity) || 0) * (Number(item.unit_price) || 0))}</div>
                  <button onClick={() => setField('items', editing.items.filter((_, idx) => idx !== i))} className="col-span-1 text-slate-300 hover:text-red-500 flex justify-center"><MinusCircle size={16} /></button>
                </div>
              ))}
            </div>
            {editing.items.length > 0 && (
              <div className="mt-3 grid grid-cols-2 gap-2 max-w-xs ml-auto text-sm">
                <span className="text-slate-500">Subtotal</span><span className="text-right tabular-nums">{money(subtotal)}</span>
                <span className="text-slate-500 flex items-center gap-1">Discount
                  <input type="number" min="0" max="100" step="0.1" aria-label="Discount percent" value={editing.discount_pct || ''} onChange={e => setField('discount_pct', e.target.value)} placeholder="0" className="w-16 px-2 py-1 border border-slate-300 rounded text-right" />
                  <span>%</span>
                </span><span className="text-right tabular-nums text-emerald-600">{discount ? `−${money(discount)}` : money(0)}</span>
                <span className="text-slate-500 flex items-center gap-1">Tax %
                  <input type="number" step="0.001" value={((Number(editing.tax_rate) || 0) * 100)} onChange={e => setField('tax_rate', (Number(e.target.value) || 0) / 100)} className="w-16 px-2 py-1 border border-slate-300 rounded text-right" />
                </span><span className="text-right tabular-nums">{money(tax)}</span>
                <span className="font-bold text-slate-900">Total</span><span className="text-right font-bold tabular-nums">{money(total)}</span>
              </div>
            )}
          </div>

          {/* Milestones */}
          <div>
            <div className="flex items-center justify-between mb-2">
              <label className="text-sm font-medium text-slate-700">Payment schedule (optional)</label>
              <button onClick={() => setField('milestones', [...editing.milestones, emptyMilestone()])} className="flex items-center gap-1 text-xs font-semibold text-blue-600 hover:text-blue-700"><PlusCircle size={14} /> Add milestone</button>
            </div>
            <div className="space-y-2">
              {editing.milestones.map((m, i) => (
                <div key={i} className="grid grid-cols-12 gap-2 items-center">
                  <input placeholder="e.g. Deposit on signing" value={m.label} onChange={e => setMs(i, 'label', e.target.value)} className="col-span-12 sm:col-span-5 px-2.5 py-2 border border-slate-300 rounded-lg text-sm" />
                  <div className="col-span-4 sm:col-span-2 relative"><input placeholder="%" type="number" value={m.percent} onChange={e => setMs(i, 'percent', e.target.value)} className="w-full px-2.5 py-2 border border-slate-300 rounded-lg text-sm text-right" /><span className="absolute right-2.5 top-1/2 -translate-y-1/2 text-slate-400 text-xs">%</span></div>
                  <div className="col-span-4 sm:col-span-2 relative"><span className="absolute left-2.5 top-1/2 -translate-y-1/2 text-slate-400 text-sm">$</span><input placeholder="or amount" type="number" value={m.amount} onChange={e => setMs(i, 'amount', e.target.value)} className="w-full pl-6 pr-2 py-2 border border-slate-300 rounded-lg text-sm text-right" /></div>
                  <input type="date" value={m.due} onChange={e => setMs(i, 'due', e.target.value)} className="col-span-3 sm:col-span-2 px-2 py-2 border border-slate-300 rounded-lg text-sm" />
                  <button onClick={() => setField('milestones', editing.milestones.filter((_, idx) => idx !== i))} className="col-span-1 text-slate-300 hover:text-red-500 flex justify-center"><MinusCircle size={16} /></button>
                </div>
              ))}
              <p className="text-[11px] text-slate-400">Set a percentage <em>or</em> a fixed amount per milestone. Percentages are of the total above.</p>
            </div>
          </div>

          {/* Actions */}
          <div className="flex flex-wrap items-center gap-2 pt-3 border-t border-slate-100">
            {!isVoided && <Btn onClick={() => save()} loading={busy === 'save'}><Save size={15} /> Save</Btn>}
            {!isVoided && <Btn variant="outline" onClick={() => save({ send: true })} loading={busy === 'save'}><Send size={15} /> Save &amp; Send</Btn>}
            <div className="flex-1" />
            {!isVoided && <Btn variant="ghost" onClick={saveAsTemplate}><BookMarked size={15} /> Save as template</Btn>}
            {editId && !isVoided && <Btn variant="outline" onClick={(e) => convertToJob(e, { id: editId })}><Briefcase size={15} /> Convert to job</Btn>}
            <Btn variant="outline" onClick={previewAsCustomer}><Eye size={15} /> Preview as customer</Btn>
            {!isVoided && <Btn variant="outline" onClick={openSendModal}><Mail size={15} /> Send as PDF</Btn>}
            <Btn variant="outline" onClick={doDownload}><Download size={15} /> PDF</Btn>
            <Btn variant="outline" onClick={doPrint}><Printer size={15} /> Print</Btn>
            {editId && !isVoided && <Btn variant="danger" onClick={() => { setVoidRow(null); setVoidOpen(true); }}><Ban size={15} /> Void</Btn>}
          </div>
        </Card>

        <VoidDialog
          open={voidOpen}
          onClose={() => { setVoidOpen(false); setVoidRow(null); }}
          docLabel={`proposal ${voidRow?.proposal_number || editing.proposal_number || ''}`.trim()}
          onConfirm={submitVoid}
        />

        <Modal open={!!custPreview} onClose={() => setCustPreview(null)} title="Preview as customer" subtitle="Exactly what the customer sees on this proposal" size="xl">
          <iframe title="proposal preview" srcDoc={custPreview || ''} className="w-full h-[70vh] rounded-lg border border-slate-200 bg-white" />
        </Modal>

        <Modal open={sendModal} onClose={() => setSendModal(false)} title="Send proposal as PDF" subtitle="The branded PDF is attached to the email." size="md">
          <div className="space-y-4">
            <div>
              <label className="block text-xs font-semibold uppercase tracking-wide text-slate-400 mb-1.5">Goes to the customer</label>
              <div className="flex items-center gap-2 rounded-lg border border-slate-200 bg-slate-50 px-3 py-2.5">
                <Mail size={15} className="text-slate-400 shrink-0" />
                <span className="text-sm font-medium text-slate-800 truncate">{currentCustomer.name || 'Customer'}</span>
                <span className="text-sm text-slate-500 truncate">&lt;{currentCustomer.email}&gt;</span>
              </div>
            </div>

            <div>
              <label className="block text-xs font-semibold uppercase tracking-wide text-slate-400 mb-1.5">Also send to (optional)</label>
              {extraEmails.length > 0 && (
                <div className="flex flex-wrap gap-1.5 mb-2">
                  {extraEmails.map(e => (
                    <span key={e} className="inline-flex items-center gap-1 rounded-full bg-blue-50 text-blue-700 text-xs font-medium pl-2.5 pr-1 py-1">
                      {e}
                      <button type="button" onClick={() => removeEmail(e)} className="rounded-full hover:bg-blue-100 p-0.5"><X size={12} /></button>
                    </span>
                  ))}
                </div>
              )}
              <div className="flex gap-2">
                <Input
                  type="email"
                  placeholder="name@example.com"
                  value={emailDraft}
                  onChange={e => setEmailDraft(e.target.value)}
                  onKeyDown={e => { if (e.key === 'Enter' || e.key === ',') { e.preventDefault(); addEmail(); } }}
                  className="flex-1"
                />
                <Btn variant="outline" type="button" onClick={addEmail}><Plus size={15} /> Add</Btn>
              </div>
              <p className="text-[11px] text-slate-400 mt-1.5">Press Enter to add each address. They're copied on the same email.</p>
            </div>

            <div className="flex justify-end gap-2 pt-1">
              <Btn variant="ghost" type="button" onClick={() => setSendModal(false)}>Cancel</Btn>
              <Btn onClick={confirmSend} loading={busy === 'send'}><Send size={15} /> Send</Btn>
            </div>
          </div>
        </Modal>
      </div>
    );
  }

  /* ---------------- List ---------------- */
  return (
    <div className="animate-fade-in">
      <PageHeader title="Proposals" subtitle={`${rows.length} contracts`} icon={<FileSignature size={20} />}>
        <Btn variant="outline" onClick={() => setTplModal(true)}><BookMarked size={15} /> Templates</Btn>
        <Btn onClick={openNew}><Plus size={16} /> New Proposal</Btn>
      </PageHeader>

      <div className="grid grid-cols-2 lg:grid-cols-4 gap-4 mb-6">
        <StatCard label="Total" value={stats.total} icon={<FileSignature size={18} />} color="blue" />
        <StatCard label="Signed" value={stats.signed} icon={<CheckCircle2 size={18} />} color="green" />
        <StatCard label="Awaiting signature" value={stats.pending} icon={<Send size={18} />} color="orange" />
        <StatCard label="Signed value" value={stats.value} prefix="$" decimals={0} icon={<FileText size={18} />} color="purple" />
      </div>

      <SearchInput className="mb-4" value={search} onChange={e => setSearch(e.target.value)} placeholder="Search by number, title or customer…" icon={<Search size={16} />} />

      <Card className="overflow-hidden">
        {filtered.length === 0 ? (
          <Empty icon={<FileSignature size={28} />} title={search ? 'No matching proposals' : 'No proposals yet'}
            message={search ? 'Try a different search.' : 'Draft a professional contract with scope, pricing and terms — the customer can sign it online.'}
            action={!search && <Btn onClick={openNew}><Plus size={16} /> New Proposal</Btn>} />
        ) : (
          <Table head={[{ label: 'Number' }, { label: 'Title' }, { label: 'Customer' }, { label: 'Amount', align: 'right' }, { label: 'Status', align: 'right' }, { label: '', align: 'right' }]}>
            {filtered.map(r => (
              <Row key={r.id} onClick={() => openEdit(r)}>
                <Cell><span className="font-semibold text-slate-800">{r.proposal_number}</span></Cell>
                <Cell><span className="text-sm text-slate-700">{r.title || <span className="text-slate-300">—</span>}</span></Cell>
                <Cell><span className="text-sm text-slate-600">{r.customer_name || '—'}</span></Cell>
                <Cell align="right"><span className="text-sm font-semibold text-slate-800">{money(r.total)}</span></Cell>
                <Cell align="right"><Badge status={r.status} /></Cell>
                <Cell align="right">
                  <div className="flex items-center justify-end gap-1">
                    <button onClick={e => convertToJob(e, r)} title="Convert to job" className="text-slate-400 hover:text-blue-600 p-1.5 hover:bg-blue-50 rounded-lg"><Briefcase size={15} /></button>
                    {r.status === 'accepted' && <button onClick={e => convert(e, r)} title="Convert to invoice" className="text-slate-400 hover:text-emerald-600 p-1.5 hover:bg-emerald-50 rounded-lg"><FileText size={15} /></button>}
                    {r.status !== 'void' && <button onClick={e => openVoidFromList(e, r)} title="Void (reason + signature required)" className="text-slate-400 hover:text-rose-600 p-1.5 hover:bg-rose-50 rounded-lg"><Ban size={15} /></button>}
                    <button onClick={e => del(e, r)} title="Delete" className="text-slate-400 hover:text-red-500 p-1.5 hover:bg-red-50 rounded-lg"><Trash2 size={15} /></button>
                  </div>
                </Cell>
              </Row>
            ))}
          </Table>
        )}
      </Card>

      <VoidDialog
        open={voidOpen && !!voidRow}
        onClose={() => { setVoidOpen(false); setVoidRow(null); }}
        docLabel={`proposal ${voidRow?.proposal_number || ''}`.trim()}
        onConfirm={submitVoid}
      />

      <TemplatesModal open={tplModal} onClose={() => setTplModal(false)} templates={templates} refresh={load} />
    </div>
  );
}

function TemplatesModal({ open, onClose, templates, refresh }) {
  const [busy, setBusy] = useState('');
  async function del(t) {
    if (!window.confirm(`Delete template "${t.name}"?`)) return;
    setBusy(t.id);
    try { await api.delete(`/proposals/templates/${t.id}`); toast.success('Template deleted'); refresh(); }
    catch { toast.error('Could not delete'); }
    finally { setBusy(''); }
  }
  return (
    <Modal open={open} onClose={onClose} title="Proposal templates" subtitle="Reusable terms you can start a proposal from">
      {templates.length === 0 ? (
        <p className="text-sm text-slate-500 py-4">No templates yet. When editing a proposal, click <strong>Save as template</strong> to save its wording, items and payment schedule for reuse.</p>
      ) : (
        <div className="divide-y divide-slate-100">
          {templates.map(t => (
            <div key={t.id} className="flex items-center justify-between py-3">
              <div className="min-w-0">
                <p className="text-sm font-semibold text-slate-800">{t.name}</p>
                <p className="text-xs text-slate-400">{(t.items || []).length} item(s) · {(t.milestones || []).length} milestone(s)</p>
              </div>
              <button onClick={() => del(t)} disabled={busy === t.id} className="text-slate-400 hover:text-red-500 p-1.5 hover:bg-red-50 rounded-lg disabled:opacity-40"><Trash2 size={15} /></button>
            </div>
          ))}
        </div>
      )}
    </Modal>
  );
}
