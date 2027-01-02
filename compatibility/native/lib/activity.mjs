// Status board: what each conversation is working on, written by the apps' own hooks and read by
// list_activity. One small owner-only file per conversation. It never holds file contents, replies or
// message text beyond one redacted line of the user's request.
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { sanitizeSingleLine } from './peer-framing.mjs';
import { releaseResource } from './resources.mjs';
import { ensureStateDirectory } from './state-directory.mjs';
import { readBoundedJson, replaceTextSync } from './state-files.mjs';
import { withStateLock } from './state-lock.mjs';

const MAX_BYTES = 64 * 1024, MAX_FILES = 20, MAX_SUBAGENTS = 10, MAX_PLAN_BYTES = 1024 * 1024;
const KEEP_MS = 7 * 24 * 3600_000;
export const VISIBLE_MS = 24 * 3600_000;
export const OVERLAP_MS = 3600_000;
/** A crashed app sends no closing event, so an old "working" says nothing. */
const UNKNOWN_MS = 2 * 3600_000;
export const ACTIVITY_STATES = Object.freeze(['working', 'waiting', 'idle', 'unknown']);
export const activityOff = env => /^(off|0|false)$/i.test(env.GOTCONTEXT_BRIDGE_ACTIVITY ?? '');

const PLAN = /(?:^|\/)(?:\.wayfinder\/.+|docs\/superpowers\/(?:plans|specs)\/.+|\.build\/[^/]+\/.+|\.claude\/plans\/.+|plans?\/[^/]+|PLAN|implementation_plan)\.md$/i;
const SECRET = /\b(?:sk|pk|rk|ghp|gho|ghs|github_pat|glpat|xox[a-z]|hf|AKIA|AIza)[-_A-Za-z0-9]{10,}|\beyJ[\w-]+\.[\w-]+(?:\.[\w-]+)?|\bBearer\s+\S+|\bBasic\s+[\w+/.=~-]{8,}\S*|(?<=:\/\/)\S+@|\b(?=[A-Za-z0-9+/_-]*\d)(?=[A-Za-z0-9+/_-]*[A-Za-z])[A-Za-z0-9+/_-]{40,}={0,2}|((?:password|passwd|pwd|secret|token|api[_-]?key)["']?\s*[:=]\s*)(?:(?:"(?:\\.|[^"\\])*"?|'(?:\\.|[^'\\])*'?)\S*|\S+)/gi;
// Only the start is kept, and the pattern is slow on long unbroken text, so the rest is dropped first.
// The word at the cut goes too: half a credential no longer looks like one.
const start = text => (text.length > 4096 ? text.slice(0, 4096).replace(/\S+$/, '') : text);
const oneLine = (value, max) => sanitizeSingleLine(start(String(value ?? '')).replace(SECRET, (_, label) => `${label ?? ''}[redacted]`), max, '');
const object = value => value !== null && typeof value === 'object' && !Array.isArray(value);
const slashes = file => file.replace(/\\/g, '/');
/** Opening a network or device path can send the user's Windows credentials to another machine. */
const localPath = file => !/^[\\/]{2}/.test(file);
/** The same for every link on the way to it. realpath would already have contacted the other machine. */
function reachesOnlyLocal(file, hops = 0) {
  if (!localPath(file) || hops > 8) return false;
  const full = path.resolve(file), { root } = path.parse(full);
  if (!localPath(full)) return false;
  const parts = full.slice(root.length).split(path.sep).filter(Boolean);
  for (let index = 0, at = root; index < parts.length; index++) {
    const parent = at;
    at = path.join(at, parts[index]);
    let link;
    try { if (!fs.lstatSync(at).isSymbolicLink()) continue; link = fs.readlinkSync(at); }
    catch (error) { return error.code === 'ENOENT'; }
    return localPath(link) && reachesOnlyLocal(path.join(path.resolve(parent, link), ...parts.slice(index + 1)), hops + 1);
  }
  return true;
}
const readSmall = file => { if (!reachesOnlyLocal(file) || fs.statSync(file).size > 4096) throw invalid(); return fs.readFileSync(file, 'utf8'); };
const fileKey = file => (process.platform === 'win32' ? slashes(file).toLowerCase() : file);

const rootOf = stateDir => path.join(stateDir, 'activity');
const folderOf = (stateDir, app, id) => path.join(rootOf(stateDir), crypto.createHash('sha256').update(`${app}:${id}`).digest('hex'));
const invalid = () => new Error('Unreadable activity record.');
const validRecord = value => {
  if (!object(value) || typeof value.app !== 'string' || typeof value.id !== 'string' || !Number.isSafeInteger(value.updated_at) ||
      !Array.isArray(value.files) || !Array.isArray(value.subagents) ||
      ![...value.files, ...value.subagents].every(object) || !value.files.every(file => typeof file.path === 'string')) throw invalid();
  return value;
};
const load = folder => readBoundedJson(path.join(folder, 'state.json'), MAX_BYTES, { invalid, validate: validRecord });

/** The changed or read paths in a tool call: Claude and Antigravity name one; a Codex patch lists its own. */
function toolPaths(input, cwd) {
  if (typeof input === 'string') { try { input = JSON.parse(input); } catch { input = { patch: input }; } }
  if (!object(input)) return [];
  const direct = ['file_path', 'notebook_path', 'TargetFile', 'AbsolutePath', 'filePath', 'path', 'Path'].map(key => input[key]).find(value => typeof value === 'string' && value);
  const patch = [input.command, input.patch, input.input].flat().filter(value => typeof value === 'string').join('\n');
  const listed = [...patch.matchAll(/^\*\*\* (?:Add|Update|Delete) File: (.+)$/gm)].map(match => match[1].trim());
  return [...(direct ? [direct] : []), ...listed].filter(file => file.length <= 1024)
    .map(file => path.resolve(cwd || '.', file));
}

function planAt(file, now) {
  let version;
  try { if (reachesOnlyLocal(file) && fs.statSync(file).size <= MAX_PLAN_BYTES) version = crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex').slice(0, 12); } catch { /* not written yet */ }
  return { path: file, ...(version ? { version } : {}), at: now };
}

/** The part of a hook payload the board needs, in one shape for all apps; undefined when it has none. */
export function readHook(app, payload) {
  if (!object(payload)) return undefined;
  const id = payload.session_id ?? payload.conversationId ?? payload.conversation_id;
  if (typeof id !== 'string' || !id.trim() || id.length > 512) return undefined;
  const call = payload.toolCall ?? payload.tool_call;
  // Antigravity runs a subagent as a conversation of its own that names the one it belongs to.
  const root = payload.rootConversationId;
  const child = typeof root === 'string' && root && root.length <= 512 && root !== id;
  return {
    app, id: child ? root : id, cwd: [payload.cwd, payload.workspacePaths?.[0]].find(value => typeof value === 'string' && value) ?? '',
    prompt: payload.prompt ?? payload.lastUserInput, model: typeof payload.model === 'string' ? payload.model : payload.model?.id ?? payload.modelName,
    tool: call?.name ?? payload.tool_name ?? payload.toolName, input: call?.args ?? call?.arguments ?? payload.tool_input ?? payload.toolInput,
    response: payload.tool_response ?? payload.result, failed: Boolean(payload.error),
    agentId: child ? id : payload.agent_id, agentType: payload.agent_type, child,
    event: payload.hook_event_name ?? payload.hookEventName,
  };
}

const OPENING_EVENTS = new Set(['SessionStart', 'UserPromptSubmit', 'PreInvocation']);
const CHILD_EVENTS = { SessionStart: 'SubagentStart', PreInvocation: 'SubagentStart', Stop: 'SubagentStop' };

function putSubagent(record, id, fields) {
  const known = record.subagents.find(agent => agent.id === id);
  if (known) Object.assign(known, fields);
  else record.subagents = [{ id: id.slice(0, 200), type: '', ...fields }, ...record.subagents].slice(0, MAX_SUBAGENTS);
}

function apply(record, hook, now) {
  const { tool, agentId } = hook;
  const event = hook.child ? CHILD_EVENTS[hook.event] ?? hook.event : hook.event;
  // A subagent reports under its parent's conversation; its own prompt and end are not the parent's.
  if (hook.cwd && (!agentId || !record.cwd)) record.cwd = hook.cwd.slice(0, 1024);
  if (hook.model && !agentId) record.model = oneLine(hook.model, 80);
  if (event === 'UserPromptSubmit' || event === 'PreInvocation') {
    if (agentId) return;
    record.state = 'working';
    // Injected notices and bridge messages open with a tag or header; they are not the user's request.
    if (typeof hook.prompt === 'string' && hook.prompt.trim() && !/^\s*(?:<|\[(?:From|User sent from) )/.test(hook.prompt)) record.task = oneLine(hook.prompt, 160);
  } else if (event === 'Stop' && !agentId) record.state = 'idle';
  else if (event === 'Notification') record.state = 'waiting';
  else if (event === 'SubagentStart' || event === 'SubagentStop') {
    if (typeof agentId !== 'string') return;
    putSubagent(record, agentId, { state: event === 'SubagentStart' ? 'working' : 'done', at: now, ...(hook.agentType ? { type: oneLine(hook.agentType, 80) } : {}) });
  } else if (event === 'PostToolUse' || event === 'PreToolUse') {
    if (tool === 'Skill') { record.skill = oneLine(hook.input?.skill, 80); return; }
    if (tool === 'Agent' || tool === 'Task') {
      const agent = record.subagents.find(entry => entry.id === hook.response?.agentId);
      if (agent) agent.task = oneLine(hook.input?.description, 120);
      return;
    }
    if (tool === 'invoke_subagent') {
      const id = typeof hook.response === 'string' && hook.response.match(/"conversationId":\s*"([\w-]{1,200})"/)?.[1];
      if (id) putSubagent(record, id, { state: 'working', at: now, type: oneLine(hook.input?.TypeName, 80), task: oneLine(hook.input?.Role ?? hook.input?.Prompt, 120) });
      return;
    }
    if (hook.failed) return;
    const paths = toolPaths(hook.input, hook.cwd);
    const plan = paths.find(file => PLAN.test(slashes(file)));
    if (plan) record.plan = planAt(plan, now);
    if (tool === 'Read') return;
    const keys = new Set(paths.map(fileKey));
    record.files = [...paths.map(file => ({ path: file, at: now })), ...record.files.filter(file => !keys.has(fileKey(file.path)))].slice(0, MAX_FILES);
  }
}

/** The conversation may have been resumed meanwhile, and then the folder holds its new record. */
const removeIfEmpty = folder => { try { fs.rmdirSync(folder); } catch { /* in use, or already gone */ } };
function removeFolder(folder) { fs.rmSync(folder, { recursive: true, force: true }); }

function folders(stateDir) {
  try { return fs.readdirSync(rootOf(stateDir), { withFileTypes: true }).filter(entry => entry.isDirectory() && /^[a-f0-9]{64}$/.test(entry.name)).map(entry => path.join(rootOf(stateDir), entry.name)); }
  catch (error) { if (error.code === 'ENOENT') return []; throw error; }
}

export function recordActivity(stateDir, hook, now = Date.now()) {
  const folder = folderOf(stateDir, hook.app, hook.id), file = path.join(folder, 'state.json');
  const locked = callback => withStateLock(folder, callback, { probe: () => null }); // no process start time: reading it costs every hook a quarter second
  if (hook.event === 'SessionEnd') {
    try { releaseResource(stateDir, { app: hook.app, id: hook.id }); } catch { /* its bookings end on time */ }
    if (!fs.existsSync(folder)) return;
    // Under the lock, so a hook that is still writing cannot put the record back.
    try { locked(() => fs.rmSync(file, { force: true })); } catch { removeFolder(folder); }
    removeIfEmpty(folder);
    return;
  }
  if (hook.event === 'SessionStart') {
    for (const old of folders(stateDir)) {
      try { if (fs.statSync(path.join(old, 'state.json')).mtimeMs < now - KEEP_MS) removeFolder(old); } catch { /* another hook is using it */ }
    }
  }
  if (hook.tool === 'Read' && !toolPaths(hook.input, hook.cwd).some(file => PLAN.test(slashes(file)))) return;
  // A slow hook can finish after its conversation closed, and must not bring the record back.
  const closed = () => !OPENING_EVENTS.has(hook.event) && !fs.existsSync(file);
  if (closed()) return;
  ensureStateDirectory(folder);
  if (locked(() => {
    if (closed()) return true;
    let record;
    try { record = load(folder); } catch { record = { app: hook.app, id: hook.id, cwd: '', state: 'idle', files: [], subagents: [] }; }
    apply(record, hook, now);
    record.updated_at = now;
    replaceTextSync(file, JSON.stringify(record));
    return false;
  })) removeIfEmpty(folder);
}

/** Read the checked-out branch without running git. A worktree's .git is a file naming its real folder. */
function branchOf(cwd) {
  if (!cwd || !reachesOnlyLocal(cwd)) return undefined;
  for (let dir = path.resolve(cwd); ; dir = path.dirname(dir)) {
    try {
      let git = path.join(dir, '.git');
      if (!reachesOnlyLocal(git)) return undefined;
      if (fs.statSync(git).isFile()) {
        const target = readSmall(git).match(/^gitdir: (.+)$/m)?.[1].trim();
        if (!target || !localPath(target)) return undefined;
        git = path.resolve(dir, target);
      }
      const [, branch, commit] = readSmall(path.join(git, 'HEAD')).trim().match(/^(?:ref: refs\/heads\/(.+)|([a-f0-9]{40,64}))$/) ?? [];
      return branch || commit ? { root: dir, branch: oneLine(branch ?? commit.slice(0, 12), 200) } : undefined;
    } catch { /* no repository here; look one folder up */ }
    if (dir === path.dirname(dir)) return undefined;
  }
}

/** Newest first, plus files that two conversations both changed within the last hour. */
export function listActivity(stateDir, { app, limit = 20, now = Date.now() } = {}) {
  const records = [];
  for (const folder of folders(stateDir)) {
    try {
      const record = load(folder);
      if (now - record.updated_at <= VISIBLE_MS) records.push(record);
    } catch { /* closed or being replaced; the board is a hint, not a ledger */ }
  }
  records.sort((a, b) => b.updated_at - a.updated_at);
  const touched = new Map();
  for (const { app: kind, id, files } of records) {
    for (const file of files) {
      if (now - file.at > OVERLAP_MS) continue;
      const entry = touched.get(fileKey(file.path)) ?? { path: file.path, conversations: [] };
      entry.conversations.push({ app: kind, id, at: file.at });
      touched.set(fileKey(file.path), entry);
    }
  }
  return {
    conversations: records.filter(record => app === undefined || record.app === app).slice(0, limit).map(record => {
      const git = branchOf(record.cwd);
      return {
        app: record.app, id: record.id, cwd: record.cwd,
        state: record.state === 'working' && now - record.updated_at > UNKNOWN_MS ? 'unknown' : ACTIVITY_STATES.includes(record.state) ? record.state : 'unknown',
        updated_at: record.updated_at, ...(git ? { worktree: git.root, branch: git.branch } : {}),
        ...Object.fromEntries(['task', 'model', 'skill', 'plan'].filter(key => record[key]).map(key => [key, record[key]])),
        files: record.files, subagents: record.subagents,
      };
    }),
    overlaps: [...touched.values()].filter(entry => entry.conversations.length > 1),
  };
}
