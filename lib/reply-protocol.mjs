// reply-protocol.mjs — Discord reply markup protocol (one place for every tag).
//
// The model's reply is plain text plus hidden directives:
//   [sticker: <path>]  [photo: <path>]  [react: emoji]  [mood: word]  [followup: short]
// parseReply() does one pass: strip leaked thinking fences, trim leaks, extract the
// directives, return the clean body. File validation/staging is injected via the
// stageSticker / stagePhoto adapters (null = feature off), so this module stays pure
// and directly testable.

export const PHOTO_MAX = 4;

const LEAK_START = /\n+\s*(?:Wait\b|Wait—|Hmm\b|Let me\b|Let's\b|Checking\b|Actually\b|I wrote\b|I should\b|Rewrite\b|自我檢查|檢查簡體)/i;
const SINGLE_EMOJI_RE = new RegExp('^\\p{RGI_Emoji}$', 'v');

// Discord 支援 markdown：只整理多餘空白，保留 **粗體**、# 標題、- 清單、code block 等格式。
export function sanitizeReply(text) {
  return String(text ?? '').replace(/\r\n/g, '\n').replace(/\n{4,}/g, '\n\n\n').trim();
}

export function parseReply(raw, { stageSticker = null, stagePhoto = null, log = () => {} } = {}) {
  let t = sanitizeReply(raw);

  // 模型有時把思考寫成 ```note / thinking / reasoning 圍欄：剪走。
  t = t.replace(/```(?:note|notes|thinking|thought|reasoning|analysis)[^\n]*\n[\s\S]*?\n```\s*/gi, '');

  if (stageSticker) {
    const all = [...t.matchAll(/\[sticker:\s*[^\]]+]/gi)];
    if (all.length) {
      const last = all[all.length - 1];
      const tail = t.slice(last.index + last[0].length).trim();
      if (tail) {
        // 只係 liveness 標籤（[react]/[mood]/[followup]）或 [photo:..] 就留返；其他＝洩漏，剪走。
        if (/^(?:\[(?:react|mood|followup|photo)\s*[:：][^\]]*\]\s*)+$/i.test(tail)) {
          t = t.slice(0, last.index + last[0].length) + '\n' + tail;
        } else {
          log('剪走 sticker 後嘅洩漏文字：', JSON.stringify(tail.slice(0, 80)));
          t = t.slice(0, last.index + last[0].length);
        }
      }
    }
  }
  const lm = t.match(LEAK_START);
  if (lm) {
    const rest = t.slice(lm.index);
    const rw = rest.match(/(?:Let me rewrite|Rewrite|重寫|重寫|Redo)[:：]?\s*\n+/i);
    if (rw) t = rest.slice(rw.index + rw[0].length);
    else t = t.slice(0, lm.index).trim();
  }

  // [sticker: path] — last marker wins; every marker is stripped from the body.
  let sticker = null;
  const ms = [...t.matchAll(/\[sticker:\s*([^\]]+?)\s*\]/gi)];
  t = t.replace(/\[sticker:[^\]]*\]/gi, '');
  if (stageSticker && ms.length) {
    try {
      const rawPath = ms[ms.length - 1][1].trim().replace(/^["'`]+|["'`]+$/g, '');
      sticker = stageSticker(rawPath);
    } catch { sticker = null; }
  }

  // [photo: path] — up to PHOTO_MAX valid staged files; every marker is stripped.
  const photos = [];
  if (stagePhoto) {
    const re = /\[photo\s*[:：]\s*([^\]\r\n]+?)\s*\]/gi;
    let m;
    while ((m = re.exec(t)) !== null) {
      if (photos.length >= PHOTO_MAX) break;
      const s = stagePhoto(m[1]);
      if (s && !photos.includes(s)) photos.push(s);
    }
  }
  t = t.replace(/\[photo\s*[:：][^\]]*\]/gi, '');

  // liveness 隱藏標籤：[react:..] [mood:..] [followup:..]
  let reaction = null, mood = null, followup = null;
  t = t.replace(/\[react\s*[:：]\s*([^\]\r\n]*)\]/gi, (_m, v) => {
    const c = v.trim();
    if (!reaction && (SINGLE_EMOJI_RE.test(c) || SINGLE_EMOJI_RE.test(c + '\uFE0F'))) reaction = c;
    else if (!reaction && /^<a?:[A-Za-z0-9_]{2,32}:\d+>$/.test(c)) reaction = c;
    return '';
  });
  t = t.replace(/\[\s*moods?\s*[:：]\s*([^\]\r\n]{1,20})\]/gi, (_m, v) => {
    if (!mood) mood = v.replace(/[\r\n\t]+/g, ' ').trim().slice(0, 12);
    return '';
  });
  t = t.replace(/\[followup\s*[:：]\s*([^\]\r\n]{1,120})\]/gi, (_m, v) => {
    if (!followup) followup = v.replace(/[\r\n\t]+/g, ' ').trim().slice(0, 80);
    return '';
  });
  t = t.replace(/\n{3,}/g, '\n\n').trim();

  return { text: t, sticker, photos, reaction, mood, followup };
}


// 一個 opencode run 內可以有多條 assistant text message（text → tool call → 再一條 text）。
// 最後一條可能只係「手滑修正」之類 meta note；唔好當佢係最終回覆（2026-12-26 事故）。
function looksLikeMetaNote(text, prev) {
  const t = String(text || '').trim();
  if (!t) return false;
  const short = t.length <= 100;
  if (/^(?:（|\()/.test(t) && short) return true;
  if (short && /(?:手滑|修正|更正|重寫|重写|打錯|written pass|fix in final|again:)/i.test(t)) return true;
  if (prev && t.length < prev.length * 0.4 && /(?:Wait|Let me|Hmm|sorry)/i.test(t.slice(0, 40))) return true;
  return false;
}

// texts: 按時序的 assistant text message 內容。
export function pickFinalReply(texts) {
  const arr = (Array.isArray(texts) ? texts : []).map((t) => String(t || '').trim()).filter(Boolean);
  if (!arr.length) return '';
  if (arr.length === 1) return arr[0];
  const last = arr[arr.length - 1];
  const prev = arr[arr.length - 2];
  if (looksLikeMetaNote(last, prev)) return prev;
  return last;
}
