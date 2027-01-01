import { debuglog } from 'node:util';
import { parseNodeOptionSpans, readEnvLast } from './child-env.mjs';

export const UNSAFE_NODE_DEBUG_NAMESPACES = Object.freeze([
  'child_process',
  'net',
  'http',
  'https',
  'tls',
  'http2',
  'stream',
]);

function isUnsafeTlsOption(token) {
  if (typeof token !== 'string' || !token.startsWith('--')) return false;
  const eq = token.indexOf('=');
  const flag = (eq >= 0 ? token.slice(0, eq) : token).replaceAll('_', '-');
  return flag === '--trace-tls' || flag === '--tls-keylog';
}

function matchesUnsafeNodeDebug(raw) {
  if (typeof raw !== 'string') return false;
  for (const part of raw.split(',')) {
    const token = part.trim().toLowerCase();
    if (!token) continue;
    const escaped = token.replace(/[|\\{}()[\]^$+?.]/g, '\\$&').replace(/\*+/g, '*').replace(/\*/g, '.*');
    const re = new RegExp(`^${escaped}$`);
    if (UNSAFE_NODE_DEBUG_NAMESPACES.some(namespace => re.test(namespace))) return true;
  }
  return false;
}

/**
 * True when Node's built-in tracing could log plaintext message bodies, child process
 * environments, TLS session keys, or loopback/TLS headers (including ANTIGRAVITY_CSRF_TOKEN).
 */
export function hasUnsafeNodeDebug(env = process.env, { platform = process.platform } = {}) {
  const nativeDebug = readEnvLast(env, 'NODE_DEBUG_NATIVE', platform);
  if (typeof nativeDebug === 'string' ? nativeDebug.trim().length > 0 : Boolean(nativeDebug)) return true;
  if (matchesUnsafeNodeDebug(readEnvLast(env, 'NODE_DEBUG', platform))) return true;
  if (parseNodeOptionSpans(readEnvLast(env, 'NODE_OPTIONS', platform) ?? '').some(span => isUnsafeTlsOption(span.decoded))) return true;
  if (env === process.env) {
    if (process.execArgv.some(isUnsafeTlsOption)) return true;
    return UNSAFE_NODE_DEBUG_NAMESPACES.some(namespace => debuglog(namespace).enabled);
  }
  return false;
}

export const UNSAFE_NODE_DEBUG_ADVICE =
  'disable NODE_DEBUG child_process tracing (and net, http, https, tls, http2, stream, NODE_DEBUG_NATIVE, --trace-tls, or --tls-keylog tracing), which logs message text, headers, TLS secrets, and environments.';

/** Node 24.15.0 on Windows can die without a message on any local TCP connection (nodejs/node#62561). */
export const crashingNodeWarning = (version = process.version, platform = process.platform) =>
  platform === 'win32' && version === 'v24.15.0'
    ? 'Node.js 24.15.0 has a bug on Windows that can crash the bridge when it contacts Antigravity or OpenCode. Update to Node.js 24.16.0 or later, then restart your apps.'
    : undefined;
