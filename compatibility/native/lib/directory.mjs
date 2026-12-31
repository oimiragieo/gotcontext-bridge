// Who is who: one searchable directory over every app, and a check that a send goes to the
// conversation its sender described. It plays the role of A2A's agent card and registry, but each
// card is filled in from what the apps and their hooks report, never by the agent itself.
import { listActivity } from './activity.mjs';
import { failure } from './outcome.mjs';
import { quoted } from './peer-framing.mjs';

const FILLER = new Set(('the a an in on at of to for and or with about this that my our your its is who chat conversation session thread agent ' +
  'window task work working folder project repo repository directory called named titled app claude codex antigravity agy opencode code').split(' '));
// Hyphens and dots stay inside a word: "acme-api" must not match "acme-store-api-qa".
const words = value => String(value ?? '').toLowerCase().split(/[^\p{L}\p{N}._-]+/u).map(word => word.replace(/^[._-]+|[._-]+$/g, '')).filter(Boolean);
const meaningful = value => { const all = [...new Set(words(value))], kept = all.filter(word => !FILLER.has(word)); return kept.length ? kept : all; };

/** Whether the bridge can see it open now; undefined when the app does not say. */
function openState({ app, status, open }) {
  if (open !== undefined) return open;
  if (app === 'claude') return true;
  if (app === 'codex') return status !== 'notLoaded';
  return status === 'running' || undefined; // OpenCode reports running chats, not which one is on screen
}

/** Apps list saved conversations too. Mark the open ones and put them first, so a list is not read as a count of windows. */
export function openFirst(conversations) {
  return conversations.map(entry => ({ entry, open: openState(entry) }))
    .sort((a, b) => Number(b.open ?? false) - Number(a.open ?? false))
    .map(({ entry, open }) => (open === undefined ? entry : { ...entry, open }));
}

/** A listed conversation plus what the status board knows about it. */
function card(conversation, activity) {
  const seen = activity.get(`${conversation.app}:${conversation.id}`);
  const open = openState(conversation);
  return {
    ...conversation, cwd: conversation.cwd || seen?.cwd || '', ...(open === undefined ? {} : { open }),
    ...(seen ? { state: seen.state, last_active: seen.updated_at } : {}),
    ...Object.fromEntries(['task', 'branch', 'skill'].filter(key => seen?.[key]).map(key => [key, seen[key]])),
    ...(seen?.plan ? { plan: seen.plan.path } : {}),
  };
}
const boardOf = stateDir => new Map(listActivity(stateDir, { limit: Infinity }).conversations.map(entry => [`${entry.app}:${entry.id}`, entry]));
const cardWords = entry => new Set([entry.id, entry.title, entry.cwd, entry.task, entry.branch, entry.plan, entry.skill].flatMap(words));
export const describe = entry => `${quoted(entry.title || 'untitled')}${entry.cwd ? ` in ${quoted(entry.cwd)}` : ''}${entry.task ? `, working on ${quoted(entry.task)}` : ''}`;

/**
 * Search every listed conversation. `lists` holds one { app, conversations } per app. Matching all the
 * words beats matching some, then open beats closed, then recent beats old.
 */
export function findConversations(lists, stateDir, { query, limit = 10 }) {
  const activity = boardOf(stateDir);
  const wanted = query === undefined ? [] : meaningful(query);
  const scored = lists.flatMap(({ conversations }) => conversations).map((conversation, order) => {
    const entry = card(conversation, activity), has = cardWords(entry);
    const matched = wanted.filter(word => has.has(word));
    return { entry, order, matched };
  }).filter(({ matched }) => !wanted.length || matched.length);
  scored.sort((a, b) => b.matched.length - a.matched.length || Number(b.entry.open ?? false) - Number(a.entry.open ?? false) ||
    (b.entry.last_active ?? 0) - (a.entry.last_active ?? 0) || a.order - b.order);
  const [first, ...rest] = scored;
  const complete = Boolean(first) && first.matched.length === wanted.length;
  // Only a closed rival settles a tie in favour of an open one: "the app does not say" may be the one on screen.
  const tied = rest.some(({ matched, entry }) => matched.length === first.matched.length && !(first.entry.open && entry.open === false));
  return {
    match: !first ? 'none' : wanted.length && complete && !tied ? 'one' : 'several',
    conversations: scored.slice(0, limit).map(({ entry, matched }) => ({ ...entry, ...(wanted.length ? { matched } : {}) })),
  };
}

/** Whether the status board shows a conversation of this app that a description could mean and that is not in `known`. */
export function boardMatches(stateDir, app, query, known) {
  const wanted = meaningful(query);
  return listActivity(stateDir, { app, limit: Infinity }).conversations.some(entry => {
    const has = cardWords(entry);
    return !known.has(entry.id) && wanted.every(word => has.has(word));
  });
}

/**
 * Check the described recipient before anything is recorded or written, and return its card. A recipient
 * that cannot be checked is refused: letting it through would make the check vanish exactly when an ID is wrong.
 */
export function checkRecipient(conversations, stateDir, { id, hint }) {
  const activity = boardOf(stateDir);
  const cards = conversations.map(conversation => card(conversation, activity));
  const target = cards.find(entry => entry.id === id);
  if (!target) throw failure(`Nothing was sent. The app does not list a conversation ${quoted(id)}, so the recipient cannot be checked. Use find_conversations to get the right ID. If it is an old conversation, ask the user to open it first.`, 'recipient_unconfirmed');
  const who = `${target.app} conversation ${quoted(id)} is ${describe(target)}.`;
  if (hint === undefined) {
    throw failure(`Nothing was sent. This would be the first message to it, so confirm the recipient: ${who} If that is who you mean, send again with target_hint naming its folder, title or task. If not, use find_conversations.`, 'recipient_unconfirmed');
  }
  // Repeating the ID describes nothing: a wrong ID would confirm itself.
  const wanted = meaningful(hint), has = cardWords({ ...target, id: '' });
  const missing = wanted.filter(word => !has.has(word));
  if (missing.length || !wanted.length) {
    throw failure(`Nothing was sent. target_hint ${quoted(hint)} does not describe this recipient${missing.length ? ` (no match for ${missing.map(quoted).join(', ')})` : ''}: ${who} Use find_conversations to get the right ID, or correct the hint.`, 'recipient_mismatch');
  }
  // Only a rival the sender could tell apart is worth stopping for; identical cards would be a dead end.
  const rivals = cards.filter(entry => entry !== target && (entry.open !== false || !target.open)).filter(entry => {
    const theirs = cardWords(entry);
    return wanted.every(word => theirs.has(word)) && [...words(target.title), ...words(target.cwd), ...words(target.task)].some(word => !FILLER.has(word) && !theirs.has(word));
  });
  if (rivals.length) {
    throw failure(`Nothing was sent. target_hint ${quoted(hint)} also describes ${rivals.slice(0, 3).map(entry => `${quoted(entry.id)}, ${describe(entry)}`).join('; ')}. Your target_id is ${describe(target)}. Add a word only the right one has.`, 'recipient_mismatch');
  }
  return target;
}
