import crypto from 'node:crypto';
import { setTimeout as sleep } from 'node:timers/promises';
import fs from 'node:fs';
import path from 'node:path';
import { performance } from 'node:perf_hooks';
import { activityOff, listActivity } from './activity.mjs';
import { crashingNodeWarning } from './node-debug.mjs';
import { boardMatches, checkRecipient, describe, findConversations, openFirst } from './directory.mjs';
import { partiesLine, quoted } from './peer-framing.mjs';
import { checkSettlementCapacity, createSession, finishMessage, listMessages, lookupMessage, recordMessage, repairSettlement, retainSettlement } from './call-store.mjs';
import { CALL_DEADLINE_MS, deadlineOf, ensureCall, isCancelledError, linkCallSignal, remainingMs, setCallPhase, startCall, stopError, throwIfStopped, waitForSettlement } from './call-time.mjs';
import { publicDelivery } from './delivery.mjs';
import { annotateDiag, currentTraceId, diagSpan, hashRef, readRecentDoctorDiagnostics, runWithDiagContext } from './diagnostics.mjs';
import { REASONS, errorOutcome, failure, isRetryableFailedOutcome, outcome, sendErrorText } from './outcome.mjs';
import { antigravityConversationId, hasAntigravityCallerMetadata, hasAntigravitySubagentMetadata, resolveAntigravityCaller } from './providers/antigravity/caller.mjs';
import { callerSessionId, resolveClaudeCaller } from './providers/claude/sessions.mjs';
import { publishCodexHost } from './providers/codex/host.mjs';
import { canReceive, codexIdentity, codexThreadId, hasCodexCallerMetadata, shouldReportTerminalUnavailable } from './providers/codex/index.mjs';
import { hasOpenCodeCallerMetadata, resolveOpenCodeCaller } from './providers/opencode/caller.mjs';
import { antigravityProvider, claudeProvider, codexProvider, DEFAULT_PANEL_APP, getProvider, opencodeProvider, PEER_PROVIDER_IDS, PROVIDER_IDS, PROVIDERS } from './providers/index.mjs';
import { PANEL_TOOLS, runPanelTool } from './panel.mjs';
import { ensureStateDirectory, stateDirectoryPrivacyWarning } from './state-directory.mjs';
import { inspectStateLocks } from './state-lock.mjs';
import { bookResource, claimSlot, cpuBusyPercent, extendBooking, listBookings, releaseResource, unclaimSlot } from './resources.mjs';
import { defaultStateDir, ledgerAt } from './store.mjs';
import { hadContact, ledgerIdOf, listTasks, resolveTask, taskLine } from './tasks.mjs';
import { readEnvLast } from './child-env.mjs';

export { codexIdentity, hasCodexCallerMetadata, shouldReportTerminalUnavailable };

function settings(context) {
  const env = context.env || process.env;
  const platform = context.platform ?? process.platform;
  const registryDirOverride = readEnvLast(env, 'GOTCONTEXT_BRIDGE_REGISTRY_DIR', platform);
  const claudeConfigDir = readEnvLast(env, 'CLAUDE_CONFIG_DIR', platform);
  return {
    env,
    sshSpawn: context.sshSpawn,
    platform,
    stateDir: context.stateDir || defaultStateDir({ env, platform }),
    registryDir: context.registryDir || registryDirOverride ||
      (claudeConfigDir ? path.join(claudeConfigDir, 'sessions') : undefined),
    daemon: context.daemon,
    daemonVersion: context.daemonVersion,
    desktop: context.desktop,
    queue: context.queue,
    antigravity: context.antigravity,
    opencode: context.opencode,
  };
}

const orList = items => new Intl.ListFormat('en', { type: 'disjunction' }).format(items);
const invalidAppError = () => failure(`app must be ${orList(PROVIDER_IDS.map(id => `"${id}"`))}.`, 'invalid_argument');

// An inherited pipe or startup thread ID is a diagnostic hint only. Neither identifies the conversation.
const missingCodexContext = 'No per-call Codex task context, verified Claude Code parent, Antigravity conversation, or OpenCode session identity identifies this call. Open the bridge in the intended conversation and run the tool there.';
const codexHint = (env, platform = process.platform) =>
  !readEnvLast(env, 'CLAUDE_CODE_MESSAGING_SOCKET', platform) &&
  Boolean(readEnvLast(env, 'CODEX_APP_TOOLS_PIPE_PATH', platform) || readEnvLast(env, 'CODEX_THREAD_ID', platform));
const ambientAntigravityHint = (env, platform = process.platform) =>
  !readEnvLast(env, 'CLAUDE_CODE_MESSAGING_SOCKET', platform) && Boolean(
    readEnvLast(env, 'ANTIGRAVITY_CONVERSATION_ID', platform) ||
    (readEnvLast(env, 'ANTIGRAVITY_LS_ADDRESS', platform) && readEnvLast(env, 'ANTIGRAVITY_CSRF_TOKEN', platform)),
  );
function hasExplicitAntigravityCaller(meta, env, context = {}, platform = context?.platform ?? process.platform) {
  let hasAgMeta = false;
  try { hasAgMeta = hasAntigravityCallerMetadata(meta); } catch { hasAgMeta = true; }
  return hasAgMeta || Boolean(context.antigravityClient) || readEnvLast(env, 'GOTCONTEXT_BRIDGE_CLIENT', platform) === 'antigravity';
}
function hasExplicitOpenCodeCaller(meta, env, context = {}, platform = context?.platform ?? process.platform) {
  let hasOcMeta = false;
  try { hasOcMeta = hasOpenCodeCallerMetadata(meta); } catch { hasOcMeta = true; }
  return hasOcMeta || Boolean(context.opencodeClient) || readEnvLast(env, 'GOTCONTEXT_BRIDGE_CLIENT', platform) === 'opencode';
}
function hasRegisteredClaudeParent(context, config) {
  return context.claudeClient === true ||
    Boolean(readEnvLast(config.env, 'CLAUDE_CODE_MESSAGING_SOCKET', config.platform)) ||
    context.callerSessionId != null ||
    callerSessionId({ registryDir: config.registryDir, parentPid: context.parentPid ?? process.ppid }) !== null;
}
function isExplicitClient(context, env, client, platform = context?.platform ?? process.platform) {
  if (context?.claudeClient === true) return false;
  if (context?.antigravityClient === true) return client === 'antigravity';
  if (context?.opencodeClient === true) return client === 'opencode';
  return readEnvLast(env, 'GOTCONTEXT_BRIDGE_CLIENT', platform) === client;
}
// A nested MCP client can inherit its launcher's Claude messaging socket.
export function usesClaudeIdentity(context, env) {
  const platform = context?.platform ?? process.platform;
  return context.claudeClient === true || Boolean(readEnvLast(env, 'CLAUDE_CODE_MESSAGING_SOCKET', platform) &&
    !isExplicitClient(context, env, 'antigravity', platform) && !isExplicitClient(context, env, 'opencode', platform));
}
function shouldUseAntigravityCaller(context, config, meta) {
  if (usesClaudeIdentity(context, config.env)) return false;
  if (isExplicitClient(context, config.env, 'opencode', config.platform)) return false;
  if (hasExplicitAntigravityCaller(meta, config.env, context, config.platform)) return true;
  return ambientAntigravityHint(config.env, config.platform) && !codexHint(config.env, config.platform) && !hasRegisteredClaudeParent(context, config);
}
function shouldUseOpenCodeCaller(context, config, meta) {
  if (usesClaudeIdentity(context, config.env)) return false;
  if (isExplicitClient(context, config.env, 'antigravity', config.platform)) return false;
  return hasExplicitOpenCodeCaller(meta, config.env, context, config.platform);
}

const hasReason = reason => typeof reason === 'string' && Object.hasOwn(REASONS, reason);

function callerRouting(context, config) {
  const meta = context.metadata || {};
  if (Object.hasOwn(meta, 'claudecode/agentId') || Object.hasOwn(meta, 'claudecode/parentToolUseId')) {
    throw failure('Only main Claude Code conversations may use bridge tools; subagent calls are refused.', 'access_denied');
  }
  const hasCodexMetadata = hasCodexCallerMetadata(meta);
  const notClaude = !usesClaudeIdentity(context, config.env);
  const explicitNonCodex = isExplicitClient(context, config.env, 'opencode', config.platform) || isExplicitClient(context, config.env, 'antigravity', config.platform);
  const allowCodexMeta = notClaude && !explicitNonCodex && hasCodexMetadata;
  const isAgCaller = notClaude && !allowCodexMeta && shouldUseAntigravityCaller(context, config, meta);
  // Another app's metadata must not mask a subagent marker. On the Antigravity route
  // the resolver checks root IDs against the identity it obtains from metadata or hooks.
  if (!isAgCaller && hasAntigravitySubagentMetadata(meta)) antigravityConversationId(meta);
  const isOcCaller = notClaude && !allowCodexMeta && !isAgCaller && shouldUseOpenCodeCaller(context, config, meta);
  return { meta, hasCodexMetadata, notClaude, allowCodexMeta, isAgCaller, isOcCaller };
}

async function identifyCaller(context, config, toolCallInfo) {
  setCallPhase(context.signal, 'caller');
  return diagSpan({ comp: 'service', phase: 'caller' }, async span => {
    const { meta, hasCodexMetadata, allowCodexMeta, isAgCaller, isOcCaller } = callerRouting(context, config);
    const codexPipePath = readEnvLast(config.env, 'CODEX_APP_TOOLS_PIPE_PATH', config.platform);
    let who;
    if (allowCodexMeta && codexPipePath) {
      who = { kind: 'codex', transport: 'desktop', ...codexIdentity(meta, { ...config.env, CODEX_APP_TOOLS_PIPE_PATH: codexPipePath }) };
    } else if (allowCodexMeta) {
      const threadId = codexThreadId(meta);
      // The host supplies identity per call. Historical originator/source fields and
      // daemon availability cannot verify which client currently owns this caller.
      who = { kind: 'codex', transport: 'terminal', threadId };
    } else if (isAgCaller) {
      who = await resolveAntigravityCaller({
        metadata: meta,
        env: config.env,
        platform: config.platform,
        stateDir: config.stateDir,
        toolName: toolCallInfo?.name,
        args: toolCallInfo?.args,
        receivedAt: context.receivedAt,
        signal: context.signal,
        antigravity: config.antigravity,
        antigravityClient: Boolean(context.antigravityClient),
        verify: Boolean(toolCallInfo?.verify),
        allowSessionFallback: !['send', 'list_deliveries', 'list_tasks', 'book_resource'].includes(toolCallInfo?.name),
      });
    } else if (isOcCaller) {
      who = await resolveOpenCodeCaller({
        metadata: meta,
        env: config.env,
        platform: config.platform,
        signal: context.signal,
        opencode: config.opencode,
        opencodeClient: Boolean(context.opencodeClient),
        verify: Boolean(toolCallInfo?.verify),
        fallbackToOsHome: config.env === process.env,
      });
    } else {
      const endpoint = await resolveClaudeCaller({
        registryDir: config.registryDir,
        parentPid: context.parentPid ?? process.ppid,
        socketPath: readEnvLast(config.env, 'CLAUDE_CODE_MESSAGING_SOCKET', config.platform),
        signal: context.signal,
        probe: context.processProbe,
      }).catch(error => {
        if (codexHint(config.env, config.platform) && !hasCodexMetadata && ['caller_invalid', 'caller_unverified', 'identity_check_unavailable', 'state_unavailable'].includes(error.reason)) {
          throw failure(missingCodexContext, error.reason, { missingTaskContext: true });
        }
        throw error;
      });
      // A call admitted for one conversation never runs as another after the window switched (A201).
      if (context.callerSessionId === null) throw failure('Could not identify this Claude Code conversation when the request arrived. Retry the same call from the intended conversation.', 'caller_unverified');
      if (context.callerSessionId !== undefined && endpoint.sessionId !== context.callerSessionId) {
        throw failure('This Claude Code window switched to another conversation while the call was waiting. Repeat the call from the intended conversation.', 'caller_changed');
      }
      who = { kind: 'claude', endpoint };
    }
    const client = getProvider(who.kind)?.clientName?.(who);
    span.annotate({ from: who.kind, ...(client ? { client } : {}) });
    annotateDiag({ from: who.kind, ...(client ? { client } : {}) });
    return who;
  });
}

async function caller(context, config, { publish = false, toolCallInfo, expectedOwnerThreadId } = {}) {
  const who = await identifyCaller(context, config, toolCallInfo);
  if (who.kind === 'codex' && who.transport === 'desktop' && expectedOwnerThreadId !== undefined && expectedOwnerThreadId !== who.threadId) {
    throw failure('The Codex context changed. Reopen the panel in the original chat.', 'caller_changed');
  }
  // Catalog and history are read-only. Ordinary sends publish only after their replay lookup;
  // an explicit notice retry can publish here. Terminal callers have no endpoint to publish.
  if (publish && who.kind === 'codex' && who.transport === 'desktop') {
    await publishCodexHost({ signal: context.signal, stateDir: config.stateDir, pipePath: who.pipePath, threadId: who.threadId, skipIfFreshMs: 60_000 });
  }
  return who;
}

const sender = who => getProvider(who.kind).senderEndpoint(who);
const senderLedgerId = who => getProvider(who.kind).ledgerId(who);

function senderLedger(who, config, signal) {
  const threadId = senderLedgerId(who);
  ensureStateDirectory(config.stateDir);
  // A stable user-owned directory avoids binding a conversation's history to
  // the plugin cache or whichever project happened to launch its MCP server.
  return createSession({ stateDir: config.stateDir, threadId, cwd: config.stateDir }, signal);
}

const cleanupSleep = new Int32Array(new SharedArrayBuffer(4));
const isCleanupRetryable = error => ['EPERM', 'EACCES', 'EBUSY', 'ENOTEMPTY'].includes(error?.code);

function cleanupProbePath(action, until) {
  for (;;) {
    try {
      action();
      return;
    } catch (error) {
      if (error?.code === 'ENOENT') return;
      const remaining = until - performance.now();
      if (!isCleanupRetryable(error) || remaining <= 0) return;
      Atomics.wait(cleanupSleep, 0, 0, Math.min(25, Math.ceil(remaining)));
    }
  }
}

function inspectStateDirectory(stateDir) {
  const directory = path.resolve(stateDir);
  try {
    const stat = fs.lstatSync(directory);
    if (!stat.isDirectory() || stat.isSymbolicLink()) throw new Error('Invalid state directory');
    fs.accessSync(directory, fs.constants.R_OK | fs.constants.W_OK);
    // A writable volume can still reject the exclusive hard link used by every released writer.
    // Only probe an existing state directory; nothing is created in an unselected parent.
    const probe = fs.mkdtempSync(path.join(directory, '.link-check-'));
    const file = path.join(probe, 'source'), link = path.join(probe, 'linked');
    try {
      fs.writeFileSync(file, '', { flag: 'wx', mode: 0o600 });
      try { fs.linkSync(file, link); } catch {
        return { status: 'fail', detail: 'The state directory cannot create the hard links required for writer locks. Use a private writable local volume with hard-link support in all apps; stop all bridge sessions before moving state.' };
      }
    } finally {
      const until = performance.now() + 250;
      for (const entry of [link, file]) cleanupProbePath(() => fs.unlinkSync(entry), until);
      cleanupProbePath(() => fs.rmdirSync(probe), until);
    }
    return { status: 'pass', detail: 'The shared state directory supports reading, writing and writer locks.' };
  } catch (error) {
    if (error.code !== 'ENOENT') return { status: 'fail', detail: 'The shared state location must be a readable, writable real directory. Check its configuration and permissions.' };
  }
  let ancestor = path.dirname(directory);
  for (;;) {
    try {
      const stat = fs.lstatSync(ancestor);
      if (!stat.isDirectory() || stat.isSymbolicLink()) throw new Error('Invalid state parent');
      fs.accessSync(ancestor, fs.constants.R_OK | fs.constants.W_OK);
      return { status: 'warning', detail: 'The state directory does not exist yet. An ancestor is accessible; directory creation and writer locks have not been tested.' };
    } catch (error) {
      if (error.code !== 'ENOENT' || path.dirname(ancestor) === ancestor) {
        return { status: 'fail', detail: 'The shared state directory cannot be created under its configured parent. Check the location and permissions.' };
      }
      ancestor = path.dirname(ancestor);
    }
  }
}

const issuesOf = checks => checks.filter(check => check.status !== 'pass')
  .map(({ name, status, reason }) => ({ check: name, status, reason: reason ?? 'internal_error' }));

// Native diagnostic prose leads with an observation, followed by any repair instructions.
function doctorFact(detail) {
  if (typeof detail !== 'string') return detail;
  const end = detail.indexOf('. ');
  const first = end >= 0 ? detail.slice(0, end + 1) : detail;
  return first.replace(/;\s*retry\b[^.]*\.?$/i, '.');
}

// Diagnostic sub-budgets: each group of checks ends inconclusive, never false, when its budget runs out.
const DOCTOR_BUDGETS = { callerMs: 20_000, claudeInboxMs: 4500, antigravityMs: 10_000, opencodeMs: 10_000 };
const DOCTOR_CHECK_NAMES = {
  codex: 'codex_context',
  claude: 'claude_inbox',
  antigravity: 'antigravity_host',
  opencode: 'opencode_service',
};

function raceDoctorSignal(promise, ...signals) {
  const active = [];
  for (const sig of signals) {
    if (sig && !active.includes(sig)) active.push(sig);
  }
  if (!active.length) return promise;
  for (const sig of active) {
    if (sig.aborted) {
      promise.catch(() => {});
      return Promise.reject(stopError(sig));
    }
  }
  const cleanups = [];
  const aborted = new Promise((_, reject) => {
    for (const sig of active) {
      const onAbort = () => reject(stopError(sig));
      sig.addEventListener('abort', onAbort, { once: true });
      cleanups.push(() => sig.removeEventListener('abort', onAbort));
    }
  });
  return Promise.race([promise, aborted]).finally(() => {
    for (const cleanup of cleanups) cleanup();
    promise.catch(() => {});
  });
}

function isolatedDoctorFailure(provider, timedOut) {
  const checkName = DOCTOR_CHECK_NAMES[provider.id] ?? `${provider.id}_doctor`;
  return timedOut
    ? {
        checks: [{
          name: checkName,
          status: 'warning',
          detail: `${provider.displayName} diagnostics did not finish within the diagnostic time budget.`,
          reason: 'route_unverified',
        }],
        reachable: false,
        binaryAvailable: false,
        diagnosis: {
          reason: 'route_unverified',
          next_action: `Run bridge_doctor again when ${provider.displayName} responds.`,
        },
      }
    : {
        checks: [{
          name: checkName,
          status: 'fail',
          detail: `${provider.displayName} diagnostics failed unexpectedly.`,
          reason: 'internal_error',
        }],
        reachable: false,
        binaryAvailable: false,
        diagnosis: {
          reason: 'internal_error',
          next_action: `Run bridge_doctor again and check ${provider.displayName} availability.`,
        },
      };
}

/** Diagnose local configuration and transports, registering only verified Desktop
 * callers. Never send prompts or return credentials and local addresses.
 */
async function bridgeDoctor(context, config) {
  const signal = context.signal;
  throwIfStopped(signal);
  const budgets = context.doctorBudgets ? { ...DOCTOR_BUDGETS, ...context.doctorBudgets } : DOCTOR_BUDGETS;
  const doctorAbort = new AbortController();
  const onOuterAbort = () => doctorAbort.abort(signal.reason);
  if (signal) {
    if (signal.aborted) doctorAbort.abort(signal.reason);
    else signal.addEventListener('abort', onOuterAbort, { once: true });
  }
  let doctorExitError;
  try {
    const checks = [];
    const add = (name, status, detail, reason) => checks.push({ name, status, detail, ...(status === 'pass' ? {} : { reason }) });
    const supportedPlatform = ['win32', 'darwin'].includes(config.platform);
    add('platform', supportedPlatform ? 'pass' : 'fail',
      config.platform === 'win32' ? 'Claude Code, Codex, Google Antigravity, and OpenCode transports are supported on Windows.'
        : config.platform === 'darwin' ? 'macOS uses Claude Unix inboxes, Google Antigravity loopback hosts, OpenCode local services, and an operator-configured Codex SSH host.'
        : 'GotContext Bridge transports and process identity verification are supported on Windows and macOS.', 'setup_incomplete');
    const crashing = crashingNodeWarning();
    if (crashing) add('node_version', 'warning', crashing, 'setup_incomplete');
    const state = inspectStateDirectory(config.stateDir);
    checks.push({ name: 'state_directory', ...state, ...(state.status === 'pass' ? {}
      : { reason: state.status === 'fail' ? 'state_unavailable' : 'setup_incomplete' }) });
    // The ACL probe picks its directory now but waits for a PowerShell child, so it runs beside the
    // other checks and keeps its place in the report.
    const privacyAt = checks.length;
    const privacy = state.status === 'fail' ? Promise.resolve()
      : stateDirectoryPrivacyWarning(config.stateDir, { signal: doctorAbort.signal }).catch(error => { throwIfStopped(signal); throw error; });
    privacy.catch(() => {});
    const doctorMeta = context.metadata || {};
    const explicitOcClient = isExplicitClient(context, config.env, 'opencode', config.platform);
    const explicitAgClient = isExplicitClient(context, config.env, 'antigravity', config.platform);
    const codexPipePath = readEnvLast(config.env, 'CODEX_APP_TOOLS_PIPE_PATH', config.platform);
    let application = usesClaudeIdentity(context, config.env) ? 'claude'
      : explicitOcClient ? 'opencode'
      : explicitAgClient ? 'antigravity'
      : (codexPipePath && hasCodexCallerMetadata(doctorMeta)) ? 'codex'
      : shouldUseOpenCodeCaller(context, config, doctorMeta) ? 'opencode'
      : shouldUseAntigravityCaller(context, config, doctorMeta) ? 'antigravity'
      : codexPipePath ? 'codex' : 'unknown';
    const beginDoctorBudget = budgetMs => {
      throwIfStopped(signal);
      const parentDeadline = deadlineOf(signal);
      const rem = remainingMs(signal);
      const boundedMs = Number.isFinite(budgetMs) ? Math.max(0, budgetMs) : Infinity;
      let sub = null;
      if (Number.isFinite(boundedMs) && boundedMs < rem) {
        const candidate = startCall({ cancelSignal: signal, deadlineMs: boundedMs });
        if (parentDeadline !== undefined && candidate.deadline >= parentDeadline) {
          candidate.dispose();
        } else {
          sub = candidate;
        }
      }
      if (!sub) {
        const linked = linkCallSignal(signal, doctorAbort.signal);
        return {
          signal: linked.signal,
          hasSubBudget: false,
          subTimedOut: () => false,
          dispose() {
            linked.dispose();
          },
        };
      }
      const onDoctorAbort = () => sub.cancel(doctorAbort.signal.reason);
      if (doctorAbort.signal.aborted) onDoctorAbort();
      else doctorAbort.signal.addEventListener('abort', onDoctorAbort, { once: true });
      return {
        signal: sub.signal,
        hasSubBudget: true,
        subTimedOut: () => sub.signal.aborted && !doctorAbort.signal.aborted,
        dispose() {
          doctorAbort.signal.removeEventListener('abort', onDoctorAbort);
          sub.dispose();
        },
      };
    };
    let who;
    let callerProbeError;
    let callerDiagnosis;
    setCallPhase(signal, 'caller');
    const callerBudget = beginDoctorBudget(budgets.callerMs);
    try {
      who = await raceDoctorSignal(
        identifyCaller({ ...context, signal: callerBudget.signal }, config, { name: 'bridge_doctor', args: {}, verify: false }),
        callerBudget.signal,
        doctorAbort.signal,
      );
      throwIfStopped(signal);
      application = who.kind;
      add('caller', 'pass', 'The calling conversation has a verified runtime identity.');
    } catch (error) {
      throwIfStopped(signal);
      if (doctorAbort.signal.aborted) throw error?.code === 'BRIDGE_DEADLINE' ? error : stopError(doctorAbort.signal);
      if (!callerBudget.hasSubBudget && error?.code === 'BRIDGE_DEADLINE') throw error;
      if (error.reason === 'caller_unverified' || (callerBudget.hasSubBudget && (error.code === 'BRIDGE_DEADLINE' || callerBudget.subTimedOut()))) {
        if (error.application) application = error.application;
        const ambiguous = codexHint(config.env, config.platform) && !hasCodexCallerMetadata(context.metadata) && application !== 'opencode' && application !== 'antigravity';
        if (!ambiguous && !error.application && application !== 'antigravity' && application !== 'opencode') application = 'claude';
        callerProbeError = error.reason === 'caller_unverified' ? error
          : failure(ambiguous ? missingCodexContext
            : application === 'antigravity'
              ? 'Could not verify this Antigravity conversation within the diagnostic time budget. Retry the same call.'
            : application === 'opencode'
              ? 'Could not verify this OpenCode session within the diagnostic time budget. Retry the same call.'
              : 'Could not verify this Claude Code conversation within the diagnostic time budget. Retry the same call.', 'caller_unverified');
        add('caller', 'warning', callerProbeError.message, 'caller_unverified');
        callerDiagnosis = { reason: 'caller_unverified', next_action: 'Run bridge_doctor again from the same conversation when it responds.' };
      } else {
        if (error.application) application = error.application;
        const specific = error.missingTaskContext || ['access_denied', 'caller_invalid', 'caller_changed', 'identity_check_unavailable', 'protocol_incompatible', 'invalid_argument'].includes(error.reason);
        add('caller', 'fail', specific ? error.message : application === 'unknown'
          ? 'No caller identity is available. Run this tool from the intended Claude Code, Codex, Antigravity, or OpenCode conversation.'
          : application === 'codex'
          ? 'This call has no valid Codex task context. Run the tool from an open Codex task with the bridge enabled.'
          : application === 'antigravity'
          ? 'The calling Antigravity conversation could not be verified. Check Antigravity hooks or conversation metadata.'
          : application === 'opencode'
          ? 'The calling OpenCode session could not be verified. Run this tool from an OpenCode v2 conversation.'
          : 'The direct Claude parent session could not be verified. Open the bridge in the intended Claude Code session.',
        hasReason(error.reason) ? error.reason : 'caller_invalid');
        const next_action = error.missingTaskContext ? 'Run bridge_doctor from the intended open conversation with the bridge enabled.' : {
          caller_invalid: 'Run bridge_doctor from the intended open conversation with the bridge enabled.',
          caller_changed: 'Run bridge_doctor from the conversation you intended to use.',
          identity_check_unavailable: 'Check that the bridge can read the Claude Code process identity on this system.',
          invalid_argument: application === 'opencode'
            ? 'Set GOTCONTEXT_BRIDGE_OPENCODE_URL to a loopback http:// URL with an explicit port (for example http://127.0.0.1:4096).'
            : undefined,
          protocol_incompatible: application === 'opencode'
            ? 'Upgrade to OpenCode v2 (@opencode/cli >= 2.0) and restart OpenCode so the local service exposes /api/info and /api/session.'
            : undefined,
          state_unavailable: application === 'antigravity'
            ? 'Check read access to the shared state directory and Antigravity caller correlation store.'
            : application === 'opencode'
            ? 'Check read access to the OpenCode state directory and service.json.'
            : 'Check read access to the Claude session registry configured for the bridge.',
        }[error.reason];
        if (typeof next_action === 'string') callerDiagnosis = { reason: error.reason, next_action };
      }
    } finally {
      callerBudget.dispose();
    }
    throwIfStopped(signal);
    setCallPhase(signal, 'precheck');
    let stateDiagnosis = state.status === 'fail'
      ? { reason: 'state_unavailable', next_action: 'Check the configured state directory’s location, write access and hard-link support.' }
      : undefined;
    const desktopCaller = who?.kind === 'codex' && who.transport === 'desktop';
    if (state.status === 'pass') {
      const locations = [['host_lock', config.stateDir], ['order_lock', path.join(config.stateDir, 'order')]];
      if (who) {
        const owner = ledgerAt({ stateDir: config.stateDir, threadId: senderLedgerId(who) });
        locations.push(['sender_lock', owner.dir]);
        if (who.kind === 'codex') {
          const manualOwnerDir = path.join(config.stateDir, 'manual', owner.key);
          locations.push(['manual_lock', manualOwnerDir]);
          for (const peerId of PEER_PROVIDER_IDS) {
            if (peerId === DEFAULT_PANEL_APP) continue;
            locations.push([`manual_lock_${peerId}`, path.join(manualOwnerDir, peerId)]);
          }
        }
      }
      for (const [name, directory] of locations) {
        const issue = await inspectStateLocks(directory, { signal });
        if (!issue) continue;
        const outbound = name === 'host_lock' ? desktopCaller : who && !name.startsWith('manual_lock');
        add(name, issue.status, outbound ? issue.detail : doctorFact(issue.detail), 'state_unavailable');
        if (outbound && issue.status === 'fail') stateDiagnosis ??= {
          reason: 'state_unavailable', next_action: 'Consult docs/REFERENCE.md’s shared-state lock recovery guidance before sending.',
        };
      }
    }
    let registrationError;
    if (state.status !== 'fail' && desktopCaller) {
      try { await publishCodexHost({ signal: context.signal, stateDir: config.stateDir, pipePath: who.pipePath, threadId: who.threadId }); }
      catch (error) {
        throwIfStopped(signal);
        registrationError = error;
        const busy = error.reason === 'state_busy' || error.code === 'HOST_CHANGED';
        add('codex_registration', busy ? 'warning' : 'fail', 'The verified Codex Desktop task could not be registered.', busy ? 'state_busy' : 'state_unavailable');
      }
    }
    setCallPhase(signal, 'route');
    const runProviderDoctor = async (provider, { deadlineMs, checkRelevant, runDoctor }) => {
      throwIfStopped(signal);
      const subBudget = beginDoctorBudget(deadlineMs);
      const runSignal = subBudget.signal;
      try {
        if (checkRelevant) {
          const relevant = await raceDoctorSignal(
            Promise.resolve().then(() => checkRelevant(runSignal)),
            runSignal,
            doctorAbort.signal,
          );
          throwIfStopped(signal);
          if (!relevant) return null;
        }
        const report = await diagSpan(
          { comp: 'service', phase: 'doctor_check', app: provider.id },
          () => raceDoctorSignal(Promise.resolve().then(() => runDoctor(runSignal)), runSignal, doctorAbort.signal),
        );
        throwIfStopped(signal);
        return report;
      } catch (error) {
        throwIfStopped(signal);
        if (doctorAbort.signal.aborted) throw error?.code === 'BRIDGE_DEADLINE' ? error : stopError(doctorAbort.signal);
        if (!subBudget.hasSubBudget && error?.code === 'BRIDGE_DEADLINE') throw error;
        const timedOut = subBudget.subTimedOut() || error?.code === 'BRIDGE_DEADLINE' || isCancelledError(error);
        return isolatedDoctorFailure(provider, timedOut);
      } finally {
        subBudget.dispose();
      }
    };
    const [permissions, codex, claude, antigravity, opencode] = await Promise.all([
      privacy,
      runProviderDoctor(codexProvider, {
        deadlineMs: budgets.codexMs ?? CALL_DEADLINE_MS,
        runDoctor: subSignal => codexProvider.doctor(context, config, { who, signal: subSignal }),
      }),
      runProviderDoctor(claudeProvider, {
        deadlineMs: budgets.claudeMs ?? CALL_DEADLINE_MS,
        runDoctor: subSignal => claudeProvider.doctor(context, config, {
          who,
          callerProbeError: application === 'claude' ? callerProbeError : undefined,
          signal: subSignal,
          budgetMs: budgets.claudeInboxMs,
        }),
      }),
      runProviderDoctor(antigravityProvider, {
        deadlineMs: budgets.antigravityMs,
        checkRelevant: subSignal => antigravityProvider.isRelevant(config, { who, application, signal: subSignal }),
        runDoctor: subSignal => antigravityProvider.doctor(context, config, { who, signal: subSignal }),
      }),
      runProviderDoctor(opencodeProvider, {
        deadlineMs: budgets.opencodeMs,
        checkRelevant: subSignal => opencodeProvider.isRelevant(config, { who, application, signal: subSignal, platform: config.platform }),
        runDoctor: subSignal => opencodeProvider.doctor(context, config, { who, signal: subSignal }),
      }),
    ]);
    throwIfStopped(signal);
    if (registrationError && (registrationError.reason === 'state_unavailable' ||
        ['EACCES', 'EROFS', 'ENOSPC', 'EDQUOT'].includes(registrationError.code) ||
        codex.checks.some(check => check.name === 'codex_registry' && check.reason === 'state_unavailable'))) {
      stateDiagnosis ??= { reason: 'state_unavailable', next_action: 'Check the shared state directory and its saved Codex Desktop endpoint records.' };
    }
    if (permissions) checks.splice(privacyAt, 0, { name: 'state_permissions', status: 'warning', detail: permissions, reason: 'setup_incomplete' });
    const providerStatus = [
      { id: 'codex', report: codex, ready: Boolean(codex.reachable) },
      { id: 'claude', report: claude, ready: Boolean(claude.reachable) },
      ...(antigravity ? [{ id: 'antigravity', report: antigravity, ready: Boolean(antigravity.reachable) && Boolean(antigravity.binaryAvailable) }] : []),
      ...(opencode ? [{ id: 'opencode', report: opencode, ready: Boolean(opencode.reachable) }] : []),
    ];
    const byId = Object.fromEntries(providerStatus.map(entry => [entry.id, entry]));
    const downgradePeer = peerChecks => peerChecks.map(check => (
      check.status === 'fail' && check.reason !== 'state_unavailable' ? { ...check, status: 'warning' } : check
    ));
    for (const entry of providerStatus) {
      const anotherPeerReady = who
        ? providerStatus.some(other => other.id !== who.kind && other.id !== entry.id && other.ready)
        : false;
      const shouldDowngrade = Boolean(who && who.kind !== entry.id && !entry.ready && anotherPeerReady);
      checks.push(...(shouldDowngrade ? downgradePeer(entry.report.checks) : entry.report.checks));
    }
    const codexUnused = !codex.checks.some(c => c.name === 'codex_registry' && c.status === 'pass') &&
      !['protocol_incompatible', 'state_unavailable', 'route_unverified', 'internal_error'].includes(codex.diagnosis?.reason);
    const claudeUnused = claude.checks.some(c => c.name === 'claude_registry' && c.status === 'fail' && c.reason === 'target_unavailable');
    const anyOtherPeerReady = who
      ? providerStatus.some(entry => entry.id !== who.kind && entry.ready)
      : false;
    let outboundDiagnosis;
    if (who && !anyOtherPeerReady) {
      if (who.kind === 'claude') {
        const altDiag = antigravity?.diagnosis ?? opencode?.diagnosis;
        outboundDiagnosis = (altDiag && (!codex.diagnosis || codexUnused))
          ? altDiag
          : (codex.diagnosis ?? altDiag);
      } else if (who.kind === 'codex') {
        const altDiag = antigravity?.diagnosis ?? opencode?.diagnosis;
        outboundDiagnosis = (altDiag && (!claude.diagnosis || claudeUnused))
          ? altDiag
          : (claude.diagnosis ?? altDiag);
      } else {
        const ownDiag = byId[who.kind]?.report?.diagnosis;
        if (ownDiag) {
          outboundDiagnosis = ownDiag;
        } else {
          const peerList = orList(PROVIDER_IDS.filter(id => id !== who.kind).map(id => PROVIDERS[id].displayName));
          const otherAltDiag = who.kind === 'antigravity' ? opencode?.diagnosis : antigravity?.diagnosis;
          outboundDiagnosis = (!codexUnused && codex.diagnosis)
            || (!claudeUnused && claude.diagnosis)
            || otherAltDiag
            || { reason: 'route_unavailable', next_action: `Start a live ${peerList} conversation so ${PROVIDERS[who.kind].displayName} has a reachable peer.` };
        }
      }
    } else if (who && !byId[who.kind]?.ready && byId[who.kind]?.report?.diagnosis) {
      outboundDiagnosis = byId[who.kind].report.diagnosis;
    }
    const diagnosis = stateDiagnosis ?? callerDiagnosis ?? outboundDiagnosis;
    // Symmetric N-app readiness: each caller needs its own side plus at least one reachable peer.
    const ownReady = who ? Boolean(byId[who.kind]?.ready) : false;
    const ready = !who || registrationError || !checks.every(check => check.status !== 'fail')
      ? false
      : ownReady && anyOtherPeerReady;
    const client = who ? getProvider(who.kind).clientName(who) : 'unknown';
    const recentDiagnostics = state.status === 'pass'
      ? readRecentDoctorDiagnostics({ stateDir: config.stateDir, env: config.env })
      : [];
    return {
      application,
      ready,
      checks: checks.map(({ reason, ...check }) => check),
      issues: issuesOf(checks),
      ...(diagnosis ? { diagnosis } : {}),
      ...(context.pluginUpdate ? { client } : {}),
      ...(recentDiagnostics.length > 0 ? { recent_diagnostics: recentDiagnostics } : {}),
    };
  } catch (error) {
    doctorExitError = error;
    throw error;
  } finally {
    signal?.removeEventListener('abort', onOuterAbort);
    if (!doctorAbort.signal.aborted) {
      let abortReason;
      try { throwIfStopped(signal); } catch (err) { abortReason = err; }
      if (!abortReason && (doctorExitError?.code === 'BRIDGE_DEADLINE' || isCancelledError(doctorExitError))) {
        abortReason = doctorExitError;
      }
      doctorAbort.abort(abortReason);
    }
  }
}

/** Errors a transport adapter raised without naming a reason, classified by their typed fields. */
function transportReason(error, signal, provider) {
  if (hasReason(error.reason)) return error.reason;
  if (signal?.reason?.code === 'BRIDGE_OUTPUT_BUSY') return 'server_busy';
  if (error.code === 'BRIDGE_DEADLINE') return 'deadline';
  // An adapter's own abort error does not say whether the client cancelled or the deadline passed.
  if (isCancelledError(error)) return signal?.reason?.code === 'BRIDGE_DEADLINE' ? 'deadline' : 'cancelled';
  const classified = provider?.classifyError?.(error);
  if (classified) return classified;
  // A JSON-RPC refusal that the adapter proved happened before acceptance.
  if (typeof error.code === 'number' || error.rpcCode !== undefined) return 'request_rejected';
  return 'internal_error';
}

const explicitRouteAdvice = 'Confirm with the user whether the session is open in Desktop or CLI. Send on that explicit transport with a new message_id, without the retry flag.';

/** The answer for an exact earlier attempt with this message_id; only a submitted one is a result. */
function replay(record) {
  if (record.status === 'submitted') return { delivery: publicDelivery(record), outcome: outcome('already_submitted', { record }) };
  if (record.status === 'failed' && hasReason(record.reason) && REASONS[record.reason].delivered === false) {
    const out = outcome(record.reason, { record });
    if (REASONS[record.reason].retry === 'inspect') {
      throw failure(
        'No new send was made. Check the receiving conversation and list_deliveries before sending again, and do not reuse this message_id.',
        record.reason,
        { outcome: out },
      );
    }
    const repair = record.retry === 'new_id' ? explicitRouteAdvice : record.reason === 'queued_message_too_long' ? 'Shorten the message and use a new ID.' : 'To retry after fixing the cause, use retry_failed: true with the original ID, route and text.';
    throw failure(`No new send was made. This ID has a recorded no-write failure. ${repair}`, record.reason, { outcome: out });
  }
  const [text, reason] = record.status === 'sending'
    ? ['No new send was made: the first attempt with this message_id is still in progress. Let it finish, then check list_deliveries.', 'in_flight']
    : record.status === 'uncertain'
    ? ['No new send was made: this message_id has uncertain delivery, so the first attempt may have arrived. Check the receiving conversation and list_deliveries before sending again.', 'prior_uncertain']
    : ['No new send was made: this message_id has a failed attempt that an earlier bridge version recorded without its cause. It may have arrived even if it is not visible yet. Check the receiving conversation and list_deliveries.', 'prior_failed'];
  throw Object.assign(new Error(text), { reason, outcome: outcome(reason, { record }) });
}

async function listConversations(args, context, config) {
  const provider = getProvider(args.app);
  if (!provider) throw invalidAppError();
  annotateDiag({ app: args.app });
  if (args.limit !== undefined && (!Number.isInteger(args.limit) || args.limit < 1 || args.limit > provider.maxListLimit)) {
    throw failure(`limit must be an integer from 1 to ${provider.maxListLimit}${args.app === 'codex' ? ' for codex' : ''}.`, 'invalid_argument');
  }
  const { who } = await listingCaller('list_conversations', args, context, config, provider.listRequiresCaller);
  setCallPhase(context.signal, 'route');
  const result = await provider.list(args, who ? { ...context, who } : context, config);
  const diagCounts = result?.[Symbol.for('gotcontext-bridge.diagListCounts')];
  annotateDiag({
    app: args.app,
    counts: {
      returned: Array.isArray(result?.conversations) ? result.conversations.length : 0,
      warnings: diagCounts?.warnings ?? (Array.isArray(result?.warnings) ? result.warnings.length : 0),
      issues: diagCounts?.issues ?? (Array.isArray(result?.issues) ? result.issues.length : 0),
    },
  });
  return Array.isArray(result?.conversations) ? { ...result, conversations: openFirst(result.conversations) } : result;
}

/** Search all apps at once. One app that is closed or slow is named, and never hides the others. */
async function findAcrossApps(args, context, config) {
  if (args.app !== undefined && !getProvider(args.app)) throw invalidAppError();
  const { who, self } = await listingCaller('find_conversations', args, context, config, args.app === undefined || args.app === 'codex');
  const { uncertain, ...found } = await searchApps(args, who ? { ...context, who } : context, config, self);
  annotateDiag({ counts: { returned: found.conversations.length } });
  return found;
}

const SEARCH_LIMIT = 50; // newest per app; more only adds old saved chats and seconds of waiting
/** An app that answered with part of its list. A Codex Desktop that is not set up has nothing to add. */
const partlySearched = ({ issues = [] }) => issues.some(({ source, reason }) => source !== 'desktop' || reason !== 'route_unavailable');

async function searchApps({ app, query, limit }, context, config, self) {
  const apps = app === undefined ? PROVIDER_IDS : [app];
  setCallPhase(context.signal, 'route');
  const settled = await Promise.allSettled(apps.map(id => getProvider(id).list({ app: id, limit: Math.min(SEARCH_LIMIT, getProvider(id).maxListLimit) }, context, config)));
  throwIfStopped(context.signal);
  const lists = settled.filter(entry => entry.status === 'fulfilled').map(({ value }) => (
    { ...value, conversations: value.conversations.filter(entry => entry.app !== self?.kind || entry.id !== self.id) }));
  const unavailable = apps.filter((_, index) => settled[index].status === 'rejected' || partlySearched(settled[index].value));
  // An app that is not installed or not running has no conversation to confuse with this one, unless its
  // hooks reported a match. One that failed to answer, or answered in part, may be hiding a better match.
  const absent = ({ status, reason, value }) => (status === 'rejected' ? [!reason?.liveServiceError && reason?.reason] : value.issues.map(issue => issue.reason))
    .every(code => code === 'route_unavailable' || code === 'setup_incomplete');
  const onBoard = (id, listed) => query !== undefined && boardMatches(config.stateDir, id, query, new Set([...listed.map(entry => entry.id), ...(self?.kind === id ? [self.id] : [])]));
  const uncertain = apps.filter((id, index) => {
    const listed = settled[index].value?.conversations ?? [];
    if (unavailable.includes(id)) return !absent(settled[index]) || activityOff(config.env) || onBoard(id, listed);
    return listed.length >= SEARCH_LIMIT && onBoard(id, listed); // a long list was cut: an older chat may still be open
  });
  return { ...findConversations(lists, config.stateDir, { query, limit }), unavailable, uncertain };
}

/**
 * Turn a description into an exact address. Some hosts expose only `send` to a conversation, so it must
 * work without a separate search. Anything but one open, complete match is refused with the candidates.
 */
async function resolveRecipient(args, context, config, who) {
  if (args.target_hint === undefined) throw failure('Nothing was sent. Give target_id, or target_hint with the folder, title or task of the conversation you mean.', 'invalid_argument');
  if (args.retry_failed === true) throw failure('Nothing was sent. A retry needs the exact app and target_id of the first attempt.', 'invalid_argument');
  if (args.message_id !== undefined) {
    // The same message_id means the same recipient, even if the description now fits another conversation.
    const [prior] = await ledgerReader(config, context.signal)(getProvider(who.kind).senderEndpoint(who), { limit: 1, messageId: args.message_id });
    if (prior && (args.app === undefined || args.app === prior.route.to.kind)) return { ...args, app: prior.route.to.kind, target_id: prior.route.to.id };
  }
  const { match, conversations, uncertain } = await searchApps({ app: args.app, query: args.target_hint, limit: 5 }, { ...context, who }, config, getProvider(who.kind).senderEndpoint(who));
  const [best] = conversations;
  // An app that could not be searched may hold a better match, so its absence is never read as certainty.
  if (match === 'one' && best.open && !uncertain.length) return { ...args, app: best.app, target_id: best.id, confirmed: best };
  const closed = uncertain.length ? ` Could not fully search: ${uncertain.map(id => PROVIDERS[id].displayName).join(', ')}.` : '';
  throw failure(best
    ? `Nothing was sent. target_hint ${quoted(args.target_hint)} does not settle on one open conversation${match === 'one' && best.open ? ' with certainty' : ''}. Closest: ${conversations.map(entry => `${entry.app} ${quoted(entry.id)}, ${describe(entry)}${entry.open ? '' : entry.open === false ? ' (not open to the bridge)' : ' (may be closed)'}`).join('; ')}.${closed} Send again with the app and target_id of the one you mean, or ask the user.`
    : `Nothing was sent. No conversation matches target_hint ${quoted(args.target_hint)}.${closed} Try its folder name, or ask the user.`, 'recipient_unconfirmed');
}

/** The caller facts a listing needs. Identity is optional except for a Codex listing from Codex. */
async function listingCaller(toolName, args, context, config, listRequiresCaller) {
  const { meta, notClaude, allowCodexMeta, isAgCaller, isOcCaller } = callerRouting(context, config);
  setCallPhase(context.signal, 'caller');
  // Best-effort consume a matching Antigravity PreToolUse entry so it doesn't linger,
  // without failing read-only listings of another app when caller identity isn't needed.
  let self;
  if (isAgCaller) {
    try {
      self = await resolveAntigravityCaller({
        metadata: meta,
        env: config.env,
        platform: config.platform,
        stateDir: config.stateDir,
        toolName,
        args,
        receivedAt: context.receivedAt,
        signal: context.signal,
        antigravity: config.antigravity,
        antigravityClient: Boolean(context.antigravityClient),
        verify: false,
        allowSessionFallback: false,
      });
    } catch (error) {
      throwIfStopped(context.signal);
      if (!error?.unidentified) throw error;
    }
  }
  if (isOcCaller) {
    self = await resolveOpenCodeCaller({
      metadata: meta,
      env: config.env,
      platform: config.platform,
      signal: context.signal,
      opencode: config.opencode,
      opencodeClient: Boolean(context.opencodeClient),
      verify: false,
      fallbackToOsHome: config.env === process.env,
    });
  }
  const needsCodexCaller = listRequiresCaller && notClaude && !isAgCaller && !isOcCaller && (allowCodexMeta || codexHint(config.env, config.platform));
  const who = needsCodexCaller
    ? await caller(context, config, { publish: false, toolCallInfo: { name: toolName, args, verify: false } })
    : undefined;
  // A search leaves the caller out of its own results. Claude is identified only for that, so a failure is harmless.
  if (toolName === 'find_conversations' && !self && !who && !notClaude) {
    try { self = await caller(context, config, { publish: false, toolCallInfo: { name: toolName, args, verify: false } }); }
    catch (error) { throwIfStopped(context.signal); if (error?.reason === 'access_denied') throw error; }
  }
  const known = self ?? who;
  return { who, self: known && getProvider(known.kind)?.senderEndpoint(known) };
}

/** Outgoing rows of any local conversation; one that never sent has no ledger. */
const ledgerReader = (config, signal) => async ({ kind, id }, selection) => {
  try { return (await listMessages(ledgerAt({ stateDir: config.stateDir, threadId: ledgerIdOf({ kind, id }) }), selection, { kind, id }, signal)).rows; }
  catch (error) { if (error.code === 'ENOENT') return []; throw error; }
};

async function sendMessage(args, context, config, who) {
  const signal = context.signal;
  const provider = getProvider(args.app);
  if (!provider) throw invalidAppError();
  if (args.transport !== undefined && args.app !== 'codex') {
    throw failure('transport is only supported when app is "codex".', 'invalid_argument');
  }
  // Refuse malformed UTF-16 before a preflight, shadow or child CLI could reinterpret it as U+FFFD.
  if (typeof args.message !== 'string' || !args.message.isWellFormed()) throw failure('Message text must be valid Unicode. Correct it before sending.', 'invalid_argument');
  const target = provider.validateSend(args, context, config);
  const senderProvider = getProvider(who.kind);
  const route = { from: senderProvider.senderEndpoint(who), to: target.to };
  if (route.from.kind === route.to.kind && route.from.id === route.to.id) throw failure('Cannot send to this same conversation; choose another one.', 'wrong_tool');
  const draft = { direction: provider.direction, message: args.message, route, manual: context.manual === true, ...target.draftExtra };
  const targetRef = hashRef('target', target.to.id);
  const initialMsgRef = typeof args.message_id === 'string' ? hashRef('msg', args.message_id) : undefined;
  annotateDiag({
    app: args.app,
    from: who.kind,
    ...(args.transport ? { transport: args.transport } : {}),
    ...(targetRef ? { target_ref: targetRef } : {}),
    ...(initialMsgRef ? { msg_ref: initialMsgRef } : {}),
  });
  // One read answers an exact earlier attempt before any recipient check: its result does not depend on
  // whether the recipient is still open (C01, A06), reading it writes nothing (D04), and the same read
  // finds the sender's ledger for the reservation below (O04).
  setCallPhase(signal, 'lookup');
  const lookupState = await diagSpan({ comp: 'service', phase: 'lookup' }, async span => {
    const lookup = await lookupMessage({ stateDir: config.stateDir, threadId: senderLedgerId(who) }, { id: args.message_id, ...draft }, { signal });
    const prior = await repairSettlement(lookup.session, lookup.prior, signal);
    const retryFailed = args.retry_failed === true && typeof args.message_id === 'string';
    if (args.retry_failed === true && !prior) throw failure('Retry requires an existing explicit message_id with a recorded no-write failure on this route. No new send was made.', 'invalid_argument');
    const priorRetryable = Boolean(prior?.retryable && isRetryableFailedOutcome(prior.reason, prior.retry));
    if (prior && retryFailed && priorRetryable && prior.requestedTransport !== draft.requestedTransport) {
      if (prior.requestedTransport === undefined) {
        throw failure(
          'No new send was made. This message_id was recorded without a bound transport. Retrying requires a fresh message_id without retry_failed.',
          'invalid_argument',
          { record: prior, outcome: outcome('invalid_argument', { record: prior, retry: 'new_id' }) },
        );
      }
      throw failure(
        `No new send was made. This message_id is bound to transport "${prior.requestedTransport}". Switching transport requires a fresh message_id without retry_failed.`,
        'invalid_argument',
        { record: prior },
      );
    }
    if (prior && !(retryFailed && priorRetryable && prior.requestedTransport === draft.requestedTransport)) {
      span.annotate({ detail: 'replay' });
      if (prior.interrupted) {
        let current;
        try { current = await recordMessage(lookup.session, { id: args.message_id, ...draft, expectedAttempt: prior.attemptId, reconcileOnly: true }, { signal }); } catch { /* remain inspect-only */ }
        if (current) return { replayed: true, result: replay(current.message) };
      }
      return { replayed: true, result: replay(prior) };
    }
    return { replayed: false, lookup, prior, retryFailed };
  });
  if (lookupState.replayed) return lookupState.result;
  const { lookup, prior, retryFailed } = lookupState;
  const read = ledgerReader(config, signal);
  // A retry is the same message, so it keeps the links of the first attempt that it does not repeat.
  const kept = args.in_reply_to === undefined || args.in_reply_to === prior?.task?.inReplyTo ? prior?.task : undefined;
  const { inReplyTo: in_reply_to, state: task_state, contextId: context_id, artifacts } = kept ?? {};
  const task = await resolveTask({ in_reply_to, task_state, context_id, artifacts, ...args }, route, read);
  if (task) draft.task = task;
  // A copied ID can name the wrong conversation. Check the description that came with it, and ask for one
  // before the first message; an answer or an ongoing exchange already has a proven recipient.
  // A person chose the recipient of a panel send from the list.
  const firstContact = context.confirmRecipient === true && context.manual !== true && !args.in_reply_to && !prior && args.target_hint === undefined && !await hadContact(route, read);
  let recipient = args.confirmed;
  if (!recipient && (args.target_hint !== undefined || firstContact)) {
    setCallPhase(signal, 'route');
    let known;
    try {
      const listed = await provider.listOpen?.(target.to.id, { ...context, who }, config) ?? await provider.list({ app: args.app, limit: provider.maxListLimit }, { ...context, who }, config);
      known = listed.conversations;
      if (!known.some(entry => entry.id === target.to.id)) {
        // Lists are cut and can be partial. Ask for this one conversation before calling it unknown.
        // A route that failed to list explains a missing conversation better than one that is not running.
        const issue = listed.issues?.find(({ reason }) => reason !== 'route_unavailable') ?? listed.issues?.[0];
        const unlisted = () => failure(listed.warnings?.join(' ') || 'its app could not verify all of its conversations.', issue.reason);
        let found;
        try { found = await provider.find?.(target.to.id, { ...context, who }, config); }
        catch (error) {
          throwIfStopped(signal);
          throw issue && issue.reason !== 'route_unavailable' && error.reason !== 'target_unavailable' ? unlisted() : error;
        }
        if (found) known = [...known, found];
        else if (issue) throw unlisted();
      }
    } catch (error) {
      throwIfStopped(signal);
      // Only the bridge's own failures carry a reason; a raw one may name local paths.
      const classified = error.code === 'ATTEMPT_TIMEOUT' ? 'route_unverified' : transportReason(error, signal, provider), reason = classified === 'internal_error' ? 'state_unavailable' : classified;
      throw failure(`Nothing was sent. The recipient could not be checked: ${error.reason ? error.message
        : ['route_unverified', 'cancelled', 'deadline'].includes(reason) ? 'its app did not answer in time.' : 'the list of conversations could not be read. Run bridge_doctor.'}`, reason);
    }
    recipient = checkRecipient(known, config.stateDir, { id: target.to.id, hint: args.target_hint });
  }
  const self = listActivity(config.stateDir, { app: who.kind, limit: Infinity }).conversations.find(entry => entry.id === route.from.id);
  if (who.kind === 'codex' && who.transport === 'desktop') {
    setCallPhase(signal, 'precheck');
    await publishCodexHost({ signal: context.signal, stateDir: config.stateDir, pipePath: who.pipePath, threadId: who.threadId, skipIfFreshMs: 60_000 });
  }
  const messageId = args.message_id ?? crypto.randomUUID();
  const msgRef = hashRef('msg', messageId);
  if (msgRef) annotateDiag({ msg_ref: msgRef });
  setCallPhase(signal, 'route');
  return provider.deliver({
    target,
    route,
    messageId,
    message: args.message,
    note: [partiesLine(route.to.host_id ? undefined : self, args.target_hint), taskLine(task)].filter(Boolean).join(' '),
    who,
    context,
    config,
    signal,
    senderLabel: senderProvider.senderLabel(who),
    senderProvider,
    async commit(dispatch) {
      setCallPhase(signal, 'reserve');
      const reserveResult = await diagSpan({
        comp: 'service',
        phase: 'reserve',
        ...(msgRef ? { msg_ref: msgRef } : {}),
        ...(targetRef ? { target_ref: targetRef } : {}),
      }, async span => {
        throwIfStopped(signal);
        checkSettlementCapacity();
        const session = lookup.session ?? await senderLedger(who, config, signal);
        throwIfStopped(signal);
        // The lookup above has just read this ledger, so the reservation goes straight to its lock.
        const reserved = await recordMessage(session, { id: messageId, ...draft, retryFailed, limited: context.manual !== true, expectedAttempt: prior?.attemptId }, { signal });
        if (!reserved.created) {
          span.annotate({ detail: 'replay' });
          return { replayed: true, result: replay(reserved.message) };
        }
        return { replayed: false, session, reserved };
      });
      if (reserveResult.replayed) return reserveResult.result;
      const { session, reserved } = reserveResult;
      const record = status => ({ id: messageId, status });
      let receipt;
      try {
        setCallPhase(signal, 'dispatch');
        receipt = await diagSpan({ comp: 'service', phase: 'dispatch' }, async () => {
          throwIfStopped(signal);
          return dispatch();
        });
      } catch (error) {
        // Only a proven non-delivery is failed; anything that may have written stays uncertain.
        const reason = error.deliveryUnknown === true ? 'delivery_unconfirmed' : transportReason(error, signal, provider);
        const status = hasReason(reason) && REASONS[reason].delivered === false ? 'failed' : 'uncertain';
        let saved = true;
        const terminal = { status, route, attemptId: reserved.message.attemptId, error: error.message, ...(status === 'failed' ? { reason, ...(error.retry === 'new_id' ? { retry: 'new_id' } : {}) } : {}) };
        setCallPhase(signal, 'settle');
        await diagSpan({ comp: 'service', phase: 'settle' }, async span => {
          try { await waitForSettlement(finishMessage(session, messageId, terminal), signal); }
          catch {
            saved = false;
            span.annotate({ ok: false, lvl: 'warn', detail: 'settlement_deferred' });
            retainSettlement(session, reserved.message, terminal);
          }
        });
        // The record is still reserved until a disk-only repair. Do not suggest bypassing that repair.
        error.outcome = outcome(reason, { record: record(saved ? status : 'sending'), retry: !saved && status === 'failed' ? 'inspect' : terminal.retry });
        if (reason === 'queued_message_too_long' && saved) error.message += ' This ID is already reserved for the original text; use a new ID for the shorter message.';
        if (!saved) error.message = (terminal.retry === 'new_id' ? 'No message was sent. Inspect the original ID with list_deliveries before considering a route change.' : error.message) + ' The outcome could not be saved in the delivery record.';
        throw error;
      }
      setCallPhase(signal, 'settle');
      return diagSpan({ comp: 'service', phase: 'settle' }, async span => {
        try {
          const settled = await waitForSettlement(finishMessage(session, messageId, { status: 'submitted', route, attemptId: reserved.message.attemptId, ...(receipt ? { receipt } : {}) }), signal);
          return { delivery: publicDelivery(settled), outcome: outcome('submitted', { record: settled }), ...(recipient ? { recipient: { title: recipient.title, cwd: recipient.cwd } } : {}) };
        } catch {
          // A rename can have committed before lock or temp cleanup failed. Return the authoritative
          // submission if it is readable; otherwise never claim a stale record state we have not seen.
          let saved;
          try { saved = (await waitForSettlement(lookupMessage({ stateDir: config.stateDir, threadId: senderLedgerId(who) }, { id: messageId, ...draft }, { signal }), signal)).prior; } catch {}
          if (saved?.status === 'submitted') return { delivery: publicDelivery(saved), outcome: outcome('submitted', { record: saved }) };
          retainSettlement(session, reserved.message, { status: 'submitted', route, ...(receipt ? { receipt } : {}) });
          span.annotate({ detail: 'settlement_failed' });
          // The transport took the message; only its record is missing or stale (R01).
          throw Object.assign(new Error('The message was submitted, but its delivery record could not be saved. Do not send it again; list_deliveries may show it as sending or uncertain.'),
            { reason: 'settlement_failed', outcome: outcome('settlement_failed', { record: saved }) });
        }
      });
    },
  });
}

const SEND_TOOLS = new Set(['send', 'panel_send']);
function safeDiagStateDir(context) {
  try {
    const platform = context.platform ?? process.platform;
    return context.stateDir || defaultStateDir({ env: context.env || process.env, platform });
  } catch {
    return undefined;
  }
}

export async function executeBridgeTool(name, args = {}, context = {}) {
  const env = context.env || process.env;
  const resolvedStateDir = safeDiagStateDir(context);
  const execute = async () => {
    if (resolvedStateDir) annotateDiag({ stateDir: resolvedStateDir });
    // Library callers and tests may bring no deadline; every call gets one (D02).
    const call = ensureCall(context.signal);
    try {
      const result = await runBridgeTool(name, args, { ...context, signal: call.signal });
      const out = name === 'panel_retry_notice' ? (result?.notice_outcome ?? result?.outcome) : result?.outcome;
      const settlementDegraded = out?.reason === 'settlement_failed' ||
        result?.outcome?.reason === 'settlement_failed' ||
        result?.notice_outcome?.reason === 'settlement_failed';
      const noticeDegraded = (name === 'panel_send' && result?.notice_outcome && result.notice_outcome.delivered !== true) || settlementDegraded;
      const ok = out ? out.delivered === true : true;
      annotateDiag({
        ok,
        ...(!ok ? { lvl: 'error' } : noticeDegraded ? { lvl: 'warn' } : {}),
        ...(out?.reason ? { reason: out.reason } : {}),
        ...(out?.delivered !== undefined ? { delivered: out.delivered } : {}),
        ...(out?.retry ? { retry: out.retry } : {}),
      });
      return result;
    } catch (error) {
      if (!error.outcome && !error.reason && (['EROFS', 'ENOSPC', 'EDQUOT'].includes(error.code) ||
          ['open', 'read', 'write', 'stat', 'lstat', 'unlink', 'mkdir', 'link', 'rename', 'scandir', 'realpath'].includes(error.syscall))) {
        error = failure('The bridge could not read or save its records. Check free space and write access, then run bridge_doctor.', 'state_unavailable');
      }
      // Every send error says whether the message went out, in its outcome and in its text.
      if (SEND_TOOLS.has(name) && error instanceof Error) {
        error.outcome = errorOutcome(error);
        error.message = sendErrorText(error.message, error.outcome);
      }
      const out = errorOutcome(error);
      annotateDiag({
        ok: false,
        reason: out.reason,
        delivered: out.delivered,
        retry: out.retry,
        ...(typeof error?.code === 'string' ? { err_code: error.code } : {}),
      });
      throw error;
    } finally {
      call.dispose();
    }
  };
  if (currentTraceId()) return execute();
  return runWithDiagContext({
    stateDir: resolvedStateDir,
    env,
    comp: 'service',
    op: name,
    quietSuccess: ['bridge_doctor', 'list_deliveries', 'list_tasks', 'list_activity', 'list_resources'].includes(name),
    ...(name === 'bridge_doctor' ? { slowCallMs: 15_000, slowPhaseMs: 10_000 } : {}),
  }, execute);
}

const localTime = at => new Date(at).toLocaleString('sv-SE').slice(0, 16);
const watching = new Set();
/** Messages a waiting chat when its slot starts. Its own bridge process does this, so it works however the previous one ended. */
async function announceSlot({ booking_id: id, resource, start }, who, context, config, { everyMs = 2000, retryMs = 30_000 } = {}) {
  if (watching.has(id)) return;
  watching.add(id);
  const provider = getProvider(who.kind), self = provider.senderEndpoint(who);
  const tell = async text => {
    const call = startCall();
    try {
      await provider.deliver({
        target: provider.validateSend({ app: who.kind, target_id: self.id, ...(who.kind === 'codex' ? { transport: who.transport } : {}) }, context, config),
        route: { from: self, to: self }, messageId: crypto.randomUUID(), who, context: { ...context, signal: call.signal }, config, signal: call.signal,
        senderLabel: 'GotContext Bridge calendar', senderProvider: provider, message: text });
      return true;
    } catch (error) { return errorOutcome(error).delivered !== false; } finally { call.dispose(); }
  };
  let untold = false;
  try {
    while (watching.has(id)) {
      let wait = everyMs;
      try {
        const slot = untold ? undefined : claimSlot(config.stateDir, id);
        if (untold) {
          unclaimSlot(config.stateDir, id);
          untold = false;
          wait = retryMs;
        } else if (slot) {
          start = slot.start;
          if (await tell(`Booking notice that you asked for with book_resource: ${slot.resource} is now yours until ${localTime(slot.end)}${slot.purpose ? `, for: ${slot.purpose}` : ''}. ` +
            `When you are done, call book_resource({resource: "${slot.resource}", action: "release"}) so the next agent is told.`)) return;
          untold = true;
          wait = 0;
        } else {
          const found = listBookings(config.stateDir).find(b => b.booking_id === id);
          if (found?.state === 'active') return; // The chat or another process of it took the slot up.
          if (found) start = found.start;
          else {
            // Gone before its time, so this chat released it, perhaps through another bridge process.
            if (watching.has(id) && Date.now() >= start) await tell(`Booking notice: your booking of ${resource} is no longer on the calendar, because its time passed. Call book_resource again if you still need it.`);
            return;
          }
        }
      } catch { /* The calendar was busy; look again. */ }
      await sleep(wait, undefined, { ref: false });
    }
  } finally { watching.delete(id); }
}

/** Whether a message from the bridge can reach this chat at all. */
async function canTell(who, context, config) {
  if (who.replyHint) return false;
  if (who.kind === 'codex') return canReceive(who, config);
  if (who.kind === 'claude' && who.endpoint.entrypoint === 'sdk-cli') return false; // Claude holds messages to `claude -p`, and nobody is there to release them.
  if (who.kind !== 'antigravity') return true;
  try { await getProvider(who.kind).find(sender(who).id, context, config); return true; } catch { throwIfStopped(context.signal); return false; }
}

async function useResource(args, context, config, who) {
  const { kind: app, id } = sender(who), holder = { app, id }, { resource, action = 'book' } = args;
  const known = listBookings(config.stateDir).find(b => b.holder.app === app && b.holder.id === id && b.resource === resource.toLowerCase());
  if (action === 'release') {
    watching.delete(known?.booking_id);
    const released = releaseResource(config.stateDir, holder, resource) > 0;
    return { released, summary: released ? 'Released. If someone is waiting, they get a message.' : `You had no booking for ${resource}.` };
  }
  const reachable = await canTell(who, context, config);
  const booking = (action === 'extend' ? extendBooking : bookResource)(config.stateDir, holder, { ...args, fixed: !reachable });
  const waiting = booking.state === 'waiting', told = waiting && reachable;
  if (told) void announceSlot(booking, who, context, config, context.slotTimes);
  const kept = known && action === 'book' ? 'You already had this booking; release it first to book differently. ' : '';
  return { booking, cpu_busy_percent: await cpuBusyPercent(), summary: kept + (!waiting
    ? `Yours until ${localTime(booking.end)}. Call action "release" as soon as you are done.`
    : told ? `Booked from ${localTime(booking.start)} at the latest. You get a message when it is yours. Do not poll; do other work or end your turn. If this chat is reloaded or reopened before then, call book_resource again to keep getting that message.`
      : `Booked from ${localTime(booking.start)}. The bridge cannot message this chat, so call book_resource again at that time to take it up; it is kept for 5 minutes if others wait.`) };
}

async function runBridgeTool(name, args, context) {
  throwIfStopped(context.signal);
  let config;
  try { config = settings(context); } catch (error) {
    // A split or inaccessible root must not be passed to a registry check or host publication.
    if (name !== 'bridge_doctor' || error.reason !== 'state_unavailable') throw error;
    const checks = [{ name: 'state_directory', status: 'fail', detail: error.message }];
    return { application: 'unknown', ready: false, checks, issues: issuesOf([{ ...checks[0], reason: error.reason }]),
      diagnosis: { reason: error.reason, next_action: 'Check that all apps select the same usable shared state directory.' } };
  }
  if (name === 'bridge_doctor') return bridgeDoctor(context, config);
  if (name === 'list_conversations') return listConversations(args, context, config);
  if (name === 'find_conversations') return findAcrossApps(args, context, config);
  if (name === 'send') {
    if (args.app === undefined ? args.target_id !== undefined : !getProvider(args.app)) throw invalidAppError();
    if (args.transport !== undefined && args.app !== 'codex') {
      throw failure('transport is only supported when app is "codex".', 'invalid_argument');
    }
  }
  const { expected_owner_thread_id: expectedOwnerThreadId, ...panelArgs } = name.startsWith('panel_') ? args : {};
  const who = await caller(context, config, { publish: name === 'panel_retry_notice', expectedOwnerThreadId,
    toolCallInfo: { name, args, verify: SEND_TOOLS.has(name) || name === 'book_resource' } });
  if (PANEL_TOOLS.has(name)) return runPanelTool(name, { args, panelArgs, who, context, config });
  if (name === 'list_deliveries') {
    setCallPhase(context.signal, 'lookup');
    let deliveries = [], issues = [];
    try {
      ({ rows: deliveries, issues } = await listMessages(ledgerAt({ stateDir: config.stateDir, threadId: senderLedgerId(who) }),
        { limit: args.limit ?? 20, messageId: args.message_id }, sender(who), context.signal));
    } catch (error) { if (error.code !== 'ENOENT') throw error; }
    annotateDiag({ counts: { returned: deliveries.length, ...(issues.length ? { issues: issues.length } : {}) } });
    return { application: who.kind, sender_id: sender(who).id, deliveries: deliveries.map(publicDelivery), ...(issues.length ? { issues } : {}) };
  }
  if (name === 'list_tasks') {
    setCallPhase(context.signal, 'lookup');
    const found = await listTasks({ self: sender(who), taskId: args.task_id, contextId: args.context_id, limit: args.limit }, ledgerReader(config, context.signal));
    annotateDiag({ counts: { returned: found.tasks.length } });
    return found;
  }
  if (name === 'book_resource') return useResource(args, context, config, who);
  if (name === 'list_resources') return { bookings: listBookings(config.stateDir), cpu_busy_percent: await cpuBusyPercent() };
  if (name === 'list_activity') {
    const board = listActivity(config.stateDir, args);
    annotateDiag({ counts: { returned: board.conversations.length } });
    return board;
  }
  if (name !== 'send') throw failure('Unknown bridge tool', 'invalid_argument');
  const sent = await sendMessage(args.target_id === undefined ? await resolveRecipient(args, context, config, who) : args, context, config, who);
  if (context.manual) return sent;
  // The public projection is fresh: change no reserved row, transport body, or panel receipt.
  if (args.include_message !== true) delete sent.delivery.message;
  return { ...sent, summary: sent.delivery.accepted_into_queue
    ? sent.delivery.to.app === 'claude'
      ? 'Held in memory until the recipient reads it; lost if that chat is closed or cleared first. Do not resend unless that happened.'
      : 'Accepted into the recipient’s queue. No resend needed.'
    : 'Handed off; recipient outcome unknown.' };
}
