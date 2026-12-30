import test from 'node:test';
import assert from 'node:assert/strict';
import { requestSpeech } from '../lib/tts.mjs';

const cfg = { url: 'http://tts.local/v1/audio/speech', model: 'breeze-tts2', voice: 'xiaozhen', maxChars: 400, timeoutMs: 1000 };

test('requestSpeech: posts payload with direction and returns the wav buffer', async () => {
  let seen = null;
  const fetchImpl = async (url, init) => {
    seen = { url, init };
    return new Response(Buffer.from('RIFF....WAVE'), { status: 200 });
  };
  const buf = await requestSpeech({ ...cfg, fetchImpl }, '你好', '語氣輕快');
  assert.ok(Buffer.isBuffer(buf));
  assert.equal(buf.length, 12);
  const body = JSON.parse(seen.init.body);
  assert.equal(body.input, '你好');
  assert.equal(body.instructions, '語氣輕快');
  assert.equal(body.guidance_scale, 4);
  assert.equal(body.voice, 'xiaozhen');
});

test('requestSpeech: network throw / timeout never propagates (returns null)', async () => {
  const logs = [];
  const fetchBoom = async () => { throw new Error('ECONNRESET'); };
  const r1 = await requestSpeech({ ...cfg, fetchImpl: fetchBoom, log: (...a) => logs.push(a.join(' ')) }, '你好', null);
  assert.equal(r1, null);
  assert.ok(logs.some((l) => /TTS 請求失敗/.test(l)));

  const fetchTimeout = async () => { const e = new Error('timed out'); e.name = 'TimeoutError'; throw e; };
  assert.equal(await requestSpeech({ ...cfg, fetchImpl: fetchTimeout, log: () => {} }, '你好', null), null);

  const fetchHttp = async () => new Response('overloaded', { status: 503 });
  assert.equal(await requestSpeech({ ...cfg, fetchImpl: fetchHttp, log: () => {} }, '你好', null), null);

  assert.equal(await requestSpeech({ ...cfg, fetchImpl: fetchBoom, log: () => {} }, '   ', 'x'), null);
});
