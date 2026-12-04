// ---------------------------------------------------------------------------
//  Clarke Mechanical Bot — in-app health sweep.
//
//  Runs a battery of self-tests against the live system and returns a single
//  structured report (overall pass/fail + a row per check). It exercises the
//  REAL storage and read paths the app uses, so it catches problems like
//  "the photo uploads but doesn't stay" — not just surface checks.
//
//  Groups of checks:
//    • System        — database reachable, write→read→delete roundtrip
//    • Persistence    — create a tagged test customer → job → job photo →
//                       inspection → inspection photo, RE-READ each to prove it
//                       saved and stayed, then delete everything (end-to-end)
//    • Portals        — mint a token for each role (admin / office / technician /
//                       leads / customer) and confirm every portal both lets the
//                       right people in and keeps the wrong people out
//    • Integrations   — are SMS, push, webhook and cron keys configured (info)
//    • Integrity      — orphaned photos / jobs pointing at missing records (warn)
//
//  Every record the bot creates is tagged `__diagnostic: true` and auto-deleted.
//  A leftover-cleanup runs first, so an interrupted sweep never leaves junk.
// ---------------------------------------------------------------------------
const { v4: uuid } = require('uuid');
const jwt = require('jsonwebtoken');
const { db, list, getById, findWhere, create, remove } = require('./db');
const { JWT_SECRET } = require('../middleware/auth');

let smsConfigured = () => false;
let pushConfigured = () => false;
try { ({ smsConfigured } = require('./sms')); } catch { /* optional */ }
try { ({ pushConfigured } = require('./push')); } catch { /* optional */ }

const TAG = '__diagnostic';
const PORT = process.env.PORT || 8080;
const BASE = `http://127.0.0.1:${PORT}`;
// A 1×1 transparent PNG as a data URL — a real (tiny) image payload to prove
// that base64 picture data survives a save-and-read-back.
const TINY_PNG = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==';

const TAGGED_COLLECTIONS = ['job_photos', 'inspection_photos', 'inspections', 'jobs', 'customers', 'diagnostics_scratch'];

// --- helpers ---------------------------------------------------------------
function row(group, name, status, detail, ms) {
  return { group, name, status, detail: detail || '', ms: ms || 0 };
}
async function timed(fn) {
  const t = Date.now();
  try { const r = await fn(); return { ...r, ms: Date.now() - t }; }
  catch (e) { return { status: 'fail', detail: e.message || String(e), ms: Date.now() - t }; }
}
function mkToken(role) {
  return jwt.sign({ id: `${TAG}-${role}`, role, name: `Bot ${role}` }, JWT_SECRET, { expiresIn: '5m' });
}
// Call the app's own HTTP API from inside the server with a role's token.
// Returns the HTTP status, or 0 if the local API couldn't be reached.
async function apiStatus(path, role) {
  try {
    const r = await fetch(BASE + path, { headers: { Authorization: 'Bearer ' + mkToken(role) } });
    return r.status;
  } catch { return 0; }
}

// Remove any tagged test records left behind by an earlier interrupted run.
async function cleanupLeftovers() {
  // Sweep up anything a crashed earlier run left behind — unless the browser checks
  // are using the test world right now (their logins would die mid-run).
  const W = require('./botWorld');
  if (W.worldBusy()) return 0;
  try { return await W.teardownWorld(); } catch { return 0; }
}

// --- check groups ----------------------------------------------------------

async function systemChecks() {
  const out = [];
  {
    const r = await timed(async () => {
      const users = await list('users');
      return { status: 'pass', detail: `${users.length} user record(s) read` };
    });
    out.push(row('System', 'Database reachable (read)', r.status, r.detail, r.ms));
  }
  {
    const r = await timed(async () => {
      const id = uuid();
      await create('diagnostics_scratch', id, { [TAG]: true, ping: 'pong', at: Date.now() });
      const back = await getById('diagnostics_scratch', id);
      const ok = back && back.ping === 'pong';
      await remove('diagnostics_scratch', id);
      const gone = await getById('diagnostics_scratch', id);
      if (!ok) return { status: 'fail', detail: 'Wrote a record but could not read it back' };
      if (gone) return { status: 'warn', detail: 'Record did not delete cleanly' };
      return { status: 'pass', detail: 'Write → read → delete all succeeded' };
    });
    out.push(row('System', 'Database write/read/delete', r.status, r.detail, r.ms));
  }
  return out;
}

// End-to-end: build a real (tagged) customer → job → photo → inspection →
// inspection photo, proving each one SAVES and STAYS, then tear it all down.
async function persistenceChecks() {
  const out = [];
  const made = { customers: [], jobs: [], job_photos: [], inspections: [], inspection_photos: [] };
  try {
    // 1) Customer saves
    let customerId = null;
    {
      const r = await timed(async () => {
        const id = uuid();
        await create('customers', id, { [TAG]: true, name: '⚙︎ Clarke Bot Test Customer', created_at: new Date().toISOString() });
        made.customers.push(id); customerId = id;
        const back = await getById('customers', id);
        if (!back || back.name !== '⚙︎ Clarke Bot Test Customer') return { status: 'fail', detail: 'Customer did not save' };
        return { status: 'pass', detail: 'Customer created and read back' };
      });
      out.push(row('Persistence', 'Customer saves & stays', r.status, r.detail, r.ms));
    }
    // 2) Job saves with its customer link
    let jobId = null;
    {
      const r = await timed(async () => {
        const id = uuid();
        await create('jobs', id, { [TAG]: true, title: '⚙︎ Clarke Bot Test Job', customer_id: customerId, status: 'pending', created_at: new Date().toISOString() });
        made.jobs.push(id); jobId = id;
        const back = await getById('jobs', id);
        if (!back) return { status: 'fail', detail: 'Job did not save' };
        if (back.customer_id !== customerId) return { status: 'fail', detail: 'Job saved but lost its customer link' };
        return { status: 'pass', detail: 'Job created, customer link intact' };
      });
      out.push(row('Persistence', 'Job saves & stays', r.status, r.detail, r.ms));
    }
    // 3) THE headline check — a photo attached to a job uploads AND stays
    {
      const r = await timed(async () => {
        if (!jobId) return { status: 'skip', detail: 'No test job to attach to' };
        const id = uuid();
        await create('job_photos', id, { [TAG]: true, job_id: jobId, proof: TINY_PNG, proof_type: 'image', caption: 'bot-test', created_at: new Date().toISOString() });
        made.job_photos.push(id);
        // Read it back the SAME way the Job screen does — list photos for the job…
        const listed = await findWhere('job_photos', 'job_id', jobId);
        const found = listed.find(p => p.id === id);
        if (!found) return { status: 'fail', detail: 'Photo uploaded but did NOT stay on the job (not in the job\'s photo list)' };
        // …then pull the image blob the way the viewer does, and confirm it\'s whole.
        const full = await getById('job_photos', id);
        if (!full || !full.proof) return { status: 'fail', detail: 'Photo record is there but the image data is missing' };
        if (full.proof !== TINY_PNG) return { status: 'fail', detail: `Image data changed on save (stored ${full.proof.length} chars, expected ${TINY_PNG.length})` };
        return { status: 'pass', detail: 'Photo uploaded, stayed on the job, and the image is intact' };
      });
      out.push(row('Persistence', 'Job photo uploads & stays', r.status, r.detail, r.ms));
    }
    // 4) Inspection saves
    let inspId = null;
    {
      const r = await timed(async () => {
        const id = uuid();
        await create('inspections', id, { [TAG]: true, property_type: 'residential', equipment_type: 'boiler', job_id: jobId, customer_id: customerId, status: 'draft', created_at: new Date().toISOString() });
        made.inspections.push(id); inspId = id;
        const back = await getById('inspections', id);
        if (!back) return { status: 'fail', detail: 'Inspection did not save' };
        return { status: 'pass', detail: 'Inspection created and read back' };
      });
      out.push(row('Persistence', 'Inspection saves & stays', r.status, r.detail, r.ms));
    }
    // 5) Inspection photo stays
    {
      const r = await timed(async () => {
        if (!inspId) return { status: 'skip', detail: 'No test inspection to attach to' };
        const id = uuid();
        await create('inspection_photos', id, { [TAG]: true, inspection_id: inspId, proof: TINY_PNG, proof_type: 'image', created_at: new Date().toISOString() });
        made.inspection_photos.push(id);
        const listed = await findWhere('inspection_photos', 'inspection_id', inspId);
        const found = listed.find(p => p.id === id);
        if (!found) return { status: 'fail', detail: 'Inspection photo uploaded but did NOT stay' };
        const full = await getById('inspection_photos', id);
        if (!full || full.proof !== TINY_PNG) return { status: 'fail', detail: 'Inspection photo record is there but the image data is missing/changed' };
        return { status: 'pass', detail: 'Inspection photo uploaded and stayed' };
      });
      out.push(row('Persistence', 'Inspection photo uploads & stays', r.status, r.detail, r.ms));
    }
    // 6) Deletes actually remove the data
    {
      const r = await timed(async () => {
        const all = [
          ['inspection_photos', made.inspection_photos], ['job_photos', made.job_photos],
          ['inspections', made.inspections], ['jobs', made.jobs], ['customers', made.customers],
        ];
        for (const [coll, ids] of all) for (const id of ids) { await remove(coll, id); }
        // confirm the test customer is actually gone
        const stillThere = made.customers.length ? await getById('customers', made.customers[0]) : null;
        // mark as consumed so finally doesn't double-delete
        made.inspection_photos = []; made.job_photos = []; made.inspections = []; made.jobs = []; made.customers = [];
        if (stillThere) return { status: 'warn', detail: 'Delete reported success but a record was still found' };
        return { status: 'pass', detail: 'All test records deleted cleanly' };
      });
      out.push(row('Persistence', 'Records delete cleanly', r.status, r.detail, r.ms));
    }
  } finally {
    // Safety net: remove anything still tracked (e.g. if a check threw mid-way).
    for (const coll of Object.keys(made)) {
      for (const id of made[coll]) { try { await remove(coll, id); } catch { /* ignore */ } }
    }
  }
  return out;
}

function integrationChecks() {
  const out = [];
  const mark = (name, ok, okText, missText) =>
    out.push(row('Integrations', name, ok ? 'pass' : 'warn', ok ? okText : missText, 0));
  let sms = false, push = false;
  try { sms = !!smsConfigured(); } catch { /* ignore */ }
  try { push = !!pushConfigured(); } catch { /* ignore */ }
  mark('Text messaging (Quo)', sms, 'Quo API key + number set', 'Not configured — texts will not send');
  mark('Push notifications (APNs)', push, 'APNs push configured', 'Not configured — app push will not send');
  mark('Messaging webhook key', !!process.env.QUO_WEBHOOK_KEY, 'Webhook key set', 'QUO_WEBHOOK_KEY not set — incoming texts/calls won\'t record');
  mark('Scheduler key (CRON_KEY)', !!process.env.CRON_KEY, 'Cron key set', 'CRON_KEY not set — scheduled sweeps/reminders need it');
  mark('Login signing secret', !!(process.env.JWT_SECRET && process.env.JWT_SECRET.length >= 16), 'JWT secret present', 'JWT secret missing/short');
  return out;
}

async function integrityChecks() {
  const out = [];
  {
    const r = await timed(async () => {
      const [jobs, photos] = await Promise.all([list('jobs'), list('job_photos')]);
      const jobIds = new Set(jobs.map(j => j.id));
      const orphans = photos.filter(p => !p[TAG] && p.job_id && !jobIds.has(p.job_id));
      return orphans.length
        ? { status: 'warn', detail: `${orphans.length} job photo(s) point to a job that no longer exists` }
        : { status: 'pass', detail: 'No orphaned job photos' };
    });
    out.push(row('Integrity', 'Job photos reference real jobs', r.status, r.detail, r.ms));
  }
  {
    const r = await timed(async () => {
      const [jobs, customers] = await Promise.all([list('jobs'), list('customers')]);
      const custIds = new Set(customers.map(c => c.id));
      const dangling = jobs.filter(j => !j[TAG] && j.customer_id && !custIds.has(j.customer_id));
      return dangling.length
        ? { status: 'warn', detail: `${dangling.length} job(s) point to a customer that no longer exists` }
        : { status: 'pass', detail: 'Every job\'s customer exists' };
    });
    out.push(row('Integrity', 'Jobs reference real customers', r.status, r.detail, r.ms));
  }
  return out;
}

// --- browser (screens & buttons) results ------------------------------------
// The real-browser checks run on GitHub Actions every night (11 PM Eastern) and post their
// results to /api/diagnostics/ui/report. Each sweep folds the latest in.
// The newest browser report at (or before) a given time.
async function uiReportAt(iso) {
  try {
    return (await list('diagnostic_ui_reports'))
      .filter(r => !iso || (r.at || '') <= iso)
      .sort((a, b) => (b.at || '').localeCompare(a.at || ''))[0] || null;
  } catch { return null; }
}

async function browserChecks() {
  const G = 'Screens & buttons';
  const latest = await uiReportAt();
  if (!latest) return [row(G, 'Phone + desktop screen checks', 'warn', 'No browser results yet — finish the GitHub Actions setup (see Health Bot Setup.md)')];
  const ageH = (Date.now() - new Date(latest.at).getTime()) / 3600000;
  const out = [];
  const s = latest.summary || {};
  if (ageH > 26) out.push(row(G, 'Browser checks are running on time', 'warn', `last browser run was ${ageH > 48 ? Math.round(ageH / 24) + ' days' : ageH.toFixed(0) + ' hours'} ago — check GitHub Actions`));
  out.push(row(G, 'Phone + desktop screen checks', s.failures ? 'fail' : s.warnings ? 'warn' : 'pass',
    `${s.pages || 0} screens × ${s.viewports || 0} sizes · ${s.buttons || 0} buttons checked · ${s.failures || 0} problem(s), ${s.warnings || 0} warning(s)`));
  for (const it of (latest.items || []).filter(i => i.status === 'fail').slice(0, 20)) out.push(row(G, `${it.portal} · ${it.page} · ${it.viewport}`, 'fail', `${it.check}: ${it.detail}`));
  for (const it of (latest.items || []).filter(i => i.status === 'warn').slice(0, 10)) out.push(row(G, `${it.portal} · ${it.page} · ${it.viewport}`, 'warn', `${it.check}: ${it.detail}`));
  return out;
}

// --- orchestration ---------------------------------------------------------
let running = false;

async function runSweep({ trigger = 'manual' } = {}) {
  if (running) { const e = new Error('A health sweep is already running — try again in a minute.'); e.code = 'BUSY'; throw e; }
  running = true;
  const W = require('./botWorld');
  const { scan } = require('./securityScan');
  try {
    const startedAt = new Date().toISOString();
    const t0 = Date.now();
    const previous = await latestReport();
    const leftovers = await cleanupLeftovers();

    // Run sequentially and deliberately so nothing contends and every step is real.
    const checks = [];
    checks.push(...(await systemChecks()));
    checks.push(...(await persistenceChecks()));

    if (W.worldBusy()) {
      checks.push(row('Job walkthrough', 'Full job walkthrough', 'skip', 'The browser checks are using the test world right now — the walkthrough runs on the next sweep'));
    } else {
      W.holdWorld(10 * 60 * 1000);
      try {
        await W.setupWorld({ seedDocs: true });
        checks.push(...(await W.journey()));
        checks.push(...(await W.portals()));
      } catch (e) {
        checks.push(row('Job walkthrough', 'Set up the bot\'s test world', 'fail', e.message));
      } finally {
        const removed = await W.teardownWorld();
        const left = await W.leftoversCount();
        checks.push(row('Cleanup', 'All bot test data removed', left ? 'fail' : 'pass',
          left ? `${left} test record(s) were left behind` : `${removed} test record(s) removed — nothing left in the system`));
        W.releaseWorld();
      }
    }

    const sec = await scan({ since: previous?.at, previous });
    checks.push(...sec.checks);
    // Housekeeping: tidy up junk the system creates on its own (e.g. empty "Phone caller" records).
    try { checks.push(...(await require('./housekeeping').run())); } catch (e) { checks.push(row('Housekeeping', 'Housekeeping', 'warn', e.message)); }
    // Supplier emails: read the inbox, and say so loudly if the connection has broken.
    try { checks.push(await require('./vendorEmail').healthRow()); } catch (e) { checks.push(row('Supplier emails', 'Invoices, statements & receipts imported from email', 'warn', e.message)); }
    checks.push(...integrationChecks());
    checks.push(...(await integrityChecks()));
    checks.push(...(await browserChecks()));
    const ui = await uiReportAt();

    // Keep the security log bounded (14 days).
    try {
      const cutoff = new Date(Date.now() - 14 * 86400000).toISOString();
      for (const e of (await list('security_events')).filter(e => (e.at || '') < cutoff)) await remove('security_events', e.id);
    } catch { /* ignore */ }

    const summary = {
      total: checks.length,
      passed: checks.filter(c => c.status === 'pass').length,
      failed: checks.filter(c => c.status === 'fail').length,
      warned: checks.filter(c => c.status === 'warn').length,
      skipped: checks.filter(c => c.status === 'skip').length,
    };
    return {
      id: uuid(), at: startedAt, trigger, durationMs: Date.now() - t0,
      ok: summary.failed === 0,
      status: summary.failed > 0 ? 'fail' : (summary.warned > 0 ? 'warn' : 'pass'),
      summary, leftoversCleaned: leftovers, checks,
      security_snapshot: sec.snapshot,
      ui_report_id: ui?.id || null,
    };
  } finally { running = false; }
}

const MAX_REPORTS = 120;   // about 4 months of nightly runs (plus manual ones) — every one downloadable as a log
async function saveReport(report) {
  try {
    await create('diagnostic_reports', report.id, report);
    // Prune old reports so this collection can\'t grow forever.
    const all = (await list('diagnostic_reports')).sort((a, b) => (b.at || '').localeCompare(a.at || ''));
    for (const r of all.slice(MAX_REPORTS)) { try { await remove('diagnostic_reports', r.id); } catch { /* ignore */ } }
  } catch (e) { console.error('[diagnostics] saveReport:', e.message); }
}
async function latestReport() {
  const all = (await list('diagnostic_reports')).sort((a, b) => (b.at || '').localeCompare(a.at || ''));
  return all[0] || null;
}
async function history(limit = 20) {
  const all = (await list('diagnostic_reports')).sort((a, b) => (b.at || '').localeCompare(a.at || ''));
  // Return lightweight rows (no full check detail) for the history list.
  return all.slice(0, limit).map(r => ({ id: r.id, at: r.at, trigger: r.trigger, status: r.status, ok: r.ok, summary: r.summary, durationMs: r.durationMs }));
}

async function runAndStore({ trigger = 'manual' } = {}) {
  const report = await runSweep({ trigger });
  await saveReport(report);
  return report;
}


// --- downloadable log file ----------------------------------------------------
const TZ = 'America/New_York';
const fmtTime = (iso) => (iso ? new Date(iso).toLocaleString('en-US', { timeZone: TZ, weekday: 'short', month: 'short', day: 'numeric', year: 'numeric', hour: 'numeric', minute: '2-digit', second: '2-digit' }) + ' (New York time)' : '—');
const TAG_TXT = { pass: 'PASS', warn: 'WARN', fail: 'FAIL', skip: 'SKIP' };

function logFilename(report) {
  const d = new Date(report.at);
  const p = (n) => String(n).padStart(2, '0');
  const local = new Date(d.toLocaleString('en-US', { timeZone: TZ }));
  const stamp = `${local.getFullYear()}-${p(local.getMonth() + 1)}-${p(local.getDate())}_${p(local.getHours())}${p(local.getMinutes())}`;
  return `clarke-health-${stamp}-${report.status === 'fail' ? 'FAILED' : report.status === 'warn' ? 'warnings' : 'all-good'}.txt`;
}

// Plain-text log of one sweep (plus the browser screen/button results it used).
async function buildLog(report) {
  const L = [];
  const line = (s = '') => L.push(s);
  const s = report.summary || {};
  const result = report.status === 'fail' ? 'PROBLEMS FOUND' : report.status === 'warn' ? 'OK, WITH WARNINGS' : 'ALL GOOD';
  line('CLARKE MECHANICAL BOT — HEALTH CHECK LOG');
  line('='.repeat(60));
  line(`Run:        ${fmtTime(report.at)}`);
  line(`Result:     ${result}`);
  line(`Trigger:    ${report.trigger === 'scheduled' ? 'Nightly check (11 PM Eastern)' : report.trigger === 'manual' ? 'Manual run (Run sweep now)' : report.trigger || '—'}`);
  line(`Duration:   ${((report.durationMs || 0) / 1000).toFixed(1)}s`);
  line(`Summary:    ${s.passed || 0} passed · ${s.failed || 0} failed · ${s.warned || 0} warnings · ${s.skipped || 0} skipped · ${s.total || 0} total`);
  line(`Report ID:  ${report.id}`);
  line();
  const checks = report.checks || [];
  const fails = checks.filter(c => c.status === 'fail');
  const warns = checks.filter(c => c.status === 'warn');
  line(`PROBLEMS (${fails.length})`);
  line('-'.repeat(60));
  if (!fails.length) line('  none');
  for (const c of fails) line(`  [FAIL] ${c.group} › ${c.name}${c.detail ? `\n         ${c.detail}` : ''}`);
  line();
  line(`WARNINGS (${warns.length})`);
  line('-'.repeat(60));
  if (!warns.length) line('  none');
  for (const c of warns) line(`  [WARN] ${c.group} › ${c.name}${c.detail ? `\n         ${c.detail}` : ''}`);
  line();
  line('FULL RESULTS');
  line('='.repeat(60));
  for (const g of [...new Set(checks.map(c => c.group))]) {
    line();
    line(`--- ${g} ---`);
    for (const c of checks.filter(x => x.group === g)) {
      line(`  [${TAG_TXT[c.status] || c.status}] ${c.name}${c.ms ? `  (${c.ms} ms)` : ''}`);
      if (c.detail) line(`         ${c.detail}`);
    }
  }

  // Browser (screens & buttons) detail
  let ui = null;
  try { ui = report.ui_report_id ? await getById('diagnostic_ui_reports', report.ui_report_id) : await uiReportAt(report.at); } catch { /* none */ }
  line();
  line('SCREENS & BUTTONS — REAL BROWSER CHECK');
  line('='.repeat(60));
  if (!ui) line('  No browser results were available for this run.');
  else {
    const u = ui.summary || {};
    line(`Browser run: ${fmtTime(ui.at)}`);
    line(`Covered:     ${u.pages || 0} screens × ${u.viewports || 0} sizes · ${u.buttons || 0} buttons checked`);
    line(`Result:      ${u.failures || 0} problem(s) · ${u.warnings || 0} warning(s)`);
    if (ui.run_url) line(`GitHub run:  ${ui.run_url}`);
    const order = { fail: 0, warn: 1, pass: 2 };
    const its = [...(ui.items || [])].sort((a, b) => (order[a.status] ?? 3) - (order[b.status] ?? 3));
    let last = null;
    for (const i of its) {
      if (i.status !== last) { line(); line(i.status === 'fail' ? 'Problems:' : i.status === 'warn' ? 'Warnings:' : 'Passed:'); last = i.status; }
      line(`  [${TAG_TXT[i.status] || i.status}] ${i.portal} · ${i.viewport} · ${i.page} — ${i.check}${i.detail ? `: ${i.detail}` : ''}`);
    }
  }

  const staff = report.security_snapshot?.staff;
  if (Array.isArray(staff)) {
    line();
    line('ADMIN / OFFICE ACCOUNTS AT THE TIME OF THIS RUN');
    line('='.repeat(60));
    for (const u of staff) line(`  ${u.name} (${u.role})`);
  }
  line();
  line('— end of log —');
  return L.join('\n');
}

// --- scheduled run + alert-on-failure --------------------------------------

const SWEEP_INTERVAL_MS = 24 * 60 * 60 * 1000;      // once a night, 11 PM Eastern
// GitHub Actions runs the nightly check. The server's own timer is only a backup for a
// night GitHub missed: between 1 and 5 AM Eastern, if nothing has run for 20 hours.
const GATE_MS = 20 * 60 * 60 * 1000;
const nyHour = (d = new Date()) => Number(new Intl.DateTimeFormat('en-US', { timeZone: 'America/New_York', hour: 'numeric', hour12: false }).format(d)) % 24;
const inBackupWindow = () => { const h = nyHour(); return h >= 1 && h < 5; };

// Email + notify the admins when a scheduled sweep finds a failure.
async function alertFailure(report) {
  const failed = report.checks.filter(c => c.status === 'fail');
  const sec = failed.filter(c => c.group === 'Security').length;
  const title = `Clarke Mechanical Bot: ${failed.length} problem${failed.length === 1 ? '' : 's'} need fixing${sec ? ` (${sec} security)` : ''}`;
  const body = failed.slice(0, 6).map(c => `${c.name} — ${c.detail}`).join(' · ');

  // In-app bell for admins.
  try {
    const { notify } = require('./notify');
    await notify({ type: 'alert', title, body: body.slice(0, 280), link: '/system-check', roles: ['admin'] });
  } catch (e) { console.error('[diagnostics] notify failed:', e.message); }

  // Email the admins.
  try {
    const { sendMail } = require('./email');
    const admins = (await list('users')).filter(u => u.role === 'admin' && u.email);
    if (admins.length) {
      const rows = failed.map(c => `<tr><td style="padding:6px 10px;border-bottom:1px solid #eee"><strong>${c.group}</strong></td><td style="padding:6px 10px;border-bottom:1px solid #eee">${c.name}</td><td style="padding:6px 10px;border-bottom:1px solid #eee;color:#b91c1c">${c.detail || ''}</td></tr>`).join('');
      const html = `
        <div style="font-family:system-ui,Arial,sans-serif;max-width:620px;margin:0 auto">
          <h2 style="color:#b91c1c;margin:0 0 4px">⚠︎ ${title}</h2>
          <p style="color:#475569;margin:0 0 16px">The nightly health check at ${new Date(report.at).toLocaleString('en-US', { timeZone: 'America/New_York' })} found problems. Passed ${report.summary.passed}/${report.summary.total}; ${report.summary.failed} failed, ${report.summary.warned} warning(s). You'll get this alert after each nightly check until it's fixed.</p>
          <table style="border-collapse:collapse;width:100%;font-size:14px"><thead><tr style="background:#f8fafc"><th style="text-align:left;padding:6px 10px">Area</th><th style="text-align:left;padding:6px 10px">Check</th><th style="text-align:left;padding:6px 10px">Detail</th></tr></thead><tbody>${rows}</tbody></table>
          <p style="color:#64748b;margin:16px 0 0;font-size:13px">The full log is attached. Open the app → Clarke Mechanical Bot to run a fresh sweep, see everything, or download any earlier log.</p>
        </div>`;
      // Attach the full log so you can read every detail straight from the email.
      let attachments;
      try { attachments = [{ filename: logFilename(report), content: Buffer.from(await buildLog(report), 'utf8'), contentType: 'text/plain' }]; } catch { attachments = undefined; }
      for (const a of admins) {
        try { await sendMail({ type: 'diagnostic_alert', to: a.email, toName: a.name, subject: `⚠︎ ${title} — Clarke Mechanical`, html, sentBy: 'Clarke Mechanical Bot', attachments }); }
        catch (e) { console.error('[diagnostics] email to', a.email, 'failed:', e.message); }
      }
    }
  } catch (e) { console.error('[diagnostics] alert email failed:', e.message); }
}

// Run the scheduled sweep. The nightly job forces it; the server's backup timer calls
// it without force, in which case it only runs in the small-hours backup window and
// only if nothing has run for 20 hours. Alerts admins on every failing run. When it is
// the nightly run, it closes the maintenance window as its very last step.
async function runScheduledSweep({ force = false, nightly = false } = {}) {
  try {
    if (!force) {
      if (!inBackupWindow()) return { skipped: 'not the nightly window' };
      const recent = (await list('diagnostic_reports'))
        .filter(r => r.trigger === 'scheduled')
        .sort((a, b) => (b.at || '').localeCompare(a.at || ''))[0];
      if (recent && (Date.now() - new Date(recent.at).getTime()) < GATE_MS) {
        return { skipped: 'ran recently', last: recent.at };
      }
    }
    const report = await runAndStore({ trigger: 'scheduled' });
    if (!report.ok) await alertFailure(report);
    return { ran: true, ok: report.ok, status: report.status, summary: report.summary };
  } catch (e) {
    console.error('[diagnostics] scheduled sweep failed:', e.message);
    return { error: e.message };
  } finally {
    if (nightly) { try { await require('./maintenance').end(); } catch (e) { console.error('[maintenance] could not close the window:', e.message); } }
  }
}

module.exports = { runSweep, runAndStore, saveReport, latestReport, history, runScheduledSweep, alertFailure, buildLog, logFilename, SWEEP_INTERVAL_MS, MAX_REPORTS };
