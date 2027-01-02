import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { readHook, recordActivity } from '../lib/activity.mjs';
import { bookResource, CHECK_IN_MS, extendBooking, listBookings, claimSlot, releaseResource, unclaimSlot } from '../lib/resources.mjs';

const MIN = 60_000, T = Date.now();
const [ann, ben, cat] = ['ann', 'ben', 'cat'].map(id => ({ app: 'claude', id }));
function calendar(t) {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'bridge-resources-')));
  t.after(() => fs.rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }));
  const book = (who, args, now = T) => bookResource(root, who, { resource: 'gpu:0', ...args }, now);
  const starts = (now = T) => Object.fromEntries(listBookings(root, now).map(b => [b.holder.id, (b.start - T) / MIN]));
  return { root, book, starts };
}

test('a busy resource gives the next free slot, and leaving early moves everyone up in order', t => {
  const { root, book, starts } = calendar(t);
  assert.equal(book(ann, { minutes: 60 }).state, 'active');
  assert.equal(book(ben, { minutes: 30 }).state, 'waiting');
  book(cat, { minutes: 10 });
  assert.deepEqual(starts(), { ann: 0, ben: 60, cat: 90 });
  assert.equal(releaseResource(root, ann, 'GPU:0', T + 5 * MIN), 1);
  assert.deepEqual(starts(T + 5 * MIN), { ben: 5, cat: 35 });
});

test('shares overlap up to 100 percent, and "gpu" means every card', t => {
  const { book } = calendar(t);
  assert.equal(book(ann, { resource: 'cpu', share: 50 }).state, 'active');
  assert.equal(book(ben, { resource: 'cpu', share: 50 }).state, 'active');
  assert.equal(book(cat, { resource: 'cpu', share: 1 }).state, 'waiting');
  assert.equal(book(ann, { resource: 'gpu:0' }).state, 'active');
  assert.equal(book(ben, { resource: 'gpu:1' }).state, 'active');
  assert.equal(book(cat, { resource: 'gpu' }).state, 'waiting');
});

test('a later slot can be booked, and only a job that fits goes before it', t => {
  const { book, starts } = calendar(t);
  book(ann, { start_in_minutes: 30, minutes: 30 });
  book(ben, { minutes: 30 });
  book(cat, { minutes: 1 });
  assert.deepEqual(starts(), { ben: 0, ann: 30, cat: 60 });
});

test('repeating a booking keeps it, and extending may not delay the next agent', t => {
  const { root, book, starts } = calendar(t);
  const first = book(ann, { minutes: 30 });
  assert.deepEqual(book(ann, { minutes: 99 }), first);
  assert.equal(extendBooking(root, ann, { resource: 'gpu:0', minutes: 10 }, T).end, first.end + 10 * MIN);
  book(ben, {});
  assert.throws(() => extendBooking(root, ann, { resource: 'gpu:0' }, T), { reason: 'target_busy' });
  assert.deepEqual(starts(), { ann: 0, ben: 40 });
  assert.throws(() => extendBooking(root, cat, { resource: 'gpu:0' }, T), { reason: 'invalid_argument' });
});

test('an unclaimed slot goes to the next one; a claimed one lasts until its end', t => {
  const { book, starts } = calendar(t);
  book(ann, { minutes: 10 }); book(ben, { minutes: 60 }); book(cat, { minutes: 60 });
  assert.deepEqual(starts(T + 10 * MIN + CHECK_IN_MS - 1), { ben: 10, cat: 70 });
  assert.deepEqual(starts(T + 10 * MIN + CHECK_IN_MS), { cat: 15 }, 'ben never came');
  assert.equal(book(cat, {}, T + 16 * MIN).state, 'active');
  assert.deepEqual(Object.keys(starts(T + 40 * MIN)), ['cat']);
});

test('closing a Claude chat releases what it booked', t => {
  const { root, book, starts } = calendar(t);
  book(ann, {}); book(ben, {});
  recordActivity(root, readHook('claude', { session_id: 'ann', hook_event_name: 'SessionEnd' }));
  assert.deepEqual(Object.keys(starts(Date.now())), ['ben']);
});

test('a damaged calendar is reported, not overwritten', t => {
  const { root, book } = calendar(t);
  book(ann, {});
  const file = path.join(root, 'resources', 'bookings.json');
  fs.writeFileSync(file, '[{"id":1}]');
  assert.throws(() => book(ben, {}), { reason: 'state_unavailable' });
  assert.equal(fs.readFileSync(file, 'utf8'), '[{"id":1}]');
});

test('two closed chats in a row hold up the queue for minutes, not for their whole bookings', t => {
  const { root, book, starts } = calendar(t), dee = { app: 'claude', id: 'dee' };
  book(ann, { minutes: 480 }); book(ben, { minutes: 480 }); book(cat, { minutes: 480 });
  const last = book(dee, {});
  releaseResource(root, ann, 'gpu:0', T + MIN);
  for (let minute = 1; minute <= 12; minute++) starts(T + minute * MIN);
  assert.equal(claimSlot(root, last.booking_id, T + 12 * MIN)?.holder.id, 'dee');
});

test('a slot missed while the computer slept is kept unless someone else waits for it', t => {
  const { book, starts } = calendar(t);
  book(ann, { minutes: 10 }); book(ben, { minutes: 60 });
  assert.deepEqual(starts(T + 30 * MIN), { ben: 10 });
  book(cat, {}, T + 30 * MIN);
  assert.deepEqual(starts(T + 30 * MIN), { cat: 30 });
});

test('a slot is taken up once, never invented, and can be given back', t => {
  const { root, book } = calendar(t);
  book(ann, {});
  const { booking_id: id } = book(ben, {});
  assert.equal(claimSlot(root, id, T), undefined, 'not started');
  releaseResource(root, ann, 'gpu:0', T);
  assert.equal(claimSlot(root, id, T).holder.id, 'ben');
  assert.equal(claimSlot(root, id, T), undefined, 'a second process gets nothing');
  unclaimSlot(root, id, T);
  assert.equal(claimSlot(root, id, T).holder.id, 'ben');
  releaseResource(root, ben, 'gpu:0', T);
  assert.equal(claimSlot(root, id, T), undefined);
  assert.deepEqual(listBookings(root, T), []);
});

test('no change delays a waiting agent, and a clock set back does not free what is in use', t => {
  const { root, book, starts } = calendar(t), dee = { app: 'claude', id: 'dee' };
  book(ann, { minutes: 10 }); book(dee, { start_in_minutes: 20, minutes: 60 }); book(ben, { minutes: 60 }); book(cat, { minutes: 10 });
  assert.deepEqual(starts(), { ann: 0, cat: 10, dee: 20, ben: 80 });
  releaseResource(root, dee, 'gpu:0', T);
  assert.deepEqual(starts(), { ann: 0, cat: 10, ben: 20 });
  assert.equal(listBookings(root, T - 60 * MIN).find(b => b.holder.id === 'ann').state, 'active');
  assert.equal(listBookings(root, T - 60 * MIN).filter(b => b.state === 'active').length, 1);
});
