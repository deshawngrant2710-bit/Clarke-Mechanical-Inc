// Quo (formerly OpenPhone) webhook receiver. Turns a completed Sona call into a
// pending service request (job) in the app, matching an existing customer by phone
// or creating a new one. Guarded by a shared secret in the URL (?key=QUO_WEBHOOK_KEY)
// so it works without depending on Quo's signature format.
//
// Register the webhook once (needs your Quo API key), pointing at:
//   https://YOUR-API/api/quo/call-summary?key=YOUR_QUO_WEBHOOK_KEY
// event: call.summary.completed
const express = require('express');
const { v4: uuid } = require('uuid');
const { list, create, findOne, findWhere } = require('../lib/db');
const { toE164 } = require('../lib/sms');
const { notify } = require('../lib/notify');

const router = express.Router();

// Secret guard. 404 when unconfigured so the endpoint is invisible until set up.
router.use((req, res, next) => {
  const key = process.env.QUO_WEBHOOK_KEY;
  if (!key) return res.status(404).json({ error: 'Not found' });
  if ((req.query.key || req.headers['x-quo-key'] || '') !== key) return res.status(401).json({ error: 'Unauthorized' });
  next();
});

// Pull the summary object out of whatever envelope Quo sends.
function extractSummary(body) {
  return body?.data?.object || body?.data || body || {};
}

// Flatten all Sona job result fields into { normalizedKey: value }.
function jobFields(summary) {
  const out = {};
  for (const job of (summary.jobs || [])) {
    for (const field of (job?.result?.data || [])) {
      if (field && field.name != null) out[String(field.name).toLowerCase().trim()] = field.value;
    }
  }
  return out;
}

// Find the first field whose key contains any of the given substrings.
function pick(fields, needles) {
  for (const [k, v] of Object.entries(fields)) {
    if (v == null || v === '') continue;
    if (needles.some(n => k.includes(n))) return String(v).trim();
  }
  return null;
}

// (718) 555-0101 from +17185550101 — used to label a caller who gave no name.
function prettyPhone(p) {
  const d = String(p || '').replace(/\D/g, '').replace(/^1(?=\d{10}$)/, '');
  return d.length === 10 ? `(${d.slice(0, 3)}) ${d.slice(3, 6)}-${d.slice(6)}` : String(p || '');
}

// The caller's own number (caller ID), from the call record Quo already sent us.
async function callerIdFor(callId) {
  if (!callId) return null;
  try {
    const c = (await findWhere('comm_calls', 'quo_id', callId))[0];
    return c && c.direction !== 'out' ? (c.contact || c.from || null) : null;
  } catch { return null; }
}

function toText(arr) {
  if (!arr) return '';
  return (Array.isArray(arr) ? arr : [arr]).filter(Boolean).map(String).join(' ');
}

// POST /api/quo/call-summary — Sona/AI call finished; create a pending service request.
router.post('/call-summary', async (req, res) => {
  try {
    const summary = extractSummary(req.body);
    const callId = summary.callId || summary.id || null;

    // Only act on completed summaries (ignore in-progress/failed pings).
    if (summary.status && summary.status !== 'completed') return res.json({ ok: true, ignored: 'not completed' });

    // Idempotency: never create two requests (or two message notes) for the same call.
    if (callId) {
      const existing = (await list('jobs')).find(j => j.sona_call_id === callId);
      if (existing) return res.json({ ok: true, duplicate: true, jobId: existing.id });
      const existingTask = (await list('tasks')).find(t => t.sona_call_id === callId);
      if (existingTask) return res.json({ ok: true, duplicate: true, taskId: existingTask.id });
    }

    const fields = jobFields(summary);
    const nameGiven = pick(fields, ['name']);
    // The number the caller gave; if they gave none, fall back to their caller ID.
    const phoneRaw = pick(fields, ['phone', 'callback', 'number', 'mobile', 'cell']) || await callerIdFor(callId);
    const phone = phoneRaw ? (toE164(phoneRaw) || phoneRaw) : null;
    const email = pick(fields, ['email']);
    // Never file anyone as a bare "Phone caller": use their name, or else their number.
    const name = nameGiven || (phone ? `Caller ${prettyPhone(phone)}` : 'Unknown caller');
    const address = pick(fields, ['address', 'location']);
    const problem = pick(fields, ['problem', 'issue', 'reason', 'describe', 'need', 'work', 'repair']);
    const preferred = pick(fields, ['time', 'window', 'when', 'preferred', 'day', 'schedule']);
    const urgent = String(pick(fields, ['emergency', 'urgent']) || '').toLowerCase();
    const isUrgent = urgent === 'true' || urgent === 'yes';

    // Build a readable description from the AI summary + captured details.
    const bullets = toText(summary.summary);
    const nextSteps = toText(summary.nextSteps);
    const descParts = [];
    if (problem) descParts.push(problem);
    if (bullets) descParts.push(`Call summary: ${bullets}`);
    if (preferred) descParts.push(`Preferred time: ${preferred}`);
    if (nextSteps) descParts.push(`Next steps: ${nextSteps}`);
    const description = descParts.join('\n').slice(0, 4000) || 'Captured from an AI phone call.';

    // ── Decide: real service request, or just a message/callback? ──────────────
    // Only genuine service calls should become a customer + pending request.
    // Message-only calls (voicemail, callback, general question) become an office
    // To-Do note instead — so we never create a customer for someone who just
    // wanted to leave a message.
    const intentHint = (pick(fields, [
      'intent', 'call type', 'calltype', 'call_type', 'purpose', 'request type',
      'requesttype', 'type of call', 'category', 'reason for call',
    ]) || '').toLowerCase();
    const scanText = [intentHint, problem || '', bullets || ''].join(' ').toLowerCase();
    const SERVICE_SIGNAL = /(service|repair|fix|install|replace|maintenance|tune ?up|estimate|quote|appointment|book|schedul|no heat|no cool|no ac|not working|broke|leak|boiler|furnace|heat ?pump|thermostat|clog|drain|inspection|emergenc)/;
    const MESSAGE_ONLY = /(leave (a |an )?message|left (a |an )?message|just (a |an )?message|voicemail|call ?back|callback|return (my|the|their|his|her) call|wants? a call|general (question|inquiry|info)|had a question|wrong number|just checking|follow ?up on)/;
    const hasService = SERVICE_SIGNAL.test(scanText);
    const messageOnly = !hasService && (MESSAGE_ONLY.test(scanText) || !problem);

    if (messageOnly) {
      // Not a service request — just a message/callback/question. Sona does NOT
      // create a customer or a pipeline lead for these; it drops an office To-Do
      // so someone can follow up, and nothing clutters Customers or the Pipeline.
      const contact = [phone, email].filter(Boolean).join(' · ');
      const task = await create('tasks', uuid(), {
        title: `Phone message: ${name}${phone ? ` (${phone})` : ''}`.slice(0, 140),
        notes: [contact ? `Contact: ${contact}` : null, description].filter(Boolean).join('\n').slice(0, 4000),
        assigned_to: null, customer_id: null, job_id: null, job_title: null, invoice_id: null,
        due_date: new Date().toISOString().slice(0, 10), remind_at: null,
        priority: 'normal', recurrence: 'none', comments: [],
        status: 'open', created_by: 'Sona', created_at: new Date().toISOString(), completed_at: null,
        sona_call_id: callId,
      });
      notify({ type: 'task', title: 'Phone message', body: `${name} left a message${phone ? ` (${phone})` : ''} — follow up`, link: '/tasks' });
      return res.json({ ok: true, task: true, taskId: task.id });
    }

    // Match an existing customer by email or phone; otherwise create one.
    let customer = null;
    if (email) customer = await findOne('customers', 'email', email).catch(() => null);
    if (!customer && phone) {
      const target = toE164(phone);
      customer = (await list('customers')).find(c => c.phone && toE164(c.phone) === target) || null;
    }
    // A caller who left no name AND no way to reach them is not a customer record —
    // creating one just clutters Customers with empty "Phone caller" entries. File an
    // office To-Do with the call summary instead (the call itself is in Messages & Calls).
    if (!customer && !nameGiven && !phone && !email) {
      const task = await create('tasks', uuid(), {
        title: `Phone request — caller left no name or number${isUrgent ? ' (URGENT)' : ''}`,
        notes: [description, 'No contact details were captured. Check Messages & Calls for this call to find the number.'].join('\n').slice(0, 4000),
        assigned_to: null, customer_id: null, job_id: null, job_title: null, invoice_id: null,
        due_date: new Date().toISOString().slice(0, 10), remind_at: null,
        priority: isUrgent ? 'high' : 'normal', recurrence: 'none', comments: [],
        status: 'open', created_by: 'Sona', created_at: new Date().toISOString(), completed_at: null,
        sona_call_id: callId,
      });
      notify({ type: isUrgent ? 'urgent' : 'task', title: isUrgent ? 'Urgent phone request — no contact details' : 'Phone request — no contact details', body: (problem || 'A caller asked for service but left no name or number').slice(0, 140), link: '/tasks' });
      return res.json({ ok: true, task: true, taskId: task.id, noContact: true });
    }
    if (!customer) {
      customer = await create('customers', uuid(), {
        name, email: email || null, phone: phone || null,
        address: address || null, city: null, state: null, zip: null,
        notes: 'Created from an AI phone call (Sona).',
      });
    }

    const job = await create('jobs', uuid(), {
      title: (problem || `Phone request from ${name}`).slice(0, 140),
      description,
      customer_id: customer.id,
      technician_id: null,
      status: 'pending',
      priority: isUrgent ? 'high' : 'normal',
      job_type: 'Phone Request (Sona)',
      scheduled_date: null,
      scheduled_time: null,
      booking_window: null,
      completed_date: null,
      address: address || customer.address || null,
      sona_call_id: callId,
      source: 'sona',
      notes: `Captured from an AI phone call via Sona${isUrgent ? ' — caller indicated URGENT/emergency' : ''}. Review and confirm with the customer.`,
    });

    notify({ type: isUrgent ? 'urgent' : 'request', title: isUrgent ? 'Urgent AI phone request' : 'New AI phone request', body: `${name}: ${(problem || 'Phone request').slice(0, 120)}`, link: `/jobs/${job.id}` });
    res.json({ ok: true, jobId: job.id, customerId: customer.id, urgent: isUrgent });
  } catch (e) {
    console.error('[quo] call-summary webhook failed:', e.message);
    // Return 200 so Quo does not hammer retries on a parse issue; we've logged it.
    res.json({ ok: false, error: 'processing_error' });
  }
});

module.exports = router;
