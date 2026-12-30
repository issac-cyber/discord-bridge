import test from 'node:test';
import assert from 'node:assert/strict';
import { collectUnanswered } from '../lib/recover.mjs';

const now = 1_800_000_000_000;
let seq = 0;
const mk = (o = {}) => ({ id: 'm' + (++seq), authorId: 'u1', isBot: false, content: 'hi', mentionsBot: false, createdTimestamp: now - 60_000, ...o });
const base = { botId: 'bot', isDM: true, isAllowed: (id) => id === 'u1', nameTriggers: ['Bridge'], now };

test('recover: latest user message after bot reply is returned; latest bot message means answered', () => {
  const botMsg = mk({ authorId: 'bot', isBot: true, createdTimestamp: now - 120_000 });
  const userMsg = mk({ createdTimestamp: now - 60_000 });
  assert.deepEqual(collectUnanswered([botMsg, userMsg], base).map((m) => m.id), [userMsg.id]);
  // 已回覆：bot 嘅訊息比用戶新 → 冇未回覆
  const answeredUser = mk({ createdTimestamp: now - 120_000 });
  const answeredBot = mk({ authorId: 'bot', isBot: true, createdTimestamp: now - 60_000 });
  assert.deepEqual(collectUnanswered([answeredUser, answeredBot], base), []);
  assert.deepEqual(collectUnanswered([], base), []);
});

test('recover: burst of unanswered messages comes back in time order', () => {
  const botMsg = mk({ authorId: 'bot', isBot: true, createdTimestamp: now - 300_000 });
  const m1 = mk({ content: 'first', createdTimestamp: now - 200_000 });
  const m2 = mk({ content: 'second', createdTimestamp: now - 100_000 });
  assert.deepEqual(collectUnanswered([m2, botMsg, m1], base).map((m) => m.id), [m1.id, m2.id]);
});

test('recover: guild channel needs @mention or name trigger', () => {
  const dm = { ...base, isDM: false };
  const plain = mk({ content: 'just chatting' });
  assert.deepEqual(collectUnanswered([plain], dm), []);
  const mentioned = mk({ content: 'hey', mentionsBot: true });
  assert.deepEqual(collectUnanswered([mentioned], dm).map((m) => m.id), [mentioned.id]);
  const named = mk({ content: 'Bridge 幫我看' });
  assert.deepEqual(collectUnanswered([named], dm).map((m) => m.id), [named.id]);
});

test('recover: skips commands, old messages, other users, and already-retried ids', () => {
  assert.deepEqual(collectUnanswered([mk({ content: '!new' })], base), []);
  assert.deepEqual(collectUnanswered([mk({ createdTimestamp: now - 25 * 60 * 60 * 1000 })], base), []);
  assert.deepEqual(collectUnanswered([mk({ authorId: 'stranger' })], base), []);
  const retried = mk({ content: 'already tried' });
  assert.deepEqual(collectUnanswered([retried], { ...base, retriedIds: new Set([retried.id]) }), []);
  // other bots' messages are skipped, not treated as a reply
  const otherBot = mk({ authorId: 'otherbot', isBot: true, createdTimestamp: now - 30_000 });
  const userMsg = mk({ createdTimestamp: now - 60_000 });
  assert.deepEqual(collectUnanswered([userMsg, otherBot], base).map((m) => m.id), [userMsg.id]);
});
