const express = require('express');
const { todayNY, isoNY } = require('../lib/dates');
const { v4: uuid } = require('uuid');
const { db, list, getById, create, update, remove, findWhere, nameMap } = require('../lib/db');
const { authMiddleware, requireStaff, requireRole } = require('../middleware/auth');
const { render, sendMail } = require('../lib/email');
const { notifyCustomerBySms } = require('../lib/sms');
const { runAppointmentReminders } = require('../lib/reminders');
const settings = require('../lib/settings');

const jobClock = require('../lib/jobClock');
const router = express.Router();
router.use(authMiddleware, requireStaff);

// Friendly date/time for text messages, e.g. "Tue, Aug 12 at 8:00 AM–12:00 PM".
function apptWhen(job) {
  if (!job.scheduled_date) return '';
  let when = new Date(job.scheduled_date + 'T00:00:00').toLocaleDateString('en-US', { weekday: 'short', month: 'short', day: 'numeric' });
  if (job.booking_window) when += ` (${job.booking_window})`;
  else if (job.scheduled_time) when += ` at ${job.scheduled_time}`;
  return when;
}

// Auto-prepare a DRAFT invoice from a completed job's parts & labor (parts logged
// during the visit; a "Labor" line is just a part the tech adds). If the job came
// from an estimate and nothing was logged, fall back to the quote's line items so
// the office starts from the approved amount. Never creates a second invoice.
async function maybeAutoInvoice(job, prevStatus) {
  try {
    if (require('../lib/diagContext').isBotRecord(job)) return; // health-bot job: no invoices, points or customer notices
    if (!job || job.status !== 'completed' || prevStatus === 'completed') return;
    const existing = await findWhere('invoices', 'job_id', job.id);
    if (existing.length) return; // already has an invoice
    let items = (job.parts || []).map(p => ({
      description: p.name, quantity: Number(p.quantity) || 1, unit_price: Number(p.unit_price) || 0,
    }));
    if (!items.length && job.quote_id) {
      const quote = await getById('quotes', job.quote_id);
      if (quote?.items?.length) items = quote.items.map(i => ({ description: i.description, quantity: i.quantity, unit_price: i.unit_price }));
    }
    const rate = Number(await settings.get('default_tax_rate')) || 0.0875;
    const lineItems = items.map(i => ({
      id: uuid(), description: i.description || 'Item', quantity: Number(i.quantity) || 0,
      unit_price: Number(i.unit_price) || 0, total: (Number(i.quantity) || 0) * (Number(i.unit_price) || 0),
    }));
    const subtotal = lineItems.reduce((s, i) => s + i.total, 0);
    const tax_amount = subtotal * rate;
    const all = await list('invoices');
    const seq = all.filter(x => (x.invoice_number || '').startsWith('CL-')).length + 1;
    const invoice_number = `CL-${String(seq).padStart(4, '0')}`;
    await create('invoices', uuid(), {
      invoice_number, customer_id: job.customer_id || null, job_id: job.id, status: 'draft',
      issue_date: todayNY(), due_date: null,
      subtotal, tax_rate: rate, tax_amount, total: subtotal + tax_amount,
      notes: `Auto-prepared from job ${job.title || ''}`.trim(), items: lineItems,
      auto_prepared: true,
    });
  } catch (e) {
    console.error('[jobs] auto-invoice failed:', e.message);
  }
}

// When a job is completed, credit "Job Successfully Closed" (30) to the leads
// agent who originally generated this customer (if any). Deduped per job.
async function maybeAwardLeadPoints(job, prevStatus) {
  try {
    if (require('../lib/diagContext').isBotRecord(job)) return; // health-bot job: no invoices, points or customer notices
    if (!job || job.status !== 'completed' || prevStatus === 'completed' || !job.customer_id) return;
    const customer = await getById('customers', job.customer_id);
    if (!customer?.source_agent_id) return;
    const { awardPoints } = require('../lib/points');
    await awardPoints({ agentId: customer.source_agent_id, agentName: customer.source_agent_name || null,
      type: 'job_closed', customerId: customer.id, customerName: customer.name,
      source: 'auto', relatedId: job.id, createdBy: 'System' });
  } catch (e) { console.error('[points] job-closed award failed:', e.message); }
}

// Auto-email the customer when a job crosses into "scheduled" or "completed".
async function notifyOnStatusChange(job, prevStatus) {
  try {
    if (require('../lib/diagContext').isBotRecord(job)) return; // health-bot job: no invoices, points or customer notices
    if (!job.customer_id || job.status === prevStatus) return;
    const map = { scheduled: 'job_confirmation', completed: 'job_completed' };
    const type = map[job.status];
    if (!type) return;
    const customer = await getById('customers', job.customer_id);
    const tech = job.technician_id ? await getById('users', job.technician_id) : null;
    if (customer?.email) {
      const entity = { ...job, customer_name: customer.name, technician_name: tech?.name };
      const { subject, html } = await render(type, entity);
      await sendMail({ type, to: customer.email, toName: customer.name, subject, html, relatedId: job.id, customerId: job.customer_id, sentBy: 'Automated' });
    }
    // Text an appointment confirmation when a visit is scheduled.
    if (job.status === 'scheduled') {
      const biz = (await settings.get('business_name')) || 'Clarke Mechanical';
      const when = apptWhen(job);
      await notifyCustomerBySms(customer, `${biz}: your appointment for "${job.title}" is confirmed${when ? ` for ${when}` : ''}. Reply STOP to opt out.`);
    }
  } catch (e) { console.error('[jobs] notify failed:', e.message); }
}

// List jobs with customer_name + technician_name attached.
router.get('/', async (req, res) => {
  const [jobs, customers, users] = await Promise.all([list('jobs'), nameMap('customers'), nameMap('users')]);
  const rows = jobs
    .map(j => ({ ...j, customer_name: customers[j.customer_id] || null, technician_name: users[j.technician_id] || null }))
    .sort((a, b) => (b.created_at || '').localeCompare(a.created_at || ''));
  res.json(rows);
});

// Build a single-line address string for a customer/job.
function fullAddress(job, customer) {
  const parts = [job.address || customer?.address, customer?.city, customer?.state, customer?.zip].filter(Boolean);
  return parts.join(', ');
}

// Geocode via OpenStreetMap Nominatim (free, no key). Results cached on the customer
// record so we only ever look up each address once. Rate-limited to be a good citizen.
async function geocode(address) {
  if (!address) return null;
  try {
    const url = `https://nominatim.openstreetmap.org/search?format=json&limit=1&q=${encodeURIComponent(address)}`;
    const r = await fetch(url, { headers: { 'User-Agent': 'ClarkeMechanicalCRM/1.0 (dispatch route map)' } });
    if (!r.ok) return null;
    const data = await r.json();
    if (!data?.length) return null;
    return { lat: Number(data[0].lat), lng: Number(data[0].lon) };
  } catch (e) { console.error('[jobs] geocode failed:', e.message); return null; }
}
const sleep = (ms) => new Promise(r => setTimeout(r, ms));

// GET /jobs/route/list?date=YYYY-MM-DD — the day's route with map coordinates.
router.get('/route/list', async (req, res) => {
  const date = req.body?.date || req.query.date || todayNY();
  const [allJobs, customers, users] = await Promise.all([list('jobs'), list('customers'), nameMap('users')]);
  const custById = Object.fromEntries(customers.map(c => [c.id, c]));
  let dayJobs = allJobs.filter(j => j.scheduled_date === date && j.status !== 'cancelled');
  // Technicians only see their own stops.
  if (req.user.role === 'technician') dayJobs = dayJobs.filter(j => j.technician_id === req.user.id);
  dayJobs.sort((a, b) => (a.scheduled_time || '99').localeCompare(b.scheduled_time || '99'));

  const out = [];
  for (const j of dayJobs) {
    const customer = custById[j.customer_id];
    const address = fullAddress(j, customer);
    let lat = null, lng = null;
    if (address && customer) {
      if (customer.geo_address === address && customer.geo_lat != null) {
        lat = customer.geo_lat; lng = customer.geo_lng;
      } else {
        const g = await geocode(address);
        if (g) {
          lat = g.lat; lng = g.lng;
          try { await update('customers', customer.id, { geo_address: address, geo_lat: g.lat, geo_lng: g.lng }); } catch {}
          await sleep(1100); // Nominatim asks for <=1 req/sec
        }
      }
    }
    out.push({
      id: j.id, title: j.title, status: j.status, priority: j.priority,
      scheduled_time: j.scheduled_time || null, job_type: j.job_type || null,
      customer_name: customer?.name || null, customer_phone: customer?.phone || null,
      technician_name: users[j.technician_id] || null, address, lat, lng,
    });
  }
  res.json({ date, jobs: out });
});

router.get('/:id', async (req, res) => {
  const job = await getById('jobs', req.params.id);
  if (!job) return res.status(404).json({ error: 'Job not found' });
  const [customer, tech, photos, parts, allUsers] = await Promise.all([
    job.customer_id ? getById('customers', job.customer_id) : null,
    job.technician_id ? getById('users', job.technician_id) : null,
    findWhere('job_photos', 'job_id', req.params.id),
    findWhere('job_parts', 'job_id', req.params.id),
    list('users'),
  ]);
  const userName = Object.fromEntries(allUsers.map(u => [u.id, u.name]));
  const addlIds = Array.isArray(job.additional_technician_ids) ? job.additional_technician_ids : [];
  res.json({
    ...job,
    customer_name: customer?.name || null,
    customer_phone: customer?.phone || null,
    customer_email: customer?.email || null,
    technician_name: tech?.name || null,
    additional_technician_ids: addlIds,
    additional_technician_names: addlIds.map(id => userName[id]).filter(Boolean),
    // New builds get a small thumbnail per photo (the full picture loads when tapped),
    // which makes the job open in a fraction of the time on a weak signal. Older app
    // builds don't know about thumbnails, so they still get the full pictures.
    photos: photos.sort((a, b) => (a.created_at || '').localeCompare(b.created_at || '')).map(p => (
      req.headers['x-app-build'] && p.thumb
        ? { id: p.id, job_id: p.job_id, caption: p.caption || null, proof_type: p.proof_type || 'image', source: p.source || null, created_at: p.created_at, thumb: p.thumb, has_full: true }
        : p)),
    parts: parts.sort((a, b) => (a.created_at || '').localeCompare(b.created_at || '')),
  });
});

router.post('/', requireRole('admin', 'office'), async (req, res) => {
  const b = req.body;
  if (!b.title) return res.status(400).json({ error: 'Title is required' });
  const saved = await create('jobs', uuid(), {
    title: b.title, description: b.description || null,
    customer_id: b.customer_id || null, technician_id: b.technician_id || null,
    additional_technician_ids: Array.isArray(b.additional_technician_ids) ? b.additional_technician_ids : [],
    status: b.status || 'pending', priority: b.priority || 'normal', job_type: b.job_type || null,
    scheduled_date: b.scheduled_date || null, scheduled_time: b.scheduled_time || null,
    completed_date: b.completed_date || null, address: b.address || null, notes: b.notes || null,
  });
  res.status(201).json(saved);
});

router.put('/:id', async (req, res) => {
  const existing = await getById('jobs', req.params.id);
  if (!existing) return res.status(404).json({ error: 'Job not found' });

  // Offline conflict guard: if this job was changed on the server by a DIFFERENT
  // device after the copy this request is based on, don't silently overwrite —
  // return 409 so the change can be reviewed. (`x-force: true` overrides.)
  const base = req.headers['x-base-updated-at'];
  const device = req.headers['x-device-id'];
  const force = String(req.headers['x-force'] || '') === 'true';
  if (!force && base && existing.updated_at && existing.updated_at > base
      && existing.updated_by_device && existing.updated_by_device !== device) {
    return res.status(409).json({
      error: 'conflict',
      message: 'This job was changed by someone else while you were offline.',
      server: existing,
    });
  }

  const fields = ['title', 'description', 'customer_id', 'technician_id', 'additional_technician_ids', 'status', 'priority',
    'job_type', 'scheduled_date', 'scheduled_time', 'completed_date', 'address', 'notes', 'work_started_at', 'work_ended_at', 'work_order'];
  // Technicians may only update their own progress fields — never (re)assign a
  // tech, change the schedule, or move the job to another customer. This mirrors
  // what Field Mode actually sends, so it changes nothing for the office/admin.
  const TECH_FIELDS = ['status', 'notes', 'description', 'work_started_at', 'work_ended_at', 'work_order'];
  const allowedFields = req.user.role === 'technician' ? fields.filter(f => TECH_FIELDS.includes(f)) : fields;
  const patch = {};
  for (const f of allowedFields) if (f in req.body) patch[f] = req.body[f] ?? null;
  // The fillable work order form: a flat set of ticked boxes and typed lines.
  if ('work_order' in patch) {
    const w = patch.work_order;
    if (!w || typeof w !== 'object' || Array.isArray(w)) delete patch.work_order;
    else {
      const clean = {};
      for (const [k, v] of Object.entries(w).slice(0, 600)) {
        if (!/^[a-z0-9_]{1,80}$/.test(k)) continue;
        if (typeof v === 'boolean') clean[k] = v;
        else if (typeof v === 'string') clean[k] = v.slice(0, 4000);
      }
      if (JSON.stringify(clean).length > 120000) return res.status(413).json({ error: 'The work order has too much text to save' });
      patch.work_order = clean;
      patch.work_order_updated_at = new Date().toISOString();
      patch.work_order_updated_by = req.user.name || null;
    }
  }
  // A job marked completed directly (no sign-off step) still needs its completion date.
  if (patch.status === 'completed' && existing.status !== 'completed' && !existing.completed_date && !patch.completed_date) patch.completed_date = todayNY();
  patch.updated_by = req.user.id;
  if (device) patch.updated_by_device = device;
  if ('additional_technician_ids' in patch) patch.additional_technician_ids = Array.isArray(patch.additional_technician_ids) ? patch.additional_technician_ids : [];
  // Lock the assigned technician(s) once a job is completed — they can't be reassigned.
  if (existing.status === 'completed') {
    delete patch.technician_id;
    delete patch.additional_technician_ids;
  }
  const saved = await update('jobs', req.params.id, patch);
  // The job runs the time clock: starting it clocks the crew in, completing it clocks them out.
  await jobClock.onJobStatus(saved, existing.status, { actor: req.user, req, location: req.body?.clock_location });
  res.json(saved);
  notifyOnStatusChange(saved, existing.status); // best-effort, after response
  maybeAutoInvoice(saved, existing.status);     // auto-draft invoice when completed
  maybeAwardLeadPoints(saved, existing.status); // credit the leads agent on close
});

// POST /jobs/:id/confirm-booking — office confirms a customer's held appointment:
// sets it to scheduled (optionally with an exact time + technician) and emails the customer.
router.post('/:id/confirm-booking', async (req, res) => {
  const job = await getById('jobs', req.params.id);
  if (!job) return res.status(404).json({ error: 'Job not found' });
  const { scheduled_time, technician_id } = req.body;
  const patch = { status: 'scheduled' };
  if (scheduled_time !== undefined) patch.scheduled_time = scheduled_time || null;
  if (technician_id !== undefined) patch.technician_id = technician_id || null;
  const saved = await update('jobs', req.params.id, patch);
  // Email the customer a confirmation (reuses the job_confirmation template).
  try {
    if (saved.customer_id) {
      const customer = await getById('customers', saved.customer_id);
      if (customer?.email) {
        const tech = saved.technician_id ? await getById('users', saved.technician_id) : null;
        const { subject, html } = await render('job_confirmation', { ...saved, customer_name: customer.name, technician_name: tech?.name });
        await sendMail({ type: 'job_confirmation', to: customer.email, toName: customer.name, subject, html, relatedId: saved.id, customerId: saved.customer_id, sentBy: req.user.name });
      }
    }
  } catch (e) { console.error('[jobs] confirm email failed:', e.message); }
  res.json(saved);
});

// POST /jobs/:id/suggest-time — office proposes a different date/window and emails the customer.
router.post('/:id/suggest-time', async (req, res) => {
  const job = await getById('jobs', req.params.id);
  if (!job) return res.status(404).json({ error: 'Job not found' });
  const { scheduled_date, booking_window } = req.body;
  if (!scheduled_date || !booking_window) return res.status(400).json({ error: 'A date and arrival window are required' });
  const saved = await update('jobs', req.params.id, {
    scheduled_date, booking_window, scheduled_time: null, status: 'pending',
  });
  try {
    if (saved.customer_id) {
      const customer = await getById('customers', saved.customer_id);
      if (customer?.email) {
        const { subject, html } = await render('suggest_time', { ...saved, customer_name: customer.name });
        await sendMail({ type: 'suggest_time', to: customer.email, toName: customer.name, subject, html, relatedId: saved.id, customerId: saved.customer_id, sentBy: req.user.name });
      }
    }
  } catch (e) { console.error('[jobs] suggest email failed:', e.message); }
  res.json(saved);
});

// POST /jobs/:id/decline-booking — office declines a request; cancels it and emails the customer.
router.post('/:id/decline-booking', async (req, res) => {
  const job = await getById('jobs', req.params.id);
  if (!job) return res.status(404).json({ error: 'Job not found' });
  const saved = await update('jobs', req.params.id, { status: 'cancelled' });
  await jobClock.onJobStatus(saved, job.status, { actor: req.user, req });
  try {
    if (saved.customer_id) {
      const customer = await getById('customers', saved.customer_id);
      if (customer?.email) {
        const { subject, html } = await render('decline', { ...saved, customer_name: customer.name, scheduled_date: job.scheduled_date });
        await sendMail({ type: 'decline', to: customer.email, toName: customer.name, subject, html, relatedId: saved.id, customerId: saved.customer_id, sentBy: req.user.name });
      }
    }
  } catch (e) { console.error('[jobs] decline email failed:', e.message); }
  res.json(saved);
});

// POST /jobs/:id/approve-signoff — office/admin approves a technician collecting the
// customer's signature on site. Unlocks the signature pad on the tech's device.
router.post('/:id/approve-signoff', requireRole('admin', 'office'), async (req, res) => {
  const job = await getById('jobs', req.params.id);
  if (!job) return res.status(404).json({ error: 'Job not found' });
  const saved = await update('jobs', req.params.id, {
    signoff_approved: true, signoff_approved_by: req.user.name, signoff_approved_at: new Date().toISOString(),
  });
  res.json(saved);
});

// POST /jobs/:id/request-signoff — a technician asks the office/admin to approve
// sign-off on site. Pings every admin/office user in-app (bell → opens the job).
router.post('/:id/request-signoff', async (req, res) => {
  const job = await getById('jobs', req.params.id);
  if (!job) return res.status(404).json({ error: 'Job not found' });
  const at = new Date().toISOString();
  await update('jobs', req.params.id, { signoff_requested: true, signoff_requested_by: req.user.name, signoff_requested_at: at });
  try {
    const { notify } = require('../lib/notify');
    await notify(['admin', 'office'], {
      title: 'Sign-off approval requested',
      body: `${req.user.name} is requesting sign-off approval for "${job.title}".`,
      link: `/jobs/${job.id}`,
    });
  } catch (e) { console.error('[jobs] signoff request notify failed:', e.message); }
  res.json({ ok: true, requested_at: at });
});

// POST /jobs/:id/authorize-tech-signoff — office/admin authorizes a TECHNICIAN to
// sign the job off on the customer's behalf when the customer is not on site.
// This is a separate, stronger approval than approve-signoff (which only lets the
// tech collect the CUSTOMER's own signature).
router.post('/:id/authorize-tech-signoff', requireRole('admin', 'office'), async (req, res) => {
  const job = await getById('jobs', req.params.id);
  if (!job) return res.status(404).json({ error: 'Job not found' });
  const saved = await update('jobs', req.params.id, {
    signoff_tech_authorized: true, signoff_tech_authorized_by: req.user.name, signoff_tech_authorized_at: new Date().toISOString(),
  });
  res.json(saved);
});

// POST /jobs/:id/signoff — record a sign-off. signoff_type decides who is attesting:
//   'customer'   – the customer signs (tech needs approve-signoff first)
//   'management' – a manager/admin signs off directly (customer not required)
//   'technician' – the tech signs off on the customer's behalf (needs a manager's
//                   authorize-tech-signoff first). Shows "Signed off by technician".
router.post('/:id/signoff', async (req, res) => {
  const job = await getById('jobs', req.params.id);
  if (!job) return res.status(404).json({ error: 'Job not found' });
  const role = req.user.role;
  const isManager = ['admin', 'office'].includes(role);
  const type = ['customer', 'management', 'technician'].includes(req.body.signoff_type) ? req.body.signoff_type : 'customer';

  if (type === 'management') {
    if (!isManager) return res.status(403).json({ error: 'Only a manager, admin or office user can sign off as management.' });
  } else if (type === 'technician') {
    if (!isManager && !job.signoff_tech_authorized) {
      return res.status(403).json({ error: 'A manager must authorize signing off on the customer\'s behalf first. Please call the office.' });
    }
  } else { // customer
    if (role === 'technician' && !job.signoff_approved) {
      return res.status(403).json({ error: 'Office approval is required before the customer can sign off. Please call the office.' });
    }
  }

  const { signature, signed_by } = req.body;
  // The customer's own signature is required; management/technician attestations
  // record the staff member's name (a drawn signature is optional).
  if (type === 'customer' && !signature) return res.status(400).json({ error: 'Signature is required' });
  const signerName = type === 'customer' ? (signed_by || 'Customer') : (req.user.name || signed_by || 'Staff');

  const extra = job.status === 'awaiting-signoff'
    ? { status: 'completed', completed_date: job.completed_date || todayNY() }
    : {};
  const saved = await update('jobs', req.params.id, {
    signoff_type: type, signature: signature || null, signed_by: signerName,
    signed_at: new Date().toISOString(), ...extra,
  });
  await jobClock.onJobStatus(saved, job.status, { actor: req.user, req });   // sign-off completes the job → clock out
  res.json(saved);
  maybeAutoInvoice(saved, job.status); // best-effort, after response
});

router.delete('/:id', async (req, res) => {
  const photos = await findWhere('job_photos', 'job_id', req.params.id);
  await Promise.all(photos.map(p => db.collection('job_photos').doc(p.id).delete()));
  await remove('jobs', req.params.id);
  res.json({ success: true });
});

// GET /jobs/:id/photos/:photoId — the base64 image/PDF for a job photo (staff).
router.get('/:id/photos/:photoId', async (req, res) => {
  const photo = await getById('job_photos', req.params.photoId);
  if (!photo || photo.job_id !== req.params.id) return res.status(404).json({ error: 'Photo not found' });
  res.json({ proof: photo.proof || null, proof_type: photo.proof_type || 'image', caption: photo.caption || null });
});

// POST /jobs/:id/photos — attach a photo or PDF (base64, same pattern as inspections).
router.post('/:id/photos', async (req, res) => {
  const job = await getById('jobs', req.params.id);
  if (!job) return res.status(404).json({ error: 'Job not found' });
  const { proof, proof_type, caption } = req.body || {};
  if (!proof) return res.status(400).json({ error: 'A photo or PDF is required' });
  const t = req.body?.thumb;
  const thumb = typeof t === 'string' && t.startsWith('data:image/') && t.length < 120000 ? t : null;
  const saved = await create('job_photos', uuid(), {
    job_id: req.params.id, proof, thumb, proof_type: proof_type || 'image',
    caption: caption || null, source: 'staff', created_at: new Date().toISOString(),
  });
  res.status(201).json({ id: saved.id, caption: saved.caption, proof_type: saved.proof_type, created_at: saved.created_at });
});

// PUT /jobs/:id/photos/:photoId/thumb — add a small thumbnail to a photo that was
// saved before thumbnails existed, so the job opens without downloading the full picture.
router.put('/:id/photos/:photoId/thumb', async (req, res) => {
  const photo = await getById('job_photos', req.params.photoId);
  if (!photo || photo.job_id !== req.params.id) return res.status(404).json({ error: 'Photo not found on this job' });
  const t = req.body?.thumb;
  if (typeof t !== 'string' || !t.startsWith('data:image/') || t.length > 120000) return res.status(400).json({ error: 'Invalid thumbnail' });
  if (!photo.thumb) await update('job_photos', photo.id, { thumb: t });
  res.json({ ok: true });
});

// DELETE /jobs/:id/photos/:photoId — remove a job photo.
router.delete('/:id/photos/:photoId', async (req, res) => {
  const photo = await getById('job_photos', req.params.photoId);
  if (!photo || photo.job_id !== req.params.id) return res.status(404).json({ error: 'Photo not found on this job' });
  await db.collection('job_photos').doc(req.params.photoId).delete();
  res.json({ ok: true });
});

// POST /jobs/:id/en-route — the technician taps "on my way"; the customer is emailed.
router.post('/:id/en-route', async (req, res) => {
  const job = await getById('jobs', req.params.id);
  if (!job) return res.status(404).json({ error: 'Job not found' });
  const now = new Date().toISOString();
  await update('jobs', job.id, { en_route_at: now });
  try {
    const customer = job.customer_id ? await getById('customers', job.customer_id) : null;
    if (customer?.email) {
      const tech = job.technician_id ? await getById('users', job.technician_id) : null;
      const html = `<div style="font-family:sans-serif;font-size:15px;color:#334155;line-height:1.6">
        <p>Good news${customer.name ? `, ${customer.name}` : ''} — your technician${tech?.name ? ` ${tech.name}` : ''} is on the way for <strong>${job.title}</strong>.</p>
        ${job.address ? `<p><strong>Location:</strong> ${job.address}</p>` : ''}
        <p>See you soon!</p></div>`;
      await sendMail({ type: 'job_en_route', to: customer.email, toName: customer.name, subject: `Your technician is on the way — ${job.title}`, html, relatedId: job.id, customerId: job.customer_id, sentBy: tech?.name || 'Automated' });
    }
    const tech2 = job.technician_id ? await getById('users', job.technician_id) : null;
    const biz = (await settings.get('business_name')) || 'Clarke Mechanical';
    await notifyCustomerBySms(customer, `${biz}: your technician${tech2?.name ? ` ${tech2.name}` : ''} is on the way for "${job.title}". Reply STOP to opt out.`);
  } catch (e) { console.error('[jobs] en-route notify failed:', e.message); }
  res.json({ ok: true, en_route_at: now });
});

// POST /jobs/send-reminders — staff-triggered appointment reminders (same run as the
// daily cron). Body: { date?: 'YYYY-MM-DD', force?: true }. Defaults to tomorrow.
router.post('/send-reminders', requireRole('admin', 'office'), async (req, res) => {
  try {
    const result = await runAppointmentReminders({ date: (req.body.date || '').trim(), force: !!req.body.force });
    res.json({ ok: true, ...result });
  } catch (e) {
    console.error('[jobs] send-reminders failed:', e.message);
    res.status(500).json({ error: 'Could not send reminders' });
  }
});

// Parts / materials used on a job.
router.post('/:id/parts', async (req, res) => {
  const job = await getById('jobs', req.params.id);
  if (!job) return res.status(404).json({ error: 'Job not found' });
  const name = (req.body?.name || '').toString().trim();
  if (!name) return res.status(400).json({ error: 'Part name is required' });
  const qty = Number(req.body.quantity) || 1;
  const saved = await create('job_parts', uuid(), {
    job_id: req.params.id,
    name,
    quantity: qty,
    unit_price: (req.body.unit_price != null && req.body.unit_price !== '') ? Number(req.body.unit_price) : null,
    note: req.body.note || null,
    added_by: req.user.name,
    created_at: new Date().toISOString(),
  });
  // Auto-deduct from inventory if the part matches a stock item (by name or SKU).
  // (Never for the health bot's test jobs — real stock counts stay untouched.)
  if (!require('../lib/diagContext').isBotRecord(job)) try {
    const inv = await list('inventory');
    const match = inv.find(it =>
      (it.name && it.name.trim().toLowerCase() === name.toLowerCase()) ||
      (it.sku && req.body.sku && it.sku === req.body.sku));
    if (match) await update('inventory', match.id, { quantity: Math.max(0, (match.quantity || 0) - qty) });
  } catch (e) { console.error('[jobs] inventory deduct:', e.message); }
  res.status(201).json(saved);
});

router.delete('/:id/parts/:partId', async (req, res) => {
  const part = await getById('job_parts', req.params.partId);
  if (!part || part.job_id !== req.params.id) return res.status(404).json({ error: 'Part not found on this job' });
  await db.collection('job_parts').doc(req.params.partId).delete();
  res.json({ ok: true });
});

module.exports = router;
