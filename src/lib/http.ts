import type { APIContext } from 'astro';
import { FORCE_SECURE_COOKIES } from './config.ts';

// a missing works entry: routes decide the status by TYPE, not by comparing
// error message text (a renamed message once meant a silently wrong status)
export class NotFoundError extends Error {}

export function json(ctx: APIContext, data: unknown, status = 200, noStore = false): Response {
  const headers: Record<string, string> = { 'content-type': 'application/json' };
  // one-time secrets (setup) must never sit in a shared or browser cache
  if (noStore) headers['cache-control'] = 'no-store';
  return new Response(JSON.stringify(data), { status, headers });
}

export function isSecure(ctx: APIContext): boolean {
  return FORCE_SECURE_COOKIES || ctx.request.headers.get('x-forwarded-proto') === 'https';
}

// who is knocking, for the log only — never for a security decision. Behind
// Caddy the socket is always the proxy, so the forwarded address is the one
// worth reading; it is client-forgeable only where Caddy passes it through,
// and nothing but a log line depends on it.
export function clientIp(ctx: APIContext): string {
  const fwd = ctx.request.headers.get('x-forwarded-for');
  if (fwd) return fwd;
  try {
    return ctx.clientAddress;
  } catch {
    return 'unknown';
  }
}

// the error text a route may send back. App errors (thrown with a chosen
// message: 'already exists', 'invalid path', a latex log tail) pass through;
// system and child-process errors carry a `code` and with it absolute server
// paths or git's stderr — those are logged in full and answered generically.
export function publicError(e: unknown): string {
  const err = e as NodeJS.ErrnoException;
  if (err?.code === undefined) return err?.message ?? 'error';
  console.error(err);
  return err.code === 'ENOENT' ? 'not found' : 'server error';
}
