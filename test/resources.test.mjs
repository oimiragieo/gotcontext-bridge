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

test('a booking that takes over a missed slot is claimed, and keeps it while others wait', t => {
  const { root, book } = calendar(t), dee = { app: 'claude', id: 'dee' };
  book(ann, { minutes: 10 }); book(ben, { minutes: 60 });
  assert.equal(book(cat, {}, T + 30 * MIN).state, 'active');
  book(dee, {}, T + 31 * MIN);
  assert.deepEqual(listBookings(root, T + 40 * MIN).filter(b => b.state === 'active').map(b => b.holder.id), ['cat']);
});

test('a failed notice does not undo what the chat itself took up', t => {
  const { root, book } = calendar(t);
  book(ann, {});
  const { booking_id: id } = book(ben, {});
  releaseResource(root, ann, 'gpu:0', T);
  assert.equal(claimSlot(root, id, T).holder.id, 'ben');
  assert.equal(book(ben, {}).state, 'active');
  unclaimSlot(root, id, T);
  book(cat, {});
  assert.deepEqual(listBookings(root, T + 10 * MIN).filter(b => b.state === 'active').map(b => b.holder.id), ['ben']);
});

test('a chat that cannot be told keeps the time it was given', t => {
  const { root, book, starts } = calendar(t);
  book(ann, { minutes: 60 }); book(ben, { fixed: true }); book(cat, { minutes: 10 });
  releaseResource(root, ann, 'gpu:0', T + 5 * MIN);
  assert.deepEqual(starts(T + 5 * MIN), { cat: 5, ben: 60 });
});

test('a chat that cannot be told gets an idle missed slot now, and a later loss of its route fixes its time', t => {
  const { root, book, starts } = calendar(t);
  book(ann, { minutes: 10 }); book(ben, { minutes: 480 });
  assert.equal(book(cat, { fixed: true }, T + 30 * MIN).state, 'active');
  releaseResource(root, cat, 'gpu:0', T + 30 * MIN);
  book(ann, { minutes: 60 }, T + 30 * MIN); book(ben, {}, T + 30 * MIN); book(ben, { fixed: true }, T + 30 * MIN);
  releaseResource(root, ann, 'gpu:0', T + 35 * MIN);
  assert.deepEqual(starts(T + 35 * MIN), { ben: 90 });
});

for (const [action, again] of [['book', bookResource], ['extend', extendBooking]]) {
  test(`${action}: a chat that can be told again moves up and holds the slot it is told is its own`, t => {
    const { root, book } = calendar(t);
    book(ann, { minutes: 60 }); book(ben, { minutes: 60, fixed: true });
    releaseResource(root, ann, 'gpu:0', T + 5 * MIN);
    assert.equal(again(root, ben, { resource: 'gpu:0', minutes: 15 }, T + 10 * MIN).state, 'active');
    book(cat, {}, T + 11 * MIN);
    assert.deepEqual(listBookings(root, T + 20 * MIN).filter(b => b.state === 'active').map(b => b.holder.id), ['ben']);
  });

  test(`${action}: a chat that can no longer be told keeps the time it is given`, t => {
    const { root, book, starts } = calendar(t);
    book(ann, { minutes: 60 }); book(ben, { minutes: 30 });
    again(root, ben, { resource: 'gpu:0', minutes: 15, fixed: true }, T + 1 * MIN);
    releaseResource(root, ann, 'gpu:0', T + 5 * MIN);
    assert.deepEqual(starts(T + 5 * MIN), { ben: 60 });
  });
}

test('a missed slot is not lost to a booking that could not use it', t => {
  const { book, starts } = calendar(t);
  book(ann, { minutes: 10 }); book(ben, { minutes: 60 }); book(cat, { start_in_minutes: 600 });
  assert.deepEqual(starts(T + 20 * MIN), { ben: 10, cat: 600 });
});

test('a clock that is wrong for a moment does not shorten a running booking', t => {
  const { root, book } = calendar(t);
  book(ann, { minutes: 60 });
  listBookings(root, T - 30 * MIN); book(ben, {}, T - 30 * MIN);
  assert.equal(listBookings(root, T + 59 * MIN).find(b => b.state === 'active')?.holder.id, 'ann');
});

test('whatever happens, nobody who was told "yours" loses it early, and no resource passes 100 percent', t => {
  const people = ['a', 'b', 'c', 'd'].map(id => ({ app: 'claude', id }));
  for (let seed = 1; seed <= 16; seed++) {
    const { root } = calendar(t), told = new Map();
    let now = T, state = seed * 7919;
    const pick = n => (state = (state * 48271) % 2147483647) % n;
    for (let step = 0; step < 30; step++) {
      const who = people[pick(4)], resource = pick(4) ? 'gpu:0' : 'gpu', action = pick(9);
      const book = (holder, name) => {
        const b = bookResource(root, holder, { resource: name, minutes: 10 + pick(50), share: pick(3) ? 100 : 50, fixed: pick(4) === 0 }, now);
        if (b.state === 'active') told.set(b.booking_id, b);
      };
      if (action < 4) book(who, resource);
      else if (action === 4) { for (const [id, b] of told) if (b.holder.id === who.id && b.resource === resource) told.delete(id); releaseResource(root, who, resource, now); }
      else if (action === 5) for (const b of listBookings(root, now)) {
        const slot = claimSlot(root, b.booking_id, now);
        if (!slot) continue;
        if (pick(2)) { told.set(slot.booking_id, slot); continue; }
        if (pick(2)) book(slot.holder, slot.resource); // The chat looks for itself while its notice is failing.
        unclaimSlot(root, slot.booking_id, now);
      }
      else if (action === 8) {
        try { const b = extendBooking(root, who, { resource, minutes: 5, fixed: pick(4) === 0 }, now); if (b.state === 'active') told.set(b.booking_id, b); }
        catch (error) { assert.match(error.message, /^(You have no booking|Not extended)/); }
      }
      else now += (action === 6 ? 6 : 25) * MIN;
      const active = listBookings(root, now).filter(b => b.state === 'active'), ids = active.map(b => b.booking_id);
      for (const [id, b] of told) {
        if (b.end <= now) told.delete(id);
        else assert.ok(ids.includes(id), `seed ${seed}, step ${step}: ${b.holder.id} lost its slot`);
      }
      assert.ok(active.reduce((sum, b) => sum + b.share, 0) <= 100, `seed ${seed}, step ${step}: over 100 percent`);
    }
  }
});
