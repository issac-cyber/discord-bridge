// reminders.mjs — one-shot reminders for the Discord bridge.
//
// Pure functions; the bridge persists { nextId, items } to
// ~/.local/state/discord-bridge/reminders.json and sweeps every reminderCheckMs.
// Times are Hong Kong (fixed UTC+8, no DST).

const UNIT_MS = { m: 60 * 1000, h: 60 * 60 * 1000, d: 24 * 60 * 60 * 1000 };
const BAD_TIME = '時間格式不支援（例：30m、1h30m、2d、18:00）';

export function parseReminderTime(spec, nowMs) {
  const s = String(spec ?? '').trim();
  if (!s) return { ok: false, error: BAD_TIME };
  if (/^(?:\d+\s*[mhd]\s*)+$/i.test(s)) {
    let total = 0;
    for (const m of s.matchAll(/(\d+)\s*([mhd])/gi)) total += Number(m[1]) * UNIT_MS[m[2].toLowerCase()];
    if (total > 0) return { ok: true, dueAt: nowMs + total };
    return { ok: false, error: BAD_TIME };
  }
  const cm = s.match(/^([01]?\d|2[0-3]):([0-5]\d)$/);
  if (cm) {
    const hh = Number(cm[1]);
    const mm = Number(cm[2]);
    const hk = new Date(nowMs + 8 * 3600 * 1000);
    const y = hk.getUTCFullYear();
    const mo = hk.getUTCMonth();
    const da = hk.getUTCDate();
    let dueAt = Date.UTC(y, mo, da, hh, mm) - 8 * 3600 * 1000;
    if (dueAt <= nowMs) dueAt += 24 * 3600 * 1000;
    return { ok: true, dueAt };
  }
  return { ok: false, error: BAD_TIME };
}

export function addReminder(store, { chId, userId, dueAt, text, now }) {
  const base = store && Array.isArray(store.items) ? store : { nextId: 1, items: [] };
  const id = Number(base.nextId) || 1;
  const item = { id, chId, userId, dueAt, text: String(text ?? ''), createdAt: now };
  return { store: { nextId: id + 1, items: [...base.items, item] }, item };
}

export function takeDue(store, now) {
  const items = store && Array.isArray(store.items) ? store.items : [];
  const due = items.filter((it) => it.dueAt <= now).sort((a, b) => a.dueAt - b.dueAt);
  const rest = items.filter((it) => it.dueAt > now);
  return { due, store: { ...(store || { nextId: 1 }), items: rest } };
}

export function splitDueForDelivery(due, now, { maxLatenessMs = 24 * 60 * 60 * 1000 } = {}) {
  const deliver = [];
  const late = [];
  for (const it of due || []) {
    if (now - it.dueAt > maxLatenessMs) late.push(it);
    else deliver.push(it);
  }
  return { deliver, late };
}

export function removeReminder(store, id, chId = null) {
  const items = store && Array.isArray(store.items) ? store.items : [];
  const target = Number(id);
  if (!Number.isFinite(target)) return { store: store || { nextId: 1, items: [] }, removed: false };
  const rest = items.filter((it) => !(it.id === target && (chId == null || it.chId === chId)));
  return { store: { ...(store || { nextId: 1 }), items: rest }, removed: rest.length !== items.length };
}

export function formatReminderWhen(dueAt) {
  const d = new Date(dueAt + 8 * 3600 * 1000);
  const p = (n) => String(n).padStart(2, '0');
  return `${p(d.getUTCMonth() + 1)}-${p(d.getUTCDate())} ${p(d.getUTCHours())}:${p(d.getUTCMinutes())}`;
}

// 2026-12-30 review fix：送失敗時保留提醒（記 attempts），連續失敗 maxAttempts 次才放棄。
export function recordFailure(store, id, chId, { maxAttempts = 3 } = {}) {
  const items = store && Array.isArray(store.items) ? store.items : [];
  let giveUp = false;
  const next = [];
  for (const it of items) {
    if (it.id === id && (chId == null || it.chId === chId)) {
      const attempts = (it.attempts || 0) + 1;
      if (attempts >= maxAttempts) { giveUp = true; continue; }
      next.push({ ...it, attempts });
    } else next.push(it);
  }
  return { store: { ...(store || { nextId: 1 }), items: next }, giveUp };
}
