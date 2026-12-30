import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { makeWav } from '../lib/wav.mjs';
import { toVoiceNote } from '../lib/voice-note.mjs';

function tmpWav() {
  const data = Buffer.alloc(48000 * 2, 0x20);
  const p = path.join(os.tmpdir(), 'vn-test-' + Date.now() + '.wav');
  fs.writeFileSync(p, makeWav({ sampleRate: 48000, channels: 1, bits: 16, data }));
  return p;
}

test('toVoiceNote transcodes through the injected ffmpeg and returns duration + waveform', async () => {
  const wavPath = tmpWav();
  const outDir = fs.mkdtempSync(path.join(os.tmpdir(), 'vn-out-'));
  let seenArgs = null;
  const execFileImpl = (cmd, args, opts, cb) => {
    seenArgs = { cmd, args };
    fs.writeFileSync(args[args.length - 1], Buffer.from('OggS-fake'));
    cb(null, '', '');
  };
  const r = await toVoiceNote(wavPath, outDir, { execFileImpl });
  assert.equal(r.ok, true);
  assert.equal(seenArgs.cmd, 'ffmpeg');
  assert.ok(seenArgs.args.includes('libopus'));
  assert.ok(seenArgs.args.includes('48000'));
  assert.ok(fs.existsSync(r.path));
  assert.equal(r.durationSecs, 1);
  assert.equal(typeof r.waveform, 'string');
  assert.equal(Buffer.from(r.waveform, 'base64').length, 256);
});

test('toVoiceNote reports failure without throwing when ffmpeg fails', async () => {
  const wavPath = tmpWav();
  const outDir = fs.mkdtempSync(path.join(os.tmpdir(), 'vn-out-'));
  const execFileImpl = (cmd, args, opts, cb) => cb(new Error('ffmpeg exploded'));
  const r = await toVoiceNote(wavPath, outDir, { execFileImpl });
  assert.equal(r.ok, false);
  assert.match(r.error, /ffmpeg exploded/);
});
