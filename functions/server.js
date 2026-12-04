// Standalone server entry for Render (persistent Node process).
// Firestore is accessed via the Admin SDK using FIREBASE_SERVICE_ACCOUNT.
const app = require('./app');

const PORT = process.env.PORT || 8080;

app.listen(PORT, async () => {
  console.log(`Clarke Mechanical API (Render) listening on ${PORT}`);

  // First boot on an empty database: create the admin login + demo data.
  try {
    const { seedIfEmpty } = require('./lib/seed');
    const r = await seedIfEmpty();
    if (r.seeded) console.log('[seed] Firestore seeded (admin + demo data)');
  } catch (e) { console.error('[seed]', e.message); }

  // Automated reminders: run shortly after boot, then hourly. Dedup keeps each item to one send/day.
  const { runReminders } = require('./lib/scheduler');
  const tick = () => runReminders().then(s => console.log('[reminders]', s)).catch(e => console.error('[reminders]', e.message));
  setTimeout(tick, 15_000);
  setInterval(tick, 60 * 60 * 1000);

  // Supplier emails — check the office inbox for invoices, statements and receipts every
  // 2 hours while the server is awake (it is also checked when Vendor Bills is opened and
  // in the nightly check). Self-gated, so overlapping triggers never double up.
  const emailTick = () => require('./lib/vendorEmail').scan({ max: 15, minGapMs: 90 * 60 * 1000, trigger: 'timer' })
    .then(r => { if (!r.skipped) console.log('[vendor-email]', JSON.stringify(r)); }).catch(e => console.error('[vendor-email]', e.message));
  setTimeout(emailTick, 3 * 60_000);
  setInterval(emailTick, 2 * 60 * 60_000);

  // Clarke Mechanical Bot — the full check runs every night at 11 PM Eastern, driven by
  // GitHub Actions (which also wakes this free-tier server). This timer is only a backup
  // for a night GitHub missed; the call self-gates, so ticking often never doubles up.
  const { runScheduledSweep } = require('./lib/diagnostics');
  const sweepTick = () => runScheduledSweep().then(s => console.log('[health-sweep]', s)).catch(e => console.error('[health-sweep]', e.message));
  setTimeout(sweepTick, 5 * 60_000);
  setInterval(sweepTick, 15 * 60_000);
});
