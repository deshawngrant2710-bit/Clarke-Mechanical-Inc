// Extract structured invoice fields from a vendor-invoice PDF using Gemini
// (same GEMINI_API_KEY as the rest of the app). Returns best-effort data that a
// human confirms before the bill counts as owed.
const round2 = (n) => Math.round((Number(n) || 0) * 100) / 100;

const PROMPT = `You are reading a vendor's invoice/bill (PDF). Extract the billing details.
Return ONLY a JSON object with these keys:
- vendor_name: the company that SENT the invoice (the biller), as a string
- invoice_number: the invoice/bill number as a string, or null
- amount: the TOTAL AMOUNT DUE as a plain number (no currency symbol). Use the final total/balance due, not a subtotal.
- bill_date: invoice date in YYYY-MM-DD, or null
- due_date: payment due date in YYYY-MM-DD, or null
- line_items: array of { description: string, amount: number } for the main line items (max 12), or []
If a field is not present, use null. Do not guess the total — use the number labeled total/balance due/amount due.`;

// pdfBase64: standard base64 string of the PDF bytes.
async function extractInvoice(pdfBase64) {
  const apiKey = process.env.GEMINI_API_KEY;
  if (!apiKey) throw new Error('GEMINI_API_KEY is not set');
  const body = {
    contents: [{ role: 'user', parts: [{ text: PROMPT }, { inlineData: { mimeType: 'application/pdf', data: pdfBase64 } }] }],
    generationConfig: { temperature: 0, responseMimeType: 'application/json' },
  };
  const model = process.env.GEMINI_MODEL || 'gemini-flash-latest';
  const fallback = process.env.GEMINI_FALLBACK_MODEL || 'gemini-flash-lite-latest';
  const call = (m) => fetch(`https://generativelanguage.googleapis.com/v1beta/models/${m}:generateContent?key=${apiKey}`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body),
  });

  let r = await call(model);
  if (!r.ok && (r.status === 404 || r.status === 429 || r.status >= 500)) r = await call(fallback);
  if (!r.ok) throw new Error(`Gemini error (${r.status})`);
  const data = await r.json();
  const text = data.candidates?.[0]?.content?.parts?.map(p => p.text).join('') || '';
  let parsed;
  try { parsed = JSON.parse(text); }
  catch { const m = text.match(/\{[\s\S]*\}/); parsed = m ? JSON.parse(m[0]) : {}; }

  return {
    vendor_name: parsed.vendor_name ? String(parsed.vendor_name).trim() : null,
    invoice_number: parsed.invoice_number ? String(parsed.invoice_number).trim() : null,
    amount: parsed.amount != null ? round2(parsed.amount) : 0,
    bill_date: parsed.bill_date || null,
    due_date: parsed.due_date || null,
    line_items: Array.isArray(parsed.line_items)
      ? parsed.line_items.slice(0, 12).map(li => ({ description: String(li.description || '').slice(0, 200), amount: round2(li.amount) }))
      : [],
  };
}

// --- read ANY document that lands in the office inbox ------------------------------
// Decides what it is (invoice / statement / estimate / receipt / credit / not a
// billing document) and pulls out the details. Works on a PDF, on the email's own
// text, or both.
const DOC_PROMPT = `You are the bookkeeper for Clarke Mechanical Inc., an HVAC and boiler contractor in New York.
A document or email arrived in the office inbox. Read it carefully, decide what it is, and extract the details.
Return ONLY a JSON object with these keys:
- doc_type: exactly one of
    "invoice"   – a bill from a supplier/vendor for goods or services that Clarke Mechanical has to pay
    "statement" – an account statement (a balance and/or a list of open invoices)
    "estimate"  – a quote, price quote, bid or proposal FROM a supplier
    "receipt"   – confirmation that Clarke Mechanical already paid (payment receipt, paid invoice, order receipt showing payment)
    "credit"    – a credit memo or refund issued to Clarke Mechanical
    "other"     – anything else: marketing, newsletters, catalogs, spec sheets, shipping/tracking notices or packing slips without prices, warranty forms, job photos, personal mail, etc.
- issued_by_us: true if the document was issued BY Clarke Mechanical to one of its own customers (our own invoice/estimate/receipt), otherwise false
- vendor_name: the company that issued the document, or null
- invoice_number: the invoice / statement / quote / receipt number as a string, or null
- amount: a plain number, no currency symbol. invoice → total amount due; statement → total balance due; estimate → quoted total; receipt → amount paid; credit → credit amount. 0 if not shown.
- bill_date: the document date as YYYY-MM-DD, or null
- due_date: the payment due date as YYYY-MM-DD, or null
- line_items: array of { description: string, amount: number } for the main lines (max 12), or []
- summary: one short sentence (max 140 characters) saying what this is
- confidence: "high", "medium" or "low"
Rules: Do not guess a total — use the figure labelled total / balance due / amount due / amount paid. If you are not sure it is a billing document, answer "other". A document addressed/billed TO Clarke Mechanical is not issued by us.`;

const DOC_TYPES = ['invoice', 'statement', 'estimate', 'receipt', 'credit', 'other'];

async function readDocument({ pdfBase64 = null, text = '', subject = '', from = '' } = {}) {
  const apiKey = process.env.GEMINI_API_KEY;
  if (!apiKey) throw new Error('GEMINI_API_KEY is not set');
  const parts = [{ text: `${DOC_PROMPT}\n\nEmail it came in — From: ${String(from).slice(0, 200)} | Subject: ${String(subject).slice(0, 300)}${text ? `\n\nEmail text:\n${String(text).slice(0, 6000)}` : ''}` }];
  if (pdfBase64) parts.push({ inlineData: { mimeType: 'application/pdf', data: pdfBase64 } });
  const body = { contents: [{ role: 'user', parts }], generationConfig: { temperature: 0, responseMimeType: 'application/json' } };
  const model = process.env.GEMINI_MODEL || 'gemini-flash-latest';
  const fallback = process.env.GEMINI_FALLBACK_MODEL || 'gemini-flash-lite-latest';
  const call = (m) => fetch(`https://generativelanguage.googleapis.com/v1beta/models/${m}:generateContent?key=${apiKey}`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body),
  });
  let r = await call(model);
  if (!r.ok && (r.status === 404 || r.status === 429 || r.status >= 500)) r = await call(fallback);
  if (!r.ok) throw new Error(`Gemini error (${r.status})`);
  const data = await r.json();
  const out = data.candidates?.[0]?.content?.parts?.map(p => p.text).join('') || '';
  let p;
  try { p = JSON.parse(out); }
  catch { const m = out.match(/\{[\s\S]*\}/); p = m ? JSON.parse(m[0]) : null; }
  if (!p || typeof p !== 'object') throw new Error('The AI reply could not be read');
  const isDate = (d) => (typeof d === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(d) ? d : null);
  return {
    doc_type: DOC_TYPES.includes(p.doc_type) ? p.doc_type : 'other',
    issued_by_us: p.issued_by_us === true,
    vendor_name: p.vendor_name ? String(p.vendor_name).trim().slice(0, 120) : null,
    invoice_number: p.invoice_number ? String(p.invoice_number).trim().slice(0, 60) : null,
    amount: p.amount != null ? round2(p.amount) : 0,
    bill_date: isDate(p.bill_date), due_date: isDate(p.due_date),
    line_items: Array.isArray(p.line_items)
      ? p.line_items.slice(0, 12).map(li => ({ description: String(li?.description || '').slice(0, 200), amount: round2(li?.amount) }))
      : [],
    summary: p.summary ? String(p.summary).slice(0, 160) : null,
    confidence: ['high', 'medium', 'low'].includes(p.confidence) ? p.confidence : 'low',
  };
}

module.exports = { extractInvoice, readDocument };
