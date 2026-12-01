import { useEffect, useRef, useState } from 'react';
import { Wrench, Clock, ShieldCheck } from 'lucide-react';
import api from '../api/client';
import { useAuth } from '../context/AuthContext';

/*
 * Nightly maintenance screen.
 *
 * Every night at 11:00 PM Eastern the Clarke Mechanical Bot checks the whole system.
 * While it runs, everyone sees this screen instead of the app — except staff an admin
 * has allowed to keep working (Clarke Mechanical Bot page) and admins, who get a
 * "Continue anyway" button. The app stays loaded underneath, so work saved on a phone
 * keeps uploading and nothing typed is lost; the screen lifts by itself when the check
 * is done.
 *
 * Fails open: if the status can't be read (offline, server asleep) the app is shown.
 */
const nyHour = () => Number(new Intl.DateTimeFormat('en-US', { timeZone: 'America/New_York', hour: 'numeric', hour12: false }).format(new Date())) % 24;
const fmtTime = (iso) => { try { return new Date(iso).toLocaleTimeString('en-US', { hour: 'numeric', minute: '2-digit' }); } catch { return ''; } };

async function fetchStatus() {
  const ctrl = new AbortController();
  const t = setTimeout(() => ctrl.abort(), 8000);
  try {
    const token = localStorage.getItem('token');
    const r = await fetch(`${api.defaults.baseURL}/maintenance`, { headers: token ? { Authorization: `Bearer ${token}` } : {}, signal: ctrl.signal, cache: 'no-store' });
    if (!r.ok) return null;
    return await r.json();
  } catch { return null; } finally { clearTimeout(t); }
}

export default function MaintenanceGate({ children }) {
  const { user } = useAuth();
  const [st, setSt] = useState(null);
  const [bypass, setBypass] = useState(false);
  const [now, setNow] = useState(Date.now());
  const timer = useRef(null);

  useEffect(() => {
    let alive = true;
    const check = async () => {
      if (document.visibilityState === 'hidden') return schedule();
      const s = await fetchStatus();
      if (!alive) return;
      if (s) { setSt(s); if (!s.active) setBypass(false); }
      schedule(s);
    };
    // Check often while maintenance is on or about to start (10:55 PM–1 AM Eastern);
    // otherwise every 2 minutes while the app is on screen (hidden tabs don't check),
    // so a maintenance run started by hand in the daytime shows up quickly too.
    const schedule = (s) => {
      clearTimeout(timer.current);
      const h = nyHour(), m = new Date().getMinutes();
      const nearWindow = h === 23 || h === 0 || (h === 22 && m >= 55);
      timer.current = setTimeout(check, s?.active ? 20000 : nearWindow ? 60000 : 2 * 60000);
    };
    check();
    const onVis = () => { if (document.visibilityState === 'visible') check(); };
    document.addEventListener('visibilitychange', onVis);
    window.addEventListener('online', check);
    return () => { alive = false; clearTimeout(timer.current); document.removeEventListener('visibilitychange', onVis); window.removeEventListener('online', check); };
  }, [user?.id]);

  const blocked = !!st?.active && !st.allowed && !bypass;
  useEffect(() => {
    if (!blocked) return;
    const iv = setInterval(() => setNow(Date.now()), 30000);
    document.documentElement.classList.add('modal-open');
    return () => { clearInterval(iv); document.documentElement.classList.remove('modal-open'); };
  }, [blocked]);

  const end = st?.expected_end ? new Date(st.expected_end).getTime() : null;
  const minsLeft = end ? Math.ceil((end - now) / 60000) : null;

  return (
    <>
      {/* The app stays mounted (hidden from touch + screen readers) so queued uploads keep syncing. */}
      <div aria-hidden={blocked || undefined} inert={blocked || undefined} style={blocked ? { pointerEvents: 'none', userSelect: 'none' } : undefined}>
        {children}
      </div>
      {blocked && (
        <div role="alertdialog" aria-modal="true" aria-labelledby="maint-title"
          className="fixed inset-0 z-[20000] bg-slate-900 text-white flex items-center justify-center p-6 overflow-y-auto"
          style={{ paddingTop: 'max(1.5rem, env(safe-area-inset-top))', paddingBottom: 'max(1.5rem, env(safe-area-inset-bottom))' }}>
          <div className="w-full max-w-md text-center">
            <div className="mx-auto mb-5 w-20 h-20 rounded-3xl bg-blue-600/20 text-blue-300 flex items-center justify-center"><Wrench size={38} /></div>
            <h1 id="maint-title" className="text-2xl font-bold">System under maintenance</h1>
            <p className="mt-2 text-slate-300">{st.message || 'Clarke Mechanical is doing its nightly system check.'} It usually takes about 15 to 30 minutes.</p>

            <div className="mt-5 rounded-2xl bg-white/5 border border-white/10 px-4 py-4 text-left space-y-2">
              <p className="flex items-center gap-2 text-sm text-slate-200"><Clock size={16} className="shrink-0 text-blue-300" />
                <span>Started at <span className="font-semibold">{fmtTime(st.started_at)}</span>{st.expected_end && <> · expected back around <span className="font-semibold">{fmtTime(st.expected_end)}</span></>}</span>
              </p>
              <p className="flex items-center gap-2 text-sm text-slate-200"><ShieldCheck size={16} className="shrink-0 text-emerald-300" />
                <span>{minsLeft != null && minsLeft > 0 ? `About ${minsLeft} minute${minsLeft === 1 ? '' : 's'} left.` : 'Finishing up — almost done.'} This screen clears by itself. Nothing you saved is lost.</span>
              </p>
            </div>

            <p className="mt-5 text-sm text-slate-400">Emergency? Call the office{user && user.role !== 'customer' ? ' or ask an admin to let you in' : ''}.</p>

            {st.can_bypass && (
              <button type="button" onClick={() => setBypass(true)}
                className="mt-4 w-full min-h-[52px] rounded-xl bg-white text-slate-900 font-semibold hover:bg-slate-100 active:bg-slate-200">
                Continue anyway (admin)
              </button>
            )}
          </div>
        </div>
      )}
    </>
  );
}
