// Remembers which build of the app each staff member's devices are running.
//
// The iPhone app carries its own copy of the code, so a fix only reaches a phone when
// a new build is installed. This records, per person, the last build seen from the
// iPhone app and from the website, so an admin can see at a glance whose phone is
// still on an old version (Clarke Mechanical Bot page → App versions).
//   • New builds send X-App-Build / X-App-Platform.
//   • Old builds send neither — they're recognised as the iPhone app by their origin
//     (https://localhost / capacitor://) and recorded as "old version".
const jwt = require('jsonwebtoken');

const lastWrite = new Map();           // `${userId}|${platform}` → { at, build }
const EVERY_MS = 30 * 60 * 1000;

function platformOf(req) {
  const h = String(req.headers['x-app-platform'] || '').toLowerCase();
  if (h === 'app' || h === 'web') return h;
  const origin = String(req.headers.origin || req.headers.referer || '');
  return /^(capacitor|ionic):\/\/|^https?:\/\/localhost(?::|\/|$)/i.test(origin) ? 'app' : 'web';
}

function middleware(JWT_SECRET) {
  return (req, res, next) => {
    next();                             // never slow a request down for this
    try {
      const h = req.headers.authorization || '';
      if (!h.startsWith('Bearer ') || req.method === 'OPTIONS') return;
      const u = jwt.verify(h.slice(7), JWT_SECRET);
      if (!u?.id || String(u.id).startsWith('__diagnostic') || u.role === 'customer') return;
      const platform = platformOf(req);
      const raw = String(req.headers['x-app-build'] || '').slice(0, 40);
      const build = raw && !Number.isNaN(new Date(raw).getTime()) ? raw : null;
      const key = `${u.id}|${platform}`, prev = lastWrite.get(key), now = Date.now();
      if (prev && prev.build === build && now - prev.at < EVERY_MS) return;
      lastWrite.set(key, { at: now, build });
      if (lastWrite.size > 2000) lastWrite.clear();
      const { update } = require('./db');
      update('users', u.id, { [`client_${platform}_build`]: build, [`client_${platform}_seen`]: new Date(now).toISOString() }).catch(() => {});
    } catch { /* not signed in / bad token — nothing to record */ }
  };
}

module.exports = { middleware, platformOf };
