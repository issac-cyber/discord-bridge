import test from 'node:test';
import assert from 'node:assert/strict';
import { shouldIdleCompact } from '../lib/idle-compact.mjs';
import { createConversationState } from '../lib/conversation-state.mjs';

const MIN = 60 * 1000;
const IDLE = 15 * MIN;

test('idle compact: fires only after 15 min of quiet with enough context', () => {
  const base = { lastInterAt: 1_000_000, lastCompactionAt: 500_000, totalTokens: 100_000, idleMs: IDLE, minTokens: 80000 };
  assert.equal(shouldIdleCompact({ now: 1_000_000 + IDLE - 1, ...base }), false);
  assert.equal(shouldIdleCompact({ now: 1_000_000 + IDLE, ...base }), true);
});

test('idle compact: skips small context and compaction already done since last interaction', () => {
  assert.equal(shouldIdleCompact({ now: 2_000_000, lastInterAt: 1_000_000, lastCompactionAt: 500_000, totalTokens: 40000, idleMs: IDLE, minTokens: 80000 }), false);
  assert.equal(shouldIdleCompact({ now: 2_000_000, lastInterAt: 1_000_000, lastCompactionAt: 1_500_000, totalTokens: 100000, idleMs: IDLE, minTokens: 80000 }), false);
  assert.equal(shouldIdleCompact({ now: 2_000_000, lastInterAt: null, lastCompactionAt: null, totalTokens: 100000, idleMs: IDLE, minTokens: 80000 }), false);
});

test('conversation-state exposes lastInterAt and channelIds', () => {
  const mem = { s: {}, l: {} };
  let t = 5000;
  const s = createConversationState({
    cfg: {},
    paths: { sessions: 's', moods: 'm', lastInter: 'l' },
    read: (p, d) => JSON.parse(JSON.stringify(mem[p] ?? d)),
    write: (p, v) => { mem[p] = JSON.parse(JSON.stringify(v)); },
    now: () => t,
  });
  assert.equal(s.lastInterAt('c1'), null);
  s.touch('c1');
  assert.equal(s.lastInterAt('c1'), 5000);
  assert.deepEqual(s.channelIds(), []);
  s.setSession('c1', 'ses_x');
  assert.deepEqual(s.channelIds(), ['c1']);
});
