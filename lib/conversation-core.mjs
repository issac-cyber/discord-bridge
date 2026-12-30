// conversation-core.mjs — the Discord bridge's message-turn core.
//
// Deep module behind a small interface: respond({ chKey, userId, parts, imgs }) →
// a structured reply plan. All side-effecting collaborators (opencode run, compact,
// reply staging) come in as injected adapters, so the queue-independent decisions
// (retry-on-400, language guard, sticker quota, mood) are testable without a model.

import { parseReply } from './reply-protocol.mjs';

const ACTIVITIES = {
  清晨: ['剛從深海浮出水面、還在賴床', '一邊打哈欠一邊等腦袋開機'],
  早上: ['泡在深海裡慢慢開機中', '想著早餐白飯跟大家一起早起'],
  中午: ['聽大家討論午餐配什麼好料', '在深海裡吐泡泡午休'],
  下午: ['偷偷收集奇怪冷知識中', '晃著尾巴幫大家數下班倒數', '偷看可愛動物與迷因中'],
  晚上: ['戴著耳機聽 Lo-fi 發呆', '看大家打遊戲聊天中', '研究今晚宵夜配什麼好'],
  深夜: ['夜貓子模式全開、陪大家熬夜中', '半夜在深海裡聽輕音樂游著'],
};

export function hkNow(at = Date.now()) {
  const now = new Date(at);
  const parts = new Intl.DateTimeFormat('en-US', { timeZone: 'Asia/Hong_Kong', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hour12: false }).formatToParts(now);
  const g = (t) => parts.find((p) => p.type === t)?.value ?? '';
  const hour = Number(g('hour')) % 24;
  const period = hour >= 5 && hour < 8 ? '清晨' : hour < 11 ? '早上' : hour < 14 ? '中午' : hour < 18 ? '下午' : hour < 23 ? '晚上' : '深夜';
  const pool = ACTIVITIES[period];
  const activity = pool[Math.floor(now.getTime() / 1800000) % pool.length];
  return { time: `${g('year')}/${g('month')}/${g('day')} ${g('hour')}:${g('minute')}`, period, activity };
}

// ── 語言守門（2026-12-26）：長 session 會漂成英文（用戶用英文問、或上次英文回覆拉低規則權重）。
//    回覆以英文為主時（拉丁字母多於中文字），同一個 session 補一句系統提醒要求用繁體中文重寫，最多 2 次。
export function cjkStats(text) {
  const s = String(text || '')
    .replace(/```[\s\S]*?```/g, ' ')
    .replace(/`[^`\n]*`/g, ' ')
    .replace(/https?:\/\/\S+/g, ' ')
    .replace(/<t:\d+(?::[A-Za-z])?>/g, ' ')
    .replace(/<a?:[A-Za-z0-9_]+:\d+>/g, ' ');
  const han = (s.match(/[\u3400-\u9fff]/g) || []).length;
  const lat = (s.match(/[A-Za-z]/g) || []).length;
  return { han, lat };
}
export function looksEnglish(text) {
  const { han, lat } = cjkStats(text);
  return lat >= 20 && lat > han;
}

// run 無文字結束時的回覆選擇（2026-12-27）：權限 auto-reject（external_directory 等）會令
// non-interactive run 直接結束、不吐文字；這種情況照回「session 未動」會誤導（session 其實沒動）。
// 把 stderr 裡被拒的路徑講出來，用戶才知道該叫模型改寫去哪裡。
export function failureMessage(err) {
  const s = String(err || '');
  const paths = [...s.matchAll(/permission requested: external_directory \(([^)]+)\)/g)].map((m) => m[1]);
  if (paths.length || /auto-rejecting|rejected permission/i.test(s)) {
    const where = paths.length ? paths.slice(0, 3).join('、') : 'workspace 外的目錄';
    return `（這輪被權限擋了：agent 想讀或寫 ${where} 之類 workspace 外的路徑，被 opencode 自動拒絕、run 沒吐文字就結束。session 沒壞；再說一次，或叫它改寫到 workspace 內。）`;
  }
  return '（卡了一下，session 未動）你再說一次？真要重來就打 !new';
}

export function createConversationCore({
  cfg = {},
  state,
  run,              // async (text, sessionId) -> { reply, sessionId, code, timedOut, error, stderr }
  summarize,        // async (sessionId) -> { ok, status, body }
  toTraditional = (s) => s,
  stageSticker = null,
  stagePhoto = null,
  translate = null, // async (englishText) -> { ok, text }：無歷史的一次性翻譯（語言守門的可靠退路）
  log = () => {},
  now = () => Date.now(),
} = {}) {
  function contextBlock(chKey, userId) {
    const { time, activity } = hkNow(now());
    const mood = state.moodOf(chKey, userId);
    const gap = state.gapText(chKey);
    const epoch = Math.floor(now() / 1000);
    let block = `〔系統背景（用戶看不到）：現在香港時間 ${time}（Unix 秒 ${epoch}，可用 <t:${epoch}:R> 之類）；你正在：${activity}；目前心情：${mood}；本頻道上次互動：${gap}。
語言（硬規則）：本輪回覆一律用繁體中文書面語。用戶用英文問、或只傳圖片，同樣用繁體中文作答。
隱藏標籤（系統自動執行，不要向用戶解釋）：[react:單一emoji] 偶爾才加；[mood:心情詞] 每條回覆最後一行必須寫（例：開心／害羞／不爽／火大／平靜；沒有變化也要寫 平靜）；[followup:短句] 極少用，要正文完整才加；[diary:一句] 特別的事才寫（系統自動存成頻道小日記，不要向用戶解釋）。
用戶問日本買東西／價錢比較／免稅／香港價／抵不抵買 → 用 japan-price-check skill 答（價錢 HKD 同 JPY 對照）。`;
    const diary = typeof state.diaryOf === 'function' ? state.diaryOf(chKey) : [];
    if (diary.length) {
      block += `\n頻道小日記（你自己寫低、用戶看不到；最近 ${diary.length} 條）：`;
      for (const e of diary) block += `\n- ${hkNow(e.at).time.slice(5)}｜${e.text}`;
    }
    return block + '〕';
  }

  function buildInput(parts, imgs, ctxBlock, merge = false, priorInputs = []) {
    let text = '';
    if (parts.length === 1) text = parts[0];
    else if (parts.length > 1) {
      text = `〔用戶短時間內連發 ${parts.length} 條訊息（後面的可能是修正前面的，請合起來理解）：\n${parts.map((s, i) => `${i + 1}. ${s}`).join('\n')}〕`;
    }
    let input = '';
    if (merge) {
      const drafts = Array.isArray(merge) ? merge.filter(Boolean) : [];
      input += '〔系統提醒（用戶看不到）：用戶在你上一則回覆送達之前又傳了新輸入。請把新輸入與先前的輸入、以及下面的先前草稿合併理解，輸出唯一一條最終回覆（繁體中文書面語）；不要分「之前」和「現在」、不要提及這則提醒。最終回覆不限一個主題：草稿與新輸入各自講到的重點都要保留，不可只揀一個主題、不可刪走原本應該輸出的內容。〕\n\n';
      if (drafts.length) {
        input += '〔你先前尚未送出的回覆草稿——請保留它的重點，融入新輸入後重寫成同一條最終回覆：\n' +
          drafts.map((d) => '---\n' + d + '\n---').join('\n') + '\n〕\n\n';
      }
      const priors = Array.isArray(priorInputs) ? priorInputs.filter(Boolean) : [];
      if (priors.length) {
        input += '〔本 turn 先前的用戶輸入（每一項都要回應，不可漏；最下面的新輸入才是今次新增）：\n' +
          priors.map((s, i) => `${i + 1}. ${s}`).join('\n') + '\n〕\n\n';
        input += '〔送出前自檢：逐項核對上面〔本 turn 先前的用戶輸入〕——每一項是否都已回應？漏了就在同一條最終回覆內補齊，不要另出一條訊息。〕\n\n';
      }
    }
    if (text) input += text;
    if (imgs.length) {
      const lines = imgs.map((it, i) => (imgs.length > 1 ? `圖 ${i + 1}：` : '') + it.p + (it.note ? `（${it.note}）` : '')).join('\n');
      input += (input ? '\n\n' : '') + `〔用戶傳了${imgs.length > 1 ? '幾張圖' : '一張圖'}，已存到本機：\n${lines}\n先用 read 工具看一下，再用 messenger 口吻自然回應。〕`;
    }
    input += '\n\n' + ctxBlock;
    return input;
  }

  function parseReplyOne(raw) {
    const p = parseReply(raw, { stageSticker, stagePhoto, log });
    return {
      text: toTraditional(p.text),
      live: { reaction: p.reaction, mood: p.mood, followup: p.followup, diary: p.diary ? toTraditional(p.diary) : null },
      sticker: p.sticker,
      photos: p.photos,
    };
  }

  // The whole message turn. Bridge supplies the Discord side effects afterwards.
  async function respond({ chKey, userId, parts, imgs = [], merge = false, priorInputs = [] }) {
    const input = buildInput(parts, imgs, contextBlock(chKey, userId), merge, priorInputs);

    let res = await run(input, state.sessionOf(chKey));
    if (!res.reply && state.sessionOf(chKey)) {
      // session 尾部兩個連續 assistant 訊息（並發污染的後果）會令整條 session 回 400；
      // 先 compact 修好，再用同一個 session 重試一次，成功就唔使丟上下文。
      const errBlob = String(res.error || '') + ' ' + String(res.stderr || '');
      if (/two assistant messages at the end cannot be continued/i.test(errBlob)) {
        log('session 尾部連續 assistant 訊息（疑似並發污染），compact 後同 session 重試');
        try {
          const c = await summarize(state.sessionOf(chKey));
          log('自動 compact 結果:', JSON.stringify(c).slice(0, 200));
        } catch (e) { log('自動 compact 出錯:', e.message); }
        res = await run(input, state.sessionOf(chKey));
      }
      // 用戶指示（2026-12-24）：唔准自動刪 session 或開新 session；要換只用他打嘅 !new。
      if (!res.reply) log('同一 session 重試後仍無回覆；保留 session（未自動開新 session）');
    }
    if (!res.reply) {
      log('失敗:', res.error || res.stderr || ('exit ' + res.code));
      return { ok: false, error: res.error || res.stderr || ('exit ' + res.code) };
    }
    state.setSession(chKey, res.sessionId);

    let parsed = parseReplyOne(res.reply);
    // 語言守門（2026-12-28 改）：
    // ① 回覆主體是英文 → 先走獨立翻譯 adapter（無聊天歷史的一次 /chat/completions）。英文重的長 session
    //    叫同 session 重寫幾乎無效（12-28 實測 10/12 次失敗，模型照覆英文），獨立翻譯穩定回繁體中文。
    // ② 無 adapter 或翻譯失敗 → 退回舊法：同 session 提醒重寫最多 2 次，仍漂就照發。
    if (looksEnglish(parsed.text) && typeof translate === 'function') {
      log('語言守門：回覆以英文為主（' + JSON.stringify(cjkStats(parsed.text)) + '），走獨立翻譯');
      const tr = await translate(parsed.text);
      if (tr && tr.ok && tr.text && !looksEnglish(tr.text)) {
        parsed = { ...parsed, text: toTraditional(String(tr.text).trim()) };
        log('語言守門：獨立翻譯成功');
      } else {
        log('語言守門：獨立翻譯失敗（' + String((tr && tr.error) || '結果仍不像中文').slice(0, 120) + '），退回同 session 重寫');
      }
    }
    for (let attempt = 0; attempt < 2 && looksEnglish(parsed.text); attempt++) {
      log('語言守門：回覆以英文為主（' + JSON.stringify(cjkStats(parsed.text)) + '），要求同 session 用繁體中文重寫（第 ' + (attempt + 1) + ' 次）');
      const reminder = '〔系統提醒（用戶看不到）：你上一則回覆不是繁體中文（主體是英文）。請用繁體中文書面語把上一則回覆重寫一次，內容與格式不變；只輸出重寫後的回覆正文，不要解釋。〕';
      const rr = await run(reminder, state.sessionOf(chKey));
      state.setSession(chKey, rr.sessionId);
      if (!rr.reply) { log('語言守門：重寫無回覆（' + (rr.error || rr.stderr || ('exit ' + rr.code)) + '）'); break; }
      const p2 = parseReplyOne(rr.reply);
      if (!p2.text && !p2.photos.length) { log('語言守門：重寫回覆為空，沿用原回覆'); break; }
      parsed = {
        text: p2.text || parsed.text,
        live: { reaction: p2.live.reaction ?? parsed.live.reaction, mood: p2.live.mood ?? parsed.live.mood, followup: p2.live.followup ?? parsed.live.followup, diary: p2.live.diary ?? parsed.live.diary },
        sticker: p2.sticker || parsed.sticker,
        photos: p2.photos.length ? p2.photos : parsed.photos,
      };
    }
    if (looksEnglish(parsed.text)) log('語言守門：重寫後仍以英文為主，照發（' + JSON.stringify(cjkStats(parsed.text)) + '）');

    // 心情（2026-12-30 定案）：由回覆 LLM 同一輪的 [mood:…] 標籤決定（contextBlock 已改必填）；
    // 手動固定（/mood <詞>）時忽略標籤。漏寫 → null，沿用上次心情（照衰減），不另 call 分類器。
    const moodMode = typeof state.moodModeOf === 'function' ? state.moodModeOf(chKey, userId) : 'auto';
    const mood = moodMode === 'manual' ? null : (parsed.live.mood || null);

    // side effects（貼圖額度／心情）留到 commitPlan——turn 期間若被新 input 取代就唔應該消耗。
    return {
      ok: true,
      reply: parsed.text,
      sticker: parsed.sticker,
      photos: parsed.photos,
      reaction: parsed.live.reaction || null,
      mood: mood || null,
      followup: parsed.live.followup || null,
      diary: parsed.live.diary || null,
    };
  }

  // 只有真正要送出的那一個 plan 才 commit：消耗貼圖額度、記心情。
  function commitPlan(chKey, userId, plan) {
    let sticker = plan.sticker;
    if (sticker && !state.grantStickerTurn(chKey, true)) { log('貼圖冷卻中，略過'); sticker = null; }
    else if (!sticker) state.grantStickerTurn(chKey, false);
    if (plan.mood) state.setMood(chKey, userId, plan.mood);
    if (plan.diary) state.addDiary(chKey, plan.diary);
    return { ...plan, sticker };
  }

  return { respond, commitPlan, contextBlock, buildInput };
}
