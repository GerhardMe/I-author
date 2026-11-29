// ONE global login bucket for every attempt, trusted device or not (owner
// decision 2026-11-29): a lockout is a signal that someone else is trying —
// locking the owner out for a while is intended; they investigate over ssh,
// and a service restart clears it. 4 fails are free; the 5th starts a lock
// that doubles per further fail up to 15 min. The fail count forgives only
// after an hour with NO fails — never when a lock merely expires (that once
// reset the counter after every lock and allowed ~5 guesses a minute forever).
const FORGIVE_MS = 60 * 60_000;
const MAX_LOCK_MS = 15 * 60_000;

let fails = 0;
let until = 0;
let last = 0;

export function isBlocked(): boolean {
  return until > Date.now();
}

export function recordFail(): void {
  const now = Date.now();
  if (now - last > FORGIVE_MS) fails = 0;
  last = now;
  fails += 1;
  if (fails >= 5) until = now + Math.min(2 ** (fails - 5) * 30_000, MAX_LOCK_MS);
}

export function recordSuccess(): void {
  fails = 0;
  until = 0;
}

export function failCount(): number {
  return fails;
}
