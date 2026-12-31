/** Codex Desktop's conversation panel: a person picks a peer conversation, reads its history and sends by hand. */
import crypto from 'node:crypto';
import path from 'node:path';
import { getBridgeConversation, historyWarnings, listAllBridgeContacts } from './bridge-history.mjs';
import { CALL_DEADLINE_MS, remainingMs, setCallPhase, startCall, stopError, throwIfStopped } from './call-time.mjs';
import { annotateDiag, runWithDiagContext } from './diagnostics.mjs';
import { manualSend, retryManualNotice } from './manual-service.mjs';
import { failure } from './outcome.mjs';
import { DEFAULT_PANEL_APP, getPeerProvider, panelProviderDescriptors, PEER_PROVIDER_IDS, PROVIDERS } from './providers/index.mjs';

export const PANEL_TOOLS = new Set(['bridge_panel', 'panel_history', 'panel_send', 'panel_retry_notice']);

/** Result metadata key for the panel's full catalog; MCP hosts give `_meta` to the UI, not the model. */
export const PANEL_CATALOG = 'gotcontext-bridge/catalog';

const inFlightPanelScans = new Map();
// The key exists only while a scan is in flight. It includes the authentication
// context and must never be logged or sent with the results.
const PANEL_SCAN_ENV_KEYS = Object.freeze([
  'CLAUDE_CONFIG_DIR',
  'ANTIGRAVITY_LS_ADDRESS',
  'ANTIGRAVITY_CSRF_TOKEN',
  'ANTIGRAVITY_APP_DATA_DIR',
  'GOTCONTEXT_BRIDGE_OPENCODE_URL',
  'GOTCONTEXT_BRIDGE_OPENCODE_USERNAME',
  'GOTCONTEXT_BRIDGE_OPENCODE_PASSWORD',
  'OPENCODE_SERVER_PASSWORD',
  'GOTCONTEXT_BRIDGE_OPENCODE_SERVICE_FILE',
  'XDG_STATE_HOME',
  'CODEX_HOME',
  'USERPROFILE',
  'HOME',
  'NODE_DEBUG',
  'NODE_DEBUG_NATIVE',
  'NODE_OPTIONS',
]);
const panelAdapterIds = new WeakMap();
let nextPanelAdapterId = 1;

function panelAdapterKey(value) {
  if (value === undefined) return 'u';
  if (value === null) return 'n';
  if (typeof value !== 'object' && typeof value !== 'function') return `p:${String(value)}`;
  let id = panelAdapterIds.get(value);
  if (id === undefined) {
    id = nextPanelAdapterId++;
    panelAdapterIds.set(value, id);
  }
  return `o:${id}`;
}

function readPanelEnvValue(env, key, platform) {
  if (!env || typeof env !== 'object') return null;
  if (platform === 'win32') {
    const upper = key.toUpperCase();
    const matched = Object.keys(env).findLast(k => k.toUpperCase() === upper);
    return matched !== undefined && env[matched] != null ? String(env[matched]) : null;
  }
  return Object.hasOwn(env, key) && env[key] != null ? String(env[key]) : null;
}

function panelScanKey({ config, context, ownerThreadId }) {
  const platform = config.platform ?? process.platform;
  const resolvedState = path.resolve(config.stateDir);
  const normState = platform === 'win32' ? resolvedState.toLowerCase() : resolvedState;
  const resolvedRegistry = config.registryDir ? path.resolve(config.registryDir) : '';
  const normRegistry = platform === 'win32' ? resolvedRegistry.toLowerCase() : resolvedRegistry;
  const env = config.env || {};
  return JSON.stringify([
    platform,
    normState,
    normRegistry,
    ownerThreadId,
    config.env === process.env,
    ...PANEL_SCAN_ENV_KEYS.map(key => readPanelEnvValue(env, key, platform)),
    panelAdapterKey(config.antigravity),
    panelAdapterKey(config.opencode),
    panelAdapterKey(context?.processProbe),
  ]);
}

function runCoalescedPanelScan({ config, context, ownerThreadId, signal, scan, allowRetry = true }) {
  throwIfStopped(signal);
  const key = panelScanKey({ config, context, ownerThreadId });
  let entry = inFlightPanelScans.get(key);
  const joined = Boolean(entry);
  if (!entry) {
    const upstream = startCall({ deadlineMs: CALL_DEADLINE_MS });
    setCallPhase(upstream.signal, 'route');
    const created = { upstream, waiters: 0, promise: null };
    inFlightPanelScans.set(key, created);
    created.promise = runWithDiagContext({
      stateDir: config.stateDir,
      env: config.env,
      trace: crypto.randomBytes(8).toString('hex'),
      comp: 'service',
      op: 'bridge_panel',
      quietSuccess: true,
    }, async () => scan(upstream.signal)).finally(() => {
      upstream.dispose();
      if (inFlightPanelScans.get(key) === created) inFlightPanelScans.delete(key);
    });
    // Prevent unhandledRejection when all waiters abort before upstream settles.
    created.promise.catch(() => {});
    entry = created;
  }
  entry.waiters++;
  annotateDiag({ counts: { coalesced: joined, waiters: entry.waiters } });
  return new Promise((resolve, reject) => {
    let settled = false;
    const cleanup = () => {
      signal?.removeEventListener('abort', onAbort);
    };
    const onAbort = () => {
      if (settled) return;
      settled = true;
      cleanup();
      entry.waiters--;
      if (entry.waiters <= 0) {
        if (inFlightPanelScans.get(key) === entry) inFlightPanelScans.delete(key);
        entry.upstream.cancel(signal.reason);
        entry.upstream.dispose();
      }
      reject(stopError(signal));
    };
    if (signal?.aborted) {
      onAbort();
      return;
    }
    signal?.addEventListener('abort', onAbort, { once: true });
    entry.promise.then(
      result => {
        if (settled) return;
        settled = true;
        cleanup();
        entry.waiters--;
        try {
          throwIfStopped(signal);
          resolve(structuredClone(result));
        } catch (err) {
          reject(err);
        }
      },
      error => {
        if (settled) return;
        settled = true;
        cleanup();
        entry.waiters--;
        try {
          throwIfStopped(signal);
          const upstreamExpired = (entry.upstream.signal.aborted && entry.upstream.signal.reason?.code === 'BRIDGE_DEADLINE') ||
            (!entry.upstream.signal.aborted && remainingMs(entry.upstream.signal) <= 0);
          if (joined && allowRetry && error?.code === 'BRIDGE_DEADLINE' && upstreamExpired) {
            runCoalescedPanelScan({ config, context, ownerThreadId, signal, scan, allowRetry: false })
              .then(resolve, reject);
            return;
          }
        } catch (err) {
          reject(err);
          return;
        }
        reject(error);
      },
    );
  });
}

export const MAX_PANEL_CURSOR_LENGTH = 2048;
const PANEL_CURSOR_TRUNCATED_WARNING = 'Some additional conversation pages could not be encoded in the catalog cursor and were omitted.';

export function encodePanelCursor(pending) {
  const queue = pending.filter(item => item && typeof item.app === 'string' && typeof item.cursor === 'string' && item.cursor.trim());
  if (queue.length === 0) return { cursor: null, truncated: false };
  if (queue.length === 1 && queue[0].app === DEFAULT_PANEL_APP) {
    if (queue[0].cursor.length <= MAX_PANEL_CURSOR_LENGTH) {
      return { cursor: queue[0].cursor, truncated: false };
    }
    return { cursor: null, truncated: true };
  }
  for (let count = queue.length; count >= 1; count--) {
    const slice = queue.slice(0, count);
    if (slice.length === 1 && slice[0].app === DEFAULT_PANEL_APP) {
      if (slice[0].cursor.length <= MAX_PANEL_CURSOR_LENGTH) {
        return { cursor: slice[0].cursor, truncated: count < queue.length };
      }
      continue;
    }
    const encoded = Buffer.from(JSON.stringify({ v: 2, q: slice.map(item => [item.app, item.cursor]) })).toString('base64url');
    if (encoded.length <= MAX_PANEL_CURSOR_LENGTH) {
      return { cursor: encoded, truncated: count < queue.length };
    }
  }
  return { cursor: null, truncated: true };
}

export function decodePanelCursor(rawCursor) {
  if (typeof rawCursor !== 'string' || !rawCursor.trim() || rawCursor.length > MAX_PANEL_CURSOR_LENGTH) {
    throw failure('Invalid catalog cursor.', 'invalid_argument');
  }
  if (/^[A-Za-z0-9_-]+$/.test(rawCursor)) {
    let parsed = null;
    try { parsed = JSON.parse(Buffer.from(rawCursor, 'base64url').toString('utf8')); } catch { parsed = null; }
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed) && parsed.v === 2) {
      if (!Array.isArray(parsed.q) || parsed.q.length === 0) {
        throw failure('Invalid catalog cursor.', 'invalid_argument');
      }
      const queue = [];
      const seenApps = new Set();
      for (const entry of parsed.q) {
        if (!Array.isArray(entry) || entry.length !== 2 || typeof entry[0] !== 'string' || typeof entry[1] !== 'string' || !entry[1].trim()) {
          throw failure('Invalid catalog cursor.', 'invalid_argument');
        }
        const provider = getPeerProvider(entry[0]);
        if (!provider || !provider.supportsCatalogCursor || seenApps.has(provider.id)) {
          throw failure('Invalid catalog cursor.', 'invalid_argument');
        }
        seenApps.add(provider.id);
        queue.push({ app: provider.id, cursor: entry[1] });
      }
      return { current: queue[0], rest: queue.slice(1) };
    }
  }
  return { current: { app: DEFAULT_PANEL_APP, cursor: rawCursor }, rest: [] };
}

const encodedAppsOf = (queue, encoded) => {
  if (!encoded.cursor) return [];
  if (!encoded.truncated) return queue.map(item => item.app);
  const decodedRemaining = decodePanelCursor(encoded.cursor);
  return [decodedRemaining.current.app, ...decodedRemaining.rest.map(item => item.app)];
};

export async function runPanelTool(name, { args, panelArgs, who, context, config }) {
  if (who.kind !== 'codex' || who.transport !== 'desktop') throw failure('The conversation panel is available only from a Codex Desktop chat.', 'wrong_tool');
  if (name === 'panel_send') return manualSend(panelArgs, context);
  if (name === 'panel_retry_notice') return retryManualNotice(panelArgs, context);
  if (name === 'panel_history') {
    if (args.session_id !== undefined && args.target_id !== undefined && args.session_id !== args.target_id) {
      throw failure('session_id and target_id must match when both are provided.', 'invalid_argument');
    }
    setCallPhase(context.signal, 'lookup');
    return getBridgeConversation({
      stateDir: config.stateDir,
      ownerThreadId: who.threadId,
      app: args.app ?? DEFAULT_PANEL_APP,
      sessionId: args.session_id ?? args.target_id,
      limit: args.limit,
      cursor: args.cursor,
      historyOrder: args.history_order,
      signal: context.signal,
    });
  }
  return openPanel(args, { who, context, config });
}

async function openPanel(args, { who, context, config }) {
  setCallPhase(context.signal, 'route');
  const providers = PEER_PROVIDER_IDS.map(id => PROVIDERS[id]);
  let allSessions = [];
  let fullWarnings = [];
  let publicWarnings = [];
  let nextCursor = null;
  let pendingCursorApps = [];
  if (args.cursor !== undefined) {
    const decoded = decodePanelCursor(args.cursor);
    const cursorProvider = PROVIDERS[decoded.current.app];
    let exchange;
    let contactWarnings = [];
    if (cursorProvider.id !== DEFAULT_PANEL_APP) {
      const contactsResult = await listAllBridgeContacts({
        stateDir: config.stateDir, ownerThreadId: who.threadId, signal: context.signal,
      });
      contactWarnings = contactsResult.warnings;
      const bucket = contactsResult.byApp.get(cursorProvider.id) ?? { contacts: new Map(), orders: new Map() };
      exchange = { contacts: bucket.contacts, orders: bucket.orders, warnings: [] };
    }
    const page = await cursorProvider.listPanelCatalog({
      config, context, ownerThreadId: who.threadId, exchange, cursor: decoded.current.cursor, signal: context.signal,
    });
    allSessions = page.sessions;
    const nextQueue = [
      ...(typeof page.next_cursor === 'string' && page.next_cursor ? [{ app: cursorProvider.id, cursor: page.next_cursor }] : []),
      ...decoded.rest,
    ];
    const encodedNext = encodePanelCursor(nextQueue);
    nextCursor = encodedNext.cursor;
    pendingCursorApps = encodedAppsOf(nextQueue, encodedNext);
    const truncationWarnings = encodedNext.truncated ? [PANEL_CURSOR_TRUNCATED_WARNING] : [];
    fullWarnings = [...new Set([...contactWarnings, ...page.warnings, ...truncationWarnings])];
    publicWarnings = [...new Set([
      ...contactWarnings.filter(w => historyWarnings.includes(w)),
      ...page.publicWarnings,
      ...page.warnings.filter(w => historyWarnings.includes(w)),
      ...truncationWarnings,
    ])];
  } else {
    ({ allSessions, fullWarnings, publicWarnings, nextCursor, pendingCursorApps } = await runCoalescedPanelScan({
      config,
      context,
      ownerThreadId: who.threadId,
      signal: context.signal,
      async scan(upstreamSignal) {
        const scanContext = { ...context, signal: upstreamSignal };
        const contactsResult = await listAllBridgeContacts({
          stateDir: config.stateDir, ownerThreadId: who.threadId, signal: upstreamSignal,
        });
        const results = await Promise.all(providers.map(async provider => {
          const bucket = contactsResult.byApp.get(provider.id) ?? { contacts: new Map(), orders: new Map() };
          try {
            return await provider.listPanelCatalog({
              config,
              context: scanContext,
              ownerThreadId: who.threadId,
              exchange: { contacts: bucket.contacts, orders: bucket.orders, warnings: [] },
              cursor: undefined,
              signal: upstreamSignal,
            });
          } catch {
            throwIfStopped(upstreamSignal);
            const fallbackSessions = [...bucket.contacts.entries()].map(([sessionId, lastContact]) => ({
              app: provider.id,
              session_id: sessionId,
              title: '',
              cwd: '',
              live: false,
              last_activity_at: null,
              last_contact_at: lastContact,
            }));
            const warning = `${provider.displayName} conversations could not be listed. Refresh to retry.`;
            return { sessions: fallbackSessions, warnings: [warning], publicWarnings: [warning], next_cursor: null };
          }
        }));
        const orderOf = row => contactsResult.byApp.get(row.app)?.orders.get(row.session_id) ?? 0;
        const scannedSessions = results.flatMap(result => result.sessions).sort((left, right) =>
          orderOf(right) - orderOf(left) ||
          (right.last_activity_at ?? 0) - (left.last_activity_at ?? 0) ||
          left.app.localeCompare(right.app) ||
          left.session_id.localeCompare(right.session_id));
        const pendingCursors = providers
          .map((provider, index) => ({ app: provider.id, cursor: results[index]?.next_cursor }))
          .filter(item => typeof item.cursor === 'string' && item.cursor);
        const encodedNext = encodePanelCursor(pendingCursors);
        const scannedNextCursor = encodedNext.cursor;
        const scannedPendingCursorApps = encodedAppsOf(pendingCursors, encodedNext);
        const truncationWarnings = encodedNext.truncated ? [PANEL_CURSOR_TRUNCATED_WARNING] : [];
        const scannedFullWarnings = [...new Set([...contactsResult.warnings, ...results.flatMap(result => result.warnings), ...truncationWarnings])];
        const scannedPublicWarnings = [...new Set([
          ...contactsResult.warnings.filter(w => historyWarnings.includes(w)),
          ...results.flatMap(result => [
            ...result.publicWarnings,
            ...result.warnings.filter(w => historyWarnings.includes(w)),
          ]),
          ...truncationWarnings,
        ])];
        return {
          allSessions: scannedSessions,
          fullWarnings: scannedFullWarnings,
          publicWarnings: scannedPublicWarnings,
          nextCursor: scannedNextCursor,
          pendingCursorApps: scannedPendingCursorApps,
        };
      },
    }));
  }
  // The model sees only what opens the panel: live sessions, which list_conversations already
  // shows it. Archived titles and project paths travel as UI-only result metadata (PR02).
  // config.toml is not the Enter action Codex applies (K03), so the 1.0 field names the safe mode.
  return {
    owner_thread_id: who.threadId,
    application: 'codex',
    default_app: DEFAULT_PANEL_APP,
    providers: panelProviderDescriptors({ publicOnly: true }),
    sessions: allSessions.filter(chat => chat.live),
    warnings: publicWarnings,
    composer_enter_behavior: 'cmdAlways',
    [PANEL_CATALOG]: {
      history_order: 'commit',
      ...(config.platform === 'darwin' ? { owner_copy_available: false } : {}),
      default_app: DEFAULT_PANEL_APP,
      providers: panelProviderDescriptors(),
      sessions: allSessions,
      warnings: fullWarnings,
      next_cursor: nextCursor,
      pending_cursor_apps: pendingCursorApps,
    },
  };
}
