import test from 'node:test';
import assert from 'node:assert/strict';
import { createConversationState } from '../lib/conversation-state.mjs';

function makeState(over = {}) {
  const mem = { s: {}, m: {}, l: {} };
  let t = 1_000_000;
  const s = createConversationState({
    cfg: { moodDecayMs: 25 * 60 * 1000, stickerMinGap: 2, nameTriggerCooldownMs: 45000, followupCooldownMs: 300000, messageDebounceMs: 10 },
    paths: { sessions: 's', moods: 'm', lastInter: 'l' },
    read: (p, d) => JSON.parse(JSON.stringify(mem[p] ?? d)),
    write: (p, v) => { mem[p] = JSON.parse(JSON.stringify(v)); },
    now: () => t,
    ...over,
  });
  return { s, mem, advance: (ms) => { t += ms; }, now: () => t };
}

test('session set/get/clear persists through the injected store', () => {
  const { s, mem } = makeState();
  assert.equal(s.sessionOf('c1'), undefined);
  s.setSession('c1', 'ses_a');
  assert.equal(s.sessionOf('c1'), 'ses_a');
  assert.equal(mem.s.c1, 'ses_a');
  s.clearSession('c1');
  assert.equal(s.sessionOf('c1'), undefined);
  assert.equal(mem.s.c1, undefined);
});

test('mood has a TTL and annoyed mood expires sooner (5 min cap)', () => {
  const { s, advance } = makeState();
  assert.equal(s.moodOf('c', 'u'), '平靜');
  s.setMood('c', 'u', '開心');
  assert.equal(s.moodOf('c', 'u'), '開心');
  advance(24 * 60 * 1000);
  assert.equal(s.moodOf('c', 'u'), '開心');
  advance(2 * 60 * 1000);
  assert.equal(s.moodOf('c', 'u'), '平靜');

  s.setMood('c', 'u', '火大');
  advance(4 * 60 * 1000);
  assert.equal(s.moodOf('c', 'u'), '火大');
  advance(61 * 1000);
  assert.equal(s.moodOf('c', 'u'), '平靜');
});

test('mood is per (channel, user)', () => {
  const { s } = makeState();
  s.setMood('c', 'u1', '不爽');
  assert.equal(s.moodOf('c', 'u1'), '不爽');
  assert.equal(s.moodOf('c', 'u2'), '平靜');
  assert.equal(s.moodOf('c2', 'u1'), '平靜');
});

test('sticker quota: one sticker per minGap+1 turns', () => {
  const { s } = makeState();
  // 第一次：gap 預設=minGap → 可發
  assert.equal(s.grantStickerTurn('c', true), true);
  assert.equal(s.stickerGapOf('c'), 0);
  // 接下來兩條沒有貼圖 → gap 1, 2
  assert.equal(s.grantStickerTurn('c', false), false);
  assert.equal(s.stickerGapOf('c'), 1);
  assert.equal(s.grantStickerTurn('c', false), false);
  assert.equal(s.stickerGapOf('c'), 2);
  // 現在 gap=minGap → 可再發
  assert.equal(s.grantStickerTurn('c', true), true);
  // 冷卻中的貼圖被拒
  assert.equal(s.grantStickerTurn('c', true), false);
  assert.equal(s.stickerGapOf('c'), 1);
  s.resetStickerGap('c');
  assert.equal(s.stickerGapOf('c'), 2);
});

test('name trigger and followup cooldowns', () => {
  const { s, advance, now } = makeState();
  assert.equal(s.allowNameTrigger('c'), true);
  assert.equal(s.allowNameTrigger('c'), false);
  advance(46000);
  assert.equal(s.allowNameTrigger('c'), true);

  assert.equal(s.consumeFollowupSlot('c'), true);
  assert.equal(s.consumeFollowupSlot('c'), false);
  advance(300001);
  assert.equal(s.consumeFollowupSlot('c'), true);
});

test('enqueue serialises per channel, different channels run independently', async () => {
  const { s } = makeState();
  const seen = [];
  const p1 = s.enqueue('c', async () => { await new Promise((r) => setTimeout(r, 20)); seen.push('a1'); });
  const p2 = s.enqueue('c', async () => { seen.push('a2'); });
  const p3 = s.enqueue('d', async () => { seen.push('b1'); });
  await Promise.all([p1, p2, p3]);
  assert.deepEqual(seen.slice(seen.indexOf('a1')), ['a1', 'a2']);
  assert.ok(seen.includes('b1'));
});

test('submitInput debounces and launches one turn when idle', async () => {
  const { s } = makeState();
  let launches = 0;
  s.submitInput('c', 'm1', () => { launches++; });
  s.submitInput('c', 'm2', () => { launches++; });
  await new Promise((r) => setTimeout(r, 40));
  assert.equal(launches, 1);
  assert.deepEqual(s.takePendingInputs('c'), ['m1', 'm2']);
  assert.deepEqual(s.takePendingInputs('c'), []);
});

test('input during an active turn does not launch a second turn; waitQuiet sees it', async () => {
  const { s } = makeState();
  let launches = 0;
  s.submitInput('c', 'a', () => { launches++; });
  await new Promise((r) => setTimeout(r, 40));
  assert.equal(launches, 1);
  s.beginTurn('c');
  assert.deepEqual(s.takePendingInputs('c'), ['a']);
  s.submitInput('c', 'b', () => { launches++; });
  await new Promise((r) => setTimeout(r, 40));
  assert.equal(launches, 1); // same turn — no second launch
  assert.equal(s.hasPendingInputs('c'), true);
  assert.equal(await s.waitQuiet('c', 200), true);
  assert.deepEqual(s.takePendingInputs('c'), ['b']);
  s.endTurn('c');
});

test('ten inputs during an active turn stay in one pending batch in order', async () => {
  const { s } = makeState();
  let launches = 0;
  s.beginTurn('c');
  for (let i = 0; i < 10; i++) s.submitInput('c', 'm' + i, () => { launches++; });
  await new Promise((r) => setTimeout(r, 40));
  assert.equal(launches, 0); // active turn — debounce timers must not launch another turn
  assert.equal(s.hasPendingInputs('c'), true);
  assert.deepEqual(s.takePendingInputs('c'), ['m0', 'm1', 'm2', 'm3', 'm4', 'm5', 'm6', 'm7', 'm8', 'm9']);
  assert.equal(s.hasPendingInputs('c'), false);
  s.endTurn('c');
});

test('hasActiveWork: true while a turn runs or an input is pending, false when idle', () => {
  const { s } = makeState();
  assert.equal(s.hasActiveWork(), false);
  s.beginTurn('c');
  assert.equal(s.hasActiveWork(), true);
  s.endTurn('c');
  assert.equal(s.hasActiveWork(), false);
  s.beginTurn('c');
  s.submitInput('c', 'm', () => {});
  assert.equal(s.hasActiveWork(), true);
  s.takePendingInputs('c');
  assert.equal(s.hasActiveWork(), true); // turn 仍在跑
  s.endTurn('c');
  assert.equal(s.hasActiveWork(), false);
  // 只有 debounce 中嘅 pending（未 launch）都算有活
  s.submitInput('c', 'm2', () => {});
  assert.equal(s.hasActiveWork(), true);
  s.takePendingInputs('c');
  assert.equal(s.hasActiveWork(), false);
});

test('waitQuiet returns false when the channel stays quiet', async () => {
  const { s } = makeState();
  assert.equal(await s.waitQuiet('c', 60), false);
});

test('endTurn re-launches when pending inputs remain', async () => {
  const { s } = makeState();
  let launches = 0;
  s.beginTurn('c');
  s.submitInput('c', 'x', () => { launches++; });
  await new Promise((r) => setTimeout(r, 40));
  assert.equal(launches, 0); // timer saw an active turn
  s.endTurn('c');
  assert.equal(launches, 1);
});

test('gapText reflects elapsed time buckets', () => {
  const { s, advance } = makeState();
  assert.equal(s.gapText('c'), '今天剛開始聊');
  s.touch('c');
  assert.equal(s.gapText('c'), '剛才還在聊');
  advance(10 * 60 * 1000);
  assert.equal(s.gapText('c'), '約 10 分鐘前聊過');
  advance(30 * 60 * 1000);
  assert.equal(s.gapText('c'), '隔了大約 40 分鐘');
  advance(3 * 60 * 60 * 1000);
  assert.equal(s.gapText('c'), '隔了約 3 小時');
  advance(2 * 24 * 60 * 60 * 1000);
  assert.equal(s.gapText('c'), '隔了 2 天沒互動');
});
