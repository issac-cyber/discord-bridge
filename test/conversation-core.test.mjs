import test from 'node:test';
import assert from 'node:assert/strict';
import { createConversationState } from '../lib/conversation-state.mjs';
import { createConversationCore, cjkStats, looksEnglish } from '../lib/conversation-core.mjs';

function makeCore(over = {}) {
  const mem = { sessions: {}, moods: {}, lastInter: {} };
  const state = createConversationState({
    cfg: { stickerMinGap: 2, followupCooldownMs: 300000, moodDecayMs: 25 * 60 * 1000 },
    paths: { sessions: 's', moods: 'm', lastInter: 'l' },
    read: (p, d) => JSON.parse(JSON.stringify(mem[p] ?? d)),
    write: (p, v) => { mem[p] = JSON.parse(JSON.stringify(v)); },
    now: () => 1_000_000,
  });
  const calls = [];
  const run = over.run || (async (text, sid) => { calls.push({ text, sid }); return { reply: '你好', sessionId: 'ses_1' }; });
  const summarized = [];
  const summarize = over.summarize || (async (sid) => { summarized.push(sid); return { ok: true, status: 200, body: 'true' }; });
  const logs = [];
  const core = createConversationCore({
    cfg: { stickerMinGap: 2, followup: true },
    state, run, summarize,
    stageSticker: (p) => '/stage/s/' + p,
    stagePhoto: (p) => '/stage/p/' + p,
    translate: over.translate || null,
    log: (...a) => logs.push(a.join(' ')),
    now: () => 1_000_000,
  });
  return { core, state, calls, summarized, logs, mem };
}

test('cjkStats / looksEnglish: English-only and mostly-English text flagged, Chinese not', () => {
  assert.deepEqual(cjkStats('hello world'), { han: 0, lat: 10 });
  assert.equal(looksEnglish('Off the board is fine, today schedule only has three hard nails left'), true);
  assert.equal(looksEnglish('今天行程只有三個硬釘子：14:15 離開五樓'), false);
  assert.equal(looksEnglish('OK'), false);
  assert.equal(looksEnglish('```js\nconst someVeryLongEnglishNameHere = 1;\n```\n答案就是這樣。'), false);
});

test('respond: runs opencode, stores session, sets mood, strips directives', async () => {
  const { core, state, calls } = makeCore({
    run: async (text, sid) => { calls.push({ text, sid }); return { reply: '你好 [mood: 開心]', sessionId: 'ses_1' }; },
  });
  const plan = await core.respond({ chKey: 'c', userId: 'u', parts: ['hi'], imgs: [] });
  assert.equal(plan.ok, true);
  assert.equal(plan.reply, '你好');
  assert.equal(plan.mood, '開心');
  assert.equal(state.sessionOf('c'), 'ses_1');
  assert.equal(state.moodOf('c', 'u'), '平靜'); // side effect only on commitPlan
  core.commitPlan('c', 'u', plan);
  assert.equal(state.moodOf('c', 'u'), '開心');
  assert.match(calls[0].text, /系統背景/);
  assert.match(calls[0].text, /語言（硬規則）/);
});

test('respond: 400 tail-duplicate error triggers summarize + same-session retry', async () => {
  let n = 0;
  const { core, state, summarized, calls } = makeCore({
    run: async (text, sid) => {
      calls.push({ text, sid });
      n++;
      if (n === 1) return { reply: '', error: 'two assistant messages at the end cannot be continued', sessionId: 'ses_x' };
      return { reply: '第二次成功', sessionId: 'ses_x' };
    },
  });
  state.setSession('c', 'ses_x');
  const plan = await core.respond({ chKey: 'c', userId: 'u', parts: ['hi'] });
  assert.equal(plan.ok, true);
  assert.equal(plan.reply, '第二次成功');
  assert.deepEqual(summarized, ['ses_x']);
  assert.equal(calls.length, 2);
});

test('respond: no reply → ok false, session kept', async () => {
  const { core, state } = makeCore({ run: async () => ({ reply: '', error: 'boom' }) });
  state.setSession('c', 'ses_x');
  const plan = await core.respond({ chKey: 'c', userId: 'u', parts: ['hi'] });
  assert.equal(plan.ok, false);
  assert.equal(state.sessionOf('c'), 'ses_x');
});

test('language guard: English reply re-asked in same session, Chinese rewrite used', async () => {
  const prompts = [];
  const { core } = makeCore({
    run: async (text) => {
      prompts.push(text);
      if (prompts.length === 1) return { reply: 'Off the board is fine, today schedule only has three hard nails left.', sessionId: 'ses_1' };
      return { reply: '行程照舊，三件事要守住。', sessionId: 'ses_1' };
    },
  });
  const plan = await core.respond({ chKey: 'c', userId: 'u', parts: ['schedule?'] });
  assert.equal(plan.ok, true);
  assert.equal(plan.reply, '行程照舊，三件事要守住。');
  assert.equal(prompts.length, 2);
  assert.match(prompts[1], /系統提醒/);
});

test('language guard: an independent translation replaces an English reply (no same-session retry)', async () => {
  const prompts = []; const seen = [];
  const { core } = makeCore({
    run: async (text) => { prompts.push(text); return { reply: 'Off the board is fine, today schedule only has three hard nails left.', sessionId: 'ses_1' }; },
    translate: async (t) => { seen.push(t); return { ok: true, text: '行程照舊，三件事要守住。' }; },
  });
  const plan = await core.respond({ chKey: 'c', userId: 'u', parts: ['schedule?'] });
  assert.equal(plan.ok, true);
  assert.equal(plan.reply, '行程照舊，三件事要守住。');
  assert.equal(prompts.length, 1);
  assert.equal(seen.length, 1);
  assert.match(seen[0], /hard nails/);
});

test('language guard: translation failure falls back to the same-session rewrite', async () => {
  const prompts = []; let n = 0;
  const { core } = makeCore({
    run: async (text) => { prompts.push(text); n++; if (n === 1) return { reply: 'Off the board is fine, today schedule only has three hard nails left.', sessionId: 'ses_1' }; return { reply: '行程照舊，三件事要守住。', sessionId: 'ses_1' }; },
    translate: async () => ({ ok: false, error: 'HTTP 503' }),
  });
  const plan = await core.respond({ chKey: 'c', userId: 'u', parts: ['schedule?'] });
  assert.equal(plan.ok, true);
  assert.equal(plan.reply, '行程照舊，三件事要守住。');
  assert.equal(prompts.length, 2);
});

test('language guard: gives up after 2 attempts and sends as-is', async () => {
  const prompts = [];
  const { core } = makeCore({
    run: async (text) => { prompts.push(text); return { reply: 'This is still English text with enough letters to count as English.', sessionId: 'ses_1' }; },
  });
  const plan = await core.respond({ chKey: 'c', userId: 'u', parts: ['hi'] });
  assert.equal(plan.ok, true);
  assert.equal(prompts.length, 3); // initial + 2 rewrites
  assert.match(plan.reply, /still English/);
});

test('sticker quota enforced on commitPlan (not on respond)', async () => {
  const { core } = makeCore({
    run: async () => ({ reply: '好 [sticker: a.gif]', sessionId: 'ses_1' }),
  });
  const p1 = await core.respond({ chKey: 'c', userId: 'u', parts: ['hi'] });
  assert.equal(p1.sticker, '/stage/s/a.gif'); // respond does not consume quota
  const c1 = core.commitPlan('c', 'u', p1);
  assert.equal(c1.sticker, '/stage/s/a.gif');
  const p2 = await core.respond({ chKey: 'c', userId: 'u', parts: ['hi'] });
  const c2 = core.commitPlan('c', 'u', p2);
  assert.equal(c2.sticker, null);
  assert.equal(c2.reply, '好');
});

test('merge round: input text carries the 合併重寫 reminder', async () => {
  const prompts = [];
  const { core } = makeCore({
    run: async (text) => { prompts.push(text); return { reply: '合併答案', sessionId: 'ses_1' }; },
  });
  await core.respond({ chKey: 'c', userId: 'u', parts: ['b'], merge: true });
  assert.match(prompts[0], /又傳了新輸入/);
  assert.match(prompts[0], /唯一一條最終回覆/);
  assert.match(prompts[0], /不限一個主題/);
});

test('merge round: prior user inputs are listed so old questions are not forgotten', async () => {
  const prompts = [];
  const { core } = makeCore({
    run: async (text) => { prompts.push(text); return { reply: 'x', sessionId: 'ses_1' }; },
  });
  await core.respond({ chKey: 'c', userId: 'u', parts: ['how to eat'], merge: ['草稿'],
    priorInputs: ['領域展開', '（圖 1 張）', '吃完後，有甚麼好去處'] });
  assert.match(prompts[0], /本 turn 先前的用戶輸入/);
  assert.match(prompts[0], /吃完後，有甚麼好去處/);
  assert.match(prompts[0], /每一項都要回應/);
  assert.match(prompts[0], /送出前自檢/);
});

test('merge round: prior drafts are embedded so the model cannot drop them', async () => {
  const prompts = [];
  const { core } = makeCore({
    run: async (text) => { prompts.push(text); return { reply: '合併答案', sessionId: 'ses_1' }; },
  });
  await core.respond({ chKey: 'c', userId: 'u', parts: ['yummy'], merge: ['拉麵館正式開店：大人碗公…', '第二則草稿'] });
  assert.match(prompts[0], /先前尚未送出的回覆草稿/);
  assert.match(prompts[0], /拉麵館正式開店/);
  assert.match(prompts[0], /第二則草稿/);
});
