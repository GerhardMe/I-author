import fs from 'node:fs';
import path from 'node:path';
import { SECRETS_FILE } from '../config.ts';

export interface RecoveryCode {
  id: string;
  salt: string;
  hash: string;
  used?: boolean;
}

export interface Secrets {
  version: number;
  createdAt: string;
  pin: { salt: string; hash: string };
  totpSecret: string;
  totpLast?: number; // last accepted TOTP counter: a code is good once
  sessionSecret: string;
  recovery: RecoveryCode[];
}

let cache: Secrets | null | undefined;

// null ONLY when the file does not exist — the one state that means "not set
// up yet" and opens the app. Anything else (unreadable, corrupt JSON) throws:
// a broken secrets file must lock everything, never fall open into pre-setup.
// A failure is not cached, so a repaired file takes effect on the next request.
export function loadSecrets(): Secrets | null {
  if (cache !== undefined) return cache;
  let raw: string;
  try {
    raw = fs.readFileSync(SECRETS_FILE, 'utf8');
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === 'ENOENT') return (cache = null);
    throw new Error(`secrets file unreadable: ${(e as Error).message}`);
  }
  const parsed = JSON.parse(raw) as Secrets; // corrupt JSON throws
  if (!parsed?.pin?.hash || !parsed.totpSecret || !parsed.sessionSecret) {
    throw new Error('secrets file incomplete');
  }
  return (cache = parsed);
}

export function saveSecrets(s: Secrets): void {
  fs.mkdirSync(path.dirname(SECRETS_FILE), { recursive: true });
  const tmp = `${SECRETS_FILE}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(s, null, 2), { mode: 0o600 });
  fs.renameSync(tmp, SECRETS_FILE);
  try {
    fs.chmodSync(SECRETS_FILE, 0o600);
  } catch {
    /* not critical */
  }
  cache = s;
}