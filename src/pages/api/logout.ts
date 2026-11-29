import type { APIRoute } from 'astro';
import { clearIdle } from '../../lib/auth/idle.ts';
import { verifyToken } from '../../lib/auth/device.ts';
import { revoke } from '../../lib/auth/revoked.ts';
import { loadSecrets } from '../../lib/auth/secrets.ts';
import { DEVICE_COOKIE } from '../../lib/config.ts';
import { flushAll } from '../../lib/autosave.ts';
import { json } from '../../lib/http.ts';

export const POST: APIRoute = async (ctx) => {
  // lock/log-out must not strand a pending burst uncommitted
  await flushAll();
  const token = ctx.cookies.get(DEVICE_COOKIE)?.value;
  if (token) clearIdle(token);
  // log out ends the device's trust server-side too: a copy of the cookie
  // must not outlive the session it came from
  const secrets = loadSecrets();
  if (token && secrets && verifyToken(token, secrets.sessionSecret)) revoke(token);
  ctx.cookies.delete(DEVICE_COOKIE, { path: '/' });
  return json(ctx, { ok: true });
};