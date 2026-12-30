import test from 'node:test';
import assert from 'node:assert/strict';
import { parseReply, isDirectiveOnly, pickFinalReply } from '../lib/reply-protocol.mjs';
import { createConversationState } from '../lib/conversation-state.mjs';
import { createConversationCore } from '../lib/conversation-core.mjs';

function makeEnv() {
  const mem = { s: {}, m: {}, l: {}, d: {} };
  const state = createConversationState({
    cfg: { stickerMinGap: 2, followupCooldownMs: 300000, moodDecayMs: 25 * 60 * 1000, diaryMaxEntries: 3 },
    paths: { sessions: 's', moods: 'm', lastInter: 'l', diary: 'd' },
    read: (p, d) => JSON.parse(JSON.stringify(mem[p] ?? d)),
    write: (p, v) => { mem[p] = JSON.parse(JSON.stringify(v)); },
    now: () => 1_000_000,
  });
  return { state, mem };
}

test('parseReply extracts [diary: …] from the body and keeps it out of text', () => {
  const p = parseReply('今天好開心[diary: 去了上野動物園]哈哈');
  assert.equal(p.text, '今天好開心哈哈');
  assert.equal(p.diary, '去了上野動物園');
});

test('parseReply caps diary at 120 chars; directive-only with diary is a directive', () => {
  const p = parseReply('[mood:開心] [diary: ' + '字'.repeat(200) + ']');
  assert.equal(p.text, '');
  assert.equal(p.diary, '字'.repeat(120));
  assert.equal(isDirectiveOnly('[mood:開心] [diary: 一句]'), true);
  const fin = parseReply(pickFinalReply(['正文內容', '[diary: 一句]']));
  assert.equal(fin.text, '正文內容');
  assert.equal(fin.diary, '一句');
});

test('state: addDiary appends, persists, caps to diaryMaxEntries, diaryOf returns recent copies', () => {
  const { state, mem } = makeEnv();
  state.addDiary('c', '第一條');
  state.addDiary('c', '第二條');
  state.addDiary('c', '第三條');
  state.addDiary('c', '第四條');
  const entries = state.diaryOf('c');
  assert.deepEqual(entries.map((e) => e.text), ['第二條', '第三條', '第四條']);
  assert.equal(mem.d.c.length, 3);
  assert.equal(entries[0].at, 1_000_000);
  assert.equal(state.diaryOf('other').length, 0);
});

test('core: contextBlock carries recent diary lines and the diary tag hint', async () => {
  const { state } = makeEnv();
  state.addDiary('c', '去了上野動物園');
  const core = createConversationCore({
    cfg: {}, state,
    run: async () => ({ reply: '好', sessionId: 'ses_1' }),
    summarize: async () => ({ ok: true }), log: () => {}, now: () => 1_000_000,
  });
  const ctx = core.contextBlock('c', 'u');
  assert.match(ctx, /\[diary:一句\]/);
  assert.match(ctx, /頻道小日記/);
  assert.match(ctx, /去了上野動物園/);
});

test('core: respond parses diary into the plan and commitPlan stores it', async () => {
  const { state } = makeEnv();
  const core = createConversationCore({
    cfg: {}, state,
    run: async () => ({ reply: '好 [diary: 今日好順利]', sessionId: 'ses_1' }),
    summarize: async () => ({ ok: true }), log: () => {}, now: () => 1_000_000,
  });
  const plan = await core.respond({ chKey: 'c', userId: 'u', parts: ['hi'], imgs: [] });
  assert.equal(plan.diary, '今日好順利');
  assert.equal(state.diaryOf('c').length, 0);
  core.commitPlan('c', 'u', plan);
  assert.equal(state.diaryOf('c')[0].text, '今日好順利');
});
