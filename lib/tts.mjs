// tts.mjs — one Breeze TTS request to the relay; never throws (null on any failure).
//
// 2026-12-30 review fix: fetch reject / AbortSignal timeout used to propagate out
// of ttsRequest and skip the single-shot fallback in synthesizeVoiceScript.
// Everything is injected so the failure modes are unit-testable.

export async function requestSpeech(
  { url, model = 'breeze-tts2', voice = 'xiaozhen', maxChars = 400, timeoutMs = 120000, fetchImpl = fetch, log = () => {} },
  input,
  direction = null,
) {
  const text = String(input || '').replace(/\s+/g, ' ').trim().slice(0, maxChars);
  if (!text) return null;
  const payload = { model, input: text, voice, response_format: 'wav' };
  if (direction) { payload.instructions = direction; payload.guidance_scale = 4; }
  try {
    const r = await fetchImpl(url, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(payload),
      signal: AbortSignal.timeout(timeoutMs),
    });
    if (!r.ok) {
      log('TTS 失敗 HTTP ' + r.status + ' ' + (await r.text().catch(() => '')).slice(0, 120));
      return null;
    }
    const buf = Buffer.from(await r.arrayBuffer());
    return buf.length ? buf : null;
  } catch (e) {
    log('TTS 請求失敗:', e && e.message ? e.message : String(e));
    return null;
  }
}
