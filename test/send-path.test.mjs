import { spawn } from 'node:child_process';
// Send-path contract (stage C1): time, replay, outcome truth. Identity is answered by a fixture-owned
// process probe, so these cases never depend on how fast the OS answers a real one.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import { syncBuiltinESMExports } from 'node:module';
import { performance } from 'node:perf_hooks';
import { executeBridgeTool } from '../lib/bridge-service.mjs';
import { manualSend } from '../lib/manual-service.mjs';
import { createClaudeModInbox } from '../lib/providers/claude/mod-inbox.mjs';
import { claudeModReceiver } from '../lib/providers/claude/mod-receiver.mjs';
import { withStateLockAsync } from '../lib/state-lock.mjs';
import { canonicalClaudeSocket } from '../lib/providers/claude/sessions.mjs';
import { deadlineOf, startCall } from '../lib/call-time.mjs';
import { readHook, recordActivity } from '../lib/activity.mjs';
import { CHECK_IN_MS, listBookings, releaseResource } from '../lib/resources.mjs';
import { createSession, finishMessage, getMessages, getSession, ledgerAt, recordMessage } from '../lib/store.mjs';
import { ledgerIdOf, listTasks, SEND_LIMITS } from '../lib/tasks.mjs';
import { nativeFixture, mockPipe, encodeFrame, messageTool } from './native-helpers.mjs';

const nativeOnly = { skip: !['win32', 'darwin'].includes(process.platform) && 'Verified Claude processes require Windows or macOS.' };
const windowsOnly = { skip: process.platform !== 'win32' && 'Only Windows refuses to replace a read-only ledger file.' };
const START = process.platform === 'win32' ? '133700000000000000' : 'Thu Oct  8 02:03:04 2026';
const DOMAIN = process.platform === 'win32' ? `win32:${os.hostname().toLowerCase()}` : 'darwin';
const START_FIELD = process.platform === 'win32' ? 'procStartFt' : 'procStart';
const hash = value => createHash('sha256').update(value).digest('hex');
const missingSocket = () => process.platform === 'win32'
  ? `\\\\.\\pipe\\gotcontext-bridge-test-${randomUUID()}` : `/tmp/codex-claude-test-${randomUUID()}.sock`;

async function rejection(promise) {
  try { await promise; } catch (error) { return error; }
  assert.fail('Expected the call to fail');
}

function writeClaudeRecord(registryDir, record) {
  fs.writeFileSync(path.join(registryDir, `${record.pid}.json`), JSON.stringify(record));
  fs.writeFileSync(path.join(registryDir, `${record.pid}.${hash(canonicalClaudeSocket(record.messagingSocketPath))}.key`),
    JSON.stringify({ peerToken: 'a'.repeat(32), [START_FIELD]: START, pidDomain: DOMAIN }));
}

/** A Codex Desktop task that sends to one Claude Code session; `probe.answer` scripts the process check. */
async function codexToClaude(t, { inbox: inboxOptions, listsThreads = false } = {}) {
  const fixture = await nativeFixture(t);
  const inbox = await mockPipe(t, inboxOptions);
  const notices = [], link = { down: false, refused: 0 };
  const codex = await mockPipe(t, { framed: true, onMessage(message, socket) {
    if (link.down) { link.refused++; socket.destroy(); return; }
    if (message.method === 'tools/list') socket.write(encodeFrame({ jsonrpc: '2.0', id: message.id, result: { tools: listsThreads ? [messageTool, { name: 'list_threads', namespace: 'codex_app' }] : [messageTool] } }));
    else if (message.params?.tool === 'list_threads') {
      socket.write(encodeFrame({ jsonrpc: '2.0', id: message.id, result: { success: true, contentItems: [{ type: 'inputText', text: JSON.stringify({ threads: [] }) }] } }));
    } else {
      notices.push(message.params);
      socket.write(encodeFrame({ jsonrpc: '2.0', id: message.id, result: { success: true, contentItems: [] } }));
    }
  } });
  const registryDir = path.join(fixture.root, 'registry');
  fs.mkdirSync(registryDir);
  const record = { pid: process.pid, sessionId: randomUUID(), name: 'Send-path fixture', cwd: fixture.cwd,
    entrypoint: 'claude-desktop', procStart: START, pidDomain: DOMAIN, messagingSocketPath: inbox.pipePath };
  const writeRecord = (values = {}) => writeClaudeRecord(registryDir, Object.assign(record, values));
  writeRecord();
  const probe = async (pid, { signal }) => {
    probe.calls++;
    return probe.answer ? probe.answer(signal) : { start: START };
  };
  probe.calls = 0;
  const owner = `send-path-owner-${randomUUID()}`;
  const context = { platform: 'win32', env: { CODEX_APP_TOOLS_PIPE_PATH: codex.pipePath, GOTCONTEXT_BRIDGE_DAEMON: 'off' },
    metadata: { 'openai/threadId': owner }, stateDir: fixture.stateDir, registryDir, processProbe: probe };
  const send = (args, extra = {}) => executeBridgeTool('send',
    { app: 'claude', target_id: record.sessionId, message: 'Send-path fixture text', ...args }, { ...context, ...extra });
  const userFrames = () => inbox.messages.filter(entry => entry.message.type === 'user');
  const ledgerFile = () => path.join(getSession({ stateDir: fixture.stateDir, threadId: owner }).dir, 'state.json');
  return { ...fixture, inbox, notices, link, registryDir, record, writeRecord, probe, owner, context, send, userFrames, ledgerFile };
}

test('a send that wrote nothing can be repeated with the same message_id once its cause is fixed (FB03)', nativeOnly, async t => {
  const setup = await codexToClaude(t);
  const live = setup.record.messagingSocketPath;
  setup.writeRecord({ messagingSocketPath: missingSocket() });
  const failed = await rejection(setup.send({ message_id: 'fb03' }));
  assert.match(failed.message, /^Message not sent\. Cannot connect to the selected Claude Code session/);
  assert.deepEqual(failed.outcome, { delivered: false, retry: 'after_fix', reason: 'target_unavailable',
    record: { message_id: 'fb03', status: 'failed' } });
  setup.writeRecord({ messagingSocketPath: live });
  const inspected = await rejection(setup.send({ message_id: 'fb03' }));
  assert.equal(inspected.outcome.reason, 'target_unavailable'); assert.equal(setup.userFrames().length, 0);
  const sent = await setup.send({ message_id: 'fb03', retry_failed: true });
  assert.equal(sent.delivery.status, 'submitted');
  assert.deepEqual(sent.outcome, { delivered: true, retry: 'no', reason: 'submitted', record: { message_id: 'fb03', status: 'submitted' } });
  assert.equal(setup.userFrames().length, 1);
});

test('a failed record from an earlier version is answered, never sent again, and asks for inspection (AX01)', nativeOnly, async t => {
  const setup = await codexToClaude(t);
  const live = setup.record.messagingSocketPath;
  setup.writeRecord({ messagingSocketPath: missingSocket() });
  await rejection(setup.send({ message_id: 'legacy' }));
  // Earlier versions saved a failure without its cause; it proves nothing about the write.
  const ledger = JSON.parse(fs.readFileSync(setup.ledgerFile(), 'utf8'));
  for (const message of Object.values(ledger.messages)) delete message.reason;
  fs.writeFileSync(setup.ledgerFile(), JSON.stringify(ledger));
  setup.writeRecord({ messagingSocketPath: live });
  const replayed = await rejection(setup.send({ message_id: 'legacy' }));
  assert.match(replayed.message, /^No new send was made: .*may have arrived.*list_deliveries/i);
  assert.doesNotMatch(replayed.message, /send it again|new message_id/i);
  assert.deepEqual(replayed.outcome, { delivered: 'unknown', retry: 'inspect', reason: 'prior_failed',
    record: { message_id: 'legacy', status: 'failed' } });
  assert.equal(setup.userFrames().length, 0);
});

test('a message_id reused for different text is refused and steers to inspection, not a new send (AX01)', nativeOnly, async t => {
  const setup = await codexToClaude(t);
  await setup.send({ message_id: 'ax01' });
  const conflict = await rejection(setup.send({ message_id: 'ax01', message: 'A changed body under the same key' }));
  assert.match(conflict.message, /^Message not sent\. Message ID already belongs to different content.*list_deliveries/);
  assert.deepEqual(conflict.outcome, { delivered: false, retry: 'inspect', reason: 'id_conflict',
    record: { message_id: 'ax01', status: 'submitted' } });
  assert.equal(setup.userFrames().length, 1);
});

test('an earlier submission is answered from its record even after the recipient closed (C01, A06)', nativeOnly, async t => {
  const setup = await codexToClaude(t);
  const first = await setup.send({ message_id: 'c01' });
  const probes = setup.probe.calls;
  fs.rmSync(setup.registryDir, { recursive: true, force: true });
  fs.writeFileSync(path.join(setup.stateDir, 'codex-host.json'), '{'); // Replaying does not publish a host either.
  const again = await setup.send({ message_id: 'c01' });
  assert.deepEqual(again.delivery, first.delivery);
  assert.deepEqual(again.outcome, { delivered: true, retry: 'no', reason: 'already_submitted',
    record: { message_id: 'c01', status: 'submitted' } });
  assert.equal(setup.probe.calls, probes, 'a replay runs no recipient check');
  assert.equal(setup.userFrames().length, 1);
});

test('replaying a settled delivery writes nothing, so a read-only ledger still answers it (D04)', windowsOnly, async t => {
  const setup = await codexToClaude(t);
  await setup.send({ message_id: 'd04' });
  const file = setup.ledgerFile();
  const before = fs.readFileSync(file);
  fs.chmodSync(file, 0o444);
  try {
    const again = await setup.send({ message_id: 'd04' });
    assert.equal(again.outcome.reason, 'already_submitted');
  } finally { fs.chmodSync(file, 0o644); }
  assert.deepEqual(fs.readFileSync(file), before);
});

test('a submitted message whose record cannot be saved is reported delivered, never failed (R01)', windowsOnly, async t => {
  let file;
  const setup = await codexToClaude(t, { inbox: { onMessage(message) {
    if (message.type === 'user' && file) fs.chmodSync(file, 0o444);
  } } });
  await setup.send({ message_id: 'warm-up' });
  file = setup.ledgerFile();
  let error;
  try { error = await rejection(setup.send({ message_id: 'r01' })); } finally { fs.chmodSync(file, 0o644); }
  assert.match(error.message, /^The message was submitted, but its delivery record could not be saved\. Do not send it again/);
  assert.deepEqual(error.outcome, { delivered: true, retry: 'no', reason: 'settlement_failed', record: { message_id: 'r01', status: 'sending' } });
  assert.equal(setup.userFrames().length, 2);
  const replay = await setup.send({ message_id: 'r01' });
  assert.equal(replay.outcome.reason, 'already_submitted');
  assert.equal(Object.values(JSON.parse(fs.readFileSync(file)).messages).find(row => row.id === 'r01').status, 'submitted');
  assert.equal(setup.userFrames().length, 2, 'repair must not write another recipient frame');
});

test('a manual send whose primary record cannot be saved stays submitted and posts its notice (Q02)', windowsOnly, async t => {
  let file;
  const setup = await codexToClaude(t, { inbox: { onMessage(message) {
    if (message.type === 'user' && file) fs.chmodSync(file, 0o444);
  } } });
  await setup.send({ message_id: 'warm-up' });
  file = setup.ledgerFile();
  let result;
  try {
    result = await manualSend({ session_id: setup.record.sessionId, message: 'Manual fixture text', message_id: 'q02' }, setup.context);
  } finally { fs.chmodSync(file, 0o644); }
  assert.equal(result.delivery.status, 'submitted');
  assert.equal(result.notice_status, 'submitted');
  const primary = Object.values(JSON.parse(fs.readFileSync(file)).messages).find(row => row.id === 'q02');
  assert.equal(primary.status, 'sending', 'The handoff succeeded but the primary ledger could not record it.');
  assert.deepEqual(result.outcome, { delivered: true, retry: 'no', reason: 'settlement_failed', record: { message_id: 'q02', status: 'sending' } });
  assert.deepEqual(result.notice_outcome, { delivered: true, retry: 'no', reason: 'submitted' });
  assert.equal(setup.notices.length, 1);
  assert.equal(setup.userFrames().length, 2);
  const replay = await manualSend({ session_id: setup.record.sessionId, message: 'Manual fixture text', message_id: 'q02' }, setup.context);
  assert.equal(replay.outcome.reason, 'already_submitted');
  assert.equal(Object.values(JSON.parse(fs.readFileSync(file)).messages).find(row => row.id === 'q02').status, 'submitted');
  assert.equal(setup.userFrames().length, 2); assert.equal(setup.notices.length, 1);
});

test('panel replay repairs a known pre-write rejection before rearming the manual ID', nativeOnly, async t => {
  const setup = await codexToClaude(t), live = setup.record.messagingSocketPath;
  setup.writeRecord({ messagingSocketPath: missingSocket() });
  const args = { session_id: setup.record.sessionId, message: 'Manual fixture', message_id: 'recover-rejection' };
  const primary = path.join(setup.stateDir, hash(setup.owner), 'state.json');
  const rename = fs.renameSync, fault = t.mock.method(fs, 'renameSync', (a, b) => {
    if (b === primary && Object.values(JSON.parse(fs.readFileSync(a)).messages).some(row => row.status === 'failed')) {
      throw Object.assign(new Error('full fixture disk'), { code: 'ENOSPC' });
    }
    return rename(a, b);
  });
  const first = await manualSend(args, setup.context);
  assert.equal(first.outcome.delivered, false); assert.equal(setup.userFrames().length, 0);
  assert.equal(Object.values(JSON.parse(fs.readFileSync(primary)).messages)[0].status, 'sending');
  fault.mock.restore(); setup.writeRecord({ messagingSocketPath: live });
  assert.equal((await manualSend(args, setup.context)).delivery.status, 'failed');
  const replay = await manualSend({ ...args, retry_failed: true }, setup.context);
  assert.equal(replay.delivery.status, 'submitted'); assert.equal(setup.userFrames().length, 1);
  assert.equal(setup.notices.length, 1);
});

test('a send reads its ledger once to look up, once to reserve and once to settle; a listing once (O04)', nativeOnly, async t => {
  const setup = await codexToClaude(t);
  await setup.send({ message_id: 'o04-first' });
  const file = path.resolve(setup.ledgerFile());
  let reads = 0;
  const open = fs.openSync;
  t.mock.method(fs, 'openSync', function (target, ...rest) {
    if (typeof target === 'string' && path.resolve(target) === file) reads++;
    return open.call(this, target, ...rest);
  });
  assert.equal((await setup.send({ message_id: 'o04' })).outcome.reason, 'submitted');
  assert.equal(reads, 3);
  reads = 0;
  assert.equal((await setup.send({ message_id: 'o04' })).outcome.reason, 'already_submitted');
  assert.equal(reads, 1, 'a replay is answered from one read');
  reads = 0;
  await executeBridgeTool('list_deliveries', {}, setup.context);
  assert.equal(reads, 1);
});

test('a call without time left for the write never writes, and the same message_id is sent later (FB01, D02)', nativeOnly, async t => {
  const setup = await codexToClaude(t);
  const call = startCall({ deadlineMs: 4000 });
  let error;
  try { error = await rejection(setup.send({ message_id: 'late' }, { signal: call.signal })); } finally { call.dispose(); }
  assert.match(error.message, /^Message not sent\. The bridge call ran out of time before the message was written\./);
  assert.deepEqual(error.outcome, { delivered: false, retry: 'same_id', reason: 'deadline', record: { message_id: 'late', status: 'failed' } });
  assert.equal(setup.inbox.messages.length, 0, 'neither the auth line nor the message was written');
  const sent = await setup.send({ message_id: 'late', retry_failed: true });
  assert.equal(sent.outcome.reason, 'submitted');
  assert.equal(setup.userFrames().length, 1);
});

test('a call cancelled during the last identity check writes nothing and can be repeated (FB01)', nativeOnly, async t => {
  const setup = await codexToClaude(t);
  const controller = new AbortController();
  setup.probe.answer = () => {
    if (setup.probe.calls === 2) controller.abort();
    return { start: START };
  };
  const error = await rejection(setup.send({ message_id: 'cancel' }, { signal: controller.signal }));
  assert.deepEqual(error.outcome, { delivered: false, retry: 'same_id', reason: 'cancelled', record: { message_id: 'cancel', status: 'failed' } });
  assert.equal(setup.inbox.messages.length, 0);
  setup.probe.answer = undefined;
  assert.equal((await setup.send({ message_id: 'cancel', retry_failed: true })).outcome.reason, 'submitted');
});

test('a destination already known to have changed fails before another process check (FB05)', nativeOnly, async t => {
  const setup = await codexToClaude(t);
  const connect = net.connect;
  let switched = false;
  const mock = t.mock.method(net, 'connect', (...args) => {
    // The conversation is resumed under another ID between resolution and the connection.
    if (!switched) { switched = true; setup.writeRecord({ sessionId: randomUUID() }); }
    return connect(...args);
  });
  syncBuiltinESMExports();
  t.after(() => { mock.mock.restore(); syncBuiltinESMExports(); });
  const sessionId = setup.record.sessionId;
  const error = await rejection(setup.send({ message_id: 'fb05', target_id: sessionId }));
  assert.equal(switched, true);
  assert.match(error.message, /destination changed before the message was written/);
  assert.deepEqual(error.outcome, { delivered: false, retry: 'after_fix', reason: 'target_changed', record: { message_id: 'fb05', status: 'failed' } });
  assert.equal(setup.probe.calls, 1, 'only the resolution checked the process');
  assert.equal(setup.inbox.messages.length, 0);
});

test('a window that switched conversations while the call waited never sends as the other one (A201)', nativeOnly, async t => {
  const setup = await codexToClaude(t);
  const context = { env: { CLAUDE_CODE_MESSAGING_SOCKET: setup.record.messagingSocketPath, GOTCONTEXT_BRIDGE_DAEMON: 'off' },
    stateDir: setup.stateDir, registryDir: setup.registryDir, parentPid: process.pid, processProbe: setup.probe };
  const args = { app: 'codex', target_id: randomUUID(), message: 'From the admitted conversation', message_id: 'a201' };
  const error = await rejection(executeBridgeTool('send', args, { ...context, callerSessionId: randomUUID() }));
  assert.match(error.message, /^Message not sent\. This Claude Code window switched to another conversation/);
  assert.deepEqual(error.outcome, { delivered: false, retry: 'after_fix', reason: 'caller_changed' });
  assert.equal(fs.existsSync(setup.stateDir) && fs.readdirSync(setup.stateDir).some(name => /^[a-f0-9]{64}$/.test(name)), false,
    'no ledger of either conversation was touched');
});

test('doctor reports an inbox that is slow to accept a connection as inconclusive, not unavailable', nativeOnly, async t => {
  const setup = await codexToClaude(t);
  const connect = net.connect;
  const inbox = setup.record.messagingSocketPath.toLowerCase();
  // The window is alive but too busy to accept within the probe's budget.
  const mock = t.mock.method(net, 'connect', (options, ...rest) =>
    String(options?.path).toLowerCase() === inbox ? new net.Socket() : connect(options, ...rest));
  syncBuiltinESMExports();
  t.after(() => { mock.mock.restore(); syncBuiltinESMExports(); });
  const result = await executeBridgeTool('bridge_doctor', {}, setup.context);
  const check = result.checks.find(item => item.name === 'claude_inbox');
  assert.equal(check.status, 'warning');
  assert.match(check.detail, /did not accept a local connection in time\. Its availability is inconclusive\./);
  assert.deepEqual(result.issues.find(issue => issue.check === 'claude_inbox'), { check: 'claude_inbox', status: 'warning', reason: 'target_unverified' });
});

function assertInboxUnverified(report, detail, setup) {
  const inbox = report.checks.find(check => check.name === 'claude_inbox');
  assert.equal(inbox.status, 'warning');
  assert.equal(inbox.detail, detail);
  assert.deepEqual(report.issues.find(issue => issue.check === 'claude_inbox'), { check: 'claude_inbox', status: 'warning', reason: 'target_unverified' });
  assert.equal(setup.inbox.messages.length, 0);
}

test('doctor stops a hung read at the inbox budget and leaves the next registration unchecked (FB04)', nativeOnly, async t => {
  const setup = await codexToClaude(t);
  writeClaudeRecord(setup.registryDir, { ...setup.record, pid: process.ppid, sessionId: randomUUID(), messagingSocketPath: missingSocket() });
  let now = 0, began;
  t.mock.method(performance, 'now', () => now);
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const reading = new Promise(resolve => { began = resolve; });
  setup.probe.answer = signal => new Promise((_, reject) => {
    signal.addEventListener('abort', () => reject(signal.reason), { once: true });
    began(signal);
  });
  const report = executeBridgeTool('bridge_doctor', {}, setup.context);
  const attempt = await Promise.race([reading, report.then(() => assert.fail('no process read started'))]);
  assert.equal(deadlineOf(attempt) - now, 4500);
  now += 4499; t.mock.timers.tick(4499);
  assert.equal(attempt.aborted, false);
  now += 1; t.mock.timers.tick(1);
  assert.equal(attempt.aborted, true);
  assertInboxUnverified(await report, 'Some Claude inboxes were not checked within the diagnostic time budget. Availability is inconclusive.', setup);
  assert.equal(setup.probe.calls, 1, 'the second registration never started a process read');
});

test('doctor reports a started but unverified process read just before the inbox budget expires (FB04)', nativeOnly, async t => {
  const setup = await codexToClaude(t); // Only one registration: its read actually started.
  let now = 0;
  t.mock.method(performance, 'now', () => now);
  setup.probe.answer = signal => {
    // A timer can wake with a fraction of a millisecond left: not expired, but too short for another inquiry.
    now = deadlineOf(signal) - 0.5;
    throw Object.assign(new Error('fixture read not verified'), { transient: true });
  };
  const report = await executeBridgeTool('bridge_doctor', {}, setup.context);
  assertInboxUnverified(report, 'Could not verify the registered Claude Code conversation in time.', setup);
  assert.equal(setup.probe.calls, 1);
});

test('macOS panel preserves peer delivery without guessing the owner host from an SSH alias', nativeOnly, async t => {
  const s = await codexToClaude(t);
  let launches = 0;
  for (const [alias, reason] of [['', 'setup_incomplete'], ['fixture', 'route_unverified']]) {
    const context = { ...s.context, platform: 'darwin', sshSpawn() { launches++; throw new Error('unexpected SSH'); },
      env: { ...s.context.env, GOTCONTEXT_BRIDGE_SSH_HOST: alias } };
    const args = { session_id: s.record.sessionId, message: 'fixture', message_id: 'panel-' + reason };
    for (const expected of ['submitted', 'already_submitted']) {
      const result = await executeBridgeTool('panel_send', args, context);
      assert.equal(result.outcome.reason, expected);
      assert.equal(result.delivery.status, 'submitted');
      assert.equal(result.notice_status, 'failed');
      assert.equal(result.notice_outcome.reason, reason);
      assert.equal(result.notice_retryable, false);
    }
  }
  assert.equal(launches, 0);
  assert.equal(s.notices.length, 0);
  assert.equal(s.userFrames().length, 2);
});

test('a panel shadow failure after both acceptances preserves both transport outcomes', nativeOnly, async t => {
  const s = await codexToClaude(t), shadowFile = path.join(s.stateDir, 'manual', hash(s.owner), 'state.json');
  const rename = fs.renameSync;
  t.mock.method(fs, 'renameSync', function (source, dest) {
    if (s.notices.length && dest === shadowFile) throw Object.assign(new Error('Fixture shadow save failed'), { code: 'EIO' });
    return rename.call(this, source, dest);
  });
  const result = await executeBridgeTool('panel_send', { session_id: s.record.sessionId, message: 'fixture', message_id: 'panel' }, s.context);
  assert.equal(result.outcome.delivered, true); assert.equal(result.outcome.retry, 'no');
  assert.equal(result.notice_status, 'submitted');
  assert.deepEqual(result.notice_outcome, { delivered: true, retry: 'no', reason: 'settlement_failed' });
  assert.doesNotMatch(result.notice_error, /message not sent/i);
  assert.equal(s.userFrames().length, 1); assert.equal(s.notices.length, 1);
});

test('a panel send retries its durably unwritten failure with the identical ID (FB03)', nativeOnly, async t => {
  const s = await codexToClaude(t);
  s.probe.answer = () => { throw Object.assign(new Error('Fixture OS timeout'), { transient: true }); };
  const args = { session_id: s.record.sessionId, message: 'fixture', message_id: 'panel-retry' };
  const call = () => executeBridgeTool('panel_send', args, s.context);
  const first = await call(); assert.equal(first.outcome.retry, 'same_id');
  s.probe.answer = undefined;
  assert.equal((await call()).outcome.delivered, false); assert.equal(s.userFrames().length, 0);
  args.retry_failed = true; assert.equal((await call()).outcome.delivered, true); assert.equal((await call()).outcome.reason, 'already_submitted');
  assert.equal(s.userFrames().length, 1); assert.equal(s.notices.length, 1);
});

test('a malformed registration makes the Claude list explicitly partial', nativeOnly, async t => {
  const s = await codexToClaude(t);
  fs.writeFileSync(path.join(s.registryDir, (process.pid + 1) + '.json'), '{');
  const result = await executeBridgeTool('list_conversations', { app: 'claude' }, s.context);
  assert.equal(result.conversations.length, 1);
  assert.deepEqual(result.issues, [{ source: 'claude', reason: 'state_unavailable' }]);
});

test('EC04: a damaged registration during final proof is unverified, not changed', nativeOnly, async t => {
  const s = await codexToClaude(t);
  s.probe.answer = () => {
    if (s.probe.calls === 2) fs.writeFileSync(path.join(s.registryDir, `${s.record.pid}.json`), '{');
    return { start: START };
  };
  await assert.rejects(s.send({ message_id: 'unreadable' }), { reason: 'target_unverified' });
  assert.equal(s.userFrames().length, 0);
});

test('LF02: EOF observed during final proof prevents any later message write', nativeOnly, async t => {
  const s = await codexToClaude(t), original = net.connect; let active;
  const mock = t.mock.method(net, 'connect', (...args) => { active = original(...args); return active; });
  syncBuiltinESMExports(); t.after(() => { mock.mock.restore(); syncBuiltinESMExports(); });
  s.probe.answer = () => { if (s.probe.calls === 2) active.emit('end'); return { start: START }; };
  await assert.rejects(s.send({ message_id: 'before-eof' }), error => error.outcome?.delivered === false && error.outcome.reason === 'target_unavailable');
  assert.equal(s.userFrames().length, 0);
});

test('DR04: a keyed but disconnected Claude registration is not live in the panel', nativeOnly, async t => {
  const s = await codexToClaude(t); s.writeRecord({ messagingSocketPath: missingSocket() });
  const result = await executeBridgeTool('bridge_panel', {}, s.context);
  assert.equal(result.sessions.some(row => row.session_id === s.record.sessionId), false);
});

test('SP03/DR03/EC01: an inconclusive window outweighs a stale window for sends, listing and doctor', nativeOnly, async t => {
  const s = await codexToClaude(t), child = spawn(process.execPath, ['-e', 'process.stdin.resume()'], { stdio: ['pipe', 'ignore', 'ignore'] });
  t.after(() => child.kill());
  const base = { ...s.record };
  s.writeRecord({ statusUpdatedAt: 100 });
  writeClaudeRecord(s.registryDir, { ...base, pid: child.pid, statusUpdatedAt: 50 });
  const processProbe = async pid => { if (pid === child.pid) throw Object.assign(new Error('fixture query unavailable'), { transient: true }); return { start: process.platform === 'win32' ? '133700000000000001' : 'Thu Oct  8 02:03:05 2026' }; };
  await assert.rejects(s.send({ message_id: 'mixed' }, { processProbe }), { reason: 'target_unverified' });
  const list = await executeBridgeTool('list_conversations', { app: 'claude' }, { ...s.context, processProbe });
  assert.equal(list.conversations.length, 0); assert.ok(list.issues.some(issue => issue.reason === 'target_unverified'));
  const doctor = await executeBridgeTool('bridge_doctor', {}, { ...s.context, processProbe });
  assert.ok(doctor.issues.some(issue => issue.reason === 'target_unverified')); assert.equal(s.userFrames().length, 0);
});

test('SP02: expiry while the final proof is pending says the destination was not verified', nativeOnly, async t => {
  const s = await codexToClaude(t), call = startCall(); t.after(() => call.dispose());
  s.probe.answer = () => {
    if (s.probe.calls !== 2) return { start: START };
    call.cancel(Object.assign(new Error('fixture deadline'), { code: 'BRIDGE_DEADLINE' }));
    return new Promise(() => {});
  };
  await assert.rejects(s.send({ message_id: 'proof-expiry' }, { signal: call.signal }),
    error => error.outcome.reason === 'target_unverified' && error.outcome.retry === 'same_id' && error.outcome.delivered === false);
  assert.equal(s.userFrames().length, 0);
});

test('R3S01: the final proof settles on the shared clock: late is unverified, a timely mismatch is a change, cancellation stays cancellation', nativeOnly, async t => {
  const s = await codexToClaude(t); let tick = performance.now(), armed = null; t.mock.method(performance, 'now', () => tick);
  // The process probe has answered in time; the clock crosses during the final synchronous key and registration reread.
  const lstat = fs.lstatSync;
  t.mock.method(fs, 'lstatSync', (file, ...rest) => { if (armed && String(file).endsWith('.key')) { const run = armed; armed = null; run(); } return lstat(file, ...rest); });
  const restarted = process.platform === 'win32' ? '133700000000000099' : 'Thu Oct  8 02:03:09 2026';
  const run = async (id, during) => {
    const call = startCall(), before = s.probe.calls; t.after(() => call.dispose());
    s.probe.answer = () => { if (s.probe.calls === before + 2) armed = () => during(call); return { start: START }; };
    const error = await rejection(s.send({ message_id: id }, { signal: call.signal }));
    assert.equal(s.probe.calls - before, 2, 'one resolve proof and one final proof');
    s.writeRecord({ procStart: START });
    return [error.outcome.reason, error.outcome.retry, error.outcome.delivered];
  };
  const late = () => { tick += 55_001; }, change = () => s.writeRecord({ procStart: restarted });
  assert.deepEqual(await run('late-match', late), ['target_unverified', 'same_id', false]);
  assert.deepEqual(await run('late-change', () => { late(); change(); }), ['target_unverified', 'same_id', false]);
  assert.deepEqual(await run('timely-change', change), ['target_changed', 'after_fix', false]);
  assert.deepEqual(await run('cancel', call => { call.cancel(); late(); }), ['cancelled', 'same_id', false]);
  assert.deepEqual(await run('reserve', () => { tick += 51_000; }), ['deadline', 'same_id', false], 'a timely proof still meets the 5 s write gate');
  assert.equal(s.userFrames().length, 0);
});

test('a first message must describe its recipient, and the recipient sees who wrote and whom they meant', nativeOnly, async t => {
  const setup = await codexToClaude(t);
  const strict = { confirmRecipient: true };
  const unconfirmed = await rejection(setup.send({}, strict));
  assert.equal(unconfirmed.outcome.reason, 'recipient_unconfirmed'); assert.equal(unconfirmed.outcome.delivered, false);
  assert.match(unconfirmed.message, /"Send-path fixture"/);
  const mismatch = await rejection(setup.send({ target_hint: 'acme-api' }, strict));
  assert.equal(mismatch.outcome.reason, 'recipient_mismatch');
  assert.equal(setup.userFrames().length, 0); assert.equal(getSession({ stateDir: setup.stateDir, threadId: setup.owner }), null, 'a refused recipient reserves nothing');

  recordActivity(setup.stateDir, { app: 'codex', id: setup.owner, cwd: setup.cwd, event: 'UserPromptSubmit', prompt: 'Port the import script' });
  const sent = await setup.send({ target_hint: 'send-path fixture', message_id: 'first' }, strict);
  assert.equal(sent.recipient.title, 'Send-path fixture');
  const text = JSON.stringify(setup.userFrames()[0].message);
  assert.match(text, /The sender works in/); assert.doesNotMatch(text, /Port the import script/, 'the user’s own request is not forwarded'); assert.match(text, /Meant for: /);
  await setup.send({ message: 'second' }, strict);
  assert.equal(setup.userFrames().length, 2, 'an ongoing exchange needs no hint');
});

test('two agents cannot answer each other forever, and the user can still write', nativeOnly, async t => {
  const setup = await codexToClaude(t), strict = { confirmRecipient: true };
  const codex = { kind: 'codex', id: setup.owner }, claude = { kind: 'claude', id: setup.record.sessionId }, other = { kind: 'claude', id: 'another-session' };
  const ledger = createSession({ stateDir: setup.stateDir, threadId: setup.owner, cwd: setup.cwd });
  const fill = (id, to, extra = {}) => { recordMessage(ledger, { id, direction: 'to_claude', message: 'thanks!', route: { from: codex, to }, ...extra }); finishMessage(ledger, id, { status: 'submitted', route: { from: codex, to } }); };
  for (let index = 0; index < SEND_LIMITS[0].count - 3; index++) fill(`sent-${index}`, claude);
  for (let index = 0; index < 3; index++) { fill(`other-${index}`, other); fill(`typed-${index}`, claude, { manual: true }); }
  const live = setup.record.messagingSocketPath;
  setup.writeRecord({ messagingSocketPath: missingSocket() });
  await rejection(setup.send({ message_id: 'not-delivered' }, strict));
  setup.writeRecord({ messagingSocketPath: live });
  await setup.send({ message_id: 'last-allowed' }, strict);
  // Two places are left. Sends made together must not all take them.
  const together = await Promise.allSettled(Array.from({ length: 5 }, (_, index) => setup.send({ message_id: `together-${index}` }, strict)));
  assert.equal(together.filter(({ status }) => status === 'fulfilled').length, 2);
  const stopped = await rejection(setup.send({ message_id: 'one-too-many' }, strict));
  assert.deepEqual([stopped.outcome.reason, stopped.outcome.delivered], ['too_many_messages', false]);
  assert.match(stopped.message, /Nothing was sent.*tell the user/s);
  const retried = await rejection(setup.send({ message_id: 'not-delivered', retry_failed: true }, strict));
  assert.equal(retried.outcome.reason, 'too_many_messages', 'a retry is a new message too');
  assert.equal(getMessages(ledger, { limit: 1, messageId: 'not-delivered' })[0].status, 'failed');
  assert.equal(getMessages(ledger, { limit: 1, messageId: 'one-too-many' }).length, 0, 'a refused send leaves no record');
  assert.equal(setup.userFrames().length, 3);
  const replay = await setup.send({ message_id: 'last-allowed' }, strict);
  assert.equal(replay.outcome.reason, 'already_submitted', 'asking about an earlier send is not a new message');
  const typed = await setup.send({ message_id: 'typed-by-user' }, { manual: true });
  assert.equal(typed.outcome.reason, 'submitted', 'the user is never limited'); assert.equal(setup.userFrames().length, 4);
});

test('a reply is linked to the request it answers, and the requester can list its state', nativeOnly, async t => {
  const setup = await codexToClaude(t);
  const codex = { kind: 'codex', id: setup.owner }, claude = { kind: 'claude', id: setup.record.sessionId };
  const ledger = createSession({ stateDir: setup.stateDir, threadId: `claude:${claude.id}`, cwd: setup.cwd });
  recordMessage(ledger, { id: 'ask', direction: 'to_codex', message: 'Please check the build', route: { from: claude, to: codex } });
  finishMessage(ledger, 'ask', { status: 'submitted', route: { from: claude, to: codex } });
  const sent = await setup.send({ in_reply_to: 'ask', task_state: 'completed', artifacts: [{ name: 'log', uri: 'C:/log.txt' }], message_id: 'answer' }, { confirmRecipient: true });
  assert.deepEqual(sent.delivery.task, { task_id: 'ask', in_reply_to: 'ask', state: 'completed', artifacts: [{ name: 'log', uri: 'C:/log.txt' }] });
  assert.match(JSON.stringify(setup.userFrames()[0].message), /state completed \(the sender’s claim\)/);
  const again = await rejection(setup.send({ in_reply_to: 'ask', message_id: 'late' }));
  assert.match(again.message, /already completed/);
  const replay = await setup.send({ in_reply_to: 'ask', task_state: 'completed', artifacts: [{ name: 'log', uri: 'C:/log.txt' }], message_id: 'answer' });
  assert.equal(replay.outcome.reason, 'already_submitted'); assert.equal(setup.userFrames().length, 1);
  const { tasks: [task] } = await listTasks({ self: claude }, async ({ kind, id }, selection) =>
    getMessages(ledgerAt({ stateDir: setup.stateDir, threadId: ledgerIdOf({ kind, id }) }), selection));
  assert.deepEqual([task.task_id, task.state, task.last_reply_id], ['ask', 'completed', 'answer']);
});

test('a retry that repeats only the ID, route and text keeps the task it answers', nativeOnly, async t => {
  const setup = await codexToClaude(t);
  const live = setup.record.messagingSocketPath, route = { from: { kind: 'claude', id: setup.record.sessionId }, to: { kind: 'codex', id: setup.owner } };
  const ledger = createSession({ stateDir: setup.stateDir, threadId: `claude:${setup.record.sessionId}`, cwd: setup.cwd });
  recordMessage(ledger, { id: 'ask', direction: 'to_codex', message: 'Please check the build', route, task: { contextId: 'job' } });
  finishMessage(ledger, 'ask', { status: 'submitted', route });
  const artifacts = [{ name: 'log', uri: 'C:/log.txt' }];
  recordMessage(ledger, { id: 'other', direction: 'to_codex', message: 'Another request', route });
  finishMessage(ledger, 'other', { status: 'submitted', route });
  setup.writeRecord({ messagingSocketPath: missingSocket() });
  for (const message_id of ['moved', 'answer']) await rejection(setup.send({ in_reply_to: 'ask', task_state: 'completed', artifacts, message_id }));
  setup.writeRecord({ messagingSocketPath: live });
  const moved = await setup.send({ in_reply_to: 'other', message_id: 'moved', retry_failed: true });
  assert.deepEqual(moved.delivery.task, { task_id: 'other', in_reply_to: 'other' }, 'what was said about one task never moves to another');
  const sent = await setup.send({ message_id: 'answer', retry_failed: true });
  assert.deepEqual(sent.delivery.task, { task_id: 'ask', in_reply_to: 'ask', state: 'completed', context_id: 'job', artifacts });
});

test('send finds the one open conversation a hint describes, and refuses to guess', nativeOnly, async t => {
  const setup = await codexToClaude(t, { listsThreads: true });
  const named = args => executeBridgeTool('send', { app: 'claude', message: 'Hello', ...args }, { ...setup.context, confirmRecipient: true });
  const missing = await rejection(named({}));
  assert.equal(missing.outcome.reason, 'invalid_argument'); assert.match(missing.message, /target_hint/);
  const none = await rejection(named({ target_hint: 'payments-api' }));
  assert.equal(none.outcome.reason, 'recipient_unconfirmed'); assert.match(none.message, /No conversation matches/);
  const partial = await rejection(named({ target_hint: 'send-path payments-api' }));
  assert.equal(partial.outcome.reason, 'recipient_unconfirmed'); assert.ok(partial.message.includes(setup.record.sessionId), 'the refusal carries the candidate ID');
  const retry = await rejection(named({ target_hint: 'send-path fixture', message_id: 'again', retry_failed: true }));
  assert.equal(retry.outcome.reason, 'invalid_argument');
  assert.equal(setup.userFrames().length, 0);
  // Codex, Antigravity and OpenCode are absent here. Only a hook report of a matching chat makes that a doubt.
  const board = id => recordActivity(setup.stateDir, { ...readHook('antigravity', { conversationId: id, cwd: setup.cwd, lastUserInput: 'Send-path fixture work' }), event: 'PreInvocation' });
  board('hidden-chat');
  const unsure = await rejection(named({ app: undefined, target_hint: 'send-path fixture' }));
  assert.equal(unsure.outcome.reason, 'recipient_unconfirmed', 'an app that cannot be searched could hold a better match');
  assert.match(unsure.message, /Could not fully search: /); assert.ok(unsure.message.includes(setup.record.sessionId)); assert.equal(setup.userFrames().length, 0);
  fs.rmSync(path.join(setup.stateDir, 'activity'), { recursive: true });
  const sent = await named({ app: undefined, target_hint: 'send-path fixture', message_id: 'by-description' });
  assert.deepEqual([sent.delivery.to.app, sent.delivery.to.id], ['claude', setup.record.sessionId], 'apps that are not running do not block a send');
  assert.equal(setup.userFrames().length, 1);
  // The same message_id keeps its first recipient, even when the description no longer finds it.
  setup.writeRecord({ name: 'Renamed' });
  const again = await named({ app: undefined, target_hint: 'send-path fixture', message_id: 'by-description' });
  assert.deepEqual([again.delivery.to.id, setup.userFrames().length], [setup.record.sessionId, 1]);
});

test('two conversations of one app can message each other, but never themselves', nativeOnly, async t => {
  const setup = await codexToClaude(t);
  const ledger = createSession({ stateDir: setup.stateDir, threadId: `claude:${setup.record.sessionId}`, cwd: setup.cwd });
  const route = { from: { kind: 'claude', id: setup.record.sessionId }, to: { kind: 'claude', id: 'another-session' } };
  recordMessage(ledger, { id: 'peer', direction: 'to_claude', message: 'Hi', route });
  assert.equal(getMessages(ledger).length, 1);
  assert.throws(() => recordMessage(ledger, { id: 'self', direction: 'to_claude', message: 'Hi', route: { from: route.from, to: route.from } }), /Invalid message route/);
});

test('a recipient that cannot be checked is refused, not trusted', nativeOnly, async t => {
  const setup = await codexToClaude(t);
  const notAFolder = path.join(setup.stateDir, '..', 'registry-file'); fs.writeFileSync(notAFolder, '');
  for (const [args, context] of [[{}, { registryDir: notAFolder }], [{ target_id: randomUUID() }, {}]]) {
    for (const hint of [{}, { target_hint: 'nothing like it' }]) {
      const error = await rejection(setup.send({ ...args, ...hint }, { ...context, confirmRecipient: true }));
      assert.equal(error.outcome.delivered, false); assert.match(error.message, /^Nothing was sent\. .*(could not|cannot) be checked/);
    }
  }
  assert.equal(setup.userFrames().length, 0);
});

test('a message queued in a Claude chat says that it is lost if the chat is closed or cleared', nativeOnly, async t => {
  const setup = await codexToClaude(t);
  setup.writeRecord({ entrypoint: 'cli' });
  const mod = createClaudeModInbox(setup.stateDir, { pid: process.pid, sessionId: setup.record.sessionId, procStart: START, pidDomain: DOMAIN, token: 'a'.repeat(32) });
  t.after(() => mod.close());
  await mod.ready();
  const sent = await setup.send({ message_id: 'held-in-memory' });
  assert.equal(sent.delivery.accepted_into_queue, true);
  assert.match(sent.summary, /lost if that chat is closed or cleared first/);
});

test('the next chat in line is messaged when a resource is released', nativeOnly, async t => {
  const setup = await codexToClaude(t);
  const book = (args, context) => executeBridgeTool('book_resource', { resource: 'gpu:0', ...args }, { ...setup.context, slotTimes: { everyMs: 20 }, ...context });
  const waitingChat = { metadata: { 'openai/threadId': 'waiting-thread' } };
  assert.equal((await book({ purpose: 'train' })).booking.state, 'active');
  const queued = await book({ purpose: 'score the model' }, waitingChat);
  assert.equal(queued.booking.state, 'waiting');
  assert.match(queued.summary, /You get a message when it is yours/);
  assert.equal(setup.notices.length, 0);
  assert.equal((await book({ action: 'release' })).released, true);
  const until = performance.now() + 10_000;
  while (!setup.notices.length && performance.now() < until) await new Promise(resolve => setTimeout(resolve, 20));
  assert.equal(setup.notices.length, 1);
  const text = JSON.stringify(setup.notices[0]);
  assert.match(text, /waiting-thread/);
  assert.match(text, /gpu:0 is now yours/);
  assert.match(text, /score the model/);
  const { bookings } = await executeBridgeTool('list_resources', {}, setup.context);
  assert.deepEqual(bookings.map(b => [b.holder.id, b.state]), [['waiting-thread', 'active']]);
  assert.equal((await book({ action: 'release' })).released, false, 'only the holder can release');
  assert.match((await book({ share: 10 }, waitingChat)).summary, /already had this booking/);
  assert.equal(setup.notices.length, 1);
});

test('a claude -p chat is told when to call again, because Claude holds messages sent to it', nativeOnly, async t => {
  const setup = await codexToClaude(t);
  const book = context => executeBridgeTool('book_resource', { resource: 'gpu:0' }, { ...setup.context, ...context });
  await book({});
  for (const [entrypoint, summary] of [['sdk-cli', /cannot message this chat, so call book_resource again/], ['cli', /You get a message when it is yours/]]) {
    setup.writeRecord({ entrypoint, sessionId: randomUUID() });
    const queued = await book({ metadata: {}, env: { GOTCONTEXT_BRIDGE_DAEMON: 'off' }, parentPid: process.pid });
    assert.equal(queued.booking.state, 'waiting');
    assert.match(queued.summary, summary);
  }
});

test('a booking that its chat released elsewhere ends quietly; one whose time passed is reported', nativeOnly, async t => {
  const setup = await codexToClaude(t);
  const book = (args, thread) => executeBridgeTool('book_resource', { resource: 'gpu:0', ...args },
    { ...setup.context, metadata: { 'openai/threadId': thread }, slotTimes: { everyMs: 20 } });
  await book({}, 'holder');
  await book({}, 'released');
  releaseResource(setup.stateDir, { app: 'codex', id: 'released' }, 'gpu:0'); // As another bridge process of that chat does.
  await new Promise(resolve => setTimeout(resolve, 300));
  assert.equal(setup.notices.length, 0);
  await book({}, 'overslept');
  const now = Date.now;
  t.mock.method(Date, 'now', () => now() + 2 * 3_600_000); // As when the computer slept through it.
  const until = performance.now() + 10_000;
  while (!setup.notices.length && performance.now() < until) await new Promise(resolve => setTimeout(resolve, 20));
  assert.match(JSON.stringify(setup.notices), /its time passed/);
});

test('a slot whose chat cannot be told goes to the next one', nativeOnly, async t => {
  const setup = await codexToClaude(t);
  const book = (args, thread, context) => executeBridgeTool('book_resource', { resource: 'gpu:0', ...args },
    { ...setup.context, metadata: { 'openai/threadId': thread }, slotTimes: { everyMs: 20, retryMs: 20 }, ...context });
  await book({}, 'holder');
  await book({}, 'closed-chat', { env: { ...setup.context.env, CODEX_APP_TOOLS_PIPE_PATH: missingSocket() } });
  await book({}, 'third');
  await book({ action: 'release' }, 'holder');
  await new Promise(resolve => setTimeout(resolve, 300));
  assert.equal(setup.notices.length, 0);
  // During a try the closed chat holds the slot for a moment, so look until it is between two tries.
  const active = () => listBookings(setup.stateDir, Date.now() + CHECK_IN_MS + 1000).filter(b => b.state === 'active').map(b => b.holder.id);
  const until = performance.now() + 10_000;
  while (active()[0] !== 'third' && performance.now() < until) await new Promise(resolve => setTimeout(resolve, 7));
  assert.deepEqual(active(), ['third'], 'the closed chat was never told');
});

test('a chat that missed a slot that moved up is told once it can be reached again', nativeOnly, async t => {
  const setup = await codexToClaude(t);
  const book = (args, thread) => executeBridgeTool('book_resource', { resource: 'gpu:0', ...args },
    { ...setup.context, metadata: { 'openai/threadId': thread }, slotTimes: { everyMs: 20, retryMs: 1000 } });
  const wait = async done => { for (const until = performance.now() + 10_000; !done() && performance.now() < until;) await new Promise(resolve => setTimeout(resolve, 10)); };
  await book({}, 'holder');
  await book({}, 'missed');
  setup.link.down = true;
  await book({ action: 'release' }, 'holder');
  // The chat holds the slot while it is being told; only the saved booking shows when that is over.
  await wait(() => setup.link.refused && !fs.readFileSync(path.join(setup.stateDir, 'resources', 'bookings.json'), 'utf8').includes('"claimed"'));
  const now = Date.now;
  t.mock.method(Date, 'now', () => now() + CHECK_IN_MS + 1000);
  setup.link.down = false;
  assert.equal((await book({}, 'third')).booking.state, 'active');
  await wait(() => setup.notices.length);
  assert.match(JSON.stringify(setup.notices), /its time passed/);
});

test('closing a Claude chat marks the messages it never took as uncertain in the sender\'s record', nativeOnly, async t => {
  const setup = await codexToClaude(t);
  setup.writeRecord({ entrypoint: 'cli' });
  const open = async () => {
    const mod = createClaudeModInbox(setup.stateDir, { pid: process.pid, sessionId: setup.record.sessionId, procStart: START, pidDomain: DOMAIN, token: 'a'.repeat(32) });
    t.after(() => mod.close());
    await mod.ready();
    return mod;
  };
  const rows = () => Object.fromEntries(getMessages(getSession({ stateDir: setup.stateDir, threadId: setup.owner })).map(row => [row.id, [row.status, row.error ?? '']]));
  let mod = await open();
  for (const id of ['taken', 'waiting-1', 'waiting-2']) await setup.send({ message_id: id, message: id });
  await mod.take();
  await mod.close(); // As after /clear: nothing may be written to the chat that replaced this one.
  let seen = rows();
  assert.equal(seen.taken[0], 'submitted');
  for (const id of ['waiting-1', 'waiting-2']) {
    assert.equal(seen[id][0], 'uncertain');
    assert.match(seen[id][1], /closed or was cleared/);
  }

  mod = await open();
  for (const id of ['passed-on', 'refused']) await setup.send({ message_id: id, message: id });
  await mod.close({ forward: async ({ text }) => { if (text.includes('refused')) throw new Error('The window is gone.'); } });
  seen = rows();
  assert.equal(seen['passed-on'][0], 'submitted');
  assert.equal(seen.refused[0], 'uncertain');
});

test('a message that the mod claimed but never showed is reported lost when the chat changes', nativeOnly, async t => {
  const setup = await codexToClaude(t);
  setup.writeRecord({ entrypoint: 'cli' });
  const status = id => getMessages(getSession({ stateDir: setup.stateDir, threadId: setup.owner })).find(row => row.id === id).status;
  const window = { pid: process.pid, sessionId: setup.record.sessionId, procStart: START, pidDomain: DOMAIN, token: 'a'.repeat(32), entrypoint: 'cli' };
  const cleared = { ...window, sessionId: randomUUID() };
  const run = async (id, during) => {
    let current = window, inbox, checks = 0, sending;
    // In the 'proof' case the chat is cleared between the claim and the second identity check.
    const resolve = async () => { if (during === 'proof' && ++checks > 1) { await sending; return cleared; } return current; };
    const receiver = claudeModReceiver({ resolve, open: endpoint => (inbox = createClaudeModInbox(setup.stateDir, endpoint)) });
    t.after(() => receiver.close());
    const call = (args, sessionId = window.sessionId) => receiver.call({ instance: '11111111-1111-4111-8111-111111111111', session_id: sessionId, ...args },
      { callerSessionId: sessionId, metadata: { 'claudecode/toolUseId': 'toolu_plugin_x' } });
    const first = call({ action: 'take' });
    while (!inbox) await new Promise(resolve => setTimeout(resolve, 5));
    await inbox.ready();
    if (during === 'proof') {
      sending = setup.send({ message_id: id, message: id });
      await assert.rejects(first, { reason: 'caller_changed' });
    } else {
      await setup.send({ message_id: id, message: id });
      const item = await first;
      await during({ item, call, clear: () => { current = cleared; } });
    }
    await receiver.close();
    return status(id);
  };
  assert.equal(await run('refused-after-clear', async ({ item, call, clear }) => {
    clear();
    await assert.rejects(call({ action: 'settle', id: item.id, accepted: false }), { reason: 'caller_changed' });
  }), 'uncertain');
  assert.equal(await run('mod-stopped', ({ item, call }) => call({ action: 'discard', id: item.id })), 'uncertain');
  assert.equal(await run('shown', ({ call }) => call({ action: 'discard' })), 'submitted', 'Claude may have read it');
  assert.equal(await run('cleared-during-proof', 'proof'), 'uncertain');
});

test('a locked record file does not freeze a closing chat', nativeOnly, async t => {
  const setup = await codexToClaude(t);
  setup.writeRecord({ entrypoint: 'cli' });
  const mod = createClaudeModInbox(setup.stateDir, { pid: process.pid, sessionId: setup.record.sessionId, procStart: START, pidDomain: DOMAIN, token: 'a'.repeat(32) });
  t.after(() => mod.close());
  await mod.ready();
  for (const id of ['one', 'two', 'three']) await setup.send({ message_id: id, message: id });
  await setup.send({ message_id: 'other', message: 'other' }, { metadata: { 'openai/threadId': 'other-sender' } });
  const registration = path.join(setup.stateDir, 'claude-mod-inbox', `${process.pid}.json`);
  const session = getSession({ stateDir: setup.stateDir, threadId: setup.owner });
  let worst = 0, last = performance.now(), gone;
  const ticks = setInterval(() => { const now = performance.now(); worst = Math.max(worst, now - last); last = now; gone ??= fs.existsSync(registration) ? undefined : now; }, 10);
  await withStateLockAsync(session.dir, async () => {
    const started = performance.now();
    await mod.close();
    assert.ok(performance.now() - started < 4500, 'closing is bounded');
    assert.ok(gone - started < 2000, 'the address is removed first');
    assert.equal(getMessages(getSession({ stateDir: setup.stateDir, threadId: 'other-sender' }))[0].status, 'uncertain', 'another sender is not held up');
  });
  clearInterval(ticks);
  assert.ok(worst < 1000, `the server stopped answering for ${Math.round(worst)} ms`);
});
