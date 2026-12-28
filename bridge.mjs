#!/usr/bin/env node
// Discord ↔ local AI agent bridge: forwards Discord messages to a local agent CLI and posts the reply back.
// 官方 Discord Bot API（discord.js）→ opencode run（discord-big-fat-fish agent，固定 session 續傳）→ 只送最終文字
// 帶 liveness 功能（NICK-159/dafeiyu-discord 移植）：心情、[react]/[mood]/[followup] 標籤、叫名觸發、上線作息。
// 設定：~/.config/discord-bridge/config.json；token 在 ~/.config/discord-bridge/token（0600）。
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import crypto from 'node:crypto';
import { spawn, execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { DatabaseSync } from 'node:sqlite';
import { Client, GatewayIntentBits, ActivityType, ChannelType, Partials } from 'discord.js';
import { createConversationState } from './lib/conversation-state.mjs';
import { pickFinalReply } from './lib/reply-protocol.mjs';
import { createConversationCore, hkNow, failureMessage } from './lib/conversation-core.mjs';
import { shouldIdleCompact } from './lib/idle-compact.mjs';
import { formatReplyQuote } from './lib/reply-quote.mjs';
import { isAudioAttachment, transcribeAudio, formatVoicePart } from './lib/asr.mjs';
import { translateToChinese } from './lib/translate.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const CFG_DIR = path.join(os.homedir(), '.config/discord-bridge');
const cfg = JSON.parse(fs.readFileSync(process.env.DISCORD_BRIDGE_CONFIG || path.join(CFG_DIR, 'config.json'), 'utf8'));
const TOKEN = process.env.DISCORD_BOT_TOKEN || fs.readFileSync(path.join(CFG_DIR, 'token'), 'utf8').trim();
const STATE_DIR = path.join(os.homedir(), '.local/state/discord-bridge');
fs.mkdirSync(STATE_DIR, { recursive: true });
const SESSIONS_PATH = path.join(STATE_DIR, 'sessions.json');
const MOODS_PATH = path.join(STATE_DIR, 'moods.json');
const LAST_PATH = path.join(STATE_DIR, 'last-interaction.json');
const OWNER_PATH = path.join(STATE_DIR, 'owner.json');

function load(p, d) { try { return JSON.parse(fs.readFileSync(p, 'utf8')); } catch { return d; } }
function save(p, v, mode = 0o600) { fs.writeFileSync(p, JSON.stringify(v), { mode }); }
function log(...a) { console.log(new Date().toISOString(), ...a); }

let ownerId = cfg.ownerUserId || load(OWNER_PATH, {}).ownerId || null;
const allowedUserIds = new Set((cfg.allowedUserIds || []).map(String));
function isAllowedUser(uid) { return String(uid) === String(ownerId) || allowedUserIds.has(String(uid)); }

// 六個狀態 store（session／mood／lastInter／stickerGap／冷卻／queue）收進一個 conversation-state module。
const state = createConversationState({
  cfg,
  paths: { sessions: SESSIONS_PATH, moods: MOODS_PATH, lastInter: LAST_PATH },
  log,
});

const core = createConversationCore({
  cfg, state,
  run: runOpencode,
  summarize: summarizeSession,
  toTraditional,
  stageSticker,
  stagePhoto,
  translate: translateReply,
  log,
});

// 語言守門退路（2026-12-28）：英文回覆 → 無聊天歷史的一次性翻譯成繁體中文（引擎 /chat/completions）。
// 同 session 重寫在英文重的長 session 幾乎無效；獨立 call 穩定回中文。
function translateReply(text) {
  if (!cfg.translateUrl) return Promise.resolve({ ok: false, error: '未設定 translateUrl' });
  return translateToChinese(text, { url: cfg.translateUrl, model: cfg.translateModel || 'qwen4-35b-a3b', timeoutMs: cfg.translateTimeoutMs ?? 90000 });
}

// ── 文字清理（同 signal-bridge）：markdown 殘留、opencc 轉繁（其餘協議解析在 lib/reply-protocol.mjs）
function toTraditional(text) {
  try {
    return execFileSync('python3', ['-c', 'import sys,opencc; sys.stdout.write(opencc.OpenCC("s2t").convert(sys.stdin.read()))'], { input: text, encoding: 'utf8', timeout: 10000 });
  } catch { return text; }
}

// ── 附件 staging adapters（reply-protocol 的 stageSticker／stagePhoto 注入點） ──
const STICKER_ROOT = cfg.stickerDir ? path.resolve(cfg.stickerDir) : null;
const STICKER_STAGE = '/tmp/opencode/discord-bridge-stickers';
const PHOTO_STAGE = '/tmp/opencode/discord-bridge-photos';
const PHOTO_MAX_BYTES = 8 * 1024 * 1024;
const PHOTO_ROOTS = [cfg.workspaceDir, '/tmp/opencode'].filter(Boolean).map((p) => path.resolve(p));

function stageSticker(rawPath) {
  if (!STICKER_ROOT) return null;
  try {
    let p = path.isAbsolute(rawPath) ? path.resolve(rawPath) : path.resolve(STICKER_ROOT, rawPath);
    const rel = path.relative(STICKER_ROOT, p);
    const st = fs.statSync(p);
    const ext = path.extname(p).toLowerCase();
    if (rel && !rel.startsWith('..') && st.isFile() && st.size <= 8 * 1024 * 1024 && ['.png', '.jpg', '.jpeg', '.webp', '.gif'].includes(ext)) {
      fs.mkdirSync(STICKER_STAGE, { recursive: true });
      const dst = path.join(STICKER_STAGE, crypto.createHash('sha1').update(p).digest('hex').slice(0, 12) + ext);
      if (!fs.existsSync(dst) || fs.statSync(dst).size !== st.size) fs.copyFileSync(p, dst);
      return dst;
    }
  } catch {}
  return null;
}

function stagePhoto(raw) {
  try {
    let p = String(raw || '').trim().replace(/^["'`]+|["'`]+$/g, '');
    if (!p) return null;
    p = path.isAbsolute(p) ? path.resolve(p) : path.resolve(cfg.workspaceDir, p);
    const inRoot = PHOTO_ROOTS.some((root) => { const rel = path.relative(root, p); return rel && !rel.startsWith('..'); });
    if (!inRoot) return null;
    const st = fs.statSync(p);
    const ext = path.extname(p).toLowerCase();
    if (!st.isFile() || st.size > PHOTO_MAX_BYTES || !['.png', '.jpg', '.jpeg', '.webp', '.gif'].includes(ext)) return null;
    fs.mkdirSync(PHOTO_STAGE, { recursive: true });
    const dst = path.join(PHOTO_STAGE, crypto.createHash('sha1').update(p).digest('hex').slice(0, 12) + ext);
    if (!fs.existsSync(dst) || fs.statSync(dst).size !== st.size) fs.copyFileSync(p, dst);
    return dst;
  } catch { return null; }
}

// ── opencode run ──
function cleanEnv() {
  return {
    HOME: os.homedir(),
    USER: os.userInfo().username || 'user',
    PATH: cfg.path || '/usr/local/bin:/usr/bin:/bin',
    XDG_RUNTIME_DIR: '/run/user/' + process.getuid(),
    LANG: 'C.UTF-8',
    // 2026-12-26：唔載入 workspace 的 AGENTS.md（126,765 chars ≈ 半個 initial prompt；chat bot 用唔著整張 topic 索引）。
    // 代價：項目 .opencode/opencode.jsonc（nekowhale-stickers MCP）也不再載入；agent 檔改由全局 symlink
    // the agent definition file is symlinked into ~/.config/opencode/agents/。實測 initial prompt 235.6k → 113.0k（MCP deny）→ 39.3k tokens。
    OPENCODE_DISABLE_PROJECT_CONFIG: '1',
    ...(cfg.opencodeConfig ? { OPENCODE_CONFIG: cfg.opencodeConfig } : {}),
  };
}
function runOpencode(text, sessionId) {
  return new Promise((resolve) => {
    const args = ['run', '--format', 'json', '--agent', cfg.agent, '--model', cfg.model];
    if (cfg.variant) args.push('--variant', cfg.variant);
    if (sessionId) args.push('--session', sessionId);
    args.push('--', text);
    const child = spawn(cfg.opencodeBin, args, { cwd: cfg.workspaceDir, env: cleanEnv(), stdio: ['ignore', 'pipe', 'pipe'] });
    let buf = '', errBuf = '', timedOut = false;
    const timer = setTimeout(() => { timedOut = true; try { child.kill('SIGKILL'); } catch {} }, cfg.timeoutMs ?? 600000);
    const textsByMsg = new Map(); const textOrder = []; let gotSession = null, errorMsg = null;
    const handleLine = (line) => {
      line = line.trim(); if (!line) return;
      let j; try { j = JSON.parse(line); } catch { return; }
      if (j.sessionID && !gotSession) gotSession = j.sessionID;
      if (j.type === 'error') {
        const msg = (j.error && j.error.data && j.error.data.message) || (j.error && j.error.name) || 'error';
        errorMsg = /two assistant messages at the end/i.test(JSON.stringify(j)) ? 'two assistant messages at the end cannot be continued' : msg;
        return;
      }
      const p = j.part || {};
      if (j.type === 'text' && typeof p.text === 'string' && p.text.trim()) {
        const mid = p.messageID || 'x';
        if (!textsByMsg.has(mid)) { textsByMsg.set(mid, []); textOrder.push(mid); }
        textsByMsg.get(mid).push(p.text);
      }
    };
    child.stdout.on('data', (d) => { buf += d.toString(); let i; while ((i = buf.indexOf('\n')) >= 0) { handleLine(buf.slice(0, i)); buf = buf.slice(i + 1); } });
    child.stderr.on('data', (d) => { errBuf += d.toString(); if (errBuf.length > 4000) errBuf = errBuf.slice(-4000); });
    child.on('error', (e) => { errorMsg = e.message; });
    child.on('close', (code) => {
      clearTimeout(timer);
      if (buf.trim()) handleLine(buf);
      // 一個 run 可以有幾條 assistant text message（text→tool→text）：收齊再揀最終回覆，
      // 唔好盲目取 last（last 可能係「手滑修正」meta note——12-26 事故）。
      const texts = textOrder.map((mid) => textsByMsg.get(mid).join('').trim()).filter(Boolean);
      const reply = pickFinalReply(texts);
      resolve({ reply, texts, sessionId: gotSession, code, timedOut, error: errorMsg || (timedOut ? 'timeout' : null), stderr: errBuf.trim().slice(-500) });
    });
  });
}

// ── 語音訊息（2026-12-28）：Discord 語音訊息／音訊附件 → 本機 qwen3-asr 轉錄 → 當文字輸入。
// 端點是 radiance 引擎 :8008（不是 llama-swap :8003——腿內模型 qwen3-asr 沒有 llama-swap entry）。
// 未設 asrUrl 就等同舊行為：音訊附件略過；失敗照樣落一個 part，模型才會告訴用戶聽不到。
const ASR_MAX_BYTES = 25 * 1024 * 1024;
const AUDIO_EXT = new Set(['.ogg', '.opus', '.mp3', '.m4a', '.wav', '.flac', '.webm']);

async function downloadAudioParts(msg) {
  const out = [];
  if (!cfg.asrUrl) return out;
  for (const att of msg.attachments.values()) {
    if (!isAudioAttachment(att)) continue;
    const size = att.size || 0;
    const meta = { duration: att.duration ?? null, filename: att.name || '' };
    if (size > ASR_MAX_BYTES) {
      out.push(formatVoicePart({ ...meta, error: `檔案太大（${(size / 1048576).toFixed(1)} MB）` }));
      continue;
    }
    try {
      const res = await fetch(att.url);
      if (!res.ok) { out.push(formatVoicePart({ ...meta, error: `下載失敗 HTTP ${res.status}` })); continue; }
      const buf = Buffer.from(await res.arrayBuffer());
      let ext = path.extname(att.name || '').toLowerCase();
      if (!AUDIO_EXT.has(ext)) ext = /audio\/(ogg|opus)/.test(String(att.contentType || '').toLowerCase()) ? '.ogg' : '.bin';
      const dst = path.join(cfg.inboxDir, `discord-voice-${att.id}${ext}`);
      fs.mkdirSync(cfg.inboxDir, { recursive: true });
      fs.writeFileSync(dst, buf);
      const tr = await transcribeAudio(dst, { url: cfg.asrUrl, model: cfg.asrModel || 'qwen3-asr', timeoutMs: cfg.asrTimeoutMs ?? 90000 });
      log('語音轉錄:', att.id, meta.duration ? `${Math.round(meta.duration)}s` : '', tr.ok ? JSON.stringify(tr.text.slice(0, 60)) : ('失敗 ' + tr.error));
      out.push(formatVoicePart({ ...meta, text: tr.ok ? tr.text : '', error: tr.ok ? null : tr.error }));
    } catch (e) {
      log('語音處理失敗:', att.id, e && e.message);
      out.push(formatVoicePart({ ...meta, error: (e && e.message) || String(e) }));
    }
  }
  return out;
}

async function sheetIfAnimated(relOrAbs) {
  try {
    const abs = path.isAbsolute(relOrAbs) ? relOrAbs : path.resolve(cfg.workspaceDir, relOrAbs);
    const outAbs = abs.replace(/(\.[a-z0-9]+)$/i, '') + '.sheet.png';
    const n = parseInt(execFileSync('python3', [path.resolve(cfg.workspaceDir, 'projects/signal-bridge/make-contact-sheet.py'), abs, outAbs], { encoding: 'utf8', timeout: 20000 }).trim(), 10);
    if (!n || n < 2 || !fs.existsSync(outAbs)) return null;
    return { path: path.relative(cfg.workspaceDir, outAbs), frames: n };
  } catch { return null; }
}

async function downloadAttachments(msg) {
  const files = [];
  for (const att of msg.attachments.values()) {
    if (!att.contentType || !att.contentType.startsWith('image/')) continue;
    try {
      const res = await fetch(att.url);
      if (!res.ok) continue;
      const buf = Buffer.from(await res.arrayBuffer());
      const ext = att.contentType.includes('png') ? '.png' : att.contentType.includes('gif') ? '.gif' : att.contentType.includes('webp') ? '.webp' : '.jpg';
      const name = `discord-${att.id}${ext}`;
      fs.mkdirSync(cfg.inboxDir, { recursive: true });
      const dst = path.join(cfg.inboxDir, name);
      fs.writeFileSync(dst, buf);
      let rel = path.relative(cfg.workspaceDir, dst);
      const s = await sheetIfAnimated(rel);
      if (s) files.push({ p: s.path, note: `動態圖：${s.frames} 帧抽樣合成，左至右、上至下按時間順序` });
      else files.push({ p: rel });
    } catch (e) { log('附件下載失敗:', e.message); }
  }
  return files;
}

function tallyFence(text) {
  let open = null;
  for (const line of text.split('\n')) {
    const m = line.match(/^```(.*)$/);
    if (m) open = open === null ? m[1].trim() : null;
  }
  return open;
}

function chunks(text, limit = 1900) {
  const out = [];
  let rest = text.replace(/\r\n/g, '\n');
  while (rest.length > limit) {
    let cut = rest.lastIndexOf('\n', limit);
    if (cut < limit * 0.5) cut = rest.lastIndexOf('。', limit) + 1;
    if (cut < limit * 0.5) cut = limit;
    let piece = rest.slice(0, cut);
    rest = rest.slice(cut).replace(/^\n+/, '');
    const open = tallyFence(piece);
    if (open !== null) {
      piece += '\n```';
      rest = '```' + open + '\n' + rest;
    }
    out.push(piece);
  }
  if (rest) out.push(rest);
  return out;
}

// ── per-channel 串行佇列＋連發合併：狀態在 conversation-state module，這裡只是薄接線。
// 同一 channel 兩條訊息並發到會令 session 尾部插入兩個 assistant 訊息 → API 400；
// chat 習慣：連發兩條，後句多數係修正前句 → 等 channel 靜止 cfg.messageDebounceMs 後合併成一次 input。
function enqueue(...args) { return state.enqueue(...args); }
function enqueueBurst(chId, msg) {
  try { msg.channel.sendTyping().catch(() => {}); } catch {}
  state.submitInput(chId, msg, () => state.enqueue(chId, () => handleMessage(chId)));
}

const client = new Client({
  intents: [GatewayIntentBits.Guilds, GatewayIntentBits.GuildMessages, GatewayIntentBits.DirectMessages, GatewayIntentBits.MessageContent],
  partials: [Partials.Channel],
});


const OC_DB = path.join(os.homedir(), '.local/share/opencode/opencode.db');
function contextStats(sid) {
  if (!sid) return null;
  try {
    const db = new DatabaseSync(OC_DB, { readOnly: true });
    const last = db.prepare("select data from message where session_id=? and json_extract(data,'$.tokens.total') > 0 order by time_created desc limit 1").get(sid);
    const c = db.prepare("select count(*) c, max(time_created) t from message where session_id=? and json_extract(data,'$.summary')=1").get(sid);
    db.close();
    let tok = null;
    if (last) { const d = JSON.parse(last.data); tok = d.tokens || null; }
    return { tok, compactions: c ? c.c : 0, lastCompaction: c ? c.t : null };
  } catch (e) { return { error: e.message }; }
}

function contextLine(sid) {
  const cs = contextStats(sid);
  if (!cs) return '未開 session。';
  if (cs.error) return '讀不到 context stats：' + cs.error;
  const t = cs.tok || {};
  return 'context（上次 call）：total=' + (t.total ?? '?') + ' input=' + (t.input ?? '?') + ' cacheRead=' + ((t.cache && t.cache.read) ?? '?') + '｜compactions=' + cs.compactions + (cs.lastCompaction ? '（上次 ' + new Date(cs.lastCompaction).toISOString() + '）' : '') + '｜Discord override：上限 182k、compact 觸發 ~150k、keep ~15k';
}

// 手動 compact：V1 CLI 冇 compact 子命令，但 `opencode serve` 有 POST /session/{id}/summarize。
async function summarizeSession(sessionId) {
  const port = 4600 + Math.floor(Math.random() * 300);
  const child = spawn(cfg.opencodeBin, ['serve', '--hostname', '127.0.0.1', '--port', String(port)], {
    cwd: cfg.workspaceDir, env: cleanEnv(), stdio: ['ignore', 'pipe', 'pipe'],
  });
  try {
    let ready = false;
    for (let i = 0; i < 50; i++) {
      await new Promise((r) => setTimeout(r, 300));
      try {
        const r = await fetch('http://127.0.0.1:' + port + '/doc', { signal: AbortSignal.timeout(1000) });
        if (r.ok) { ready = true; break; }
      } catch {}
    }
    if (!ready) throw new Error('opencode serve start timeout');
    const [providerID, ...rest] = cfg.model.split('/');
    const modelID = rest.join('/');
    const url = 'http://127.0.0.1:' + port + '/session/' + encodeURIComponent(sessionId) +
      '/summarize?directory=' + encodeURIComponent(cfg.workspaceDir);
    const r = await fetch(url, {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ providerID, modelID, auto: false }),
      signal: AbortSignal.timeout(300000),
    });
    const t = await r.text();
    return { ok: r.ok, status: r.status, body: t.slice(0, 200) };
  } finally {
    try { child.kill('SIGKILL'); } catch {}
  }
}

// 閒置自動壓縮（2026-12-28）：channel 靜止 15 分鐘且有足夠 context → 自動 summarize，
// 下一條訊息就不用背著大 context。條件在 lib/idle-compact.mjs（可測）；這裡只管週期掃描。
const idleCompacting = new Set();
async function idleCompactSweep() {
  const now = Date.now();
  for (const chId of state.channelIds()) {
    if (idleCompacting.has(chId) || state.isTurnRunning(chId) || state.hasPendingInputs(chId)) continue;
    const sid = state.sessionOf(chId);
    if (!sid) continue;
    const cs = contextStats(sid);
    if (!cs || cs.error) continue;
    const totalTokens = (cs.tok && cs.tok.total) || 0;
    const ok = shouldIdleCompact({
      now,
      lastInterAt: state.lastInterAt(chId),
      lastCompactionAt: cs.lastCompaction || null,
      totalTokens,
      minTokens: cfg.idleCompactMinTokens ?? 80000,
      idleMs: cfg.idleCompactMs ?? 15 * 60 * 1000,
    });
    if (!ok) continue;
    idleCompacting.add(chId);
    state.enqueue(chId, async () => {
      try {
        if (state.isTurnRunning(chId) || state.hasPendingInputs(chId)) return;
        log('閒置壓縮：channel', chId, 'session', sid, 'total', totalTokens);
        const r = await summarizeSession(sid);
        log('閒置壓縮結果:', JSON.stringify(r).slice(0, 200));
      } finally { idleCompacting.delete(chId); }
    });
  }
}
if (cfg.idleCompact !== false) {
  setInterval(() => { idleCompactSweep().catch((e) => log('閒置壓縮出錯:', e && e.message)); }, cfg.idleCompactCheckMs ?? 60000).unref?.();
}

async function handleCommand(msg, text) {
  log('指令:', text.slice(0, 40));
  const [cmd, ...rest] = text.slice(1).trim().split(/\s+/);
  const chKey = msg.channelId;
  const out = async (s) => { try { await msg.reply({ content: s, allowedMentions: { parse: [] } }); } catch (e) { log('指令回覆失敗:', e.message); } };
  if (cmd === 'help') {
    return out('指令：!help · !status · !context · !compact（手動壓縮本 channel context）· !new（開新 session）· !mood ／ !mood <心情詞>');
  }
  if (cmd === 'status') {
    const lines = [
      'channel: ' + chKey,
      'session: ' + (state.sessionOf(chKey) || '(未開)'),
      'model: ' + cfg.model + ' / variant ' + (cfg.variant || 'xhigh') + ' / agent ' + cfg.agent,
      'mood: ' + state.moodOf(chKey, msg.author.id),
      'stickerGap: ' + (state.stickerGapOf(chKey) ?? 'n/a') + ' / minGap ' + (cfg.stickerMinGap ?? 2),
    ];
    const cs = contextStats(state.sessionOf(chKey));
    if (cs && !cs.error) {
      const t = cs.tok || {};
      lines.push('last call tokens: total=' + (t.total ?? '?') + ' input=' + (t.input ?? '?') + ' cacheRead=' + ((t.cache && t.cache.read) ?? '?'));
      lines.push('compactions: ' + cs.compactions + (cs.lastCompaction ? ' / last ' + new Date(cs.lastCompaction).toISOString() : ''));
    } else if (cs && cs.error) lines.push('context stats err: ' + cs.error);
    return out('```\n' + lines.join('\n') + '\n```');
  }
  if (cmd === 'new') {
    state.clearSession(chKey);
    state.resetStickerGap(chKey);
    log('指令 !new：清 channel session ' + chKey);
    return out('已開新對話（session 清除；TDAI 記憶照留）。');
  }
  if (cmd === 'compact') {
    if (!state.sessionOf(chKey)) return out('未開 session。');
    await out('開始 compact 中（要跑一次模型摘要，可能幾十秒）…');
    try {
      const r = await summarizeSession(state.sessionOf(chKey));
      log('compact 結果:', JSON.stringify(r).slice(0, 200));
      if (!r.ok) return out('❌ compact 失敗：' + r.status + ' ' + r.body);
      // 等 summary 訊息落 DB（compactions +1）後一併顯示 context 結果，最多等 8 秒
      const before = contextStats(state.sessionOf(chKey));
      const beforeN = before && !before.error ? before.compactions : -1;
      let line = null;
      for (let i = 0; i < 16 && !line; i++) {
        await new Promise((res) => setTimeout(res, 500));
        const cs = contextStats(state.sessionOf(chKey));
        if (cs && !cs.error && cs.compactions > beforeN) line = contextLine(state.sessionOf(chKey));
      }
      return out('✅ compact 完成\n' + (line ?? contextLine(state.sessionOf(chKey))));
    } catch (e) { return out('❌ compact 出错：' + e.message); }
  }
  if (cmd === 'context') {
    return out(contextLine(state.sessionOf(chKey)));
  }
  if (cmd === 'mood') {
    if (!rest.length) return out('目前心情：' + state.moodOf(chKey, msg.author.id));
    state.setMood(chKey, msg.author.id, rest.join(' '));
    return out('心情已設：' + state.moodOf(chKey, msg.author.id));
  }
  return out('未知指令。打 !help 看指令列表。');
}

// Discord「回覆」引用（2026-12-28）：用戶回覆某一句時，讀 message.reference 抓原訊息，
// 把那句原文以一行前綴加入 prompt。抓不到（已刪／超時／權限）就照常處理，不阻塞回覆。
function withTimeout(promise, ms) {
  let timer;
  return Promise.race([
    promise.finally(() => clearTimeout(timer)),
    new Promise((_, reject) => { timer = setTimeout(() => reject(new Error('timeout ' + ms + 'ms')), ms); }),
  ]);
}

async function replyQuoteFor(msg) {
  const ref = msg && msg.reference;
  if (!ref || !ref.messageId) return null;
  if (!msg.channel || !msg.channel.messages || typeof msg.channel.messages.fetch !== 'function') return null;
  try {
    // 用 msg.channel.messages.fetch 而非 msg.fetchReference()：後者靠 client.channels.resolve(channelId)，
    // DM channel 未必在 cache；msg.channel 一定在手上。
    const src = await withTimeout(msg.channel.messages.fetch(ref.messageId), cfg.replyQuoteTimeoutMs ?? 5000);
    const fromBot = !!(src.author && client.user && src.author.id === client.user.id);
    return formatReplyQuote({
      fromBot,
      authorName: src.author && (src.author.displayName || src.author.username),
      content: src.content,
      attachmentCount: src.attachments ? src.attachments.size : 0,
      maxChars: cfg.replyQuoteMaxChars ?? 600,
    });
  } catch (e) {
    log('回覆引用抓取失敗:', e && e.message ? e.message : String(e));
    return null;
  }
}

async function handleMessage(chId) {
  // 一個 turn 一個最終回覆（2026-12-26）：run 期間新到的 input 入 pending，唔會另開 turn；
  // run 完後若見 pending 就唔發、合併重寫，直到靜止（settle）才送出唯一一條。
  state.beginTurn(chId);
  let t = null;
  const stopTyping = () => { if (t) { clearInterval(t); t = null; } };
  try {
    let merge = false;
    const drafts = []; // 被新 input 取代、尚未送出的回覆草稿（merge 時交給模型合併重寫）
    const priorInputs = []; // 本 turn 之前各輪的用戶輸入（merge prompt 要用，確保舊問題唔會漏）
    while (true) {
      const msgs = state.takePendingInputs(chId);
      if (!msgs.length) break;
      const msg = msgs[msgs.length - 1]; // 回覆引用最後一句

      const parts = [];
      for (const m of msgs) {
        const text = m.content.replace(/<@!?\d+>/g, '').trim();
        const quote = await replyQuoteFor(m);
        if (quote) log('回覆引用:', JSON.stringify(quote.slice(0, 80)));
        const full = quote && text ? quote + '\n' + text : (quote || text);
        if (full) parts.push(full);
      }
      let voiceN = 0;
      for (const m of msgs) { const v = await downloadAudioParts(m); voiceN += v.length; parts.push(...v); }
      const imgs = [];
      for (const m of msgs) imgs.push(...await downloadAttachments(m));
      if (!parts.length && !imgs.length) continue;

      log('收到 ->', JSON.stringify(parts.join(' | ').slice(0, 100)), msgs.length > 1 ? `（合併 ${msgs.length} 條）` : '', voiceN ? `＋語音 ${voiceN}` : '', imgs.length ? `＋圖 ${imgs.length}` : '', merge ? '（同一 turn 追加）' : '');

      if (cfg.typing !== false && !t) {
        try { await msg.channel.sendTyping(); } catch {}
        t = setInterval(() => { msg.channel.sendTyping().catch(() => {}); }, 8000);
      }

      // 決策全在 conversation-core module（重試、語言守門、merge）；這裡只做 Discord 的送出。
      const plan = await core.respond({ chKey: chId, userId: msg.author.id, parts, imgs, merge: merge ? (drafts.length ? drafts : true) : false, priorInputs: merge ? priorInputs.slice() : [] });
      {
        const inpDesc = [parts.join('；'), imgs.length ? `（圖 ${imgs.length} 張）` : ''].filter(Boolean).join(' ');
        if (inpDesc) priorInputs.push(inpDesc);
      }
      if (!plan.ok) {
        if (state.hasPendingInputs(chId)) { merge = true; continue; }
        stopTyping();
        await msg.reply(failureMessage(plan.error));
        break;
      }
      // run 期間（或 settle 等待期間）有新 input → 唔發呢一條，把草稿交給下一輪合併重寫
      if (state.hasPendingInputs(chId)) { if (plan.reply) drafts.push(plan.reply); merge = true; continue; }
      const gotMore = await state.waitQuiet(chId, cfg.settleMs ?? cfg.messageDebounceMs ?? 2500);
      if (gotMore) { if (plan.reply) drafts.push(plan.reply); merge = true; continue; }

      // 只有最終 plan 才 commit（消耗貼圖額度、記心情）
      const sent = core.commitPlan(chId, msg.author.id, plan);
      const reply = sent.reply;
      const files = [...(sent.sticker ? [sent.sticker] : []), ...sent.photos];

      if (sent.reaction) { try { await msg.react(sent.reaction); } catch {} }
      stopTyping();

      log('回覆 <-', JSON.stringify(reply.slice(0, 100)), (reply.length + '字'),
        sent.sticker ? '＋貼圖' : '', sent.photos.length ? '＋圖 ' + sent.photos.length : '', sent.mood ? ' mood=' + sent.mood : '', sent.followup ? ' +followup' : '');

      // Discord 自然做法：文字＋貼圖／圖片同一條訊息（附件顯示在文字下面），唔使學 Signal 分開發。
      if (reply) {
        const outParts = chunks(reply);
        await msg.reply({
          content: outParts[0],
          ...(files.length ? { files } : {}),
          allowedMentions: { parse: [], repliedUser: false },
        });
        for (let i = 1; i < outParts.length; i++) await msg.channel.send({ content: outParts[i], allowedMentions: { parse: [] } });
      } else if (files.length) {
        await msg.channel.send({ files });
      }

      if (sent.followup && cfg.followup !== false && state.consumeFollowupSlot(chId)) {
        const f = sent.followup;
        setTimeout(() => { msg.channel.send({ content: f, allowedMentions: { parse: [] } }).catch(() => {}); }, 4000 + Math.random() * 3000);
      }
      state.touch(chId);
      if (state.hasPendingInputs(chId)) { merge = true; continue; }
      break;
    }
  } finally {
    stopTyping();
    state.endTurn(chId);
  }
}

async function updatePresence() {
  try {
    const { activity } = hkNow();
    client.user.setPresence({ activities: [{ name: activity, type: ActivityType.Custom }], status: 'online' });
  } catch {}
}

client.once('ready', () => {
  log('Discord 已上線：' + (client.user ? client.user.tag : '?'), 'owner=' + (ownerId || '(未配對)'));
  if (cfg.presence !== false) { updatePresence(); setInterval(updatePresence, 5 * 60 * 1000); }
});

client.on('messageCreate', async (msg) => {
  try {
    if (msg.author.bot) return;
    if (msg.author.id === client.user?.id) return;
    const isDM = msg.channel.type === ChannelType.DM || !msg.guild;
    const mentioned = msg.mentions.users.has(client.user.id);
    const nameHit = (cfg.nameTriggers || []).some((t) => msg.content.includes(t));
    if (!ownerId) {
      // 首次配對：DM 或者 @佢 都得（避免要特登開 DM）
      if (isDM || mentioned) { ownerId = msg.author.id; save(OWNER_PATH, { ownerId }); log('配對主人：' + ownerId); }
      else { log('未配對，略過一則來自 ' + msg.author.id + ' 的訊息'); return; }
    }
    if (!isAllowedUser(msg.author.id)) {
      if (isDM) log('未授權 DM：userId=' + msg.author.id + ' username=' + msg.author.username);
      return;
    }
    const cmdCheck = msg.content.replace(/<@!?\d+>/g, '').trim();
    if (cmdCheck.startsWith('!')) { enqueue(msg.channelId, () => handleCommand(msg, cmdCheck)); return; }
    let addressed = isDM || mentioned;
    if (!addressed && nameHit && state.allowNameTrigger(msg.channelId)) addressed = true;
    if (!addressed) return;
    enqueueBurst(msg.channelId, msg);
  } catch (e) {
    log('messageCreate 出錯:', e && e.stack ? e.stack.split('\n')[0] : e);
  }
});

if (process.env.DISCORD_BRIDGE_SELFTEST || process.env.DISCORD_BRIDGE_SELFTEST_AUDIO) {
  // 開發自測：唔連 Discord，餵一條假訊息入 handleMessage（測 opencode＋sticker pipeline；唔會真發 Discord）。
  // DISCORD_BRIDGE_SELFTEST_AUDIO=/path/to.ogg 可餵一條假語音附件（data: URL），測 ASR 轉錄全鏈。
  (async () => {
    const text = process.env.DISCORD_BRIDGE_SELFTEST || '';
    const attachments = new Map();
    const audioPath = process.env.DISCORD_BRIDGE_SELFTEST_AUDIO;
    if (audioPath) {
      const buf = fs.readFileSync(audioPath);
      attachments.set('selftest-audio', {
        id: 'selftest-audio', name: path.basename(audioPath), contentType: 'audio/ogg', size: buf.length,
        duration: Number(process.env.DISCORD_BRIDGE_SELFTEST_AUDIO_SECS) || null,
        url: 'data:audio/ogg;base64,' + buf.toString('base64'),
      });
    }
    const fakeChannel = {
      type: ChannelType.DM,
      sendTyping: async () => {},
      send: async (x) => { log('SELFTEST SEND:', JSON.stringify(x).slice(0, 200)); return {}; },
    };
    const fakeMsg = {
      content: text,
      author: { id: ownerId || 'selftest-user', bot: false, username: 'selftest' },
      channelId: 'selftest-discord',
      channel: fakeChannel,
      guild: null,
      attachments,
      mentions: { users: new Map() },
      reply: async (x) => { log('SELFTEST REPLY:', JSON.stringify(x).slice(0, 300)); return {}; },
    };
    const chKey = 'selftest-discord';
    await new Promise((resolve) => {
      state.submitInput(chKey, fakeMsg, () => {
        state.enqueue(chKey, () => handleMessage(chKey)).then(resolve);
      });
    });
    process.exit(0);
  })().catch((e) => { console.error(e); process.exit(1); });
} else {
  client.login(TOKEN).catch((e) => { console.error('Discord 登入失敗:', e.message); process.exit(1); });
}
