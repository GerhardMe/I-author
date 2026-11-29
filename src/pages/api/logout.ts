import type { APIRoute } from 'astro';
import { clearIdle } from '../../lib/auth/idle.ts';
import { verifyToken } from '../../lib/auth/device.ts';
import { revoke } from '../../lib/auth/revoked.ts';
import { loadSecrets } from '../../lib/auth/secrets.ts';
import { DEVICE_COOKIE } from '../../lib/config.ts';
import { flushAll } from '../../lib/autosave.ts';
import { json } from '../../lib/http.ts';

export const POST: APIRoute = async (ctx) => {
  const token = ctx.cookies.get(DEVICE_COOKIE)?.value;
  const secrets = loadSecrets();
  const valid = !!token && !!secrets && verifyToken(token, secrets.sessionSecret);
  // the route is public (a locked tab must be able to log out), so only a
  // real session may set off the flush — the pending burst commits first so
  // log-out does not strand it; then the device's trust ends server-side
  // too: a copy of the cookie must not outlive the session it came from
  if (valid) {
    await flushAll();
    clearIdle(token!);
    revoke(token!);
  }
  ctx.cookies.delete(DEVICE_COOKIE, { path: '/' });
  return json(ctx, { ok: true });
};
