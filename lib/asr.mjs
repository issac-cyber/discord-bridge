// asr.mjs — inbound voice/audio attachments: detect them, transcribe through an
// OpenAI-compatible /audio/transcriptions endpoint, and turn the result into a
// prompt part for the agent. Pure I/O helpers, injectable for tests.

import fs from 'node:fs';
import path from 'node:path';

const AUDIO_EXT = new Set(['.ogg', '.opus', '.mp3', '.m4a', '.wav', '.flac', '.webm']);

export function isAudioAttachment(att) {
  const ct = String(att?.contentType || '').toLowerCase();
  if (ct.startsWith('audio/')) return true;
  if (ct) return false;
  const ext = path.extname(String(att?.name || '')).toLowerCase();
  return AUDIO_EXT.has(ext);
}

export async function transcribeAudio(filePath, { url, model = 'qwen3-asr', fetchImpl = fetch, timeoutMs = 90000 } = {}) {
  if (!url) return { ok: false, error: '未設定 asrUrl' };
  try {
    const buf = fs.readFileSync(filePath);
    const form = new FormData();
    form.append('model', model);
    form.append('file', new Blob([buf], { type: 'audio/ogg' }), path.basename(filePath));
    const res = await fetchImpl(url, { method: 'POST', body: form, signal: AbortSignal.timeout(timeoutMs) });
    if (!res.ok) {
      const body = (await res.text().catch(() => '')).trim().slice(0, 200);
      return { ok: false, error: `HTTP ${res.status}${body ? '：' + body : ''}` };
    }
    const j = await res.json();
    return { ok: true, text: String(j?.text ?? '').trim() };
  } catch (e) {
    const msg = e && e.name === 'TimeoutError' ? `轉錄逾時（${timeoutMs} ms）` : (e && e.message) || String(e);
    return { ok: false, error: msg };
  }
}

export function formatVoicePart({ text = '', duration = null, filename = '', error = null } = {}) {
  const hasDur = Number.isFinite(Number(duration)) && Number(duration) > 0;
  const label = hasDur
    ? `語音訊息（${Math.round(Number(duration))} 秒）`
    : `音訊檔案${filename ? `（${filename}）` : ''}`;
  if (error) {
    return `〔用戶傳了一段${label}，但自動轉錄失敗（${error}）。請自然告訴用戶這次聽不到，請他再傳一次或打字。〕`;
  }
  const t = String(text || '').trim();
  if (!t) {
    return `〔用戶傳了一段${label}，但自動轉錄不到內容（可能是空白、雜音或太小聲）。請自然告訴用戶聽不到，請他再傳一次或打字。〕`;
  }
  return `〔用戶傳了一段${label}。本機自動語音轉錄（可能有錯字或聽錯，請按上下文理解；自然回應即可，不用提「轉錄」兩個字）：\n${t}〕`;
}
