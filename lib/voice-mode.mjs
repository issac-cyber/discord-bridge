// voice-mode.mjs — per-channel voice reply mode (off / on / mirror).
//
// Stored in ~/.local/state/discord-bridge/voice.json as { [chKey]: mode }.
// Older files hold a boolean (true = on); normalizeVoiceMode() keeps those working.
// Pure functions only: the bridge reads/writes the JSON.

export function normalizeVoiceMode(v) {
  if (v === true) return 'on';
  const s = String(v ?? '').trim().toLowerCase();
  if (s === 'on') return 'on';
  if (s === 'mirror') return 'mirror';
  return 'off';
}

export function voiceModeOf(store, chKey) {
  return normalizeVoiceMode(store ? store[chKey] : undefined);
}

export function withVoiceMode(store, chKey, mode) {
  const next = { ...(store || {}) };
  const m = normalizeVoiceMode(mode);
  if (m === 'off') delete next[chKey];
  else next[chKey] = m;
  return next;
}

export function parseVoiceArg(arg) {
  const s = String(arg ?? '').trim().toLowerCase();
  if (s === 'on') return 'on';
  if (s === 'mirror') return 'mirror';
  if (s === 'off') return 'off';
  return null;
}

export function shouldVoiceReply(mode, { hadVoiceInput = false } = {}) {
  if (mode === 'on') return true;
  if (mode === 'mirror') return !!hadVoiceInput;
  return false;
}

export function describeVoiceMode(mode) {
  if (mode === 'on') return '開（每次文字回覆附語音）';
  if (mode === 'mirror') return '鏡像（用戶傳語音才回語音）';
  return '關';
}
