import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { defaultStateDir, createSession, recordMessage, getSession } from '../lib/store.mjs';
import { defaultStatePath, resolveStateDirectory, stateDirectoryPrivacyWarning } from '../lib/state-directory.mjs';
import { getBridgeConversation } from '../lib/bridge-history.mjs';
import { executeBridgeTool } from '../lib/bridge-service.mjs';
import { publicDelivery } from '../lib/delivery.mjs';


const root = path.resolve(import.meta.dirname, '..');
function fixture(t) {
  const work = path.join(root, 'work'); fs.mkdirSync(work, { recursive: true });
  const homeDir = fs.mkdtempSync(path.join(work, 'state-'));
  t.after(() => fs.rmSync(homeDir, { recursive: true, force: true }));
  const otherState = path.join(homeDir, '.local', 'share', 'another-state');
  const session = createSession({ stateDir: otherState, threadId: 'record-owner', cwd: homeDir });
  const record = recordMessage(session, { id: 'preserved', direction: 'to_claude', message: 'Keep this record.',
    route: { from: { kind: 'codex', id: 'record-owner' }, to: { kind: 'claude', id: 'ae83616c-17ad-427f-8665-bb6e03569c8c' } } }).message;
  return { homeDir, otherState, record };
}

function snapshot(home) {
  return fs.readdirSync(home, { recursive: true, withFileTypes: true }).filter(entry => entry.isFile())
    .map(entry => { const file = path.join(entry.parentPath, entry.name); return [path.relative(home, file), fs.readFileSync(file, 'utf8'), fs.statSync(file).mtimeMs]; }).sort();
}

test('a case-only explicit override on case-sensitive NTFS does not select the default', { skip: process.platform !== 'win32' }, t => {
  const f = fixture(t);
  const destination = defaultStatePath(f.homeDir);
  const share = path.dirname(destination);
  const result = spawnSync('fsutil.exe', ['file', 'SetCaseSensitiveInfo', share, 'enable'], { windowsHide: true });
  if (result.status !== 0) return t.skip('Cannot enable per-directory case sensitivity on this test volume');
  const configured = path.join(share, 'GotContext-Bridge');
  fs.mkdirSync(configured);
  // Some Windows/volume combinations treat Win32 opens as case insensitive even
  // with the directory flag set. That is an alias, not two distinct paths.
  if (fs.existsSync(destination)) return t.skip('Win32 still resolves the case-only path on this test volume');
  const env = { GOTCONTEXT_BRIDGE_STATE_DIR: configured };
  for (let call = 0; call < 2; call++) assert.equal(defaultStateDir({ homeDir: f.homeDir, env }), configured);
  assert.ok(fs.existsSync(f.otherState));
  assert.equal(fs.existsSync(destination), false);
});

test('an existing Windows case alias selects the exact same real default', { skip: process.platform !== 'win32' }, t => {
  const f = fixture(t);
  const destination = defaultStatePath(f.homeDir);
  const configured = path.join(path.dirname(destination), 'GotContext-Bridge');
  fs.renameSync(f.otherState, destination);
  if (!fs.existsSync(configured)) return t.skip('The test volume does not resolve a case alias');
  const env = { GOTCONTEXT_BRIDGE_STATE_DIR: configured };
  assert.equal(defaultStateDir({ homeDir: f.homeDir, env }), destination);
});

test('Unicode case folding does not redirect a different explicit state directory', { skip: process.platform !== 'win32' }, t => {
  const f = fixture(t);
  const homeDir = path.join(f.homeDir, 'İ-home');
  fs.mkdirSync(homeDir);
  fs.renameSync(path.join(f.homeDir, '.local'), path.join(homeDir, '.local'));
  const configured = defaultStatePath(path.join(f.homeDir, 'i̇-home'));
  fs.mkdirSync(configured, { recursive: true });
  const destination = defaultStatePath(homeDir);
  assert.equal(configured.toLowerCase(), destination.toLowerCase());
  assert.equal(fs.existsSync(destination), false);
  const env = { GOTCONTEXT_BRIDGE_STATE_DIR: configured };
  assert.equal(defaultStateDir({ homeDir, env }), configured);
  fs.mkdirSync(destination);
  assert.equal(defaultStateDir({ homeDir, env }), configured);
});

test('an explicit state junction resolves to one target for the writer and history reader', async t => {
  const f = fixture(t);
  const alias = path.join(f.homeDir, 'state-alias');
  fs.symlinkSync(f.otherState, alias, process.platform === 'win32' ? 'junction' : 'dir');
  const stateDir = defaultStateDir({ homeDir: f.homeDir, env: { GOTCONTEXT_BRIDGE_STATE_DIR: alias } });
  assert.equal(stateDir, f.otherState);
  assert.equal(resolveStateDirectory(alias), stateDir);
  const sessionId = '57d26635-4071-4ce2-9d75-1c882e9534ea';
  const session = getSession({ stateDir, threadId: 'record-owner' });
  recordMessage(session, { id: 'through-alias', direction: 'to_claude', message: 'History is visible.',
    route: { from: { kind: 'codex', id: 'record-owner' }, to: { kind: 'claude', id: sessionId } } });
  const page = await getBridgeConversation({ stateDir, ownerThreadId: 'record-owner', sessionId });
  assert.deepEqual(page.messages.map(message => message.id), ['through-alias']);
  assert.deepEqual(page.warnings, []);
});

test('Windows privacy diagnostic warns on inherited read access without changing ACLs', { skip: process.platform !== 'win32' }, async t => {
  const f = fixture(t);
  const parent = path.join(f.homeDir, 'shared-parent');
  fs.mkdirSync(parent);
  const options = { encoding: 'utf8', windowsHide: true };
  const grant = spawnSync('icacls.exe', [parent, '/grant', '*S-1-5-32-545:(OI)(CI)(RX)'], options);
  assert.equal(grant.status, 0);
  const directory = path.join(parent, 'state');
  // Exercise the real ACL result independently of the doctor's shorter interactive budget:
  // on a loaded host, an honest timeout is inconclusive, not evidence of a missing grant.
  const probe = () => stateDirectoryPrivacyWarning(directory, { timeoutMs: 15_000 });
  assert.match(await probe(), /may grant other accounts access.*private per-user/);
  fs.mkdirSync(directory);
  const before = spawnSync('icacls.exe', [directory], options);
  assert.equal(before.status, 0);
  const warning = await probe();
  assert.match(warning, /may grant other accounts access.*private per-user/);
  assert.ok(!warning.includes(f.homeDir));
  assert.equal(spawnSync('icacls.exe', [directory], options).stdout, before.stdout);

  // A real private DACL is clear; inability to inspect is not clear. Only the fixture changes the ACL.
  // Read the token SID directly. PATH may select a Unix whoami, and account names are localized.
  const powershell = path.join(process.env.SystemRoot, 'System32/WindowsPowerShell/v1.0/powershell.exe');
  const identity = spawnSync(powershell, ['-NoProfile', '-NonInteractive', '-Command',
    '[Console]::Write([Security.Principal.WindowsIdentity]::GetCurrent().User.Value)'], options);
  assert.ifError(identity.error);
  assert.equal(identity.status, 0, 'could not read the fixture process token');
  const sid = identity.stdout.trim();
  assert.ok(/^S-1-\d+(?:-\d+)+$/.test(sid), 'the fixture process token did not return a SID');
  const protect = spawnSync('icacls.exe', [directory, '/inheritance:r', '/grant:r', `*${sid}:(OI)(CI)(F)`], options);
  assert.equal(protect.status, 0);
  assert.equal(await probe(), undefined);
  const file = path.join(directory, 'not-a-directory'); fs.writeFileSync(file, '');
  assert.match(await stateDirectoryPrivacyWarning(file), /could not verify.*state path could not be resolved/i);
});

test('list_deliveries never registers a Desktop caller or mutates records', async t => {
  const f = fixture(t);
  const before = snapshot(f.homeDir);
  const context = { stateDir: f.otherState, metadata: { threadId: 'record-owner' },
    env: { CODEX_APP_TOOLS_PIPE_PATH: process.platform === 'win32' ? '\\\\.\\pipe\\never-opened' : '/tmp/never-opened.sock' } };
  const result = await executeBridgeTool('list_deliveries', { limit: 1 }, context);
  assert.deepEqual(Object.keys(result).sort(), ['application', 'deliveries', 'sender_id']);
  assert.equal(result.deliveries[0].message_id, 'preserved');
  assert.deepEqual(snapshot(f.homeDir), before);
  assert.equal(fs.existsSync(path.join(f.otherState, 'codex-host.json')), false);
  const empty = path.join(f.homeDir, 'empty-state');
  assert.deepEqual((await executeBridgeTool('list_deliveries', {}, { ...context, stateDir: empty })).deliveries, []);
  assert.equal(fs.existsSync(empty), false);
});

test('public deliveries expose only the stable shape and turn legacy errors into text', () => {
  const record = { id: 'm', route: { from: { kind: 'claude', id: 'c' }, to: { kind: 'codex', id: 'x', host_id: 'ssh:host' } }, message: 'text', status: 'failed', manual: true,
    createdAt: 1, updatedAt: 2, error: { message: 'Readable failure', code: 42 }, pairId: 'private', senderPid: 5, fingerprint: 'private', receipt: {}, direction: 'to_codex' };
  assert.deepEqual(publicDelivery(record), { message_id: 'm', from: { app: 'claude', id: 'c' }, to: { app: 'codex', id: 'x', host_id: 'ssh:host' }, message: 'text', status: 'failed', manual: true,
    retry: 'inspect', created_at: 1, updated_at: 2, error: 'Readable failure' });
  const refused = publicDelivery({ ...record, reason: 'target_unavailable' });
  assert.deepEqual([refused.reason, typeof refused.retry], ['target_unavailable', 'string']);
  for (const error of [42, false, [], { code: 42 }]) assert.equal(typeof publicDelivery({ ...record, error }).error, 'string');
});
