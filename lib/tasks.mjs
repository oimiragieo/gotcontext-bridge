// Links between messages, in the vocabulary of the A2A protocol (https://a2a-protocol.org):
// a message can answer an earlier one, state where that task stands, belong to a shared
// context, and point at artifacts. Nothing extra is stored: each link lives on the message's own
// delivery record, and a task's state is derived from the two conversations' records.
import { failure } from './outcome.mjs';
import { quoted, sanitizeSingleLine } from './peer-framing.mjs';

export const TASK_STATES = Object.freeze(['working', 'input_required', 'completed', 'failed', 'rejected', 'canceled']);
export const TERMINAL_STATES = new Set(['completed', 'failed', 'rejected', 'canceled']);
const ALL_ROWS = Number.MAX_SAFE_INTEGER;

// Two agents can answer each other without end, and every message costs both a model turn. Limits on each
// direction between two chats also stop a circle of several. The daily one catches slow exchanges.
const HOUR_MS = 60 * 60_000;
export const SEND_LIMITS = Object.freeze([{ count: 30, ms: HOUR_MS, span: 'an hour' }, { count: 100, ms: 24 * HOUR_MS, span: '24 hours' }]);

/** What list_tasks can report: the stated states, plus the two that need no statement. */
export const REPORTED_STATES = Object.freeze(['submitted', 'uncertain', 'answered', ...TASK_STATES]);

/** The ledger that holds an endpoint's outgoing messages. */
export const ledgerIdOf = ({ kind, id }) => (kind === 'codex' ? id : `${kind}:${id}`);
const same = (a, b) => a?.kind === b?.kind && a?.id === b?.id;
const between = (row, a, b) => (same(row.route?.from, a) && same(row.route?.to, b)) || (same(row.route?.from, b) && same(row.route?.to, a));
const refuse = text => failure(`${text} Nothing was sent.`, 'invalid_argument');

/** First terminal state wins, because a finished task never restarts; otherwise the newest state. */
function currentState(rows) {
  const stated = rows.filter(row => row.status === 'submitted' && row.task?.state).sort((a, b) => a.createdAt - b.createdAt);
  return stated.find(row => TERMINAL_STATES.has(row.task.state)) ?? stated.at(-1);
}

/**
 * Validate the A2A fields of one send against the recorded messages, before anything is reserved.
 * `read(endpoint, selection)` returns that endpoint's outgoing rows. Returns the `task` to record.
 */
export async function resolveTask(args, { from, to }, read) {
  const { in_reply_to: inReplyTo, task_state: state, artifacts } = args;
  let contextId = args.context_id;
  const files = artifacts?.length ? { artifacts: artifacts.map(({ name, uri, version }) => ({ name, uri, ...(version === undefined ? {} : { version }) })) } : {};
  if (inReplyTo === undefined) {
    if (state !== undefined) throw refuse('task_state describes an earlier message, so it needs in_reply_to.');
    return contextId === undefined && !artifacts?.length ? undefined : { ...(contextId === undefined ? {} : { contextId }), ...files };
  }
  if (to.host_id) throw refuse('in_reply_to is unavailable over SSH, because the other host’s records cannot be checked here.');
  const find = async id => {
    for (const side of [to, from]) {
      const row = (await read(side, { limit: 100, messageId: id })).find(entry => entry.status !== 'failed' && between(entry, from, to));
      if (row) return row;
    }
    return undefined;
  };
  const parent = await find(inReplyTo);
  if (!parent) throw refuse(`No recorded message ${quoted(inReplyTo)} exists between this conversation and the target. Copy the bridge message ID from the header you are answering.`);
  const id = parent.task?.id ?? parent.id;
  const root = id === parent.id ? parent : await find(id);
  if (!root) throw refuse('The message that started this task is no longer recorded.');
  const requester = same(root.route.from, from);
  if (requester && state !== undefined && state !== 'canceled') throw refuse('This conversation asked for the task, so it may only cancel it. The recipient reports the other states.');
  if (!requester && state === 'canceled') throw refuse('Only the conversation that asked may cancel. Use rejected or failed.');
  const history = [...await read(to, { limit: ALL_ROWS }), ...await read(from, { limit: ALL_ROWS })]
    .filter(row => row.task?.id === id && row.id !== args.message_id && between(row, from, to));
  // shortcut: two sends at the same instant can both finish a task; the first one recorded wins when read.
  const now = currentState(history);
  if (now && TERMINAL_STATES.has(now.task.state)) {
    throw refuse(`This task is already ${now.task.state}. Start a new one without in_reply_to; reuse context_id to keep them grouped.`);
  }
  const inherited = parent.task?.contextId ?? root.task?.contextId;
  if (contextId !== undefined && inherited !== undefined && contextId !== inherited) throw refuse('context_id differs from the message being answered.');
  contextId ??= inherited;
  return { id, inReplyTo, ...(state === undefined ? {} : { state }), ...(contextId === undefined ? {} : { contextId }), ...files };
}

/** Whether either side has already reached the other. */
export async function hadContact({ from, to }, read) {
  for (const side of [from, to]) {
    if (side.host_id) continue;
    if ((await read(side, { limit: ALL_ROWS })).some(row => row.status === 'submitted' && between(row, from, to))) return true;
  }
  return false;
}

/** The limit an agent has used up for one recipient, if any. What the user typed in the panel is not counted. */
export function reachedLimit(rows, to, now = Date.now()) {
  const sent = rows.filter(row => same(row?.route?.to, to) && !row.manual && row.status !== 'failed' && row.createdAt <= now);
  return SEND_LIMITS.find(({ count, ms }) => sent.filter(row => row.createdAt > now - ms).length >= count);
}

/** Refuse one more message in an exchange that looks like a loop. Runs under the ledger lock, so sends made together all count. */
export function checkLoop(rows, to) {
  const limit = reachedLimit(rows, to);
  if (limit) throw failure(`Nothing was sent. This conversation has sent that one ${limit.count} messages within ${limit.span}, which can mean two agents keep answering each other. Stop and tell the user. Sending works again once enough of those messages are older than that.`, 'too_many_messages');
}

/** One bridge-authored line for the recipient. Every value is quoted, so it cannot end the line. */
export function taskLine(task) {
  if (!task) return '';
  const parts = [];
  if (task.inReplyTo) parts.push(`Answers ${quoted(task.inReplyTo)}, task ${quoted(task.id)}${task.state ? `, state ${task.state} (the sender’s claim)` : ''}.${TERMINAL_STATES.has(task.state) ? ' No answer is needed.' : ''}`);
  if (task.contextId) parts.push(`Context ${quoted(task.contextId)}.`);
  if (task.artifacts) parts.push(`Artifacts named by the sender: ${task.artifacts.map(file => `${quoted(file.name)} at ${quoted(file.uri)}${file.version ? ` version ${quoted(file.version)}` : ''}`).join('; ')}.`);
  return parts.join(' ');
}

export const publicTask = task => ({
  ...(task.id === undefined ? {} : { task_id: task.id, in_reply_to: task.inReplyTo }),
  ...(task.state === undefined ? {} : { state: task.state }),
  ...(task.contextId === undefined ? {} : { context_id: task.contextId }),
  ...(task.artifacts === undefined ? {} : { artifacts: task.artifacts }),
});

/** Tasks this conversation asked for, newest first, with the state its recipients last reported. */
export async function listTasks({ self, taskId, contextId, limit = 20 }, read) {
  const mine = await read(self, { limit: ALL_ROWS });
  const roots = mine.filter(row => row.status !== 'failed' && row.task?.id === undefined &&
    (taskId === undefined || row.id === taskId) && (contextId === undefined || row.task?.contextId === contextId)).slice(0, limit);
  const issues = [], replies = new Map();
  for (const { route: { to } } of roots) {
    const key = ledgerIdOf(to);
    if (replies.has(key) || to.host_id) continue;
    try { replies.set(key, await read(to, { limit: ALL_ROWS })); }
    catch { replies.set(key, []); issues.push({ source: 'ledger', reason: 'state_unavailable' }); }
  }
  const tasks = roots.map(root => {
    const { to } = root.route;
    const linked = (replies.get(ledgerIdOf(to)) ?? []).filter(row => row.status === 'submitted' && row.task?.id === root.id && same(row.route?.to, self))
      .sort((a, b) => b.createdAt - a.createdAt);
    const latest = currentState([...linked, ...mine.filter(row => row.task?.id === root.id)]);
    // A follow-up from here answers a request for input, so the task waits on the recipient again.
    const askedSince = reply => mine.some(row => row.status === 'submitted' && row.task?.id === root.id && row.createdAt > reply.createdAt);
    const resumed = latest?.task.state === 'input_required' && askedSince(latest);
    const last = linked[0];
    const state = latest && !resumed ? latest.task.state : last && !(resumed && askedSince(last)) ? 'answered' : root.status === 'submitted' ? 'submitted' : 'uncertain';
    return {
      task_id: root.id, to: { app: to.kind, id: to.id, ...(to.host_id ? { host_id: to.host_id } : {}) },
      request: sanitizeSingleLine(root.message, 120, ''), state, replies: linked.length,
      created_at: root.createdAt, updated_at: last?.createdAt ?? root.createdAt,
      ...(root.task?.contextId === undefined ? {} : { context_id: root.task.contextId }),
      ...(last?.task.artifacts ? { artifacts: last.task.artifacts } : {}),
      ...(last ? { last_reply_id: last.id } : {}),
    };
  });
  return { tasks, ...(issues.length ? { issues } : {}) };
}
