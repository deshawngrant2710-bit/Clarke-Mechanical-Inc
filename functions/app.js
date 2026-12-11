const express = require('express');
const cors = require('cors');

// Shared Express app — used by server.js (Render) and index.js (Firebase, optional).
const app = express();
// Behind Render's proxy: trust it so req.ip / X-Forwarded-For reflect the real client
// (needed for accurate login rate-limiting).
app.set('trust proxy', 1);
app.use(cors({ origin: true }));
// Stripe webhook needs the RAW request body to verify its signature, so its
// parser must run BEFORE the global JSON parser (which would consume the body).
app.use('/api/stripe/webhook', express.raw({ type: '*/*' }));
// Allow base64 photo/PDF uploads (portal, inspections, time clock, job photos).
app.use(express.json({ limit: '50mb' }));
app.use(express.urlencoded({ extended: true, limit: '50mb' }));

app.get('/api/health', (req, res) => res.json({ ok: true, ts: Date.now() }));

// Is the nightly maintenance window open? Public, so the app can show the maintenance
// screen even on the login page. Sending a login token lets it answer for that person.
app.get('/api/maintenance', async (req, res) => {
  let user = null;
  try {
    const h = req.headers.authorization || '';
    if (h.startsWith('Bearer ')) user = require('jsonwebtoken').verify(h.slice(7), require('./middleware/auth').JWT_SECRET);
  } catch { /* not signed in / expired — answer as a visitor */ }
  try { res.set('Cache-Control', 'no-store').json(await require('./lib/maintenance').statusFor(user)); }
  catch { res.json({ active: false, allowed: true }); }   // never lock anyone out because this failed
});

// Security watch (probes, crashes, auth bursts) + the health bot's request guard.
const security = require('./lib/security');
app.use(security.monitor());
app.use(require('./lib/diagContext').middleware(require('./middleware/auth').JWT_SECRET));

// Note which build of the app each staff member's devices run (admin: Bot page → App versions).
app.use(require('./lib/appSeen').middleware(require('./middleware/auth').JWT_SECRET));

// Dedupe offline sync retries (requests carrying an X-Op-Id header).
app.use(require('./middleware/idempotency'));

app.use('/api/auth', require('./routes/auth'));
app.use('/api/customers', require('./routes/customers'));
app.use('/api/jobs', require('./routes/jobs'));
app.use('/api/billing', require('./routes/billing'));
app.use('/api/proposals', require('./routes/proposals'));
app.use('/api/boiler-contracts', require('./routes/boilerContracts'));
app.use('/api/inventory', require('./routes/inventory'));
app.use('/api/pricebook', require('./routes/pricebook'));
app.use('/api/service-pricebook', require('./routes/servicePricebook'));
app.use('/api/purchasing', require('./routes/purchasing'));
app.use('/api/tasks', require('./routes/tasks'));
app.use('/api/notes', require('./routes/notes'));
app.use('/api/employees', require('./routes/employees'));
app.use('/api/payroll', require('./routes/payroll'));
app.use('/api/dashboard', require('./routes/dashboard'));
app.use('/api/email', require('./routes/email'));
app.use('/api/settings', require('./routes/settings'));
app.use('/api/portal', require('./routes/portal'));
app.use('/api/time', require('./routes/time'));
app.use('/api/inspections', require('./routes/inspections'));
app.use('/api/support', require('./routes/support'));
app.use('/api/reports', require('./routes/reports'));
app.use('/api/expenses', require('./routes/expenses'));
app.use('/api/subscriptions', require('./routes/subscriptions'));
app.use('/api/vendor-bills', require('./routes/vendorBills'));
app.use('/api/gmail', require('./routes/gmail'));
app.use('/api/banking', require('./routes/banking'));
app.use('/api/stripe', require('./routes/stripe'));
app.use('/api/search', require('./routes/search'));
app.use('/api/assistant', require('./routes/assistant'));
app.use('/api/ai', require('./routes/ai'));
app.use('/api/cron', require('./routes/cron'));
app.use('/api/quo', require('./routes/quo'));
app.use('/api/leads', require('./routes/leads'));
app.use('/api/points', require('./routes/points'));
app.use('/api/notifications', require('./routes/notifications'));
app.use('/api/places', require('./routes/places'));
app.use('/api/pay', require('./routes/pay'));
app.use('/api/installations', require('./routes/installations'));
app.use('/api/comms', require('./routes/communications'));
app.use('/api/diagnostics', require('./routes/diagnostics'));
app.use('/api/portal-links', require('./routes/portalLinks'));

app.use((err, req, res, next) => {
  console.error(err.stack);
  security.recordCrash(err, req);
  res.status(500).json({ error: 'Internal server error' });
});

module.exports = app;
