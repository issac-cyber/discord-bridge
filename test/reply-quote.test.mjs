import test from 'node:test';
import assert from 'node:assert/strict';
import { formatReplyQuote } from '../lib/reply-quote.mjs';

test('reply quote: a reply to the bot names the bot sentence', () => {
  const q = formatReplyQuote({ fromBot: true, content: '收到，切快速模式：之後 tag 一句就答' });
  assert.equal(q, '〔回覆你先前那句：「收到，切快速模式：之後 tag 一句就答」〕');
});

test('reply quote: a reply to the user names the user and strips mentions', () => {
  const q = formatReplyQuote({ fromBot: false, authorName: 'Isaac433350', content: '<@123456> 呢對鞋幾錢？' });
  assert.equal(q, '〔回覆Isaac433350先前那句：「呢對鞋幾錢？」〕');
  assert.equal(formatReplyQuote({ fromBot: false, authorName: '', content: 'hi' }), '〔回覆用戶先前那句：「hi」〕');
});

test('reply quote: long content is truncated and marked', () => {
  const q = formatReplyQuote({ fromBot: true, content: '字'.repeat(700), maxChars: 600 });
  assert.ok(q.includes('已截短'));
  assert.ok(q.includes('原句共 700 字'));
  assert.ok(q.length < 700);
});

test('reply quote: attachment-only or empty referenced message', () => {
  assert.equal(formatReplyQuote({ fromBot: true, content: '  ', attachmentCount: 2 }), '〔回覆你先前那條訊息（2 個附件，無文字）〕');
  assert.equal(formatReplyQuote({ content: '', attachmentCount: 0 }), null);
  assert.equal(formatReplyQuote(), null);
});
