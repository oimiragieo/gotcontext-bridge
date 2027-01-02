// Privacy-preserving structured diagnostic logging engine and flight recorder.
// Pure Node.js >= 20 ESM, zero external dependencies, lock-free O_APPEND rollover,
// strict allowlist sanitization (never logs message text, paths, credentials, or raw stderr).
import { AsyncLocalStorage } from 'node:async_hooks';
import { createHash, randomBytes } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { performance } from 'node:perf_hooks';
import { readEnvLast } from './child-env.mjs';
import { hasUnsafeNodeDebug } from './node-debug.mjs';
import { REASONS, RETRIES, reasonOf } from './outcome.mjs';
import { resolveStateDirectory } from './state-directory.mjs';
import { defaultStateDir } from './store.mjs';

const DIAGNOSTIC_SCHEMA_VERSION = 1;
export const MAX_LINE_BYTES = 1024;
const MAX_WRITE_CHUNK_BYTES = 4096;
export const MAX_READ_SEGMENT_BYTES = 544 * 1024;
const MAX_BUFFERED_SPANS = 32;
const SEGMENT_CACHE_TTL_MS = 2000;
const MAX_SEGMENT_INDEX = 99;
const MAX_CACHE_ENTRIES = 64;
const MAX_READ_SEGMENTS = 256;
const MS_PER_DAY = 86_400_000;

const LEVEL_RANK = Object.freeze({
  debug: 10,
  info: 20,
  warn: 30,
  error: 40,
  off: 100,
});

export const ALLOWED_OPS = Object.freeze([
  'startup', 'shutdown', 'initialize', 'list_conversations', 'send', 'list_deliveries', 'list_tasks', 'list_activity', 'book_resource', 'list_resources', 'find_conversations',
  'bridge_doctor', 'bridge_panel', 'panel_history', 'panel_send', 'panel_retry_notice',
  'claude_mod_inbox', 'host_start', 'host_stop', 'host_liveness', 'host_request', 'hook', 'rpc',
]);
export const ALLOWED_APPS = Object.freeze(['claude', 'codex', 'antigravity', 'opencode', 'unknown']);
const OP_SET = new Set(ALLOWED_OPS);
const APP_SET = new Set(ALLOWED_APPS);
const COMP_SET = new Set(['mcp', 'service', 'store', 'ag_host', 'ag_hook', 'claude', 'codex', 'antigravity', 'opencode']);
const LVL_SET = new Set(['debug', 'info', 'warn', 'error']);
const CLIENT_SET = new Set([
  'claude-code', 'claude-desktop', 'claude-desktop-3p', 'cli', 'sdk-cli', 'claude-vscode',
  'codex-desktop', 'codex-terminal', 'antigravity', 'opencode', 'unknown',
]);
const TRANSPORT_SET = new Set([
  'auto', 'desktop', 'terminal', 'ssh', 'daemon', 'queue', 'direct', 'host', 'http', 'native', 'claude_mod',
]);
const RETRY_SET = new Set(RETRIES);
const CLI_KIND_SET = new Set(['agy', 'agentapi', 'codex', 'ssh', 'ps', 'powershell']);
const STDERR_CLASS_SET = new Set([
  'empty', 'pre_delivery_reject', 'auth', 'not_found', 'host_key', 'missing_bin', 'timeout', 'other',
]);
const COUNT_INT_SET = new Set([
  'returned', 'scanned', 'skipped', 'hosts', 'groups', 'live', 'contexts', 'gone', 'stalled',
  'unchecked', 'incompatible', 'waiters', 'warnings', 'issues', 'consecutive_failures', 'consecutive_timeouts',
]);
const COUNT_BOOL_SET = new Set(['cache_hit', 'coalesced', 'partial']);

const LOG_CONFIG_RE = /^(off|error|warn|info|debug)(,stderr)?$/i;
const ISO_UTC_RE = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})(?:\.(\d{1,6}))?Z$/;
const TRACE_RE = /^[0-9a-f]{16}$/;
const REF_RE = /^[0-9a-f]{12}$/;
const PHASE_RE = /^[a-z][a-z0-9_]{1,31}$/;
const DETAIL_RE = /^[a-z][a-z0-9_]{1,47}$/;
const ERR_CODE_RE = /^[A-Z][A-Z0-9_]{1,39}$/;
const SIGNAL_RE = /^SIG[A-Z0-9]{1,12}$/;
const SEGMENT_FILE_RE = /^bridge-(\d{4})(\d{2})(\d{2})-(\d{2})\.jsonl$/;

const CONTEXT_INHERITED_KEYS = ['comp', 'op', 'app', 'from', 'client', 'transport', 'target_ref', 'msg_ref'];
const FINISH_META_KEYS = [
  'ok', 'lvl', 'reason', 'delivered', 'retry', 'detail', 'err_code', 'http_status',
  'rpc_code', 'exit_code', 'signal', 'killed', 'wrote', 'cli_kind', 'host_pid',
  'stdout_bytes', 'stderr_bytes', 'stderr_class', 'budget_ms', 'attempt',
];
const DOCTOR_STRIP_KEYS = new Set(['pid', 'host_pid', 'target_ref', 'msg_ref', 'v']);

const diagStorage = new AsyncLocalStorage();
const segmentCache = new Map();
const stderrStates = new WeakMap();

// Clocks, file limits and the stderr mirror. Only tests replace them.
export const testing = {
  now: () => Date.now(), monoNow: () => performance.now(), stderr: undefined,
  maxSegmentBytes: 512 * 1024, maxSegments: 4, retentionDays: 14,
};

export function resetDiagnosticsCache() {
  segmentCache.clear();
}

function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function isSafeIntInRange(value, min, max) {
  return Number.isSafeInteger(value) && value >= min && value <= max;
}

function normalizeZero(value) {
  return value === 0 ? 0 : value;
}

function isValidIsoUtc(value) {
  if (typeof value !== 'string') return false;
  const m = ISO_UTC_RE.exec(value);
  if (!m) return false;
  const year = Number(m[1]);
  const month = Number(m[2]);
  const day = Number(m[3]);
  const hour = Number(m[4]);
  const minute = Number(m[5]);
  const second = Number(m[6]);
  if (hour > 23 || minute > 59 || second > 59) return false;
  const ms = Date.UTC(year, month - 1, day, hour, minute, second);
  if (!Number.isFinite(ms)) return false;
  const d = new Date(ms);
  return d.getUTCFullYear() === year && d.getUTCMonth() === month - 1 && d.getUTCDate() === day;
}

function samePath(a, b) {
  return process.platform === 'win32' ? a.toLowerCase() === b.toLowerCase() : a === b;
}

function cacheKeyFor(realDiag) {
  return process.platform === 'win32' ? realDiag.toLowerCase() : realDiag;
}

function formatUtcDay(nowMs) {
  const d = new Date(nowMs);
  const y = String(d.getUTCFullYear()).padStart(4, '0');
  const m = String(d.getUTCMonth() + 1).padStart(2, '0');
  const day = String(d.getUTCDate()).padStart(2, '0');
  return `${y}${m}${day}`;
}

function utcDayStartMs(nowMs) {
  const d = new Date(nowMs);
  return Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate());
}

function segmentFileName(dayKey, index) {
  return `bridge-${dayKey}-${String(index).padStart(2, '0')}.jsonl`;
}

function parseSegmentName(name) {
  const m = SEGMENT_FILE_RE.exec(name);
  if (!m) return null;
  const year = Number(m[1]);
  const month = Number(m[2]);
  const day = Number(m[3]);
  const index = Number(m[4]);
  const dayUtcMs = Date.UTC(year, month - 1, day);
  const d = new Date(dayUtcMs);
  if (d.getUTCFullYear() !== year || d.getUTCMonth() !== month - 1 || d.getUTCDate() !== day) return null;
  return { name, dayKey: `${m[1]}${m[2]}${m[3]}`, dayUtcMs, index };
}

function compareSegments(a, b) {
  if (a.dayKey !== b.dayKey) return a.dayKey < b.dayKey ? -1 : 1;
  return a.index - b.index;
}

function isUnsafeDebug(env) {
  try {
    return hasUnsafeNodeDebug(env);
  } catch {
    return true;
  }
}

/**
 * Parse GOTCONTEXT_BRIDGE_LOG matching `^(off|error|warn|info|debug)(,stderr)?$`.
 * Absent or invalid values default to `{ level: 'warn', stderr: false }`.
 */
export function parseLogConfig(env = process.env, { platform = process.platform } = {}) {
  try {
    const raw = readEnvLast(env, 'GOTCONTEXT_BRIDGE_LOG', platform);
    if (typeof raw !== 'string') return { level: 'warn', stderr: false };
    const m = LOG_CONFIG_RE.exec(raw.trim());
    if (!m) return { level: 'warn', stderr: false };
    return { level: m[1].toLowerCase(), stderr: Boolean(m[2]) };
  } catch {
    return { level: 'warn', stderr: false };
  }
}

/**
 * Deterministic privacy-preserving 12-hex correlation ref.
 * Returns `undefined` for empty or non-string inputs.
 */
export function hashRef(kind, value) {
  if (typeof kind !== 'string' || !kind.trim() || typeof value !== 'string' || !value.trim()) {
    return undefined;
  }
  return createHash('sha256').update(`${kind}:${value}`).digest('hex').slice(0, 12);
}

const STDERR_HOST_KEY_RE = /host key verification failed|remote host identification has changed|offending .* key|known_hosts/i;
const STDERR_MISSING_BIN_RE = /(?:command not found|not recognized as an internal or external command|is not recognized as the name of a cmdlet|\b(?:codex|agy|agentapi|ssh|opencode|powershell)\b[^\n]{0,40}\bnot found\b|\benoent\b)/i;
const STDERR_AUTH_RE = /\b(?:permission[_ ]denied|unauthenticated|unauthorized|authentication failed|access[_ ]denied|invalid[_ ]token|invalid[_ ]credentials|forbidden|401|403)\b/i;
const STDERR_TIMEOUT_RE = /\b(?:timed? ?out|etimedout|deadline exceeded|operation timed out|connection timed out)\b/i;
const STDERR_NOT_FOUND_RE = /\b(?:not[_ ]found|no such (?:conversation|session|thread|target)|404)\b/i;
const STDERR_PRE_DELIVERY_RE = /(?:\b(?:missing[_ ]env|not set|ANTIGRAVITY_LS_ADDRESS|ANTIGRAVITY_CSRF_TOKEN|invalid[_ ]argument|unknown flag|flag provided but not defined|required argument|requires at least|accepts \d+ arg|bad flag|unknown command|missing required)\b|\busage:)/i;

/**
 * Classify raw stderr into a closed enum. Never returns or echoes raw stderr text.
 */
export function classifyStderr(stderr) {
  if (stderr === null || stderr === undefined) return 'empty';
  let text;
  if (typeof stderr === 'string') text = stderr;
  else if (Buffer.isBuffer(stderr)) text = stderr.toString('utf8');
  else return 'empty';
  const trimmed = text.trim();
  if (!trimmed) return 'empty';
  const sample = trimmed.length > 8192
    ? `${trimmed.slice(0, 4096)}\n${trimmed.slice(-4096)}`
    : trimmed;
  if (STDERR_HOST_KEY_RE.test(sample)) return 'host_key';
  if (STDERR_MISSING_BIN_RE.test(sample)) return 'missing_bin';
  if (STDERR_AUTH_RE.test(sample)) return 'auth';
  if (STDERR_TIMEOUT_RE.test(sample)) return 'timeout';
  if (STDERR_NOT_FOUND_RE.test(sample)) return 'not_found';
  if (STDERR_PRE_DELIVERY_RE.test(sample)) return 'pre_delivery_reject';
  return 'other';
}

function sanitizeCounts(rawCounts) {
  if (!isPlainObject(rawCounts)) return undefined;
  const clean = {};
  let count = 0;
  for (const key of Object.keys(rawCounts)) {
    if (COUNT_INT_SET.has(key)) {
      const val = rawCounts[key];
      if (isSafeIntInRange(val, 0, Number.MAX_SAFE_INTEGER)) {
        clean[key] = normalizeZero(val);
        count++;
      }
    } else if (COUNT_BOOL_SET.has(key)) {
      const val = rawCounts[key];
      if (typeof val === 'boolean') {
        clean[key] = val;
        count++;
      }
    }
  }
  return count > 0 ? clean : undefined;
}

/**
 * Privacy-by-construction allowlist sanitizer.
 * Drops all unknown keys, validates every allowed field, and enforces <= 1024 UTF-8 bytes per line.
 */
export function sanitizeEvent(raw) {
  if (!isPlainObject(raw)) return null;
  try {
    const out = {
      v: DIAGNOSTIC_SCHEMA_VERSION,
      ts: isValidIsoUtc(raw.ts) ? raw.ts : new Date().toISOString(),
    };

    if (raw.pid === undefined) {
      out.pid = process.pid;
    } else if (isSafeIntInRange(raw.pid, 1, Number.MAX_SAFE_INTEGER)) {
      out.pid = raw.pid;
    }

    if (typeof raw.comp === 'string' && COMP_SET.has(raw.comp)) out.comp = raw.comp;
    if (typeof raw.lvl === 'string' && LVL_SET.has(raw.lvl)) out.lvl = raw.lvl;
    if (typeof raw.trace === 'string' && TRACE_RE.test(raw.trace)) out.trace = raw.trace;
    if (typeof raw.op === 'string' && OP_SET.has(raw.op)) out.op = raw.op;
    if (typeof raw.phase === 'string' && PHASE_RE.test(raw.phase)) out.phase = raw.phase;
    if (typeof raw.app === 'string' && APP_SET.has(raw.app)) out.app = raw.app;
    if (typeof raw.from === 'string' && APP_SET.has(raw.from)) out.from = raw.from;
    if (typeof raw.client === 'string' && CLIENT_SET.has(raw.client)) out.client = raw.client;
    if (typeof raw.transport === 'string' && TRANSPORT_SET.has(raw.transport)) out.transport = raw.transport;
    if (typeof raw.ok === 'boolean') out.ok = raw.ok;
    if (isSafeIntInRange(raw.ms, 0, 3_600_000)) out.ms = normalizeZero(raw.ms);
    if (isSafeIntInRange(raw.budget_ms, 0, 3_600_000)) out.budget_ms = normalizeZero(raw.budget_ms);
    if (isSafeIntInRange(raw.attempt, 1, 10)) out.attempt = raw.attempt;
    if (typeof raw.reason === 'string' && Object.hasOwn(REASONS, raw.reason)) out.reason = raw.reason;
    if (raw.delivered === true || raw.delivered === false || raw.delivered === 'unknown') out.delivered = raw.delivered;
    if (typeof raw.retry === 'string' && RETRY_SET.has(raw.retry)) out.retry = raw.retry;
    if (typeof raw.detail === 'string' && DETAIL_RE.test(raw.detail)) out.detail = raw.detail;
    if (typeof raw.err_code === 'string' && ERR_CODE_RE.test(raw.err_code)) out.err_code = raw.err_code;
    if (isSafeIntInRange(raw.http_status, 0, 599)) out.http_status = normalizeZero(raw.http_status);
    if (isSafeIntInRange(raw.rpc_code, -99999, 99999)) out.rpc_code = normalizeZero(raw.rpc_code);
    if (isSafeIntInRange(raw.exit_code, -2147483648, 2147483647)) out.exit_code = normalizeZero(raw.exit_code);
    if (typeof raw.signal === 'string' && SIGNAL_RE.test(raw.signal)) out.signal = raw.signal;
    if (typeof raw.killed === 'boolean') out.killed = raw.killed;
    if (typeof raw.wrote === 'boolean') out.wrote = raw.wrote;
    if (typeof raw.cli_kind === 'string' && CLI_KIND_SET.has(raw.cli_kind)) out.cli_kind = raw.cli_kind;
    if (isSafeIntInRange(raw.host_pid, 1, Number.MAX_SAFE_INTEGER)) out.host_pid = raw.host_pid;
    if (isSafeIntInRange(raw.stdout_bytes, 0, Number.MAX_SAFE_INTEGER)) out.stdout_bytes = normalizeZero(raw.stdout_bytes);
    if (isSafeIntInRange(raw.stderr_bytes, 0, Number.MAX_SAFE_INTEGER)) out.stderr_bytes = normalizeZero(raw.stderr_bytes);
    if (typeof raw.stderr_class === 'string' && STDERR_CLASS_SET.has(raw.stderr_class)) out.stderr_class = raw.stderr_class;
    if (typeof raw.target_ref === 'string' && REF_RE.test(raw.target_ref)) out.target_ref = raw.target_ref;
    if (typeof raw.msg_ref === 'string' && REF_RE.test(raw.msg_ref)) out.msg_ref = raw.msg_ref;

    const counts = sanitizeCounts(raw.counts);
    if (counts) out.counts = counts;

    // Enforce <= 1024 UTF-8 bytes including trailing newline.
    if (Buffer.byteLength(JSON.stringify(out), 'utf8') + 1 > MAX_LINE_BYTES) {
      if (out.counts) {
        const keys = Object.keys(out.counts);
        while (keys.length > 0 && Buffer.byteLength(JSON.stringify(out), 'utf8') + 1 > MAX_LINE_BYTES) {
          const dropKey = keys.pop();
          delete out.counts[dropKey];
        }
        if (keys.length === 0) delete out.counts;
      }
      if (Buffer.byteLength(JSON.stringify(out), 'utf8') + 1 > MAX_LINE_BYTES) {
        return null;
      }
    }

    return out;
  } catch {
    return null;
  }
}

// EPIPE-safe stderr writer: attaches error listener before write, defers detach via setImmediate.
function writeStderrSafe(stderr, text) {
  if (!stderr || stderr.destroyed || stderr.writableEnded || stderr.writableNeedDrain || typeof stderr.write !== 'function') return;
  let state = stderrStates.get(stderr);
  if (!state) {
    state = {
      pending: 0,
      attached: false,
      detachTimer: null,
      onError: () => {},
    };
    stderrStates.set(stderr, state);
  }
  if (state.detachTimer) {
    clearImmediate(state.detachTimer);
    state.detachTimer = null;
  }
  if (!state.attached) {
    stderr.on?.('error', state.onError);
    state.attached = true;
  }
  state.pending++;
  let settled = false;
  const done = () => {
    if (settled) return;
    settled = true;
    state.pending--;
    if (state.pending === 0 && !state.detachTimer) {
      // Node Writable emits 'error' on process.nextTick after invoking the write callback;
      // deferring detachment to setImmediate guarantees async EPIPE never escapes.
      state.detachTimer = setImmediate(() => {
        state.detachTimer = null;
        if (state.pending === 0 && state.attached) {
          stderr.off?.('error', state.onError);
          state.attached = false;
        }
      });
      state.detachTimer.unref?.();
    }
  };
  try {
    stderr.write(text, done);
  } catch {
    done();
  }
}

function resolveExistingStateRoot(stateDir, env) {
  let candidate = stateDir;
  if (!candidate) {
    candidate = defaultStateDir({ env: env ?? process.env });
  }
  if (typeof candidate !== 'string' || !candidate.trim()) return null;
  const resolved = resolveStateDirectory(candidate);
  let rootStat;
  try {
    rootStat = fs.lstatSync(resolved);
  } catch {
    return null;
  }
  if (!rootStat.isDirectory() || rootStat.isSymbolicLink()) return null;
  return fs.realpathSync.native(resolved);
}

function verifyDiagnosticsDir(realRoot, diagDir) {
  const diagStat = fs.lstatSync(diagDir);
  if (!diagStat.isDirectory() || diagStat.isSymbolicLink()) return null;
  const realDiag = fs.realpathSync.native(diagDir);
  if (!samePath(path.dirname(realDiag), realRoot) || !samePath(path.basename(realDiag), 'diagnostics')) {
    return null;
  }
  if (process.platform !== 'win32' && typeof process.getuid === 'function') {
    if (diagStat.uid !== process.getuid() || (diagStat.mode & 0o077) !== 0) return null;
  }
  return realDiag;
}

/** The verified diagnostics folder, or null. `create` adds the folder, but never the state folder above it. */
function openDiagnosticsDir(stateDir, env, { create = false } = {}) {
  const realRoot = resolveExistingStateRoot(stateDir, env);
  if (!realRoot) return null;
  const diagDir = path.join(realRoot, 'diagnostics');
  try {
    if (create && !fs.lstatSync(diagDir, { throwIfNoEntry: false })) {
      try {
        // Non-recursive mkdir: NEVER creates stateDir if stateDir is absent or disappears.
        fs.mkdirSync(diagDir, { mode: 0o700 });
      } catch (error) {
        if (error?.code !== 'EEXIST') return null;
      }
    }
    return verifyDiagnosticsDir(realRoot, diagDir);
  } catch {
    return null;
  }
}

function listSegmentsInDir(realDiag) {
  const entries = fs.readdirSync(realDiag);
  const segments = [];
  for (const name of entries) {
    const parsed = parseSegmentName(name);
    if (parsed) segments.push(parsed);
  }
  segments.sort(compareSegments);
  return segments;
}

function setSegmentCacheEntry(key, value) {
  if (!segmentCache.has(key) && segmentCache.size >= MAX_CACHE_ENTRIES) {
    segmentCache.delete(segmentCache.keys().next().value);
  }
  segmentCache.set(key, value);
}

/** Whether a segment's day is past retention, or further ahead than a clock correction explains. */
function outsideRetention(segment, nowMs) {
  const todayUtcMs = utcDayStartMs(nowMs);
  return segment.dayUtcMs < todayUtcMs - testing.retentionDays * MS_PER_DAY || segment.dayUtcMs > todayUtcMs + MS_PER_DAY;
}

function pruneSegments(realDiag, nowMs, activeName) {
  const unlink = seg => {
    try { fs.unlinkSync(path.join(realDiag, seg.name)); }
    catch { /* Best-effort unlink: ignore ENOENT, EBUSY, EPERM, etc. */ }
  };
  try {
    const kept = [];
    for (const seg of listSegmentsInDir(realDiag)) {
      if (seg.name !== activeName && outsideRetention(seg, nowMs)) unlink(seg);
      else kept.push(seg);
    }
    const excess = kept.length - testing.maxSegments;
    if (excess > 0) {
      const toPrune = kept.slice(0, excess).filter(seg => seg.name !== activeName);
      if (toPrune.length < excess) {
        // Skipping activeName in the oldest slice preserves the newest maxSegments same-day window
        // during a lagging-writer race (R9 C8-P2-5), while filling any remaining shortfall from
        // future-dated (+1d tolerance) segments so a UTC midnight clock rollback cannot leave
        // maxSegments + 1 segments on disk (R12 C8-P2-4).
        toPrune.push(...kept
          .slice(excess)
          .filter(seg => seg.name !== activeName && seg.dayUtcMs > utcDayStartMs(nowMs))
          .slice(0, excess - toPrune.length));
      }
      toPrune.forEach(unlink);
    }
  } catch {
    // Fail-open pruning.
  }
}

const isWindowsDeletePending = error => process.platform === 'win32' &&
  ['EPERM', 'EACCES', 'EBUSY'].includes(error?.code);

function verifySegmentBeforeOpen(filePath, create) {
  try {
    const st = fs.lstatSync(filePath);
    if (!st.isFile() || st.isSymbolicLink() || st.nlink > 1) return 'unsafe';
    if (st.nlink === 0) return 'missing';
    return 'ok';
  } catch (error) {
    if (error?.code === 'ENOENT') return create ? 'ok' : 'missing';
    if (!create && isWindowsDeletePending(error)) return 'missing';
    return 'unsafe';
  }
}

function classifyOpenSegmentStat(fdStat) {
  if (!fdStat.isFile() || fdStat.nlink > 1) return 'unsafe';
  if (fdStat.nlink === 0) return 'missing';
  if (process.platform !== 'win32' && typeof process.getuid === 'function') {
    if (fdStat.uid !== process.getuid() || (fdStat.mode & 0o077) !== 0) return 'unsafe';
  }
  return 'ok';
}

function tryAppendBuffer(filePath, buf, { create }) {
  const precheck = verifySegmentBeforeOpen(filePath, create);
  if (precheck !== 'ok') return { status: precheck };
  const flags = fs.constants.O_WRONLY | fs.constants.O_APPEND |
    (create ? fs.constants.O_CREAT : 0) |
    (fs.constants.O_NOFOLLOW ?? 0);
  let fd;
  try {
    fd = fs.openSync(filePath, flags, 0o600);
  } catch (error) {
    if (!create && (error?.code === 'ENOENT' || isWindowsDeletePending(error))) return { status: 'missing' };
    return { status: 'error' };
  }
  try {
    const st = fs.fstatSync(fd);
    const statStatus = classifyOpenSegmentStat(st);
    if (statStatus !== 'ok') return { status: statStatus };
    if (st.size > 0 && st.size + buf.length > testing.maxSegmentBytes) {
      return { status: 'full', size: st.size };
    }
    fs.writeSync(fd, buf, 0, buf.length);
    return { status: 'written', size: st.size + buf.length };
  } catch {
    return { status: 'error' };
  } finally {
    try { fs.closeSync(fd); } catch { /* ignore */ }
  }
}

function segmentMayExist(filePath) {
  try { return fs.lstatSync(filePath, { throwIfNoEntry: false }) !== undefined; }
  catch { return true; }
}

function appendPayloadToFileSink(buf, stateDir, env) {
  try {
    const realDiag = openDiagnosticsDir(stateDir, env, { create: true });
    if (!realDiag) return;

    const nowMs = testing.now();
    const checkedAt = testing.monoNow();
    const day = formatUtcDay(nowMs);
    const segmentPath = index => path.join(realDiag, segmentFileName(day, index));
    const key = cacheKeyFor(realDiag);
    const cached = segmentCache.get(key);

    if (cached && cached.day === day && checkedAt - cached.checkedAt < SEGMENT_CACHE_TTL_MS) {
      if (cached.tripped) return;
      // A later segment means another process has already rolled over.
      if (cached.approxBytes + buf.length <= testing.maxSegmentBytes &&
          !(cached.index < MAX_SEGMENT_INDEX && segmentMayExist(segmentPath(cached.index + 1)))) {
        const res = tryAppendBuffer(segmentPath(cached.index), buf, { create: false });
        if (res.status === 'written') {
          cached.approxBytes = res.size;
          return;
        }
        if (res.status === 'unsafe' || res.status === 'error') {
          segmentCache.delete(key);
          return;
        }
      }
      segmentCache.delete(key);
    }

    // Full scan & zero-lock rollover.
    let needsPrune = false;
    let existing;
    let index;
    const scan = () => {
      const segments = listSegmentsInDir(realDiag);
      needsPrune ||= segments.length > testing.maxSegments || segments.some(seg => outsideRetention(seg, nowMs));
      existing = new Set(segments.filter(seg => seg.dayKey === day).map(seg => seg.index));
      index = Math.max(0, ...existing);
    };
    scan();
    let rescans = 0;

    while (index <= MAX_SEGMENT_INDEX) {
      const createdNew = !existing.has(index);
      const res = tryAppendBuffer(segmentPath(index), buf, { create: createdNew });
      if (res.status === 'written') {
        setSegmentCacheEntry(key, { day, index, approxBytes: res.size, checkedAt, tripped: false });
        if (createdNew || needsPrune) pruneSegments(realDiag, nowMs, segmentFileName(day, index));
        return;
      }
      if (res.status === 'full') {
        index++;
        continue;
      }
      if (res.status === 'missing' && rescans < 2) {
        rescans++;
        scan();
        continue;
      }
      // Unsafe or unexpected I/O error: fail open. So do repeated misses, because creating the next
      // index could resurrect an already-pruned lower segment behind a burst frontier.
      segmentCache.delete(key);
      return;
    }

    // Circuit breaker: index 99 for today is full.
    setSegmentCacheEntry(key, { day, index: MAX_SEGMENT_INDEX, approxBytes: testing.maxSegmentBytes, checkedAt, tripped: true });
    if (needsPrune) pruneSegments(realDiag, nowMs, segmentFileName(day, MAX_SEGMENT_INDEX));
  } catch {
    // Fail-open.
  }
}

function flushEvents(events, { stateDir, env, config }) {
  const chunkLimit = Math.min(MAX_WRITE_CHUNK_BYTES, testing.maxSegmentBytes);
  let chunk = '';
  let chunkBytes = 0;
  const flushChunk = () => {
    if (!chunk) return;
    appendPayloadToFileSink(Buffer.from(chunk, 'utf8'), stateDir, env);
    if (config.stderr) writeStderrSafe(testing.stderr ?? process.stderr, chunk);
    chunk = '';
    chunkBytes = 0;
  };
  for (const event of events) {
    const line = `${JSON.stringify(event)}\n`;
    const lineBytes = Buffer.byteLength(line, 'utf8');
    if (chunkBytes + lineBytes > chunkLimit) flushChunk();
    chunk += line;
    chunkBytes += lineBytes;
  }
  flushChunk();
}

function clampMs(value) {
  if (!Number.isFinite(value)) return 0;
  return Math.min(3_600_000, Math.max(0, Math.round(value)));
}

function extractErrCode(error) {
  return [error?.code, error?.cause?.code].find(code => typeof code === 'string' && ERR_CODE_RE.test(code));
}

/** Later fields win; counts are merged key by key. */
function mergeFields(base, fields) {
  const counts = isPlainObject(base.counts) && isPlainObject(fields.counts)
    ? { ...base.counts, ...fields.counts }
    : (fields.counts ?? base.counts);
  return { ...base, ...fields, ...(counts === undefined ? {} : { counts }) };
}

function buildContextEvent(ctx, fields) {
  const base = { v: DIAGNOSTIC_SCHEMA_VERSION, ts: new Date(testing.now()).toISOString(), pid: process.pid, trace: ctx.trace };
  for (const key of CONTEXT_INHERITED_KEYS) {
    if (ctx[key] !== undefined) base[key] = ctx[key];
  }
  return sanitizeEvent({ ...base, ...fields });
}

/**
 * Decide what one event writes: 'all' includes the buffered spans before it, 'one' writes it alone.
 * `error` and `bad` say what the caller knows beyond the event; `notable` events are written at info level.
 */
function flushPolicy(ctx, event, { error = false, bad = false, notable = false }) {
  if (ctx.config.level === 'debug' || ctx.flushed) return 'all';
  const isError = error || event.lvl === 'error' || (event.ok === false && event.lvl !== 'warn');
  if (ctx.config.level === 'error') return isError ? 'all' : undefined;
  if (isError || bad || event.lvl === 'warn' || event.ok === false) return 'all';
  return ctx.config.level === 'info' && notable ? 'one' : undefined;
}

const recordsNothing = ctx => ctx.unsafeDebug || ctx.config.level === 'off';

function recordInContext(ctx, fields, { isSpan = false, stateDir = ctx.stateDir } = {}) {
  if (recordsNothing(ctx)) return;
  const event = buildContextEvent(ctx, fields);
  if (!event) return;
  const write = flushPolicy(ctx, event, { bad: event.ms >= ctx.slowPhaseMs, notable: !isSpan && event.lvl === 'info' });
  if (write === 'one') {
    flushEvents([event], { ...ctx, stateDir });
    return;
  }
  ctx.buffer.push(event);
  if (write === 'all') {
    // Flush all buffered prior spans and the triggering event in one batch.
    const batch = ctx.buffer;
    ctx.buffer = [];
    ctx.flushed = true;
    flushEvents(batch, { ...ctx, stateDir });
  } else if (ctx.buffer.length > MAX_BUFFERED_SPANS) ctx.buffer.shift();
}

function diagReasonOf(error) {
  const outcomeReason = error?.outcome?.reason;
  if (typeof outcomeReason === 'string' && Object.hasOwn(REASONS, outcomeReason)) return outcomeReason;
  if (error?.deliveryUnknown === true) return 'delivery_unconfirmed';
  return reasonOf(error);
}

/** What a thrown error says, unless the operation already annotated it. */
function errorFields(error, known) {
  return {
    ok: false,
    lvl: known.lvl ?? 'error',
    reason: known.reason ?? diagReasonOf(error),
    err_code: known.err_code ?? extractErrCode(error),
    delivered: known.delivered ?? error?.outcome?.delivered ?? (error?.deliveryUnknown === true ? 'unknown' : undefined),
    retry: known.retry ?? error?.outcome?.retry,
  };
}

function finalizeContext(ctx, threw, error) {
  try {
    if (recordsNothing(ctx)) return;
    const meta = ctx.finishMeta;
    const ms = clampMs(testing.monoNow() - ctx.startedAt);
    const bad = ms >= ctx.slowCallMs || meta.delivered === 'unknown' || meta.counts?.partial === true ||
      meta.counts?.issues > 0 || meta.counts?.warnings > 0;
    const ok = meta.ok ?? true;
    const event = buildContextEvent(ctx, { ...meta, phase: 'finish', ms,
      ...(threw ? errorFields(error, meta) : { ok, lvl: meta.lvl ?? (ok === false ? 'error' : bad ? 'warn' : 'info') }) });
    if (!event) return;
    const write = flushPolicy(ctx, event, { error: threw, bad, notable: !ctx.quietSuccess });
    const batch = write === 'all' ? [...ctx.buffer, event] : [event];
    ctx.buffer = [];
    if (!write) return;
    ctx.flushed = true;
    flushEvents(batch, ctx);
  } catch {
    // Fail-open.
  }
}

/** Run fn and call done(threw, error) once it returned, resolved or failed. Its result or error is untouched. */
function observe(fn, done) {
  let result;
  try {
    result = fn();
  } catch (error) {
    done(true, error);
    throw error;
  }
  if (typeof result?.then !== 'function') {
    done(false);
    return result;
  }
  return result.then(
    value => {
      done(false);
      return value;
    },
    error => {
      done(true, error);
      throw error;
    },
  );
}

/**
 * Run a synchronous or async operation inside an AsyncLocalStorage flight-recorder context.
 * On default `warn` level, fast healthy calls perform zero disk writes.
 */
export function runWithDiagContext(options, fn) {
  const parent = diagStorage.getStore();
  const env = options.env ?? parent?.env ?? process.env;
  const ctx = {
    trace: TRACE_RE.test(options.trace) ? options.trace : (parent?.trace ?? randomBytes(8).toString('hex')),
    stateDir: options.stateDir ?? parent?.stateDir,
    env,
    config: parseLogConfig(env),
    unsafeDebug: isUnsafeDebug(env),
    quietSuccess: Boolean(options.quietSuccess),
    slowPhaseMs: options.slowPhaseMs ?? 2000,
    slowCallMs: options.slowCallMs ?? 3000,
    startedAt: testing.monoNow(),
    buffer: [],
    flushed: false,
    finishMeta: {},
  };
  for (const key of CONTEXT_INHERITED_KEYS) ctx[key] = options[key] ?? parent?.[key];
  return diagStorage.run(ctx, () => observe(fn, (threw, error) => finalizeContext(ctx, threw, error)));
}

/** Return the active 16-hex trace ID inside a diagnostic context, or `undefined` outside one. */
export function currentTraceId() {
  return diagStorage.getStore()?.trace;
}

/** Run `fn` detached from any active AsyncLocalStorage diagnostic context (e.g., background indexers). */
export function runOutsideDiagContext(fn) {
  return diagStorage.exit(fn);
}

/** Attach stateDir or allowlisted context/finish metadata to the active diagnostic context. */
export function annotateDiag(fields) {
  try {
    const ctx = diagStorage.getStore();
    if (!ctx || !isPlainObject(fields)) return;
    if (typeof fields.stateDir === 'string' && fields.stateDir.trim()) {
      ctx.stateDir = fields.stateDir;
    }
    for (const key of CONTEXT_INHERITED_KEYS) {
      if (fields[key] !== undefined) ctx[key] = fields[key];
    }
    for (const key of FINISH_META_KEYS) {
      if (fields[key] !== undefined) ctx.finishMeta[key] = fields[key];
    }
    if (isPlainObject(fields.counts)) {
      ctx.finishMeta.counts = { ...(ctx.finishMeta.counts ?? {}), ...fields.counts };
    }
  } catch {
    // Fail-open.
  }
}

/**
 * Time a synchronous or async phase span with a monotonic clock,
 * allowing `fn` to call `span.annotate(...)` and rethrowing any error untouched.
 */
export function diagSpan(meta, fn) {
  const ctx = diagStorage.getStore();
  const start = testing.monoNow();
  let fields = meta;
  const span = { annotate(more) { if (isPlainObject(more)) fields = mergeFields(fields, more); } };
  return observe(() => fn(span), (threw, error) => {
    if (!ctx) return;
    try {
      const ms = clampMs(testing.monoNow() - start);
      const ok = fields.ok ?? true;
      recordInContext(ctx, { ...fields, ms, ...(threw ? errorFields(error, fields)
        : { ok, lvl: fields.lvl ?? (ok === false ? 'error' : ms >= ctx.slowPhaseMs ? 'warn' : 'debug') }) }, { isSpan: true });
    } catch {
      // Fail-open.
    }
  });
}

/**
 * Emit a diagnostic event inside an active context or standalone.
 * Fail-open: never throws into callers.
 */
export function diagEvent(fields, { stateDir, env } = {}) {
  try {
    if (!isPlainObject(fields)) return;
    const ctx = diagStorage.getStore();
    const lvl = LVL_SET.has(fields.lvl) ? fields.lvl : (fields.ok === false ? 'error' : 'info');
    const ownEnv = env && env !== ctx?.env;
    if (ctx && !ownEnv) {
      recordInContext(ctx, { ...fields, lvl }, { stateDir });
      return;
    }
    // Outside a context, or with another environment's log settings, the event stands alone.
    const effectiveEnv = env ?? process.env;
    const config = parseLogConfig(effectiveEnv);
    if (isUnsafeDebug(effectiveEnv) || LEVEL_RANK[lvl] < LEVEL_RANK[config.level]) return;
    const event = ctx ? buildContextEvent(ctx, { ...fields, lvl })
      : sanitizeEvent({ ts: new Date(testing.now()).toISOString(), ...fields, lvl });
    if (event) flushEvents([event], { stateDir: stateDir ?? ctx?.stateDir, env: effectiveEnv, config });
  } catch {
    // Fail-open.
  }
}

function readSegmentBounded(filePath) {
  let before;
  try {
    before = fs.lstatSync(filePath, { bigint: true });
  } catch {
    return null;
  }
  if (!before.isFile() || before.isSymbolicLink() || before.nlink !== 1n) return null;

  let fd;
  try {
    fd = fs.openSync(filePath, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0));
  } catch {
    return null;
  }
  try {
    const opened = fs.fstatSync(fd, { bigint: true });
    if (!opened.isFile() || opened.nlink !== 1n) return null;
    if (before.ino !== 0n && (before.dev !== opened.dev || before.ino !== opened.ino)) return null;

    const maxBig = BigInt(MAX_READ_SEGMENT_BYTES);
    const truncatedHead = opened.size > maxBig;
    const startOffset = truncatedHead ? Number(opened.size - maxBig) : 0;
    const toRead = truncatedHead ? MAX_READ_SEGMENT_BYTES : Number(opened.size);
    if (toRead <= 0) return { text: '', truncatedHead: false };
    const buf = Buffer.allocUnsafe(toRead);
    let offset = 0;
    while (offset < toRead) {
      const n = fs.readSync(fd, buf, offset, toRead - offset, startOffset + offset);
      if (n === 0) break;
      offset += n;
    }
    return { text: buf.subarray(0, offset).toString('utf8'), truncatedHead };
  } catch {
    return null;
  } finally {
    try { fs.closeSync(fd); } catch { /* ignore */ }
  }
}

function scanDiagnosticEvents({
  stateDir,
  env = process.env,
  limit = 50,
  predicate,
} = {}) {
  try {
    const effectiveLimit = Number.isFinite(limit) && limit >= 0 ? Math.floor(limit) : 50;
    if (effectiveLimit === 0) return [];

    const realDiag = openDiagnosticsDir(stateDir, env);
    if (!realDiag) return [];

    const allSegments = listSegmentsInDir(realDiag);
    const segments = allSegments.length > MAX_READ_SEGMENTS
      ? allSegments.slice(-MAX_READ_SEGMENTS)
      : allSegments;

    // Work back from the tail so a short doctor report does not collect every
    // matching event across all retained segments before dropping most of them.
    const matched = [];
    for (let index = segments.length - 1; index >= 0; index--) {
      const seg = segments[index];
      const filePath = path.join(realDiag, seg.name);
      const read = readSegmentBounded(filePath);
      if (!read || !read.text) continue;

      const rawLines = read.text.split('\n');
      // When capped to the last maxBytes of an oversized segment, drop rawLines[0]
      // because the byte window may begin mid-line.
      const firstIndex = read.truncatedHead ? 1 : 0;

      for (let i = rawLines.length - 1; i >= firstIndex; i--) {
        const line = rawLines[i].endsWith('\r') ? rawLines[i].slice(0, -1) : rawLines[i];
        if (!line) continue;
        if (Buffer.byteLength(line, 'utf8') + 1 > MAX_LINE_BYTES) continue;

        let parsed;
        try {
          parsed = JSON.parse(line);
        } catch {
          continue;
        }
        if (!isPlainObject(parsed)) continue;
        if (parsed.v !== DIAGNOSTIC_SCHEMA_VERSION) continue;
        if (!isValidIsoUtc(parsed.ts)) continue;
        if (typeof parsed.lvl !== 'string' || !LVL_SET.has(parsed.lvl)) continue;

        const clean = sanitizeEvent(parsed);
        if (!clean) continue;
        if (!Object.hasOwn(parsed, 'pid')) delete clean.pid;
        if (predicate && !predicate(clean)) continue;
        matched.push(clean);
        if (matched.length === effectiveLimit) return matched.reverse();
      }
    }

    return matched.reverse();
  } catch {
    return [];
  }
}

/**
 * Bounded, symlink-safe chronological reader for persisted diagnostic JSONL segments.
 * Never creates stateDir or diagnostics/; skips malformed lines and re-sanitizes every event.
 */
export function readDiagnosticEvents({
  stateDir,
  env = process.env,
  limit = 50,
  errorsOnly = false,
  trace,
  app,
  op,
  sinceMs,
  now = Date.now(),
} = {}) {
  const normalizedTrace = typeof trace === 'string' && trace.trim() ? trace.trim().toLowerCase() : undefined;
  const normalizedApp = typeof app === 'string' && app.trim() ? app.trim() : undefined;
  const normalizedOp = typeof op === 'string' && op.trim() ? op.trim() : undefined;
  const hasSince = typeof sinceMs === 'number' && Number.isFinite(sinceMs) && sinceMs >= 0;
  const minTs = hasSince ? now - sinceMs : -Infinity;

  return scanDiagnosticEvents({
    stateDir,
    env,
    limit,
    predicate(ev) {
      if (hasSince && Date.parse(ev.ts) < minTs) return false;
      if (errorsOnly && ev.lvl !== 'error' && ev.ok !== false) return false;
      if (normalizedTrace && ev.trace !== normalizedTrace) return false;
      if (normalizedApp && ev.app !== normalizedApp && !(ev.app === undefined && ev.comp === normalizedApp)) {
        return false;
      }
      if (normalizedOp && ev.op !== normalizedOp) return false;
      return true;
    },
  });
}

/**
 * Return up to `limit` recent error/warn/slow events of the last 30 minutes, excluding `bridge_doctor`,
 * stripped of `pid`, `host_pid`, `target_ref`, `msg_ref`, and `v` for safe model context inclusion.
 */
export function readRecentDoctorDiagnostics({
  stateDir,
  env = process.env,
  limit = 6,
  now = Date.now(),
} = {}) {
  const minTs = now - 30 * 60_000;
  const maxTs = now + 5 * 60_000;

  const events = scanDiagnosticEvents({
    stateDir,
    env,
    limit,
    predicate(ev) {
      if (ev.op === 'bridge_doctor') return false;
      const tsMs = Date.parse(ev.ts);
      if (tsMs < minTs || tsMs > maxTs) return false;
      if (ev.lvl === 'error' || ev.lvl === 'warn' || ev.ok === false) return true;
      if (ev.op === 'claude_mod_inbox') return false;
      return typeof ev.ms === 'number' && ev.ms >= 2000;
    },
  });

  return events.map(ev => {
    const slim = {};
    for (const key of Object.keys(ev)) {
      if (!DOCTOR_STRIP_KEYS.has(key)) slim[key] = ev[key];
    }
    return slim;
  });
}

/**
 * Read-only summary of diagnostic segment files and total bytes (never creates directories).
 */
export function diagnosticStorageSummary({ stateDir, env = process.env } = {}) {
  try {
    const realDiag = openDiagnosticsDir(stateDir, env);
    if (!realDiag) return { exists: false, segmentCount: 0, totalBytes: 0, segments: [] };
    const segments = listSegmentsInDir(realDiag);
    let totalBytes = 0;
    const details = [];
    for (const seg of segments) {
      const filePath = path.join(realDiag, seg.name);
      try {
        const st = fs.lstatSync(filePath);
        if (!st.isFile() || st.isSymbolicLink() || st.nlink !== 1) continue;
        totalBytes += st.size;
        details.push({ name: seg.name, bytes: st.size });
      } catch {
        // Ignore racing deletions.
      }
    }
    return {
      exists: true,
      segmentCount: details.length,
      totalBytes,
      segments: details,
    };
  } catch {
    return { exists: false, segmentCount: 0, totalBytes: 0, segments: [] };
  }
}
