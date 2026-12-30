// wav.mjs — small pure helpers for 16-bit PCM wav buffers (parse, build, waveform).
//
// Used by voice-note.mjs (Discord voice message: duration_secs + waveform) and
// later by per-sentence TTS concatenation (concatWavBuffers).

export function parseWav(buf) {
  if (!Buffer.isBuffer(buf) || buf.length < 44) return { ok: false };
  if (buf.toString('ascii', 0, 4) !== 'RIFF' || buf.toString('ascii', 8, 12) !== 'WAVE') return { ok: false };
  let off = 12;
  let fmt = null;
  let data = null;
  while (off + 8 <= buf.length) {
    const id = buf.toString('ascii', off, off + 4);
    const size = buf.readUInt32LE(off + 4);
    const body = off + 8;
    if (id === 'fmt ') {
      if (body + 16 > buf.length) return { ok: false };
      const audioFormat = buf.readUInt16LE(body);
      const channels = buf.readUInt16LE(body + 2);
      const sampleRate = buf.readUInt32LE(body + 4);
      const bits = buf.readUInt16LE(body + 14);
      if (audioFormat !== 1) return { ok: false };
      fmt = { channels, sampleRate, bits };
    } else if (id === 'data') {
      const end = Math.min(body + size, buf.length);
      data = buf.subarray(body, end);
    }
    off = body + size + (size % 2);
  }
  if (!fmt || !data || fmt.bits !== 16 || !fmt.channels || !fmt.sampleRate) return { ok: false };
  const durationSecs = data.length / (fmt.sampleRate * fmt.channels * 2);
  return { ok: true, ...fmt, data, durationSecs };
}

export function makeWav({ sampleRate, channels = 1, bits = 16, data }) {
  const b = Buffer.isBuffer(data) ? data : Buffer.from(data ?? []);
  const header = Buffer.alloc(44);
  header.write('RIFF', 0, 'ascii');
  header.writeUInt32LE(36 + b.length, 4);
  header.write('WAVE', 8, 'ascii');
  header.write('fmt ', 12, 'ascii');
  header.writeUInt32LE(16, 16);
  header.writeUInt16LE(1, 20);
  header.writeUInt16LE(channels, 22);
  header.writeUInt32LE(sampleRate, 24);
  header.writeUInt32LE(sampleRate * channels * (bits / 8), 28);
  header.writeUInt16LE(channels * (bits / 8), 32);
  header.writeUInt16LE(bits, 34);
  header.write('data', 36, 'ascii');
  header.writeUInt32LE(b.length, 40);
  return Buffer.concat([header, b]);
}

// Discord voice-message waveform: base64 of 256 amplitude bytes (0..255).
export function buildWaveform(pcm, { buckets = 256 } = {}) {
  const n = Math.max(1, buckets | 0);
  const out = Buffer.alloc(n);
  const samples = Math.floor(pcm.length / 2);
  if (samples > 0) {
    for (let i = 0; i < n; i++) {
      const start = Math.floor((i * samples) / n);
      const end = Math.max(start + 1, Math.floor(((i + 1) * samples) / n));
      let peak = 0;
      for (let s = start; s < end && s < samples; s++) {
        const v = Math.abs(pcm.readInt16LE(s * 2));
        if (v > peak) peak = v;
      }
      out[i] = Math.min(255, Math.round((peak / 32767) * 255));
    }
  }
  return out.toString('base64');
}

// 逐句 TTS 的 wav 拼接（2026-12-30）：所有輸入須為相同格式的 16-bit PCM。
export function concatWavBuffers(buffers) {
  const parsed = (buffers || []).map(parseWav);
  if (!parsed.length || parsed.some((p) => !p.ok)) throw new Error('wav format mismatch');
  const f = parsed[0];
  if (parsed.some((p) => p.sampleRate !== f.sampleRate || p.channels !== f.channels || p.bits !== f.bits)) {
    throw new Error('wav format mismatch');
  }
  return makeWav({ sampleRate: f.sampleRate, channels: f.channels, bits: f.bits, data: Buffer.concat(parsed.map((p) => p.data)) });
}
