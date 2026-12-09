// The panel's door (/ui). Everything here is about who may reach it and how a session is kept.
// Nothing in /ui is reachable unless ALL of these hold: the TCP peer is loopback, no tunnel/proxy
// header is present, the Host header names loopback, and (past the login) a live admin session.
import crypto from 'node:crypto';

export const UI_COOKIE = 'keysmith_ui';
export const UI_TTL_MS = 30 * 60 * 1000;
const UI_SESSIONS_MAX = 16;

const LOOPBACK_ADDRS = new Set(['127.0.0.1', '::1', '::ffff:127.0.0.1']);
const HOST_RE = /^(127\.0\.0\.1|localhost|\[::1\])(:\d{1,5})?$/i;
// A tunnel (cloudflared) reaches the gateway over loopback, so the peer address alone proves nothing.
const PROXY_HEADERS = ['cf-connecting-ip', 'cf-ray', 'x-forwarded-for'];

/** `null` when the request may see /ui at all, else the status to answer with (404 hides it, 403 refuses). */
export function boundaryStatus(req) {
  if (!LOOPBACK_ADDRS.has(req.socket?.remoteAddress || '')) return 404;
  for (const h of PROXY_HEADERS) if (req.headers[h] !== undefined) return 404;
  const host = req.headers.host;
  if (typeof host !== 'string' || !HOST_RE.test(host)) return 403;
  return null;
}

/** Same-origin check for a POST: an Origin header is required and must be this very host. */
export function originOk(req) {
  const origin = req.headers.origin;
  const host = req.headers.host;
  if (typeof origin !== 'string' || typeof host !== 'string') return false;
  return origin.toLowerCase() === `http://${host.toLowerCase()}`;
}

export function cookieValue(req, name) {
  for (const part of String(req.headers.cookie || '').split(';')) {
    const i = part.indexOf('=');
    if (i > 0 && part.slice(0, i).trim() === name) return part.slice(i + 1).trim();
  }
  return null;
}

function same(a, b) {
  const da = crypto.createHash('sha256').update(String(a ?? '')).digest();
  const db = crypto.createHash('sha256').update(String(b ?? '')).digest();
  return crypto.timingSafeEqual(da, db) && typeof a === 'string' && typeof b === 'string' && a.length > 0;
}

/** The CSRF token a POST carries (header or form field) equals the session's. */
export function csrfOk(session, presented) {
  return !!session && same(session.csrf, presented);
}

export function uiSessions(clock = () => Date.now()) {
  const live = new Map(); // token -> { exp, fp, csrf }
  return {
    create(entry) {
      const t = clock();
      for (const [k, s] of live) if (s.exp <= t) live.delete(k);
      while (live.size >= UI_SESSIONS_MAX) live.delete(live.keys().next().value);
      const token = crypto.randomBytes(32).toString('base64url');
      live.set(token, { exp: t + UI_TTL_MS, fp: entry.fp, csrf: crypto.randomBytes(24).toString('base64url') });
      return token;
    },
    /** `{ entry, csrf, token }` for a live token whose key is still configured, enabled, unexpired and admin. */
    get(token, entries, isExpired) {
      const s = token ? live.get(token) : null;
      if (!s) return null;
      if (s.exp <= clock()) {
        live.delete(token);
        return null;
      }
      const entry = (entries || []).find((e) => e.fp === s.fp);
      if (!entry || entry.disabled || !entry.admin || isExpired(entry.expires)) {
        live.delete(token);
        return null;
      }
      return { entry, csrf: s.csrf, token };
    },
    drop(token) {
      live.delete(token);
    },
  };
}

export function sessionCookie(token, maxAgeS = UI_TTL_MS / 1000) {
  return `${UI_COOKIE}=${token}; Path=/ui; HttpOnly; SameSite=Strict; Max-Age=${maxAgeS}`;
}
