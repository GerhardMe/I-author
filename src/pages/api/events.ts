// GET /api/events — the commit announcement stream (server-sent events).
// Every successful commit in the works dir rides out here: the seq orders
// the events, the coordinates update the live history view. On connect the
// current seq goes out first — the baseline that closes offline gaps on
// reconnect (missed commits produce a seq jump, which the client treats
// exactly like a fresh event). Reads ride
// the normal auth middleware; a logged-out tab gets 401 and EventSource
// stops itself.
import type { APIRoute } from 'astro';
import { verifyToken } from '../../lib/auth/device.ts';
import { isIdleLocked } from '../../lib/auth/idle.ts';
import { loadSecrets } from '../../lib/auth/secrets.ts';
import { DEVICE_COOKIE } from '../../lib/config.ts';
import { commitSeq, onCommit } from '../../lib/git.ts';

const PING_MS = 20_000;

export const GET: APIRoute = (ctx) => {
  // the middleware checked the cookie once, at connect; a stream outlives
  // that check, so every send and ping re-checks it — a locked, logged-out
  // or revoked session stops receiving commit paths and the tab finds out
  const token = ctx.cookies.get(DEVICE_COOKIE)?.value;
  const alive = (): boolean => {
    const secrets = loadSecrets();
    if (!secrets) return true; // pre-setup: open
    return verifyToken(token, secrets.sessionSecret) && !isIdleLocked(token!);
  };
  const encoder = new TextEncoder();
  let off: (() => void) | null = null;
  let ping: ReturnType<typeof setInterval> | null = null;

  const stream = new ReadableStream({
    start(controller) {
      const cleanup = () => {
        if (off) off();
        off = null;
        if (ping) {
          clearInterval(ping);
          ping = null;
        }
        try {
          controller.close();
        } catch {
          // already closed
        }
      };
      const send = (data: unknown): void => {
        if (!alive()) return cleanup();
        try {
          controller.enqueue(encoder.encode(`data: ${JSON.stringify(data)}\n\n`));
        } catch {
          cleanup();
        }
      };
      ctx.request.signal.addEventListener('abort', cleanup);
      send({ base: commitSeq() }); // the reconnect baseline, before subscribing
      off = onCommit(send);
      ping = setInterval(() => {
        if (!alive()) return cleanup();
        // a comment line: keeps Caddy/proxies from idling the connection
        try {
          controller.enqueue(encoder.encode(': ping\n\n'));
        } catch {
          cleanup();
        }
      }, PING_MS);
    },
    cancel() {
      if (off) off();
      off = null;
      if (ping) {
        clearInterval(ping);
        ping = null;
      }
    },
  });
  return new Response(stream, {
    headers: {
      'content-type': 'text/event-stream',
      'cache-control': 'no-cache',
    },
  });
};
