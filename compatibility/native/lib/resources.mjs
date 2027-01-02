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
import { readBoundedJson, replaceTextSync } from './state-files.mjs';
import { withStateLock } from './state-lock.mjs';

const MINUTE = 60_000, MAX_BYTES = 256 * 1024, MAX_BOOKINGS = 200;
export const MAX_MINUTES = 480;
export const MAX_START_IN_MINUTES = 7 * 24 * 60;
/** When its chat could not be told for this long after the start, a booking goes to the next one. */
export const CHECK_IN_MS = 5 * MINUTE;
export const RESOURCE_NAME = '^[A-Za-z0-9][A-Za-z0-9:._-]{0,63}$';

const folderOf = stateDir => path.join(stateDir, 'resources');
const fileOf = stateDir => path.join(folderOf(stateDir), 'bookings.json');
const unreadable = () => failure('The resource calendar could not be read. Delete resources/bookings.json in the bridge state directory to start an empty one.', 'state_unavailable');
const validate = value => {
  if (!Array.isArray(value) || !value.every(b => b && ['id', 'resource', 'app', 'owner', 'purpose'].every(key => typeof b[key] === 'string') &&
      ['share', 'start', 'end', 'from'].every(key => Number.isSafeInteger(b[key])))) throw unreadable();
  return value;
};
function load(stateDir) {
  try { return readBoundedJson(fileOf(stateDir), MAX_BYTES, { invalid: unreadable, validate }); }
  catch (error) { if (error.code === 'ENOENT') return []; throw error; }
}

/** "gpu" is every card, so it also meets "gpu:0". */
const meets = (a, b) => a === b || a.startsWith(`${b}:`) || b.startsWith(`${a}:`);

/** The first time from `from` at which the whole slot fits beside the others. */
function firstFit(wanted, others, from) {
  const length = wanted.end - wanted.start, near = others.filter(other => meets(other.resource, wanted.resource) && other.end > from);
  const fits = at => [at, ...near.map(other => other.start).filter(start => start > at && start < at + length)]
    .every(moment => near.filter(other => other.start <= moment && other.end > moment).reduce((sum, other) => sum + other.share, wanted.share) <= 100);
  return [from, ...near.map(other => other.end)].sort((a, b) => a - b).find(fits);
}

/** Drops what ended or was never claimed, then moves the waiting ones up in the order they booked. */
function settle(bookings, now) {
  const live = bookings.filter(b => b.end > now && (b.claimed || now < b.start + CHECK_IN_MS));
  const placed = live.filter(b => b.start <= now);
  for (const waiting of live.filter(b => b.start > now)) {
    const start = firstFit(waiting, placed, Math.max(now, waiting.from));
    waiting.end += start - waiting.start;
    waiting.start = start;
    placed.push(waiting);
  }
  return live;
}

function update(stateDir, now, change) {
  const folder = folderOf(stateDir);
  ensureStateDirectory(folder);
  return withStateLock(folder, () => {
    const bookings = settle(load(stateDir), now), next = change(bookings) ?? bookings;
    settle(next, now);
    replaceTextSync(fileOf(stateDir), JSON.stringify(next));
    return next;
  }, { probe: () => null });
}

const view = (b, now) => ({ booking_id: b.id, resource: b.resource, share: b.share, state: b.start <= now ? 'active' : 'waiting',
  holder: { app: b.app, id: b.owner }, purpose: b.purpose, start: b.start, end: b.end });
const owns = (holder, resource) => b => b.app === holder.app && b.owner === holder.id && b.resource === resource;

/** Books the first free slot. Repeating the call returns the same booking and claims it once its time has come. */
export function bookResource(stateDir, holder, { resource, minutes = 30, share = 100, purpose = '', start_in_minutes = 0 }, now = Date.now()) {
  const name = resource.toLowerCase(), mine = owns(holder, name), from = now + start_in_minutes * MINUTE;
  const all = update(stateDir, now, bookings => {
    const known = bookings.find(mine);
    if (known) { if (known.start <= now) known.claimed = true; return; }
    if (bookings.length >= MAX_BOOKINGS) throw failure('The resource calendar is full. Release bookings you no longer need.', 'server_busy');
    const wanted = { id: randomUUID(), resource: name, share, app: holder.app, owner: holder.id,
      purpose: sanitizeSingleLine(purpose, 160, ''), from, start: from, end: from + minutes * MINUTE };
    const start = firstFit(wanted, bookings, from);
    bookings.push({ ...wanted, start, end: start + minutes * MINUTE, ...(start <= now ? { claimed: true } : {}) });
  });
  return view(all.find(mine), now);
}

/** More time, unless that makes someone wait longer. */
export function extendBooking(stateDir, holder, { resource, minutes = 30 }, now = Date.now()) {
  const mine = owns(holder, resource.toLowerCase());
  return view(update(stateDir, now, bookings => {
    const known = bookings.find(mine);
    if (!known) throw failure(`You have no booking for ${resource}. Book it again.`, 'invalid_argument');
    const before = new Map(bookings.map(b => [b.id, b.start]));
    known.end += minutes * MINUTE;
    if (known.start <= now) known.claimed = true;
    settle(bookings, now);
    const delayed = bookings.find(b => b.start > before.get(b.id));
    if (delayed) throw failure(`Not extended: ${delayed.app} has ${delayed.resource} booked next (${delayed.purpose || 'no purpose given'}). Finish on time, or release and book again.`, 'target_busy');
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

export const listBookings = (stateDir, now = Date.now()) => settle(load(stateDir), now).sort((a, b) => a.start - b.start).map(b => view(b, now));

/** Resolves when the slot has started, or to undefined when the booking is gone. */
export async function slotStarted(stateDir, id, { everyMs = 2000 } = {}) {
  for (;;) {
    const found = listBookings(stateDir).find(b => b.booking_id === id);
    if (!found || found.state === 'active') return found;
    await sleep(everyMs, undefined, { ref: false });
  }
}

/** How busy the processor is right now, including work nobody booked. */
export async function cpuBusyPercent(ms = 250) {
  const read = () => os.cpus().reduce(([idle, all], { times }) => [idle + times.idle, all + Object.values(times).reduce((a, b) => a + b, 0)], [0, 0]);
  const [idle, all] = read();
  await sleep(ms);
  const [idleAfter, allAfter] = read();
  return allAfter > all ? Math.round(100 * (1 - (idleAfter - idle) / (allAfter - all))) : 0;
}
