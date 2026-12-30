import test from 'node:test';
import assert from 'node:assert/strict';
import { createConversationState } from '../lib/conversation-state.mjs';
import { createConversationCore } from '../lib/conversation-core.mjs';

function makeEnv({ reply = '好' } = {}) {
  const mem = { s: {}, m: {}, l: {}, mm: {} };
  const state = createConversationState({
    cfg: { stickerMinGap: 2, followupCooldownMs: 300000, moodDecayMs: 25 * 60 * 1000 },
    paths: { sessions: 's', moods: 'm', lastInter: 'l', moodMode: 'mm' },
    read: (p, d) => JSON.parse(JSON.stringify(mem[p] ?? d)),
    write: (p, v) => { mem[p] = JSON.parse(JSON.stringify(v)); },
    now: () => 1_000_000,
  });
  const calls = [];
  const core = createConversationCore({
    cfg: {}, state,
    run: async (text) => { calls.push(text); return { reply, sessionId: 'ses_1' }; },
    summarize: async () => ({ ok: true }),
    log: () => {}, now: () => 1_000_000,
  });
  return { state, core, calls, mem };
}

test('mood mode: default auto, manual persists, auto clears', () => {
  const { state, mem } = makeEnv();
  assert.equal(state.moodModeOf('c', 'u'), 'auto');
  state.setMoodMode('c', 'u', 'manual');
  assert.equal(state.moodModeOf('c', 'u'), 'manual');
  assert.equal(mem.mm[JSON.stringify(['c', 'u'])], 'manual');
  state.setMoodMode('c', 'u', 'auto');
  assert.equal(state.moodModeOf('c', 'u'), 'auto');
});

test('contextBlock: [mood:…] is mandatory (每條回覆最後一行必須寫)', () => {
  const { core } = makeEnv();
  const ctx = core.contextBlock('c', 'u');
  assert.match(ctx, /\[mood:心情詞\] 每條回覆最後一行必須寫/);
});

test('auto mode: [mood] tag on the reply sets the mood via commitPlan', async () => {
  const { core, state } = makeEnv({ reply: '好嘅 [mood: 開心]' });
  const plan = await core.respond({ chKey: 'c', userId: 'u', parts: ['hi'], imgs: [] });
  assert.equal(plan.mood, '開心');
  core.commitPlan('c', 'u', plan);
  assert.equal(state.moodOf('c', 'u'), '開心');
});

test('auto mode: a missing tag keeps the previous mood (no second call)', async () => {
  const { core, state, calls } = makeEnv({ reply: '好' });
  state.setMood('c', 'u', '火大');
  const plan = await core.respond({ chKey: 'c', userId: 'u', parts: ['hi'], imgs: [] });
  assert.equal(plan.mood, null);
  assert.equal(calls.length, 1); // 只有 opencode run 本身，沒有額外分類 call
  core.commitPlan('c', 'u', plan);
  assert.equal(state.moodOf('c', 'u'), '火大');
});

test('manual mode: [mood] tag is ignored and manual mood stands', async () => {
  const { core, state } = makeEnv({ reply: '好 [mood: 火大]' });
  state.setMoodMode('c', 'u', 'manual');
  state.setMood('c', 'u', '害羞');
  const plan = await core.respond({ chKey: 'c', userId: 'u', parts: ['hi'], imgs: [] });
  assert.equal(plan.mood, null);
  core.commitPlan('c', 'u', plan);
  assert.equal(state.moodOf('c', 'u'), '害羞');
});
