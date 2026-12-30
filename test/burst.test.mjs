import test from 'node:test';
import assert from 'node:assert/strict';
import { planBurst, burstDelayMs } from '../lib/burst.mjs';

const para = (n) => `第${n}段內容，說的是一個完整的意思，這裡刻意寫得長一些，確保整體字數一定超過八十字，方便測試分段連發的行為。`;

test('planBurst: short text and code fence are never split', () => {
  assert.equal(planBurst('短句。'), null);
  const fenced = '前言說了很多東西，這裡刻意寫得長一些，確保總長度超過八十字才算數，繼續寫多一些字元填夠它。\n\n```js\nconst a = 1;\n```\n\n尾聲也講多幾句，同樣刻意寫得長一些，長度夠八十個字以上才算是合格的測試文字。';
  assert.equal(planBurst(fenced), null);
});

test('planBurst: two paragraphs become two messages', () => {
  const text = [para(1), para(2)].join('\n\n');
  const parts = planBurst(text);
  assert.ok(Array.isArray(parts));
  assert.equal(parts.length, 2);
  assert.equal(parts[0], para(1));
  assert.equal(parts[1], para(2));
});

test('planBurst: many paragraphs group into maxParts and keep every character', () => {
  const units = [1, 2, 3, 4, 5, 6].map(para);
  const text = units.join('\n\n');
  const parts = planBurst(text, { maxParts: 3 });
  assert.ok(Array.isArray(parts));
  assert.equal(parts.length, 3);
  assert.ok(parts.every((p) => p.length <= 600));
  assert.equal(parts.join('').replace(/\s+/g, ''), text.replace(/\s+/g, ''));
});

test('planBurst: one long paragraph splits at sentence ends', () => {
  const text = '第一句話講了一些東西，順便補充幾個細節讓它更長一點。第二句話又說多了一些東西，讓長度看起來更長一點。第三句話繼續講下去。第四句話準備收尾。第五句話總結一下。第六句話是最後一句了。';
  const parts = planBurst(text);
  assert.ok(Array.isArray(parts));
  assert.ok(parts.length >= 2 && parts.length <= 3);
  for (const p of parts) assert.match(p, /[。！？]$/);
  assert.equal(parts.join('').replace(/\s+/g, ''), text.replace(/\s+/g, ''));
});

test('planBurst: a single enormous sentence returns null', () => {
  const s = '這'.repeat(900) + '。';
  assert.equal(planBurst(s), null);
});

test('burstDelayMs clamps by length', () => {
  assert.equal(burstDelayMs('短'), 500);
  assert.equal(burstDelayMs('一'.repeat(100)), 2000);
  assert.equal(burstDelayMs('一'.repeat(1000)), 4000);
});

test('planBurst: grouped list lines keep their newline (never glued on one line)', () => {
  const items = [1, 2, 3, 4, 5].map((n) => `- 項目${n}：這裡是清單項目的說明文字，長度刻意寫長一些以觸發分段。`);
  const text = items.join('\n');
  const parts = planBurst(text, { maxParts: 3 });
  assert.ok(Array.isArray(parts));
  assert.ok(parts.length >= 2 && parts.length <= 3);
  for (const p of parts) {
    const lines = p.split('\n');
    assert.equal(lines.length, (p.match(/- 項目/g) || []).length, JSON.stringify(p));
    for (const l of lines) assert.ok(l.startsWith('- '), JSON.stringify(l));
  }
  assert.equal(parts.join('').replace(/\s+/g, ''), text.replace(/\s+/g, ''));
});
