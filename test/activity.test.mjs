import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { listActivity, OVERLAP_MS, readHook, recordActivity, VISIBLE_MS } from '../lib/activity.mjs';
import { cleanBaseEnv } from './fixture-env.mjs';

const hookPath = fileURLToPath(new URL('../hooks/activity.mjs', import.meta.url));

function board(t) {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'bridge-activity-')));
  t.after(() => fs.rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }));
  const stateDir = path.join(root, 'state'), cwd = path.join(root, 'repo');
  fs.mkdirSync(path.join(cwd, '.git'), { recursive: true });
  fs.writeFileSync(path.join(cwd, '.git', 'HEAD'), 'ref: refs/heads/feature/x\n');
  const say = (app, payload, now) => recordActivity(stateDir, readHook(app, { session_id: 's1', cwd, ...payload }), now);
  const list = options => listActivity(stateDir, options);
  return { root, stateDir, cwd, say, list, one: now => list({ now }).conversations[0] };
}

test('a Claude conversation shows its request, state, branch, plan, skill, files and subagents', t => {
  const { cwd, say, one } = board(t);
  const plan = path.join(cwd, 'docs', 'superpowers', 'plans', 'checkout.md');
  fs.mkdirSync(path.dirname(plan), { recursive: true });
  fs.writeFileSync(plan, '# plan');
  say('claude', { hook_event_name: 'UserPromptSubmit', prompt: 'Fix the\nlogin bug' });
  say('claude', { hook_event_name: 'PostToolUse', tool_name: 'Read', tool_input: { file_path: plan } });
  say('claude', { hook_event_name: 'PostToolUse', tool_name: 'Skill', tool_input: { skill: 'unlazy' } });
  say('claude', { hook_event_name: 'PostToolUse', tool_name: 'Edit', tool_input: { file_path: path.join(cwd, 'a.js') } });
  say('claude', { hook_event_name: 'SubagentStart', agent_id: 'sub1', agent_type: 'Explore' });
  say('claude', { hook_event_name: 'PostToolUse', tool_name: 'Agent', tool_input: { description: 'Find callers' }, tool_response: { agentId: 'sub1' } });
  let seen = one();
  assert.equal(seen.task, 'Fix the login bug');
  assert.deepEqual([seen.state, seen.branch, seen.worktree, seen.skill], ['working', 'feature/x', cwd, 'unlazy']);
  assert.equal(seen.plan.path, plan); assert.match(seen.plan.version, /^[a-f0-9]{12}$/);
  assert.deepEqual(seen.files.map(file => path.basename(file.path)), ['a.js'], 'reading a plan is not changing it');
  assert.deepEqual(seen.subagents.map(({ type, task, state }) => [type, task, state]), [['Explore', 'Find callers', 'working']]);
  say('claude', { hook_event_name: 'SubagentStop', agent_id: 'sub1' });
  say('claude', { hook_event_name: 'Stop' });
  seen = one();
  assert.deepEqual([seen.state, seen.subagents[0].state], ['idle', 'done']);
  say('claude', { hook_event_name: 'SessionEnd' });
  assert.equal(one(), undefined);
});

test('a subagent’s own prompt and stop do not change its parent', t => {
  const { say, one } = board(t);
  say('claude', { hook_event_name: 'UserPromptSubmit', prompt: 'parent work' });
  say('claude', { hook_event_name: 'UserPromptSubmit', prompt: 'child work', agent_id: 'sub1' });
  say('claude', { hook_event_name: 'Stop', agent_id: 'sub1' });
  assert.deepEqual([one().task, one().state], ['parent work', 'working']);
});

test('a Codex patch and an Antigravity write report the files they name', t => {
  const { cwd, say, list } = board(t);
  say('codex', { hook_event_name: 'SessionStart' });
  recordActivity(path.join(path.dirname(cwd), 'state'), { ...readHook('antigravity', { conversationId: 'g1' }), event: 'PreInvocation' });
  say('codex', { hook_event_name: 'PostToolUse', tool_name: 'apply_patch',
    tool_input: { command: '*** Begin Patch\n*** Update File: src/a.js\n@@\n*** Add File: src/b.js\n+x\n*** End Patch' } });
  recordActivity(path.join(path.dirname(cwd), 'state'), { ...readHook('antigravity',
    { conversationId: 'g1', workspacePaths: [cwd], toolCall: { name: 'write_file', args: { file_path: path.join(cwd, 'src', 'a.js') } } }), event: 'PreToolUse' });
  const { conversations, overlaps } = list();
  assert.deepEqual(conversations.find(entry => entry.app === 'codex').files.map(file => file.path), [path.join(cwd, 'src', 'a.js'), path.join(cwd, 'src', 'b.js')]);
  assert.deepEqual(overlaps.map(({ path: file, conversations: who }) => [path.basename(file), who.map(entry => entry.app).sort()]), [['a.js', ['antigravity', 'codex']]]);
});

test('overlaps expire, stale work reads as unknown, and old conversations leave the board', t => {
  const { cwd, say, list } = board(t);
  const now = Date.now(), edit = { hook_event_name: 'PostToolUse', tool_name: 'Edit', tool_input: { file_path: path.join(cwd, 'a.js') } };
  say('claude', { hook_event_name: 'UserPromptSubmit', prompt: 'x' }, now);
  say('claude', edit, now);
  say('codex', { hook_event_name: 'SessionStart', session_id: 's2' }, now);
  say('codex', { ...edit, session_id: 's2' }, now);
  assert.equal(list({ now }).overlaps.length, 1);
  assert.equal(list({ now, app: 'codex' }).conversations.length, 1);
  assert.equal(list({ now: now + OVERLAP_MS + 1 }).overlaps.length, 0);
  assert.equal(list({ now: now + 3 * 3600_000 }).conversations.find(entry => entry.app === 'claude').state, 'unknown');
  assert.equal(list({ now: now + VISIBLE_MS + 1 }).conversations.length, 0);
});

test('requests are cut to one line without credentials, and injected text is not a request', t => {
  const { stateDir, say, one } = board(t);
  const secrets = ['sk-ant-api03-abcdefghijklmnop', 'ghp_abcdefghijklmnopqrstuvwxyz0123456789', 'hunter2hunter2', 'eyJhbGciOi.eyJzdWIiOi.c2lnbmF0dXJl'];
  say('claude', { hook_event_name: 'UserPromptSubmit', prompt: `use ${secrets[0]} and ${secrets[1]} password: ${secrets[2]} ${secrets[3]}` });
  assert.match(one().task, /^use \[redacted\] and \[redacted\] password: \[redacted\] \[redacted\]$/);
  say('claude', { hook_event_name: 'UserPromptSubmit', prompt: '<task-notification>done</task-notification>' });
  say('claude', { hook_event_name: 'UserPromptSubmit', prompt: '[From Codex conversation "x"] hi' });
  say('claude', { hook_event_name: 'UserPromptSubmit', prompt: '[User sent from Codex Desktop task "x"] hi' });
  assert.match(one().task, /^use /);
  say('claude', { hook_event_name: 'PostToolUse', tool_name: 'Write', tool_input: { file_path: 'n.txt', content: 'BODY-TEXT' } });
  const stored = fs.readdirSync(path.join(stateDir, 'activity'), { recursive: true }).filter(name => name.endsWith('state.json'))
    .map(name => fs.readFileSync(path.join(stateDir, 'activity', name), 'utf8')).join('');
  for (const text of [...secrets, 'BODY-TEXT']) assert.doesNotMatch(stored, new RegExp(text));
});

test('a hook that finishes after its conversation closed does not bring the record back', t => {
  const { stateDir, cwd, say, list } = board(t);
  say('claude', { hook_event_name: 'UserPromptSubmit', prompt: 'one' });
  say('claude', { hook_event_name: 'SessionEnd' });
  say('claude', { hook_event_name: 'PostToolUse', tool_name: 'Edit', tool_input: { file_path: path.join(cwd, 'a.js') } });
  assert.deepEqual(list().conversations, []);
  assert.deepEqual(fs.readdirSync(path.join(stateDir, 'activity')), []);
  // The same when the conversation closes while the hook waits for the record.
  say('claude', { hook_event_name: 'UserPromptSubmit', prompt: 'two' });
  const exists = fs.existsSync, close = t.mock.method(fs, 'existsSync', file => {
    close.mock.restore();
    const before = exists(file);
    say('claude', { hook_event_name: 'SessionEnd' });
    return before;
  });
  say('claude', { hook_event_name: 'PostToolUse', tool_name: 'Edit', tool_input: { file_path: path.join(cwd, 'a.js') } });
  assert.deepEqual(fs.readdirSync(path.join(stateDir, 'activity')), []);
  // A conversation resumed at the moment its old window closes keeps its new record.
  say('claude', { hook_event_name: 'UserPromptSubmit', prompt: 'three' });
  for (const name of ['rmdirSync', 'rmSync']) {
    const remove = fs[name], resume = t.mock.method(fs, name, (target, ...rest) => {
      if (path.basename(path.dirname(target)) === 'activity') { resume.mock.restore(); say('claude', { hook_event_name: 'UserPromptSubmit', prompt: 'resumed' }); }
      return remove(target, ...rest);
    });
  }
  say('claude', { hook_event_name: 'SessionEnd' });
  assert.equal(list().conversations[0]?.task, 'resumed');
});

test('a huge pasted request does not hold up the prompt', t => {
  const { say, one } = board(t);
  const started = performance.now();
  say('claude', { hook_event_name: 'UserPromptSubmit', prompt: `fix this ${'a-'.repeat(40_000)}` });
  assert.ok(performance.now() - started < 2000);
  assert.match(one().task, /^fix this/);
  say('claude', { hook_event_name: 'UserPromptSubmit', prompt: `fix${' '.repeat(4072)}https://bob:hunter2secretpw9@host/x` });
  assert.equal(one().task, 'fix', 'a credential cut in half is dropped, not shown');
});

test('a damaged record is skipped and replaced', t => {
  const { stateDir, say, list } = board(t);
  say('claude', { hook_event_name: 'UserPromptSubmit', prompt: 'one' });
  const [folder] = fs.readdirSync(path.join(stateDir, 'activity'));
  fs.writeFileSync(path.join(stateDir, 'activity', folder, 'state.json'), '{"app":"claude","files":[null]}');
  assert.deepEqual(list().conversations, []);
  say('claude', { hook_event_name: 'UserPromptSubmit', prompt: 'two' });
  assert.equal(list().conversations[0].task, 'two');
});

test('the hook records from stdin, honors the off switch, and never fails or blocks the app', t => {
  const { root, stateDir, cwd, list } = board(t);
  const run = (args, input, env = {}) => {
    const result = spawnSync(process.execPath, [hookPath, ...args], { input, encoding: 'utf8', windowsHide: true, timeout: 20_000,
      env: cleanBaseEnv(root, { GOTCONTEXT_BRIDGE_STATE_DIR: stateDir, ...env }) });
    assert.equal(result.status, 0, result.stderr); assert.equal(result.stderr, '');
    return result.stdout;
  };
  const prompt = JSON.stringify({ hook_event_name: 'UserPromptSubmit', session_id: 's1', cwd, prompt: 'hello' });
  assert.equal(run(['claude'], prompt, { GOTCONTEXT_BRIDGE_ACTIVITY: 'off' }), '{}\n');
  assert.deepEqual(list().conversations, []);
  assert.equal(run(['claude'], prompt), '{}\n');
  assert.equal(list().conversations[0].task, 'hello');
  assert.equal(run(['claude'], 'not json'), '{}\n');
  run(['--event=SessionStart', 'antigravity'], JSON.stringify({ conversationId: 'g1' }));
  // Antigravity treats PreToolUse output as a permission decision, so the board must stay silent there.
  assert.equal(run(['--event=PreToolUse', 'antigravity'], JSON.stringify({ conversationId: 'g1', toolCall: { name: 'write_file', args: { file_path: path.join(cwd, 'z.js') } } })), '');
  assert.equal(run(['--event=PreToolUse', 'antigravity'], 'not json'), '');
  assert.equal(path.basename(list({ app: 'antigravity' }).conversations[0].files[0].path), 'z.js');
});

test('credentials in URLs, headers and quoted values are removed', t => {
  const { say, one } = board(t);
  for (const [prompt, kept] of [['clone https://bob:pa55word@git.example.com/x now', 'clone https://[redacted]git.example.com/x now'],
    ['clone https://bob:p/a@ss@git.example.com/x now', 'clone https://[redacted]git.example.com/x now'],
    ['use Bearer ab~cd!ef now', 'use [redacted] now'], ['password="a\\"b c"tail ok', 'password=[redacted] ok'],
    ['send Authorization: Basic Ym9iOnBhNTV3b3Jk please', 'send Authorization: [redacted] please'],
    ['set {"password": "two words"} there', 'set {"password": [redacted] there'], ["token='a b' ok", 'token=[redacted] ok'], ['a Basic plan', 'a Basic plan']]) {
    say('claude', { hook_event_name: 'UserPromptSubmit', prompt });
    assert.equal(one().task, kept);
  }
});

test('a .git file cannot point the board at a network path or an unrelated file', t => {
  const { say, one, cwd } = board(t);
  const opened = [], real = fs.statSync;
  t.mock.method(fs, 'statSync', (file, ...rest) => { opened.push(String(file)); return real(file, ...rest); });
  for (const gitdir of ['//attacker.example/share', '\\\\attacker.example\\share', '\\\\?\\UNC\\attacker.example\\share']) {
    fs.rmSync(path.join(cwd, '.git'), { recursive: true, force: true });
    fs.writeFileSync(path.join(cwd, '.git'), `gitdir: ${gitdir}\n`);
    say('claude', { hook_event_name: 'UserPromptSubmit', prompt: 'x' });
    assert.equal(one().branch, undefined);
  }
  fs.rmSync(path.join(cwd, '.git'), { recursive: true, force: true });
  const lstat = fs.lstatSync, git = path.join(cwd, '.git'); // creating a real network link needs admin rights
  t.mock.method(fs, 'lstatSync', (file, ...rest) => (String(file) === git ? { isSymbolicLink: () => true } : lstat(file, ...rest)));
  t.mock.method(fs, 'readlinkSync', () => '\\\\attacker.example\\share');
  opened.length = 0;
  say('claude', { hook_event_name: 'UserPromptSubmit', prompt: 'x' });
  assert.equal(one().branch, undefined); assert.equal(opened.includes(git), false, 'the link is refused before it is followed');
  t.mock.restoreAll();
  assert.equal(opened.some(file => file.includes('attacker')), false);
  fs.mkdirSync(path.join(cwd, 'other')); fs.writeFileSync(path.join(cwd, 'other', 'HEAD'), 'private text');
  fs.writeFileSync(path.join(cwd, '.git'), 'gitdir: other\n');
  assert.equal(one().branch, undefined);
});

test('an Antigravity conversation shows its request, model, files and subagents under the parent', t => {
  const { cwd, say, one, list } = board(t);
  const agy = (hookEventName, extra = {}) => say('antigravity', { session_id: undefined, conversationId: 'parent', rootConversationId: 'parent',
    hookEventName, lastUserInput: 'Fix the login bug', modelName: 'gemini-4-neon-medium', workspacePaths: [cwd], ...extra });
  const child = { conversationId: 'child', lastUserInput: '' };
  const edit = (name, error = '') => ({ error, toolCall: { name: 'edit_file', args: { Path: path.join(cwd, name), Target: 'a', Replacement: 'b' } } });
  agy('SessionStart');
  agy('PreInvocation');
  agy('PostToolUse', edit('a.js'));
  agy('PostToolUse', edit('refused.js', 'no such text'));
  agy('PostToolUse', { toolCall: { name: 'invoke_subagent', args: { Role: 'File Reader', TypeName: 'research', Prompt: 'Read it' } },
    result: 'Created the following subagent:\n{\n  "conversationId": "child"\n}' });
  agy('SessionStart', child);
  agy('PreInvocation', child);
  agy('PostToolUse', { ...child, ...edit('b.js') });
  agy('Stop', { fullyIdle: false });
  let seen = one();
  assert.deepEqual([seen.id, seen.task, seen.model, seen.state], ['parent', 'Fix the login bug', 'gemini-4-neon-medium', 'idle'], 'a background command keeps fullyIdle false, so it cannot mean working');
  assert.deepEqual(seen.files.map(file => path.basename(file.path)), ['b.js', 'a.js']);
  assert.deepEqual(seen.subagents.map(({ id, type, task, state }) => [id, type, task, state]), [['child', 'research', 'File Reader', 'working']]);
  agy('Stop', { ...child, fullyIdle: true });
  assert.equal(one().subagents[0].state, 'done');
  agy('PreInvocation', child);
  assert.equal(one().subagents[0].state, 'working', 'a finished subagent can be resumed');
  agy('Stop', { ...child, fullyIdle: true });
  agy('Stop', { fullyIdle: true });
  seen = one();
  assert.deepEqual([seen.state, seen.subagents[0].state, list().conversations.length], ['idle', 'done', 1]);
});

test('the Antigravity caller hook also writes the status board, once per model call', t => {
  const { root, stateDir, cwd, one, list } = board(t);
  fs.mkdirSync(stateDir, { recursive: true });
  const callerPath = fileURLToPath(new URL('../hooks/antigravity-caller.mjs', import.meta.url));
  const run = (args, payload, env = {}) => spawnSync(process.execPath, [callerPath, ...args], { encoding: 'utf8', input: JSON.stringify(payload),
    env: cleanBaseEnv(root, { GOTCONTEXT_BRIDGE_STATE_DIR: stateDir, GOTCONTEXT_BRIDGE_ANTIGRAVITY_HOST: 'off', ...env }) });
  const payload = { conversationId: 'parent', rootConversationId: 'parent', workspacePaths: [cwd], lastUserInput: 'Fix the login bug' };
  run([], payload);
  assert.equal(list().conversations.length, 0, 'an older hooks.json has its own activity hook');
  const ran = run(['--event=PreInvocation'], payload);
  assert.equal(ran.status, 0); assert.doesNotThrow(() => JSON.parse(ran.stdout));
  assert.deepEqual([one().id, one().task, one().state], ['parent', 'Fix the login bug', 'working']);
  run(['--event=PreInvocation'], { ...payload, lastUserInput: `Second job ${'x'.repeat(2.5 * 1024 * 1024)}` });
  assert.match(one().task, /^Second job/, 'a long prompt still reaches the board');
  run(['--event=PreInvocation'], { ...payload, conversationId: 'child', lastUserInput: '' });
  assert.deepEqual(one().subagents.map(({ id, state }) => [id, state]), [['child', 'working']]);
  run(['--event=PreInvocation'], { ...payload, conversationId: 'other', rootConversationId: 'other' }, { GOTCONTEXT_BRIDGE_ACTIVITY: 'off' });
  assert.equal(list().conversations.length, 1);
});
