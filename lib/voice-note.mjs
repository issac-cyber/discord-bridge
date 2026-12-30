// voice-note.mjs — turn a TTS wav into the pieces Discord needs for a native
// voice message: an ogg/opus file, duration_secs, and a 256-byte waveform.
//
// ffmpeg and fs are injected (execFileImpl) so this stays testable.

import fs from 'node:fs';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { parseWav, buildWaveform } from './wav.mjs';

export function toVoiceNote(wavPath, outDir, { execFileImpl = execFile, timeoutMs = 60000 } = {}) {
  let wav;
  try {
    wav = fs.readFileSync(wavPath);
  } catch (e) {
    return Promise.resolve({ ok: false, error: '讀不到 wav：' + (e && e.message) });
  }
  const p = parseWav(wav);
  if (!p.ok) return Promise.resolve({ ok: false, error: 'wav 解析失敗' });
  const outPath = path.join(outDir, 'discord-bridge-voice-' + Date.now() + '.ogg');
  const args = ['-hide_banner', '-loglevel', 'error', '-y', '-i', wavPath, '-ac', '1', '-ar', '48000', '-c:a', 'libopus', '-b:a', '48k', '-f', 'ogg', outPath];
  return new Promise((resolve) => {
    execFileImpl('ffmpeg', args, { timeout: timeoutMs }, (err) => {
      if (err) return resolve({ ok: false, error: (err && err.message) || String(err) });
      try {
        const st = fs.statSync(outPath);
        if (!st.size) return resolve({ ok: false, error: 'ffmpeg 輸出是空的' });
      } catch (e) {
        return resolve({ ok: false, error: 'ffmpeg 輸出不存在：' + ((e && e.message) || e) });
      }
      resolve({
        ok: true,
        path: outPath,
        durationSecs: Math.max(1, Math.round(p.durationSecs)),
        waveform: buildWaveform(p.data),
      });
    });
  });
}
