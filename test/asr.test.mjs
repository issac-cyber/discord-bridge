import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { isAudioAttachment, transcribeAudio, formatVoicePart } from '../lib/asr.mjs';

test('isAudioAttachment: Discord voice messages and audio files yes, images and unknown no', () => {
  assert.equal(isAudioAttachment({ contentType: 'audio/ogg', name: 'voice-message.ogg' }), true);
  assert.equal(isAudioAttachment({ contentType: 'audio/mpeg', name: 'a.mp3' }), true);
  assert.equal(isAudioAttachment({ contentType: null, name: 'clip.opus' }), true);
  assert.equal(isAudioAttachment({ contentType: 'image/png', name: 'a.png' }), false);
  assert.equal(isAudioAttachment({ contentType: null, name: 'x.txt' }), false);
  assert.equal(isAudioAttachment({ contentType: 'application/octet-stream', name: 'a.bin' }), false);
  assert.equal(isAudioAttachment({}), false);
});

function withTmp(buf, fn) {
  const tmp = path.join(os.tmpdir(), `asr-test-${process.pid}-${Math.random().toString(36).slice(2)}.ogg`);
  fs.writeFileSync(tmp, buf);
  return Promise.resolve(fn(tmp)).finally(() => { try { fs.unlinkSync(tmp); } catch {} });
}

test('transcribeAudio: posts multipart model+file and returns text', async () => {
  await withTmp(Buffer.from('OggS-fake-audio'), async (tmp) => {
    let seen = null;
    const fetchImpl = async (url, init) => {
      seen = { url, init };
      return new Response(JSON.stringify({ text: '今天好累哦' }), { status: 200, headers: { 'content-type': 'application/json' } });
    };
    const r = await transcribeAudio(tmp, { url: 'http://127.0.0.1:8008/v1/audio/transcriptions', model: 'qwen3-asr', fetchImpl });
    assert.equal(r.ok, true);
    assert.equal(r.text, '今天好累哦');
    assert.equal(seen.url, 'http://127.0.0.1:8008/v1/audio/transcriptions');
    assert.equal(seen.init.method, 'POST');
    assert.equal(seen.init.body.get('model'), 'qwen3-asr');
    const file = seen.init.body.get('file');
    assert.ok(file, 'file field present');
    assert.equal(await file.text(), 'OggS-fake-audio');
    assert.equal(file.name, path.basename(tmp));
  });
});

test('transcribeAudio: HTTP error surfaces status and body snippet', async () => {
  await withTmp(Buffer.from('x'), async (tmp) => {
    const fetchImpl = async () => new Response('{"error":"bad audio"}', { status: 400, headers: { 'content-type': 'application/json' } });
    const r = await transcribeAudio(tmp, { url: 'http://u', model: 'qwen3-asr', fetchImpl });
    assert.equal(r.ok, false);
    assert.match(r.error, /HTTP 400/);
    assert.match(r.error, /bad audio/);
  });
});

test('transcribeAudio: network failure and missing url are reported, not thrown', async () => {
  await withTmp(Buffer.from('x'), async (tmp) => {
    const fetchImpl = async () => { throw new Error('connect ECONNREFUSED'); };
    const r = await transcribeAudio(tmp, { url: 'http://u', model: 'qwen3-asr', fetchImpl });
    assert.equal(r.ok, false);
    assert.match(r.error, /ECONNREFUSED/);
    const r2 = await transcribeAudio(tmp, { url: '', model: 'qwen3-asr', fetchImpl });
    assert.equal(r2.ok, false);
    assert.match(r2.error, /asrUrl/);
  });
});

test('formatVoicePart: transcript, duration, filename, empty transcript, error', () => {
  const a = formatVoicePart({ duration: 4, text: '今天好累' });
  assert.match(a, /語音/);
  assert.match(a, /4 秒/);
  assert.match(a, /今天好累/);
  assert.match(a, /轉錄/);

  const b = formatVoicePart({ filename: 'memo.mp3', text: '嗯' });
  assert.match(b, /音訊/);
  assert.match(b, /memo\.mp3/);
  assert.doesNotMatch(b, /秒/);

  const c = formatVoicePart({ duration: 3, text: '   ' });
  assert.match(c, /3 秒/);
  assert.match(c, /轉錄不到/);

  const d = formatVoicePart({ duration: 3, error: 'HTTP 500' });
  assert.match(d, /轉錄失敗/);
  assert.match(d, /HTTP 500/);
});
