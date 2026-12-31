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
    const all = [...t.matchAll(/\[sticker\s*[:：]\s*[^\]]+]/gi)];
    if (all.length) {
      const last = all[all.length - 1];
      const tail = t.slice(last.index + last[0].length).trim();
      if (tail) {
        // 只係 liveness 標籤（[react]/[mood]/[followup]）或 [photo:..] 就留返；其他＝洩漏，剪走。
        if (/^(?:\[(?:react|moods?|followup|photo|diary)\s*[:：][^\]]*\]\s*)+$/i.test(tail)) {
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
  // 全形冒號與冒號前空白都收（模型在中文語境會寫 [sticker： …]）——與 DIRECTIVE_ONLY_RE 同一套語法。
  let sticker = null;
  const ms = [...t.matchAll(/\[sticker\s*[:：]\s*([^\]]+?)\s*\]/gi)];
  t = t.replace(/\[sticker\s*[:：][^\]]*\]/gi, '');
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
  let reaction = null, mood = null, followup = null, diary = null;
  t = t.replace(/\[react\s*[:：]\s*([^\]\r\n]*)\]/gi, (_m, v) => {
    const c = v.trim();
    if (!reaction && (SINGLE_EMOJI_RE.test(c) || SINGLE_EMOJI_RE.test(c + '\uFE0F'))) reaction = c;
    else if (!reaction && /^<a?:[A-Za-z0-9_]{2,32}:\d+>$/.test(c)) reaction = c;
    return '';
  });
  // 長度上限唔寫入 regex（* 而非 {1,20}/{1,120}）：DIRECTIVE_ONLY_RE 唔限長度，
  // 兩邊要同一把尺，否則超長標籤會漏成文字（值下面已有 slice 截短）。
  t = t.replace(/\[\s*moods?\s*[:：]\s*([^\]\r\n]*)\]/gi, (_m, v) => {
    if (!mood) mood = v.replace(/[\r\n\t]+/g, ' ').trim().slice(0, 12);
    return '';
  });
  t = t.replace(/\[followup\s*[:：]\s*([^\]\r\n]*)\]/gi, (_m, v) => {
    if (!followup) followup = v.replace(/[\r\n\t]+/g, ' ').trim().slice(0, 80);
    return '';
  });
  t = t.replace(/\[diary\s*[:：]\s*([^\]\r\n]*)\]/gi, (_m, v) => {
    const c = v.replace(/[\r\n\t]+/g, ' ').replace(/\s+/g, ' ').trim();
    if (!diary && c) diary = c.slice(0, 120);
    return '';
  });
  t = t.replace(/\n{3,}/g, '\n\n').trim();

  return { text: t, sticker, photos, reaction, mood, followup, diary };
}


// 一個 opencode run 內可以有多條 assistant text message（text → tool call → 再一條 text）。
// 最後一條可能只係「手滑修正」之類 meta note；唔好當佢係最終回覆（2026-12-26 事故）。
function looksLikeMetaNote(text, prev) {
  const t = String(text || '').trim();
  if (!t) return false;
  const short = t.length <= 100;
  if (/^(?:（|\()/.test(t) && short) return true;
  if (short && /(?:手滑|修正|更正|重寫|重写|打錯|written pass|fix in final|again:)/i.test(t)) return true;
  // 2026-12-31 incident: after auto-compaction the model ends with "補一張收尾貼圖，答案已在上一則給齊。"
  // referring to a previous message that was never sent (one reply per turn). Treat such lines as meta notes.
  if (short && /(?:上一則|上一條|上一句|上則|答案已在|答案見上|見上一則|補一張|收尾貼圖|上面已給)/.test(t)) return true;
  if (prev && t.length < prev.length * 0.4 && /(?:Wait|Let me|Hmm|sorry)/i.test(t.slice(0, 40))) return true;
  return false;
}

// Internal text, not a reply: auto-compaction summaries ("## Objective …") and opencode's
// post-compaction continuation prompt ("Continue if you have next steps…").
function isInternalText(text) {
  const t = String(text || '').trim();
  if (!t) return true;
  if (/^##\s*Objective\b/.test(t)) return true;
  if (/^Continue if you have next steps\b/i.test(t)) return true;
  return false;
}

// 純 directive 訊息：整條只由隱藏標籤組成（模型常在 tool call 後把 "[sticker: …]" 單獨發一條）。
// 這些是指令不是回覆：不得參與「最終回覆」挑選——2026-12-29 事故＝尾條獨立貼圖標籤被當成
// 最終回覆、正文被丟棄，用戶只收貼圖（貼圖冷卻時什麼都收不到）。
const DIRECTIVE_ONLY_RE = /^(?:\[(?:sticker|photo|react|moods?|followup|diary)\s*[:：][^\]\r\n]*\]\s*)+$/i;
export function isDirectiveOnly(text) { return DIRECTIVE_ONLY_RE.test(String(text ?? '').trim()); }

// texts: 按時序的 assistant text message 內容。
export function pickFinalReply(texts) {
  const arr = (Array.isArray(texts) ? texts : []).map((t) => String(t || '').trim()).filter((t) => t && !isInternalText(t));
  if (!arr.length) return '';
  // 標籤-only 訊息拿掉；標籤掛回正文尾端，讓 parseReply 統一剝／stage。
  const directiveMsgs = arr.filter(isDirectiveOnly);
  const bodies = arr.filter((t) => !isDirectiveOnly(t));
  if (!bodies.length) return directiveMsgs.join('\n');
  const last = bodies[bodies.length - 1];
  const prev = bodies[bodies.length - 2];
  // 單一正文無從比較（prev 為 undefined）——meta-note 判斷只在有多條正文時才有意義。
  const chosen = bodies.length > 1 && looksLikeMetaNote(last, prev) ? prev : last;
  return directiveMsgs.length ? chosen + '\n' + directiveMsgs.join('\n') : chosen;
}
