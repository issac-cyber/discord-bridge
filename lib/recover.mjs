// recover.mjs — 重啟恢復（2026-12-29）：開機掃頻道最新訊息，找「用戶講過但 bot 之後冇回過」嘅訊息。
// 純邏輯（唔掂 discord.js）：呼叫方把每條訊息攤平成物件傳入。
//
// 規則：
//  - 由最新往回掃；撞到 bot 自己嘅訊息＝已覆蓋，停（佢之後嘅用戶訊息先算未回覆）；
//  - 只收 allowed 用戶、addressed（DM／@bot／叫名）、非 `!` 指令、maxAgeMs 之內、未重試過嘅訊息；
//  - 回傳按時間升序（＝原訊息順序），呼叫方逐條重播一次。

export function collectUnanswered(msgs, {
  botId,
  isDM = false,
  isAllowed = () => true,
  nameTriggers = [],
  now = Date.now(),
  maxAgeMs = 24 * 60 * 60 * 1000,
  retriedIds = new Set(),
} = {}) {
  const arr = [...(msgs || [])].sort((a, b) => a.createdTimestamp - b.createdTimestamp);
  const out = [];
  for (let i = arr.length - 1; i >= 0; i--) {
    const m = arr[i];
    if (String(m.authorId) === String(botId)) break; // bot 自己最新一條＝已覆蓋
    if (m.isBot) continue; // 其他 bot 嘅訊息唔算
    if (!isAllowed(m.authorId)) continue;
    const addressed = isDM || !!m.mentionsBot || nameTriggers.some((t) => (m.content || '').includes(t));
    if (!addressed) continue;
    if ((m.content || '').trim().startsWith('!')) continue;
    if (now - m.createdTimestamp > maxAgeMs) break; // 再早嘅更舊
    if (retriedIds.has(m.id)) continue;
    out.push(m);
  }
  return out.reverse();
}
