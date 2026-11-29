// The tab's view of the session. The server idle-locks after IAUTHOR_IDLE_LOCK
// without requests, but a tab left open keeps showing the app until its next
// request bounces — returning to it looked logged in. So the tab asks
// /api/session (which never extends the session) whenever it comes back into
// view, and once a minute while visible; anything but 'open' leaves for the
// login page, the unsynced draft parked in sessionStorage first (openFile
// restores it after the unlock — the same hand-off as sync's onAuthLost).
import { flushDraft } from './editor.ts';

const CHECK_MS = 60_000;

export async function checkSession(): Promise<void> {
  let state: string;
  try {
    const res = await fetch('/api/session', { cache: 'no-store' });
    state = ((await res.json()) as { state: string }).state;
  } catch {
    return; // offline: nothing to decide, the next check will
  }
  if (state === 'open' || state === 'setup') return;
  flushDraft();
  location.replace(state === 'locked' ? '/login?locked=1' : '/login');
}

export function watchSession(): void {
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'visible') void checkSession();
  });
  // a page restored from the back/forward cache runs no boot
  window.addEventListener('pageshow', (e) => {
    if (e.persisted) void checkSession();
  });
  setInterval(() => {
    if (document.visibilityState === 'visible') void checkSession();
  }, CHECK_MS);
}
