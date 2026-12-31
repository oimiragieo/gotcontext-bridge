import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { readEnv } from './binary.mjs';

/**
 * Whether some Codex process has the thread open: each holds an exclusive lock on this file while it does.
 * shortcut: only Windows shows that lock to a reader; elsewhere the answer is undefined.
 */
export function threadIsOpen(threadId, { platform = process.platform, ...options } = {}) {
  if (platform !== 'win32' || process.platform !== 'win32' || !/^[\w-]{1,100}$/.test(threadId)) return undefined;
  let handle;
  try {
    handle = fs.openSync(path.join(codexHome({ platform, ...options }), 'thread-writer-locks', `${threadId}.lock`), 'r');
    fs.readSync(handle, Buffer.alloc(1), 0, 1, 0);
    return false;
  } catch (error) { return error.code === 'EBUSY' ? true : undefined; }
  finally { if (handle !== undefined) fs.closeSync(handle); }
}

export function codexHome({ env = process.env, homeDir = os.homedir(), platform = process.platform } = {}) {
  const raw = readEnv(env, 'CODEX_HOME', { caseInsensitive: platform === 'win32' });
  const configured = typeof raw === 'string' && raw.trim();
  return path.resolve(configured || path.join(homeDir, '.codex'));
}
