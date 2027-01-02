// Bookings for what the agents on this computer share: processor time, a graphics card, Docker. They work
// like a meeting room: book it, get told when it is free, say when you are done. The bridge keeps the
// calendar; it cannot stop a program that never booked.
import { randomUUID } from 'node:crypto';
import os from 'node:os';
import path from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { failure } from './outcome.mjs';
import { sanitizeSingleLine } from './peer-framing.mjs';
import { ensureStateDirectory } from './state-directory.mjs';
import { readJsonWithRetry, replaceTextSync } from './state-files.mjs';
import { withStateLock } from './state-lock.mjs';

const MINUTE = 60_000, MAX_BYTES = 256 * 1024, MAX_BOOKINGS = 200;
export const MAX_MINUTES = 480;
export const MAX_START_IN_MINUTES = 7 * 24 * 60;
/** When its chat could not be told for this long after the start, a booking goes to the next one. */
export const CHECK_IN_MS = 5 * MINUTE;
export const RESOURCE_NAME = '^[A-Za-z0-9][A-Za-z0-9:._-]{0,63}$';

const folderOf = stateDir => path.join(stateDir, 'resources');
const fileOf = stateDir => path.join(folderOf(stateDir), 'bookings.json');
const unreadable = () => failure('The resource calendar could not be read. Retry once. If it stays unreadable, tell the user: resources/bookings.json in the bridge state directory is damaged, and deleting it clears every booking.', 'state_unavailable');
const validate = value => {
  if (!Array.isArray(value) || !value.every(b => b && ['id', 'resource', 'app', 'owner', 'purpose'].every(key => typeof b[key] === 'string') &&
      ['share', 'start', 'end', 'from'].every(key => Number.isSafeInteger(b[key])))) throw unreadable();
  return value;
};
function load(stateDir) {
  try { return readJsonWithRetry(fileOf(stateDir), MAX_BYTES, { invalid: unreadable, validate }); }
  catch (error) { if (error.code === 'ENOENT') return []; throw error; }
}

/** "gpu" is every card, so it also meets "gpu:0". */
const meets = (a, b) => a === b || a.startsWith(`${b}:`) || b.startsWith(`${a}:`);

/** The first time from `from` at which the whole slot fits beside the others. */
function firstFit(wanted, others, from) {
  const length = wanted.end - wanted.start, near = others.filter(other => meets(other.resource, wanted.resource) && other.end > from)
    .map(other => other.claimed ? { ...other, start: -Infinity } : other); // In use now, even if the clock was set back.
  const fits = at => [at, ...near.map(other => other.start).filter(start => start > at && start < at + length)]
    .every(moment => near.filter(other => other.start <= moment && other.end > moment).reduce((sum, other) => sum + other.share, wanted.share) <= 100);
  return [from, ...near.map(other => other.end)].sort((a, b) => a - b).find(fits);
}

const waits = (b, now) => !b.claimed && b.start > now;

/** Drops what ended or was never taken up while someone else could use it, then moves waiting bookings up,
 * except a fixed one: its chat cannot be told, so it comes back at the time it was given.
 * A booking only ever moves to an earlier time, so nobody waits longer than they were told. */
function settle(bookings, now) {
  let live = bookings.filter(b => b.end > now);
  const lapsed = b => !b.claimed && now >= b.start + CHECK_IN_MS, others = live.filter(b => !lapsed(b));
  const next = others.filter(b => waits(b, now) && !b.fixed && b.from <= now && firstFit(b, others.filter(other => other !== b), now) === now);
  live = live.filter(b => !lapsed(b) || !next.some(other => meets(other.resource, b.resource)));
  for (const waiting of live.filter(b => waits(b, now) && !b.fixed).sort((a, b) => a.start - b.start)) {
    const start = firstFit(waiting, live.filter(b => b !== waiting), Math.max(now, waiting.from));
    if (!(start < waiting.start)) continue;
    waiting.end -= waiting.start - start;
    waiting.start = start;
  }
  return live;
}

function update(stateDir, now, change) {
  const folder = folderOf(stateDir);
  ensureStateDirectory(folder);
  return withStateLock(folder, () => {
    const bookings = settle(load(stateDir), now), next = settle(change(bookings) ?? bookings, now);
    replaceTextSync(fileOf(stateDir), JSON.stringify(next));
    return next;
  }, { probe: () => null });
}

const view = (b, now) => ({ booking_id: b.id, resource: b.resource, share: b.share, state: waits(b, now) ? 'waiting' : 'active',
  holder: { app: b.app, id: b.owner }, purpose: b.purpose, start: b.start, end: b.end });
const owns = (holder, resource) => b => b.app === holder.app && b.owner === holder.id && b.resource === resource;

/** Ends a call by this chat: it can hear its new time now, so its booking may move up, and it holds the slot if that has started.
 * While it still waits, its time is fixed if it cannot be told later. */
function answer(bookings, mine, fixed, now) {
  const before = bookings.find(mine);
  if (waits(before, now)) before.fixed = false; else before.claimed = true;
  const live = settle(bookings, now), own = live.find(mine);
  if (waits(own, now)) own.fixed = fixed; else own.claimed = true;
  return live;
}

/** Books the first free slot. Repeating the call returns the same booking and claims it once its time has come. */
export function bookResource(stateDir, holder, { resource, minutes = 30, share = 100, purpose = '', start_in_minutes = 0, fixed = false }, now = Date.now()) {
  const name = resource.toLowerCase(), mine = owns(holder, name), from = now + start_in_minutes * MINUTE;
  const all = update(stateDir, now, bookings => {
    if (bookings.some(mine)) return answer(bookings, mine, fixed, now);
    if (bookings.length >= MAX_BOOKINGS) throw failure('The resource calendar is full. Release bookings you no longer need.', 'server_busy');
    const wanted = { id: randomUUID(), resource: name, share, app: holder.app, owner: holder.id,
      purpose: sanitizeSingleLine(purpose, 160, ''), from, start: from, end: from + minutes * MINUTE };
    const start = firstFit(wanted, bookings, from);
    return answer([...bookings, { ...wanted, start, end: start + minutes * MINUTE }], mine, fixed, now);
  });
  return view(all.find(mine), now);
}

/** More time, unless that makes someone wait longer. */
export function extendBooking(stateDir, holder, { resource, minutes = 30, fixed = false }, now = Date.now()) {
  const mine = owns(holder, resource.toLowerCase());
  return view(update(stateDir, now, bookings => {
    const known = bookings.find(mine);
    if (!known) throw failure(`You have no booking for ${resource}. Book it again.`, 'invalid_argument');
    known.end += minutes * MINUTE;
    if (firstFit(known, bookings.filter(b => b !== known), known.start) !== known.start) {
      throw failure('Not extended: another agent has it booked next. Finish on time, or release and book again.', 'target_busy');
    }
    return answer(bookings, mine, fixed, now);
  }).find(mine), now);
}

/** Without a resource, everything this holder has, as when its chat closes. Returns how many were released. */
export function releaseResource(stateDir, holder, resource, now = Date.now()) {
  let released = 0;
  const name = resource?.toLowerCase();
  const held = b => b.app === holder.app && b.owner === holder.id && (name === undefined || b.resource === name);
  if (!load(stateDir).some(held)) return 0;
  update(stateDir, now, bookings => bookings.filter(b => !held(b) || (released++, false)));
  return released;
}

export function listBookings(stateDir, now = Date.now()) {
  const saved = load(stateDir), starts = new Map(saved.map(b => [b.id, b.start]));
  let current = settle(saved, now);
  // A slot that starts early must be saved, or its time to be taken up would never begin.
  if (current.some(b => b.start < starts.get(b.id))) current = update(stateDir, now, () => {});
  return current.sort((a, b) => a.start - b.start).map(b => view(b, now));
}

/** Takes up a slot that has started. Only one caller ever gets it, so its chat is told once. */
export function claimSlot(stateDir, id, now = Date.now()) {
  let mine;
  if (listBookings(stateDir, now).some(b => b.booking_id === id && b.state === 'active')) {
    update(stateDir, now, bookings => {
      const found = bookings.find(b => b.id === id && !b.claimed && b.start <= now);
      if (found) { found.claimed = 'notice'; mine = view(found, now); }
    });
  }
  return mine;
}

/** The chat could not be told, so its slot is open to the next one again, unless the chat took it up itself. */
export function unclaimSlot(stateDir, id, now = Date.now()) {
  update(stateDir, now, bookings => { const found = bookings.find(b => b.id === id); if (found?.claimed === 'notice') delete found.claimed; });
}

/** How busy the processor is right now, including work nobody booked. */
export async function cpuBusyPercent(ms = 250) {
  const read = () => os.cpus().reduce(([idle, all], { times }) => [idle + times.idle, all + Object.values(times).reduce((a, b) => a + b, 0)], [0, 0]);
  const [idle, all] = read();
  await sleep(ms);
  const [idleAfter, allAfter] = read();
  return allAfter > all ? Math.round(100 * (1 - (idleAfter - idle) / (allAfter - all))) : 0;
}
