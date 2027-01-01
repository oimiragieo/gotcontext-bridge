import fs from 'node:fs';
import path from 'node:path';

/** True for a regular file, or a Windows Store alias, which refuses `stat`. */
export function isFileOrStoreAlias(candidate, platform = process.platform) {
  try {
    return fs.statSync(candidate).isFile();
  } catch (error) {
    if (platform === 'win32' && error?.code === 'EACCES' && /\.exe$/i.test(candidate)) {
      try {
        const lstat = fs.lstatSync(candidate);
        if (lstat.isSymbolicLink() && !lstat.isDirectory()) {
          fs.accessSync(candidate, fs.constants.F_OK);
          return true;
        }
      } catch { return false; }
    }
    return false;
  }
}

/** Windows variable names ignore case; the last spelling wins, as it does in the process itself. */
export function readEnvLast(env, name, platform = process.platform) {
  if (!env || typeof env !== 'object') return undefined;
  if (platform !== 'win32') return Object.hasOwn(env, name) ? env[name] : undefined;
  const upper = name.toUpperCase();
  const match = Object.keys(env).findLast(key => key.toUpperCase() === upper);
  return match !== undefined ? env[match] : undefined;
}

export const WIN32_DRIVE_ABS = /^[A-Za-z]:\\/;

const SECRET_CHILD_ENV_KEYS = new Set([
  'OPENCODE_SERVER_PASSWORD',
  'GOTCONTEXT_BRIDGE_OPENCODE_PASSWORD',
  'CLAUDE_CODE_MESSAGING_SOCKET',
  'CLAUDE_CODE_MESSAGING_TOKEN',
  'CLAUDE_CODE_SESSION_ACCESS_TOKEN',
  'CLAUDE_CODE_OAUTH_TOKEN',
  'CLAUDE_CODE_OAUTH_REFRESH_TOKEN',
  'CLAUDE_CODE_SSE_PORT',
  'CODEX_APP_TOOLS_PIPE_PATH',
  'CODEX_THREAD_ID',
  'ANTHROPIC_API_KEY',
  'ANTHROPIC_AUTH_TOKEN',
  'OPENAI_API_KEY',
  'CODEX_API_KEY',
  'GEMINI_API_KEY',
  'GOOGLE_API_KEY',
  'NODE_DEBUG',
  'NODE_DEBUG_NATIVE',
  'NODE_EXTRA_CA_CERTS',
  'NODE_USE_ENV_PROXY',
  'HTTP_PROXY',
  'HTTPS_PROXY',
  'ALL_PROXY',
  'NO_PROXY',
]);

export function parseNodeOptionSpans(raw) {
  const spans = [];
  let i = 0;
  while (i < raw.length) {
    while (i < raw.length && raw[i] === ' ') i++;
    if (i >= raw.length) break;
    const start = i;
    let decoded = '';
    let inQuote = false;
    while (i < raw.length) {
      const ch = raw[i];
      if (inQuote) {
        if (ch === '\\' && i + 1 < raw.length) {
          decoded += raw[++i];
          i++;
        } else if (ch === '"') {
          inQuote = false;
          i++;
        } else {
          decoded += ch;
          i++;
        }
        continue;
      }
      if (ch === '"') {
        inQuote = true;
        i++;
        continue;
      }
      if (ch === ' ') break;
      decoded += ch;
      i++;
    }
    spans.push({ raw: raw.slice(start, i), decoded });
  }
  return spans;
}

function scrubNodeOptions(raw) {
  if (typeof raw !== 'string') return '';
  const spans = parseNodeOptionSpans(raw);
  const kept = [];
  for (let i = 0; i < spans.length; i++) {
    const token = spans[i].decoded;
    if (token.startsWith('--')) {
      const eq = token.indexOf('=');
      const flag = (eq >= 0 ? token.slice(0, eq) : token).replaceAll('_', '-');
      if (flag === '--trace-tls') continue;
      if (flag === '--tls-keylog') {
        if (eq < 0 && i + 1 < spans.length) i++;
        continue;
      }
    }
    kept.push(spans[i].raw);
  }
  return kept.join(' ');
}

/** Remove runtime credentials/identifiers before spawning unrelated child processes. */
export function scrubChildEnv(env = process.env, { stripNodeOptions = false } = {}) {
  const copy = {};
  for (const key of Object.keys(env || {})) {
    const upper = key.toUpperCase();
    if (upper.startsWith('ANTIGRAVITY_') || SECRET_CHILD_ENV_KEYS.has(upper)) continue;
    if (upper === 'NODE_OPTIONS') {
      if (stripNodeOptions) continue;
      const sanitized = scrubNodeOptions(env[key]);
      if (sanitized) copy[key] = sanitized;
      continue;
    }
    copy[key] = env[key];
  }
  return copy;
}

/** Minimal allowlisted environment for /usr/bin/ssh so SendEnv * cannot leak bridge secrets. */
export function sshChildEnv(env = process.env) {
  const allowed = {};
  for (const key of Object.keys(env || {})) {
    if (key === 'HOME' || key === 'USER' || key === 'PATH' || key === 'SSH_AUTH_SOCK' ||
        key === 'LANG' || key.startsWith('LC_')) {
      if (env[key] !== undefined) allowed[key] = env[key];
    }
  }
  return allowed;
}

/** Return validated %SystemRoot%\\System32\\WindowsPowerShell\\v1.0\\powershell.exe (never bare PATH lookup). */
export function pinnedPowerShellPath(env = process.env) {
  const raw = readEnvLast(env, 'SystemRoot', 'win32') ?? 'C:\\Windows';
  if (typeof raw !== 'string' || !raw.trim() || /[\r\n\0]/.test(raw)) {
    throw new Error('SystemRoot must be a local Windows drive path.');
  }
  const normalized = path.win32.normalize(raw);
  if (!WIN32_DRIVE_ABS.test(normalized)) {
    throw new Error('SystemRoot must be a local Windows drive path.');
  }
  return path.win32.join(normalized, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
}

/** True when a candidate path is an absolute local-drive path on win32 or absolute POSIX path elsewhere. */
export function isLocalAbsolutePath(candidate, platform = process.platform) {
  if (typeof candidate !== 'string' || !candidate.trim() || /[\r\n\0]/.test(candidate)) return false;
  if (platform === 'win32') return WIN32_DRIVE_ABS.test(path.win32.normalize(candidate));
  return path.posix.isAbsolute(candidate);
}
