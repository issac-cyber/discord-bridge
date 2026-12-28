// translate.mjs — one-shot Traditional Chinese rewrite of an English reply.
//
// The per-session rewrite reminder works in fresh sessions but fails in long,
// English-heavy sessions (the model just repeats its English reply). This is
// the reliable fallback: a stateless /chat/completions call with no chat
// history, asked only to translate the text.

const SYSTEM_PROMPT = `你是專業翻譯員。把用戶提供的一則英文回覆完整翻譯成標準繁體中文（香港書面語；不要用廣東話口語字：唔、嘅、喺、係、佢、呢、咁、嗰、啲、睇、揀、今次 等一律不用）。
保留原本的 markdown 格式、清單、粗體、emoji、<t:…> 時間標籤、連結、程式碼、數字與專有名詞不變；不要增減內容、不要解釋，只輸出譯文本身。`;

export async function translateToChinese(text, { url, model = 'qwen4-35b-a3b', fetchImpl = fetch, timeoutMs = 90000 } = {}) {
  if (!url) return { ok: false, error: '未設定 translateUrl' };
  try {
    const body = JSON.stringify({
      model,
      messages: [
        { role: 'system', content: SYSTEM_PROMPT },
        { role: 'user', content: String(text ?? '') },
      ],
      temperature: 0.2,
    });
    const res = await fetchImpl(url, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body,
      signal: AbortSignal.timeout(timeoutMs),
    });
    if (!res.ok) {
      const b = (await res.text().catch(() => '')).trim().slice(0, 200);
      return { ok: false, error: `HTTP ${res.status}${b ? '：' + b : ''}` };
    }
    const j = await res.json();
    const out = String(j?.choices?.[0]?.message?.content ?? '').trim();
    if (!out) return { ok: false, error: '翻譯回覆是空的' };
    return { ok: true, text: out };
  } catch (e) {
    const msg = e && e.name === 'TimeoutError' ? `翻譯逾時（${timeoutMs} ms）` : (e && e.message) || String(e);
    return { ok: false, error: msg };
  }
}
