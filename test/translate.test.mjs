import test from 'node:test';
import assert from 'node:assert/strict';
import { translateToChinese } from '../lib/translate.mjs';

test('translateToChinese: posts chat/completions and returns the translated text', async () => {
  let seen = null;
  const fetchImpl = async (url, init) => {
    seen = { url, init };
    return new Response(JSON.stringify({ choices: [{ message: { content: '行程照舊，三件事要守住。' } }] }), { status: 200, headers: { 'content-type': 'application/json' } });
  };
  const r = await translateToChinese('Off the board is fine, today schedule only has three hard nails left.', {
    url: 'http://127.0.0.1:8008/v1/chat/completions', model: 'qwen4-35b-a3b', fetchImpl,
  });
  assert.equal(r.ok, true);
  assert.equal(r.text, '行程照舊，三件事要守住。');
  assert.equal(seen.url, 'http://127.0.0.1:8008/v1/chat/completions');
  assert.equal(seen.init.method, 'POST');
  const body = JSON.parse(seen.init.body);
  assert.equal(body.model, 'qwen4-35b-a3b');
  assert.equal(body.messages.length, 2);
  assert.match(body.messages[0].content, /繁體中文/);
  assert.match(body.messages[0].content, /只輸出譯文/);
  assert.equal(body.messages[1].content, 'Off the board is fine, today schedule only has three hard nails left.');
});

test('translateToChinese: empty url / HTTP error / network error report without throwing', async () => {
  const r1 = await translateToChinese('hello world', { url: '' });
  assert.equal(r1.ok, false);
  assert.match(r1.error, /translateUrl/);

  const fetchHttp = async () => new Response('{"error":"overloaded"}', { status: 503 });
  const r2 = await translateToChinese('hello world', { url: 'http://u', model: 'm', fetchImpl: fetchHttp });
  assert.equal(r2.ok, false);
  assert.match(r2.error, /HTTP 503/);

  const fetchBoom = async () => { throw new Error('ECONNREFUSED'); };
  const r3 = await translateToChinese('hello world', { url: 'http://u', model: 'm', fetchImpl: fetchBoom });
  assert.equal(r3.ok, false);
  assert.match(r3.error, /ECONNREFUSED/);

  const fetchEmpty = async () => new Response(JSON.stringify({ choices: [{ message: { content: '   ' } }] }), { status: 200 });
  const r4 = await translateToChinese('hello world', { url: 'http://u', model: 'm', fetchImpl: fetchEmpty });
  assert.equal(r4.ok, false);
  assert.match(r4.error, /空/);
});
