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

const list = folder => { try { return fs.readdirSync(folder); } catch { return []; } };

/** The first record of a thread's saved session: what it is and where it runs. Undefined when there is none to read. */
function sessionMeta(threadId, options) {
  const created = parseInt(threadId.replaceAll('-', '').slice(0, 12), 16); // thread IDs are UUIDv7, and sessions are filed by local day
  if (!(created < 8e15)) return undefined;
  for (const shift of [0, -1, 1]) { // the clock's zone may have changed since
    const day = new Date(created);
    day.setDate(day.getDate() + shift);
    const folder = path.join(codexHome(options), 'sessions', String(day.getFullYear()), ...[day.getMonth() + 1, day.getDate()].map(part => String(part).padStart(2, '0')));
    const name = list(folder).find(entry => entry.endsWith(`-${threadId}.jsonl`));
    if (!name) continue;
    let handle;
    try {
      handle = fs.openSync(path.join(folder, name), 'r');
      const buffer = Buffer.alloc(1024 * 1024), [line] = buffer.toString('utf8', 0, fs.readSync(handle, buffer, 0, buffer.length, 0)).split('\n', 1);
      const { type, payload } = JSON.parse(line);
      return type === 'session_meta' && payload?.id === threadId ? payload : undefined;
    } catch { return undefined; }
    finally { if (handle !== undefined) fs.closeSync(handle); }
  }
  return undefined;
}

// Codex before May 2026 wrote no thread_source; its subagents already had an object as their source.
const forPeople = ({ thread_source = 'user', source }) => thread_source === 'user' && typeof source === 'string' && source !== 'exec';

/** Whether Codex's own record says this thread is a subagent, a reviewer or a `codex exec` run. */
export function isHelperThread(threadId, options) {
  const meta = sessionMeta(threadId, options);
  return meta !== undefined && !forPeople(meta);
}

/**
 * The folder of a session a person has open in a Codex window, or undefined. Subagents, reviewers and
 * `codex exec` runs hold the same lock, so only Codex's own record tells them apart; without it the answer is no.
 */
export function openSessionFolder(threadId, options) {
  if (threadIsOpen(threadId, options) !== true) return undefined;
  const meta = sessionMeta(threadId, options);
  return meta && forPeople(meta) ? String(meta.cwd ?? '') : undefined;
}

/** Every such session, newest first. `unread` says that another open one has no readable record. */
export function openSessions(options) {
  const sessions = [];
  for (const name of list(path.join(codexHome(options), 'thread-writer-locks')).filter(entry => entry.endsWith('.lock')).sort().reverse()) {
    const threadId = name.slice(0, -5), cwd = openSessionFolder(threadId, options);
    if (cwd !== undefined) sessions.push({ thread_id: threadId, cwd });
    else if (threadIsOpen(threadId, options) && !isHelperThread(threadId, options)) sessions.unread = true;
  }
  return sessions;
}

export function codexHome({ env = process.env, homeDir = os.homedir(), platform = process.platform } = {}) {
  const raw = readEnvLast(env, 'CODEX_HOME', platform);
  const configured = typeof raw === 'string' && raw.trim();
  return path.resolve(configured || path.join(homeDir, '.codex'));
}
