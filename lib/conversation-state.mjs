// conversation-state.mjs — one home for every per-conversation fact the bridge keeps.
//
// Before: sessions / moods / lastInter / stickerGap / followup cooldown / name-trigger
// cooldown / channel queues were six module-level stores with three key shapes and
// mixed lifetimes (disk vs memory). This module owns conversation identity, TTLs,
// cooldowns, persistence and the per-channel queue behind one interface.

import fs from 'node:fs';

function readJson(p, def) { try { return JSON.parse(fs.readFileSync(p, 'utf8')); } catch { return def; } }
function writeJson(p, v) { fs.writeFileSync(p, JSON.stringify(v), { mode: 0o600 }); }

// 火氣最多 5 分鐘，其餘 25 分鐘衰減（原本在 bridge.mjs）
const ANNOYED_RE = /不爽|不耐煩|火大|生氣|惱火|氣噗噗|憤怒|煩躁|暴怒/;

export function createConversationState({
  cfg = {},
  paths = {},
  read = readJson,
  write = writeJson,
  now = () => Date.now(),
  log = () => {},
} = {}) {
  const sessions = read(paths.sessions, {});
  const moods = read(paths.moods, {});
  const lastInter = read(paths.lastInter, {});
  const diary = paths.diary ? read(paths.diary, {}) : {};
  const moodModes = paths.moodMode ? read(paths.moodMode, {}) : {};
  const stickerGap = new Map();     // chId -> 自上次貼圖以嚟過咗幾多條回覆
  const lastFollowupAt = {};
  const lastNameTriggerAt = {};
  const queues = new Map();         // chId -> tail promise
  const pending = new Map();        // chId -> [items] waiting to be turned into a reply
  const turnActive = new Set();     // chId 有 turn 進行中
  const burstTimers = new Map();
  const launchers = new Map();      // chId -> fn（turn 靜止時觸發）

  // ── conversation identity（多用戶計劃：只改這一處） ──
  const moodKey = (chId, uid) => JSON.stringify([chId, uid]);

  // ── session ──
  function sessionOf(chId) { return sessions[chId]; }
  function setSession(chId, sid) {
    if (!sid || sessions[chId] === sid) return;
    sessions[chId] = sid; write(paths.sessions, sessions);
  }
  function clearSession(chId) {
    delete sessions[chId]; write(paths.sessions, sessions);
  }

  // ── mood（同頻道每位成員分開） ──
  function moodOf(chId, uid) {
    const k = moodKey(chId, uid);
    const e = moods[k];
    if (!e) return '平靜';
    if (now() >= e.until) { delete moods[k]; write(paths.moods, moods); return '平靜'; }
    return e.mood;
  }
  // ── mood mode（2026-12-30）：auto（預設，系統/標籤決定）或 manual（/mood <詞> 手動固定）──
  function moodModeOf(chId, uid) {
    return moodModes[moodKey(chId, uid)] === 'manual' ? 'manual' : 'auto';
  }
  function setMoodMode(chId, uid, mode) {
    const k = moodKey(chId, uid);
    if (mode === 'manual') moodModes[k] = 'manual';
    else delete moodModes[k];
    if (paths.moodMode) write(paths.moodMode, moodModes);
  }
  function setMood(chId, uid, mood) {
    const cleaned = String(mood).trim();
    if (!cleaned) return;
    const k = moodKey(chId, uid);
    const t = now();
    for (const [kk, e] of Object.entries(moods)) if (e.until <= t) delete moods[kk];
    const decay = cfg.moodDecayMs ?? 25 * 60 * 1000;
    const duration = ANNOYED_RE.test(cleaned) ? Math.min(decay, 5 * 60 * 1000) : decay;
    if (cleaned === '平靜') delete moods[k];
    else moods[k] = { mood: cleaned, until: t + duration };
    write(paths.moods, moods);
  }

  // ── 頻道小日記（2026-12-30）：模型 [diary: 一句] 存這裡，下次 context 帶最近幾條 ──
  function diaryOf(chId, { limit = 6 } = {}) {
    const arr = Array.isArray(diary[chId]) ? diary[chId] : [];
    return arr.slice(-limit).map((e) => ({ ...e }));
  }
  function addDiary(chId, text, at = now()) {
    const t = String(text ?? '').replace(/\s+/g, ' ').trim().slice(0, 120);
    if (!t) return;
    const arr = Array.isArray(diary[chId]) ? diary[chId] : [];
    arr.push({ at, text: t });
    const max = cfg.diaryMaxEntries ?? 30;
    diary[chId] = arr.slice(-max);
    if (paths.diary) write(paths.diary, diary);
  }

  // ── last interaction ──
  function touch(chId) { lastInter[chId] = now(); write(paths.lastInter, lastInter); }
  function lastInterAt(chId) { return lastInter[chId] ?? null; }
  function channelIds() { return Object.keys(sessions); }
  function gapText(chId) {
    const t = lastInter[chId];
    if (!t) return '今天剛開始聊';
    const mins = Math.floor((now() - t) / 60000);
    if (mins < 2) return '剛才還在聊';
    if (mins < 25) return `約 ${mins} 分鐘前聊過`;
    if (mins < 120) return `隔了大約 ${mins} 分鐘`;
    if (mins < 1440) return `隔了約 ${Math.floor(mins / 60)} 小時`;
    return `隔了 ${Math.floor(mins / 1440)} 天沒互動`;
  }

  // ── sticker quota ──
  function stickerGapOf(chId) { return stickerGap.get(chId); }
  // 回傳「這輪可不可以發貼圖」並順手推進計數（間隔 minGap 條回覆才可再發）
  function grantStickerTurn(chId, wants) {
    const minGap = cfg.stickerMinGap ?? 2;
    const gapNow = stickerGap.has(chId) ? stickerGap.get(chId) : minGap;
    const allowed = !!wants && gapNow >= minGap;
    stickerGap.set(chId, allowed ? 0 : gapNow + 1);
    return allowed;
  }
  function resetStickerGap(chId) { stickerGap.set(chId, cfg.stickerMinGap ?? 2); }

  // ── cooldowns ──
  function allowNameTrigger(chId) {
    const cd = cfg.nameTriggerCooldownMs ?? 45000;
    const t = now();
    if (cd > 0 && lastNameTriggerAt[chId] && t - lastNameTriggerAt[chId] < cd) return false;
    lastNameTriggerAt[chId] = t;
    return true;
  }
  function consumeFollowupSlot(chId) {
    const cd = cfg.followupCooldownMs ?? 300000;
    const t = now();
    if (lastFollowupAt[chId] && t - lastFollowupAt[chId] < cd) return false;
    lastFollowupAt[chId] = t;
    return true;
  }

  // ── per-channel serial queue ──
  // 同一 channel 兩條訊息並發到會令 session 尾部插入兩個 assistant 訊息 → 400。
  function enqueue(chId, fn) {
    const prev = queues.get(chId) || Promise.resolve();
    const next = prev.then(fn).catch((e) => log('佇列出錯:', e && e.stack ? e.stack.split('\n')[0] : e));
    queues.set(chId, next);
    next.finally(() => { if (queues.get(chId) === next) queues.delete(chId); });
    return next;
  }

  // ── per-channel turn coordinator（2026-12-26）──
  // 一個 channel 同時只有一個 turn；turn 由輸入開始、到送出唯一一條回覆為止。
  // turn 進行中再來的 input 只會 push 入 pending，唔會另開 turn（由 handleMessage loop 自己 merge）。
  function submitInput(chId, item, launch) {
    let arr = pending.get(chId);
    if (!arr) { arr = []; pending.set(chId, arr); }
    arr.push(item);
    if (launch) launchers.set(chId, launch);
    const prev = burstTimers.get(chId);
    if (prev) clearTimeout(prev);
    burstTimers.set(chId, setTimeout(() => {
      burstTimers.delete(chId);
      if (turnActive.has(chId)) return;   // 已有 turn 進行中 → 佢會自己 consume pending
      const fn = launchers.get(chId);
      if (fn) fn();
    }, cfg.messageDebounceMs ?? 2500));
  }
  function takePendingInputs(chId) {
    const arr = pending.get(chId);
    if (!arr || !arr.length) return [];
    pending.delete(chId);
    return arr;
  }
  function hasPendingInputs(chId) {
    const arr = pending.get(chId);
    return !!(arr && arr.length);
  }
  function beginTurn(chId) { turnActive.add(chId); }
  function endTurn(chId) {
    turnActive.delete(chId);
    // turn 結束時若仍有 pending（競態）→ 立刻再起一輪，唔等 debounce timer
    if (hasPendingInputs(chId)) {
      const fn = launchers.get(chId);
      if (fn) fn();
    }
  }
  function isTurnRunning(chId) { return turnActive.has(chId); }
  // 關機排水用（2026-12-29）：有任何 turn 進行中，或有 pending 輸入未處理？
  function hasActiveWork() { return turnActive.size > 0 || pending.size > 0; }
  // 等 ms（真實時間）：期間有新 input 立即回 true，靜止到時限回 false
  function waitQuiet(chId, ms) {
    return new Promise((resolve) => {
      const t0 = Date.now();
      (function poll() {
        if (hasPendingInputs(chId)) return resolve(true);
        if (Date.now() - t0 >= ms) return resolve(false);
        setTimeout(poll, Math.min(100, ms));
      })();
    });
  }

  return {
    sessionOf, setSession, clearSession,
    moodOf, setMood, moodModeOf, setMoodMode,
    diaryOf, addDiary,
    touch, gapText, lastInterAt, channelIds,
    stickerGapOf, grantStickerTurn, resetStickerGap,
    allowNameTrigger, consumeFollowupSlot,
    enqueue,
    submitInput, takePendingInputs, hasPendingInputs,
    beginTurn, endTurn, isTurnRunning, hasActiveWork, waitQuiet,
  };
}
