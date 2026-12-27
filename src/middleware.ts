import type { APIContext, MiddlewareNext } from 'astro';
import { defineMiddleware } from 'astro:middleware';
import { DEVICE_COOKIE, DEVICE_TTL_MS } from './lib/config.ts';
import { createToken, tokenExp, verifyToken } from './lib/auth/device.ts';
import { isIdleLocked, touch } from './lib/auth/idle.ts';
import { loadSecrets } from './lib/auth/secrets.ts';
import { isSecure, json } from './lib/http.ts';
// for its side effect: the SIGTERM flush is registered from the first request
// on (in Kubernetes the readiness probe, seconds after start), not from the
// first API hit. As PID 1 in a container, node ignores a SIGTERM nobody
// listens for — the pod then hangs until it is killed.
import './lib/autosave.ts';

const SETUP_PATHS = new Set(['/setup', '/api/setup']);
const ALWAYS_PUBLIC = new Set(['/login', '/api/login', '/api/session', '/api/logout']);
// requests the app makes on its own, not the author: they must not keep an
// idle session alive (an open tab's commit stream reconnects by itself)
const PASSIVE = new Set(['/api/events']);

// on every response, guard answers included. No script-src (owner decision
// 2026-11-29): framing, sniffing, referrers and HSTS only.
function secure(ctx: APIContext, res: Response): Response {
  const h: Record<string, string> = {
    'content-security-policy': "frame-ancestors 'none'",
    'x-frame-options': 'DENY',
    'x-content-type-options': 'nosniff',
    'referrer-policy': 'no-referrer',
    'permissions-policy': 'camera=(), microphone=(), geolocation=(), payment=(), usb=()',
  };
  // HSTS only over https, and for this host alone (no includeSubDomains)
  if (isSecure(ctx)) h['strict-transport-security'] = 'max-age=31536000';
  try {
    for (const [k, v] of Object.entries(h)) res.headers.set(k, v);
    return res;
  } catch {
    // immutable headers (e.g. a Response.redirect): copy, then set
    const copy = new Response(res.body, res);
    for (const [k, v] of Object.entries(h)) copy.headers.set(k, v);
    return copy;
  }
}

export const onRequest = defineMiddleware(async (ctx, next) =>
  secure(ctx, await guard(ctx, next)),
);

async function guard(ctx: APIContext, next: MiddlewareNext): Promise<Response> {
  const url = new URL(ctx.request.url);
  const p = url.pathname.replace(/\/+$/, '') || '/';
  let secrets: ReturnType<typeof loadSecrets>;
  try {
    secrets = loadSecrets();
  } catch (e) {
    // a broken secrets file locks everything (never falls open into setup)
    console.error(`[auth] ${(e as Error).message} — refusing all requests`);
    return new Response('server misconfigured', { status: 503 });
  }

  if (!secrets) {
    // pre-setup the app is OPEN (owner decision 2026-10-09): nothing exists to
    // log into yet, so pages and APIs pass; the app shell offers "set up 2FA"
    // instead of lock/log out until /setup has run
    return next();
  }
  if (SETUP_PATHS.has(p)) {
    if (p.startsWith('/api/')) return json(ctx, { error: 'already set up' }, 403);
    return ctx.redirect('/');
  }

  if (p === '/api/session' || p === '/api/logout') return next();

  const token = ctx.cookies.get(DEVICE_COOKIE)?.value;
  const valid = verifyToken(token, secrets.sessionSecret);

  if (p === '/login') {
    if (valid && token && !isIdleLocked(token)) return ctx.redirect('/');
    return next();
  }
  if (ALWAYS_PUBLIC.has(p)) return next();

  if (!valid) {
    if (p.startsWith('/api/')) return json(ctx, { error: 'anon' }, 401);
    return ctx.redirect('/login');
  }

  if (isIdleLocked(token!)) {
    if (p.startsWith('/api/')) return json(ctx, { error: 'locked' }, 401);
    return ctx.redirect('/login?locked=1');
  }

  if (!PASSIVE.has(p)) touch(token!);

  if (tokenExp(token) - Date.now() < DEVICE_TTL_MS / 2) {
    const { token: fresh } = createToken(secrets.sessionSecret, DEVICE_TTL_MS);
    touch(fresh); // the next request carries the new cookie; without a `seen`
    // entry it would read as idle-locked (no entry = locked) and bounce the
    // author to a PIN re-entry halfway through the cookie's life
    ctx.cookies.set(DEVICE_COOKIE, fresh, {
      path: '/',
      httpOnly: true,
      sameSite: 'strict',
      secure: isSecure(ctx),
      maxAge: DEVICE_TTL_MS / 1000,
    });
  }

  return next();
}