import test from 'node:test';
import assert from 'node:assert/strict';
import { normalizeVoiceMode, voiceModeOf, withVoiceMode, parseVoiceArg, shouldVoiceReply, describeVoiceMode } from '../lib/voice-mode.mjs';

test('normalizeVoiceMode: legacy boolean true keeps the channel on', () => {
  assert.equal(normalizeVoiceMode(true), 'on');
  assert.equal(normalizeVoiceMode('on'), 'on');
  assert.equal(normalizeVoiceMode('mirror'), 'mirror');
  assert.equal(normalizeVoiceMode(false), 'off');
  assert.equal(normalizeVoiceMode(undefined), 'off');
  assert.equal(normalizeVoiceMode('weird'), 'off');
});

test('voiceModeOf / withVoiceMode: read, set, delete without mutating input', () => {
  const store = { a: true };
  assert.equal(voiceModeOf(store, 'a'), 'on');
  assert.equal(voiceModeOf(store, 'b'), 'off');
  const s2 = withVoiceMode(store, 'a', 'mirror');
  assert.equal(s2.a, 'mirror');
  assert.equal(store.a, true);
  const s3 = withVoiceMode(s2, 'a', 'off');
  assert.equal('a' in s3, false);
  assert.equal('a' in s2, true);
});

test('parseVoiceArg accepts three modes case-insensitively, rejects others', () => {
  assert.equal(parseVoiceArg('ON'), 'on');
  assert.equal(parseVoiceArg(' mirror '), 'mirror');
  assert.equal(parseVoiceArg('off'), 'off');
  assert.equal(parseVoiceArg('x'), null);
  assert.equal(parseVoiceArg(''), null);
});

test('shouldVoiceReply: on always, mirror only for voice input, off never', () => {
  assert.equal(shouldVoiceReply('on', { hadVoiceInput: false }), true);
  assert.equal(shouldVoiceReply('mirror', { hadVoiceInput: true }), true);
  assert.equal(shouldVoiceReply('mirror', { hadVoiceInput: false }), false);
  assert.equal(shouldVoiceReply('off', { hadVoiceInput: true }), false);
});

test('describeVoiceMode names each mode', () => {
  assert.match(describeVoiceMode('on'), /開/);
  assert.match(describeVoiceMode('mirror'), /鏡像/);
  assert.match(describeVoiceMode('off'), /關/);
});
