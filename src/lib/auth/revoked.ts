import fs from 'node:fs';
import path from 'node:path';
import { SECRETS_FILE } from '../config.ts';
import { tokenExp, tokenKey } from './device.ts';

// Revoked device tokens. A token is stateless (HMAC), so deleting the cookie
// cannot kill a stolen copy: the server has to remember it. Kept beside the
// secrets file (survives restarts — an in-memory list would hand a cookie
// thief three fresh PIN strikes after every restart), keyed by the token's
// hash, each entry dropped once the token would have expired anyway.
const FILE = path.join(path.dirname(SECRETS_FILE), 'revoked.json');

let cache: Record<string, number> | null = null;

function load(): Record<string, number> {
  if (cache) return cache;
  try {
    cache = JSON.parse(fs.readFileSync(FILE, 'utf8')) as Record<string, number>;
  } catch {
    cache = {};
  }
  return cache;
}

export function isRevoked(token: string): boolean {
  return tokenKey(token) in load();
}

export function revoke(token: string): void {
  const now = Date.now();
  const list = load();
  for (const [k, exp] of Object.entries(list)) if (exp <= now) delete list[k];
  list[tokenKey(token)] = tokenExp(token);
  fs.mkdirSync(path.dirname(FILE), { recursive: true });
  const tmp = `${FILE}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(list), { mode: 0o600 });
  fs.renameSync(tmp, FILE);
}
