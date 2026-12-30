import test from 'node:test';
import assert from 'node:assert/strict';
import { parseWav, makeWav, buildWaveform, concatWavBuffers } from '../lib/wav.mjs';

function pcm(samples) {
  const b = Buffer.alloc(samples.length * 2);
  samples.forEach((v, i) => b.writeInt16LE(v, i * 2));
  return b;
}

test('makeWav / parseWav round-trip a 1-second mono 48k wav', () => {
  const data = pcm(new Array(48000).fill(1000));
  const w = makeWav({ sampleRate: 48000, channels: 1, bits: 16, data });
  const p = parseWav(w);
  assert.equal(p.ok, true);
  assert.equal(p.sampleRate, 48000);
  assert.equal(p.channels, 1);
  assert.equal(p.bits, 16);
  assert.equal(p.data.length, 96000);
  assert.equal(p.durationSecs, 1);
});

test('parseWav rejects garbage', () => {
  assert.equal(parseWav(Buffer.from('not a wav')).ok, false);
});

test('buildWaveform: silent is all zero, full-scale is 255, length 256 base64', () => {
  const silent = Buffer.from(buildWaveform(pcm(new Array(1024).fill(0))), 'base64');
  assert.equal(silent.length, 256);
  assert.ok(silent.every((b) => b === 0));
  const loud = Buffer.from(buildWaveform(pcm(new Array(1024).fill(32767))), 'base64');
  assert.ok(loud.every((b) => b === 255));
});

test('concatWavBuffers joins two 0.5s wavs into one 1s wav', () => {
  const mk = (n) => makeWav({ sampleRate: 48000, channels: 1, bits: 16, data: Buffer.alloc(n, 1) });
  const out = concatWavBuffers([mk(48000), mk(48000)]);
  const p = parseWav(out);
  assert.equal(p.ok, true);
  assert.equal(p.data.length, 96000);
  assert.equal(p.durationSecs, 1);
});

test('concatWavBuffers refuses mismatched formats', () => {
  const a = makeWav({ sampleRate: 48000, channels: 1, bits: 16, data: Buffer.alloc(10) });
  const b = makeWav({ sampleRate: 24000, channels: 1, bits: 16, data: Buffer.alloc(10) });
  assert.throws(() => concatWavBuffers([a, b]), /wav format mismatch/);
});
