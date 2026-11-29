import type { APIRoute } from 'astro';
import { createToken, tokenKey, verifyToken } from '../../lib/auth/device.ts';
import { clearIdle, touch } from '../../lib/auth/idle.ts';
import { isValidPin, verifySecret } from '../../lib/auth/pin.ts';
import { failCount, isBlocked, recordFail, recordSuccess } from '../../lib/auth/ratelimit.ts';
import { findRecoveryEntry } from '../../lib/auth/recovery.ts';
import { revoke } from '../../lib/auth/revoked.ts';
import { loadSecrets, saveSecrets } from '../../lib/auth/secrets.ts';
import { verifyTotp } from '../../lib/totp.ts';
import { clientIp, isSecure, json } from '../../lib/http.ts';
import { DEVICE_COOKIE, DEVICE_TTL_MS } from '../../lib/config.ts';

// wrong PINs per trusted device token before the token dies: TOTP is the
// lock, the PIN only a convenience on a device that already passed it — a
// cookie thief gets 3 guesses, then needs the authenticator (owner decision)
const STRIKES = 3;
const strikes = new Map<string, number>();

export const POST: APIRoute = async (ctx) => {
  const secrets = loadSecrets();
  if (!secrets) return json(ctx, { error: 'not set up' }, 401);

  const ip = clientIp(ctx);
  if (isBlocked()) return json(ctx, { error: 'rate_limited' }, 429);

  const body = (await ctx.request.json().catch(() => null)) as
    | { pin?: string; totp?: string; recovery?: string }
    | null;
  const pin = body?.pin ?? '';
  const token = ctx.cookies.get(DEVICE_COOKIE)?.value;
  const trusted = verifyToken(token, secrets.sessionSecret);
  const pinOk = isValidPin(pin) && verifySecret(pin, secrets.pin);

  let ok = false;
  let totpCounter: number | null = null;
  let recoveryEntry: ReturnType<typeof findRecoveryEntry> = null;
  if (pinOk) {
    if (trusted) {
      ok = true; // device already validated with TOTP once; PIN re-entry is enough
    } else {
      totpCounter = verifyTotp(secrets.totpSecret, body?.totp ?? '');
      // a code is good once: one at or before the last accepted step is a replay
      if (totpCounter !== null && totpCounter <= (secrets.totpLast ?? -1)) totpCounter = null;
      ok =
        totpCounter !== null ||
        !!(recoveryEntry = findRecoveryEntry(body?.recovery ?? '', secrets.recovery));
    }
  }

  if (!ok) {
    recordFail();
    const kind = trusted ? 'pin, trusted device' : 'pin + 2fa';
    console.warn(
      `[auth] FAILED login (${kind}) from ${ip} — ${failCount()} fails` +
        (isBlocked() ? ' — login LOCKED' : ''),
    );
    if (trusted && token) {
      const key = tokenKey(token);
      const n = (strikes.get(key) ?? 0) + 1;
      if (n >= STRIKES) {
        strikes.delete(key);
        revoke(token);
        ctx.cookies.delete(DEVICE_COOKIE, { path: '/' });
        console.warn(`[auth] device token REVOKED after ${STRIKES} wrong PINs, from ${ip}`);
        return json(ctx, { error: 'revoked' }, 401);
      }
      strikes.set(key, n);
    }
    return json(ctx, { error: 'wrong' }, 401);
  }

  if (recoveryEntry) recoveryEntry.used = true; // single use
  if (totpCounter !== null) secrets.totpLast = totpCounter;
  if (recoveryEntry || totpCounter !== null) saveSecrets(secrets);

  recordSuccess();
  console.warn(`[auth] login (${trusted ? 'pin, trusted device' : 'pin + 2fa'}) from ${ip}`);
  if (token) {
    strikes.delete(tokenKey(token));
    clearIdle(token);
  }
  const { token: fresh } = createToken(secrets.sessionSecret, DEVICE_TTL_MS);
  touch(fresh);
  ctx.cookies.set(DEVICE_COOKIE, fresh, {
    path: '/',
    httpOnly: true,
    sameSite: 'strict',
    secure: isSecure(ctx),
    maxAge: DEVICE_TTL_MS / 1000,
  });
  return json(ctx, { ok: true });
};
