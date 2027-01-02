import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { readEnvLast } from '../../child-env.mjs';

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

/** IDs of the threads some Codex process has open now, subagents included; empty where the lock cannot be read. */
export function openThreadIds(options) {
  let names = [];
  try { names = fs.readdirSync(path.join(codexHome(options), 'thread-writer-locks')); } catch { /* no Codex session has run here */ }
  return names.filter(name => name.endsWith('.lock')).map(name => name.slice(0, -5)).filter(id => threadIsOpen(id, options) === true);
}

export function codexHome({ env = process.env, homeDir = os.homedir(), platform = process.platform } = {}) {
  const raw = readEnvLast(env, 'CODEX_HOME', platform);
  const configured = typeof raw === 'string' && raw.trim();
  return path.resolve(configured || path.join(homeDir, '.codex'));
}
