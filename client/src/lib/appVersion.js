import { Capacitor } from '@capacitor/core';

// Which build of the app is this, and is it the iPhone app or the website?
// (The iPhone app carries its own copy of the code and only changes when a new build
// is installed — this is how to tell whether a phone actually has the latest fixes.)
/* global __APP_BUILD__ */
export const APP_BUILD = typeof __APP_BUILD__ !== 'undefined' ? __APP_BUILD__ : null;
export const APP_PLATFORM = (() => { try { return Capacitor?.isNativePlatform?.() ? 'app' : 'web'; } catch { return 'web'; } })();
export const buildLabel = (iso = APP_BUILD) => {
  if (!iso) return 'unknown';
  try { return new Date(iso).toLocaleString('en-US', { month: 'short', day: 'numeric', year: 'numeric', hour: 'numeric', minute: '2-digit' }); } catch { return String(iso); }
};
