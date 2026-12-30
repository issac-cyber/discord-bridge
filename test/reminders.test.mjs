import test from 'node:test';
import assert from 'node:assert/strict';
import { parseReminderTime, addReminder, takeDue, splitDueForDelivery, removeReminder, recordFailure } from '../lib/reminders.mjs';

const NOW = Date.UTC(2026, 11, 30, 3, 0, 0); // 2026-12-30 11:00 HKT

test('parseReminderTime: relative durations', () => {
  assert.deepEqual(parseReminderTime('30m', NOW), { ok: true, dueAt: NOW + 30 * 60000 });
  assert.deepEqual(parseReminderTime('1h30m', NOW), { ok: true, dueAt: NOW + 90 * 60000 });
  assert.deepEqual(parseReminderTime('2d', NOW), { ok: true, dueAt: NOW + 2 * 86400000 });
});

test('parseReminderTime: HK HH:MM same day, next day when already passed or equal', () => {
  assert.deepEqual(parseReminderTime('18:00', NOW), { ok: true, dueAt: Date.UTC(2026, 11, 30, 10, 0, 0) });
  assert.deepEqual(parseReminderTime('10:00', NOW), { ok: true, dueAt: Date.UTC(2026, 11, 31, 2, 0, 0) });
  assert.deepEqual(parseReminderTime('11:00', NOW), { ok: true, dueAt: Date.UTC(2026, 11, 31, 3, 0, 0) });
});

test('parseReminderTime: rejects bad specs', () => {
  for (const s of ['', 'abc', '0m', '25:00', '12:60', '1x']) {
    assert.equal(parseReminderTime(s, NOW).ok, false, s);
  }
});

test('addReminder / takeDue / removeReminder', () => {
  let store = { nextId: 1, items: [] };
  let r = addReminder(store, { chId: 'c', userId: 'u', dueAt: NOW + 1000, text: '收衫', now: NOW });
  store = r.store;
  assert.equal(r.item.id, 1);
  r = addReminder(store, { chId: 'c', userId: 'u', dueAt: NOW - 1000, text: '飲水', now: NOW });
  store = r.store;
  const taken = takeDue(store, NOW);
  assert.deepEqual(taken.due.map((i) => i.text), ['飲水']);
  assert.equal(taken.store.items.length, 1);
  const rem = removeReminder(taken.store, 1, 'c');
  assert.equal(rem.removed, true);
  assert.equal(rem.store.items.length, 0);
  assert.equal(removeReminder(rem.store, 1, 'c').removed, false);
  assert.equal(removeReminder(taken.store, 99, 'c').removed, false);
});

test('splitDueForDelivery drops reminders older than maxLateness', () => {
  const due = [{ id: 1, dueAt: NOW - 5000 }, { id: 2, dueAt: NOW - 2 * 86400000 }];
  const { deliver, late } = splitDueForDelivery(due, NOW);
  assert.deepEqual(deliver.map((i) => i.id), [1]);
  assert.deepEqual(late.map((i) => i.id), [2]);
});

test('recordFailure keeps the item until maxAttempts, then gives up', () => {
  let store = { nextId: 2, items: [{ id: 1, chId: 'c', dueAt: 0, text: 'x' }] };
  let r = recordFailure(store, 1, 'c', { maxAttempts: 3 });
  assert.equal(r.giveUp, false);
  assert.equal(r.store.items.length, 1);
  assert.equal(r.store.items[0].attempts, 1);
  r = recordFailure(r.store, 1, 'c', { maxAttempts: 3 });
  assert.equal(r.giveUp, false);
  r = recordFailure(r.store, 1, 'c', { maxAttempts: 3 });
  assert.equal(r.giveUp, true);
  assert.equal(r.store.items.length, 0);
});
