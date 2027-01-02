#!/usr/bin/env node
// Discord ↔ local AI agent bridge: forwards Discord messages to a local agent CLI and posts the reply back.
// Discord Bot API (discord.js) → opencode run (one fixed session per channel) → final reply text only.
// Liveness (inspired by NICK-159/dafeiyu-discord, concept only): mood, [react]/[mood]/[followup] tags, name triggers, presence.
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import crypto from 'node:crypto';
import { spawn, execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { DatabaseSync } from 'node:sqlite';
import { Client, GatewayIntentBits, ActivityType, ChannelType, Partials, ApplicationCommandOptionType, InteractionContextType, ApplicationCommandType, ActionRowBuilder, ButtonBuilder, ButtonStyle, AttachmentBuilder, MessageFlags } from 'discord.js';
import { createConversationState } from './lib/conversation-state.mjs';
import { pickFinalReply } from './lib/reply-protocol.mjs';
import { createConversationCore, hkNow, failureMessage } from './lib/conversation-core.mjs';
import { shouldIdleCompact } from './lib/idle-compact.mjs';
import { formatReplyQuote } from './lib/reply-quote.mjs';
import { isAudioAttachment, transcribeAudio, formatVoicePart } from './lib/asr.mjs';
import { isTextAttachment, readTextFile, formatTextPart, TEXT_MAX_BYTES } from './lib/textfile.mjs';
import { isPdfAttachment, extractPdfText, pdfPageCount, planPages, renderPdfPages, formatPdfPart, PDF_MAX_BYTES } from './lib/pdf.mjs';
import { translateToChinese } from './lib/translate.mjs';
import { toVoiceScript, spokenFallback, moodDirection, effectiveDirections } from './lib/voice-script.mjs';
import { voiceModeOf, withVoiceMode, parseVoiceArg, shouldVoiceReply, describeVoiceMode } from './lib/voice-mode.mjs';
import { toVoiceNote } from './lib/voice-note.mjs';
import { concatWavBuffers } from './lib/wav.mjs';
import { requestSpeech } from './lib/tts.mjs';
import { planBurst, burstDelayMs } from './lib/burst.mjs';
import { parseReminderTime, addReminder, takeDue, splitDueForDelivery, removeReminder, recordFailure, formatReminderWhen } from './lib/reminders.mjs';
import { collectUnanswered } from './lib/recover.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const CFG_DIR = path.join(os.homedir(), '.config/discord-bridge');
const cfg = JSON.parse(fs.readFileSync(process.env.DISCORD_BRIDGE_CONFIG || path.join(CFG_DIR, 'config.json'), 'utf8'));
const TOKEN = process.env.DISCORD_BOT_TOKEN || fs.readFileSync(path.join(CFG_DIR, 'token'), 'utf8').trim();
const STATE_DIR = path.join(os.homedir(), '.local/state/discord-bridge');
fs.mkdirSync(STATE_DIR, { recursive: true });

// inbox GC: prune discord-* attachment files older than TTL; user-placed files untouched.
function gcInbox() {
  const ttlDays = cfg.inboxTtlDays ?? 7;
  let n = 0;
  try {
    for (const f of fs.readdirSync(cfg.inboxDir)) {
      if (!f.startsWith('discord-')) continue;
      const p = path.join(cfg.inboxDir, f);
      try {
        if (Date.now() - fs.statSync(p).mtimeMs > ttlDays * 86400000) { fs.unlinkSync(p); n++; }
      } catch {}
    }
  } catch {}
  if (n) log(`inbox GC: cleaned ${n} old files (>${ttlDays}d)`);
}
gcInbox();
const SESSIONS_PATH = path.join(STATE_DIR, 'sessions.json');
const MOODS_PATH = path.join(STATE_DIR, 'moods.json');
const LAST_PATH = path.join(STATE_DIR, 'last-interaction.json');
const OWNER_PATH = path.join(STATE_DIR, 'owner.json');
const RECOVERY_PATH = path.join(STATE_DIR, 'recovery.json');
const LAST_INPUT_PATH = path.join(STATE_DIR, 'last-input.json');
const VOICE_PATH = path.join(STATE_DIR, 'voice.json');
const DIARY_PATH = path.join(STATE_DIR, 'diary.json');
const REMINDERS_PATH = path.join(STATE_DIR, 'reminders.json');
const MOOD_MODE_PATH = path.join(STATE_DIR, 'mood-mode.json');

function load(p, d) { try { return JSON.parse(fs.readFileSync(p, 'utf8')); } catch { return d; } }
function save(p, v, mode = 0o600) { fs.writeFileSync(p, JSON.stringify(v), { mode }); }
function log(...a) { console.log(new Date().toISOString(), ...a); }

let ownerId = cfg.ownerUserId || load(OWNER_PATH, {}).ownerId || null;
const allowedUserIds = new Set((cfg.allowedUserIds || []).map(String));
function isAllowedUser(uid) { return String(uid) === String(ownerId) || allowedUserIds.has(String(uid)); }

// 六個狀態 store（session／mood／lastInter／stickerGap／冷卻／queue）收進一個 conversation-state module。
const state = createConversationState({
  cfg,
  paths: { sessions: SESSIONS_PATH, moods: MOODS_PATH, lastInter: LAST_PATH, diary: DIARY_PATH, moodMode: MOOD_MODE_PATH },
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

// ── 文字清理：markdown 殘留、opencc 轉繁（其餘協議解析在 lib/reply-protocol.mjs）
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
    if (!st.isFile() || st.size > PHOTO_MAX_BYTES || !['.png', '.jpg', '.jpeg', '.webp', '.gif', '.wav'].includes(ext)) return null;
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
    // Skip the project's own AGENTS.md / project config so a chat bot starts with a small prompt;
    // put your agent definition under ~/.config/opencode/agents/ instead.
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

// 文字檔附件（text/* 或 .txt/.md/… 常見純文字）：下載、讀回、整段進 prompt part。
// 沒有這條時 text/plain 附件會兩頭不靠（downloadAttachments 只收 image/*、downloadAudioParts 只收音訊）被靜默丢弃。
async function downloadTextParts(msg) {
  const out = [];
  for (const att of msg.attachments.values()) {
    if (!isTextAttachment(att)) continue;
    if ((att.size || 0) > TEXT_MAX_BYTES) { out.push(formatTextPart({ filename: att.name || '', error: `file too large (${((att.size || 0) / 1048576).toFixed(1)} MB)` })); continue; }
    try {
      const res = await fetch(att.url);
      if (!res.ok) { out.push(formatTextPart({ filename: att.name || '', error: `下載失敗 HTTP ${res.status}` })); continue; }
      const buf = Buffer.from(await res.arrayBuffer());
      const ext = path.extname(att.name || '') || '.txt';
      const dst = path.join(cfg.inboxDir, `discord-text-${att.id}${ext}`);
      fs.mkdirSync(cfg.inboxDir, { recursive: true });
      fs.writeFileSync(dst, buf);
      const r = readTextFile(dst);
      out.push(formatTextPart({ filename: att.name || path.basename(dst), text: r.ok ? r.text : '', truncated: r.truncated, error: r.ok ? null : r.error }));
    } catch (e) {
      log('文字檔處理失敗:', att.id, e && e.message);
      out.push(formatTextPart({ filename: att.name || '', error: (e && e.message) || String(e) }));
    }
  }
  return out;
}

// PDF attachments: authority-split dual channel. Text layer (pdftotext) is authoritative
// for exact characters; rendered pages (pdftoppm) for layout/scans. Vision is UNCONDITIONAL:
// a missing text layer routes to more rendered pages, it never means "give up".
async function downloadPdfParts(msg) {
  const parts = [];
  const imgs = [];
  for (const att of msg.attachments.values()) {
    if (!isPdfAttachment(att)) continue;
    if ((att.size || 0) > PDF_MAX_BYTES) { parts.push(formatPdfPart({ filename: att.name || '', error: `file too large (${((att.size || 0) / 1048576).toFixed(1)} MB)` })); continue; }
    try {
      const res = await fetch(att.url);
      if (!res.ok) { parts.push(formatPdfPart({ filename: att.name || '', error: `download failed HTTP ${res.status}` })); continue; }
      const buf = Buffer.from(await res.arrayBuffer());
      const dst = path.join(cfg.inboxDir, `discord-pdf-${att.id}.pdf`);
      fs.mkdirSync(cfg.inboxDir, { recursive: true });
      fs.writeFileSync(dst, buf);
      const ex = extractPdfText(dst);
      const hasTextLayer = ex.ok && ex.text.trim().length > 0;
      const pageCount = pdfPageCount(dst);
      const pages = planPages({ hasTextLayer, pageCount });
      const rendered = pages > 0
        ? renderPdfPages(dst, path.join(cfg.inboxDir, `discord-pdf-${att.id}-p`), { maxPages: pages })
        : [];
      parts.push(formatPdfPart({
        filename: att.name || path.basename(dst), pageCount, pagesRendered: rendered.length,
        text: ex.ok ? ex.text : '', truncated: ex.truncated, error: ex.ok ? null : ex.error,
      }));
      rendered.forEach((p, i) => imgs.push({ p: path.relative(cfg.workspaceDir, p), note: `PDF page ${i + 1} of ${pageCount}` }));
    } catch (e) {
      log('PDF failed:', att.id, e && e.message);
      parts.push(formatPdfPart({ filename: att.name || '', error: (e && e.message) || String(e) }));
    }
  }
  return { parts, imgs };
}

// Unsupported attachments (zip/docx/xlsx…) get announced too — silent drop is the same class of bug we fixed for text.
function unsupportedParts(msg) {
  const names = [];
  for (const att of msg.attachments.values()) {
    const ct = String(att.contentType || '').toLowerCase();
    if (ct.startsWith('image/')) continue;
    if (isAudioAttachment(att) || isTextAttachment(att) || isPdfAttachment(att)) continue;
    names.push(att.name || 'unnamed');
  }
  if (!names.length) return [];
  return [`〔The user also sent ${names.length} attachment(s) this bridge cannot open (${names.slice(0, 5).join(', ')}). Tell the user naturally that these files cannot be opened, and suggest pasting text or screenshots instead.〕`];
}

async function sheetIfAnimated(relOrAbs) {
  try {
    const abs = path.isAbsolute(relOrAbs) ? relOrAbs : path.resolve(cfg.workspaceDir, relOrAbs);
    const outAbs = abs.replace(/(\.[a-z0-9]+)$/i, '') + '.sheet.png';
    const n = parseInt(execFileSync('python3', [path.resolve(cfg.workspaceDir, 'make-contact-sheet.py'), abs, outAbs], { encoding: 'utf8', timeout: 20000 }).trim(), 10);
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

// /recap：讀最近一次 compaction summary 嘅文字（message.summary=1 嘅 assistant 訊息，text part）。
function summaryText(sessionId) {
  if (!sessionId) return null;
  try {
    const db = new DatabaseSync(OC_DB, { readOnly: true });
    const row = db.prepare("select id from message where session_id=? and json_extract(data,'$.summary')=1 order by time_created desc limit 1").get(sessionId);
    if (!row) { db.close(); return null; }
    const p = db.prepare("select data from part where message_id=? and json_extract(data,'$.type')='text' order by id desc limit 1").get(row.id);
    db.close();
    if (!p) return null;
    return JSON.parse(p.data).text || null;
  } catch { return null; }
}

// /retry 與失敗訊息「再試一次」共用：上次輸入存檔（parts/imgs 都是純 JSON，圖片路徑在 .scratch/discord-inbox/ 仍在）。
function loadLastInput() { try { return load(LAST_INPUT_PATH, {}); } catch { return {}; } }
function saveLastInput(chKey, parts, imgs) {
  try {
    const all = loadLastInput();
    all[chKey] = { parts: (parts || []).slice(-8), imgs: (imgs || []).slice(-8), ts: Date.now() };
    save(LAST_INPUT_PATH, all);
  } catch (e) { log('儲存 last-input 失敗:', e && e.message); }
}

// 語音回覆（2026-12-29；2026-12-30 三態）：文字 → 本機 radiance breeze-tts2（/v1/audio/speech）→ wav 附件。
// voice.json 三態：'on' 全回語音、'mirror' 用戶傳語音才回語音、'off'；舊布林 true 當 'on'（見 lib/voice-mode.mjs）。
function voiceMode(chKey) { return voiceModeOf(load(VOICE_PATH, {}), chKey); }
function setVoice(chKey, mode) {
  save(VOICE_PATH, withVoiceMode(load(VOICE_PATH, {}), chKey, mode));
  return mode;
}
// 語音稿（2026-12-30 用戶要求）：voice on 時唔再直讀文字回覆（markdown／清單／連結念出嚟好機械），
// 先用一次無歷史 LLM call 改寫成「講出口」嘅口語講稿，再交 TTS；改寫失敗才退回舊的剝 markdown 直讀。
// 演出感（2026-12-30）：講稿口吻跟目前心情（傳 mood 入 prompt，可帶 [笑]/[叹气] 等演出標籤），
// 另外 moodDirection(mood) 出的一句 Voice Direction（≤25 字）隨 TTS request 送 instructions + guidance_scale 4。
async function voiceInputFor(reply, mood = '平靜') {
  const maxChars = cfg.voiceMaxChars ?? 400;
  const url = cfg.voiceScriptUrl || cfg.translateUrl;
  if (url) {
    const r = await toVoiceScript(reply, {
      url,
      model: cfg.voiceScriptModel || cfg.translateModel || 'qwen4-35b-a3b',
      timeoutMs: cfg.voiceScriptTimeoutMs ?? 90000,
      maxChars,
      mood,
    });
    if (r.ok) return { text: r.text, mode: 'script', lines: r.lines || null };
    log('語音稿改寫失敗（退直讀）:', r.error);
  }
  return { text: spokenFallback(reply, maxChars), mode: 'raw', lines: null };
}

async function ttsRequest(input, direction = null) {
  // 預設走本地 TTS relay（tts-relay-8880 → breeze-tts2），voice `xiaozhen` 是預設聲線；
  // cfg.ttsUrl / cfg.ttsVoice 可覆蓋。
  // requestSpeech 不會拋錯（fetch reject／timeout 都回 null），逐句合成失敗才退得到單次合成。
  return requestSpeech({
    url: cfg.ttsUrl || 'http://127.0.0.1:8880/v1/audio/speech',
    model: cfg.ttsModel || 'breeze-tts2',
    voice: cfg.ttsVoice || 'xiaozhen',
    maxChars: cfg.voiceMaxChars ?? 400,
    timeoutMs: cfg.ttsTimeoutMs ?? 120000,
    log,
  }, input, direction);
}

async function synthesizeVoice(text, direction = null) {
  const buf = await ttsRequest(text, direction);
  if (!buf) return null;
  const out = path.join(os.tmpdir(), 'discord-bridge-voice-' + Date.now() + '.wav');
  fs.writeFileSync(out, buf);
  return out;
}

// 逐句 Voice Direction（2026-12-30）：講稿每句各自帶指示（無就 moodDirection(mood)）併發 2 合成，
// 拼成一個 wav；任何一句失敗或拼接失敗退單次合成。
async function synthesizeVoiceScript(vi, mood) {
  const lines = Array.isArray(vi.lines) ? vi.lines.filter((l) => l && l.text) : [];
  const { base, directions } = effectiveDirections(lines, mood, { voiceDirection: cfg.voiceDirection !== false });
  if (cfg.voicePerSentence !== false && lines.length > 1) {
    const bufs = new Array(lines.length);
    let idx = 0;
    const worker = async () => {
      while (idx < lines.length) {
        const i = idx++;
        bufs[i] = await ttsRequest(lines[i].text, directions[i]);
      }
    };
    await Promise.all(Array.from({ length: Math.min(2, lines.length) }, worker));
    if (bufs.every((b) => b && b.length)) {
      try {
        const out = path.join(os.tmpdir(), 'discord-bridge-voice-' + Date.now() + '.wav');
        fs.writeFileSync(out, concatWavBuffers(bufs));
        return out;
      } catch (e) { log('逐句合成拼接失敗，退單次合成:', e && e.message); }
    } else log('逐句合成失敗，退單次合成');
  }
  // 單句有自帶 dir 都用它；無 lines（raw fallback）用 base；voiceDirection:false 時 base=null。
  const singleDir = lines.length === 1 ? directions[0] : base;
  return synthesizeVoice(vi.text, singleDir);
}

// /ping 用：上次模型回覆耗時（handleMessage 每次 respond 後記）。
let lastReply = null;

async function pingReport() {
  const up = process.uptime();
  const lines = [];
  lines.push('bridge uptime: ' + Math.floor(up / 60) + ' 分 ' + Math.floor(up % 60) + ' 秒');
  lines.push('Discord gateway ping: ' + (client.ws && client.ws.ping >= 0 ? client.ws.ping + ' ms' : 'n/a'));
  for (const [name, url] of [['llama-swap :8003', 'http://127.0.0.1:8003/v1/models'], ['engine :8008', 'http://127.0.0.1:8008/v1/models']]) {
    const t0 = Date.now();
    try {
      const r = await fetch(url, { signal: AbortSignal.timeout(2500) });
      const j = await r.json().catch(() => null);
      const n = j && Array.isArray(j.data) ? j.data.length : '?';
      lines.push(name + ': HTTP ' + r.status + '｜' + (Date.now() - t0) + 'ms｜models ' + n);
    } catch (e) { lines.push(name + ': ✗ ' + (e && e.message ? e.message : String(e))); }
  }
  lines.push('opencode bin: ' + (fs.existsSync(cfg.opencodeBin) ? 'OK' : '✗ 不存在') + '（' + cfg.opencodeBin + '）');
  lines.push('model: ' + cfg.model + '｜variant ' + (cfg.variant || 'xhigh') + '｜agent ' + cfg.agent);
  lines.push('上次模型回覆耗時: ' + (lastReply ? (lastReply.ms / 1000).toFixed(1) + 's（' + new Date(lastReply.at).toISOString() + '）' : '未記錄'));
  return '```\n' + lines.join('\n') + '\n```';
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

// 指令主體（transport-agnostic）：`!` 文字指令（handleCommand）與 `/` slash 指令（interactionCreate）共用。
async function executeCommand(cmd, rest, { chKey, userId, out, channel }) {
  if (cmd === 'help') {
    return out([
      '**指令一覽**（`/` slash 選單與 `!` 前綴都可以）',
      '',
      '**對話**',
      '- `/help` — 顯示這份清單',
      '- `/new` — 開新對話（清本頻道 session；TDAI 記憶保留）',
      '- `/retry` — 用上一條輸入重新生成回覆（包括圖片）',
      '- `/context` — 本頻道 session 上次 call 的 token 用量、compact 次數與門檻',
      '- `/compact` — 手動壓縮本頻道 context（跑一次模型摘要，幾十秒）',
      '- `/recap` — 對話回顧摘要（順手壓縮 context，幾十秒）',
      '- `/ping` — 健康檢查：bridge uptime、Discord ping、模型端點、上次回覆耗時',
      '- `/status` — 連線、模型、心情、token 用量',
      '',
      '**心情與語音**',
      '- `/mood` — 查看目前心情與模式（自動判斷／手動固定）',
      '- `/mood <詞>` — 手動固定心情（例：開心、害羞、不爽、火大、平靜）；影響回覆語氣與語音演出。一般 25 分鐘衰減，火大類 5 分鐘',
      '- `/mood auto` — 交回自動：每輪由 bot 回覆最後一行的 [mood:…] 標籤決定心情（必填）',
      '- `/voice` — 查看語音模式',
      '- `/voice on` — 每次文字回覆都另附一條語音（改寫成口語講稿、跟心情調語氣，逐句合成再送出）',
      '- `/voice mirror` — 只在你傳語音訊息時才回語音',
      '- `/voice off` — 關閉語音回覆',
      '',
      '**提醒**',
      '- `/remind <時間> <內容>` — 設一次提醒。時間寫 `30m`／`1h30m`／`2d` 或 `HH:MM`（香港時間，已過或剛好到就順延一日）；例：`/remind 30m 收衫`',
      '- `/reminders` — 列出未到期的提醒',
      '- `/unremind <id>` — 取消一個提醒',
      '',
      '**其他**',
      '- 右鍵 bot 的訊息 →「問這句」— 把那句當作提問',
      '- 傳圖片 — 會看圖回答；傳 Discord 語音訊息會自動轉錄成文字',
      '- 用 Discord「回覆」引用某句 — bot 看得到被引用的原文',
      '- 長回覆會分段連發；貼圖平均每 3–4 條訊息一張',
    ].join('\n'));
  }
  if (cmd === 'retry') {
    const ok = triggerRetry(chKey, channel, userId);
    return out(ok ? '重試中…會用返上一條輸入再生成一次。' : '未有可重試的輸入（重啟後未接收過訊息，或未講過話）。');
  }
  if (cmd === 'ping') {
    return out(await pingReport());
  }
  if (cmd === 'recap') {
    const sid = state.sessionOf(chKey);
    if (!sid) return out('未開 session。');
    await out('整理緊對話回顧（要跑一次模型摘要，可能幾十秒）…');
    try {
      const before = contextStats(sid);
      const beforeN = before && !before.error ? before.compactions : 0;
      const r = await summarizeSession(sid);
      if (!r.ok) return out('❌ recap 失敗：' + r.status + ' ' + r.body);
      let txt = null;
      for (let i = 0; i < 16 && !txt; i++) {
        await new Promise((res) => setTimeout(res, 500));
        const cs = contextStats(sid);
        if (cs && !cs.error && cs.compactions > beforeN) txt = summaryText(sid);
      }
      if (!txt) return out('摘要跑完但讀不到摘要文字（DB 未見新 summary）。');
      for (const c of chunks('**對話回顧**\n\n' + txt)) await out(c);
    } catch (e) { return out('❌ recap 出錯：' + e.message); }
  }
  if (cmd === 'voice') {
    const mode = parseVoiceArg(rest[0]);
    if (mode) {
      setVoice(chKey, mode);
      return out('語音回覆：' + describeVoiceMode(mode));
    }
    if (rest[0]) return out('用法：/voice on|mirror|off（目前：' + describeVoiceMode(voiceMode(chKey)) + '）');
    return out('語音回覆：' + describeVoiceMode(voiceMode(chKey)) + '。打 /voice on（每次都回語音）、/voice mirror（用戶傳語音才回語音）或 /voice off 關。');
  }
  if (cmd === 'status') {
    const lines = [
      'channel: ' + chKey,
      'session: ' + (state.sessionOf(chKey) || '(未開)'),
      'model: ' + cfg.model + ' / variant ' + (cfg.variant || 'xhigh') + ' / agent ' + cfg.agent,
      'mood: ' + state.moodOf(chKey, userId) + '（' + (state.moodModeOf(chKey, userId) === 'manual' ? '手動固定' : '自動') + '）',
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
    const modeLabel = () => (state.moodModeOf(chKey, userId) === 'manual' ? '手動固定' : '自動判斷');
    if (!rest.length) return out('目前心情：' + state.moodOf(chKey, userId) + '（模式：' + modeLabel() + '）');
    if (String(rest[0]).toLowerCase() === 'auto') {
      state.setMoodMode(chKey, userId, 'auto');
      state.setMood(chKey, userId, '平靜');
      return out('心情模式：自動（每輪由回覆最後一行的 [mood:…] 標籤決定；漏寫就沿用上次心情）。');
    }
    state.setMoodMode(chKey, userId, 'manual');
    state.setMood(chKey, userId, rest.join(' '));
    return out('心情已設（手動固定）：' + state.moodOf(chKey, userId) + '。打 /mood auto 交回自動。');
  }
  if (cmd === 'remind') {
    const when = rest[0] || '';
    const text = rest.slice(1).join(' ').trim().slice(0, 200);
    if (!when || !text) return out('用法：/remind <時間> <內容>（例：/remind 30m 收衫；/remind 18:00 出門）');
    const p = parseReminderTime(when, Date.now());
    if (!p.ok) return out(p.error);
    const { store, item } = addReminder(load(REMINDERS_PATH, { nextId: 1, items: [] }), { chId: chKey, userId, dueAt: p.dueAt, text, now: Date.now() });
    save(REMINDERS_PATH, store);
    log('提醒已設:', item.id, formatReminderWhen(item.dueAt), text.slice(0, 40));
    return out('好，會在 ' + formatReminderWhen(item.dueAt) + ' 提醒你：#' + item.id + ' ' + text);
  }
  if (cmd === 'reminders') {
    const store = load(REMINDERS_PATH, { nextId: 1, items: [] });
    const items = (store.items || []).filter((it) => it.chId === chKey).sort((a, b) => a.dueAt - b.dueAt).slice(0, 10);
    if (!items.length) return out('未有提醒。');
    return out(['**提醒清單**', ...items.map((it) => '#' + it.id + ' ' + formatReminderWhen(it.dueAt) + ' ' + it.text)].join('\n'));
  }
  if (cmd === 'unremind') {
    const r = removeReminder(load(REMINDERS_PATH, { nextId: 1, items: [] }), rest[0], chKey);
    if (r.removed) save(REMINDERS_PATH, r.store);
    return out(r.removed ? '已取消 #' + rest[0] : '找不到 #' + (rest[0] || '?'));
  }
  return out('未知指令。打 /help 看指令列表。');
}

async function handleCommand(msg, text) {
  log('指令:', text.slice(0, 40));
  const [cmd, ...rest] = text.slice(1).trim().split(/\s+/);
  const out = async (s) => { try { await msg.reply({ content: s, allowedMentions: { parse: [] } }); } catch (e) { log('指令回覆失敗:', e.message); } };
  return executeCommand(cmd, rest, { chKey: msg.channelId, userId: msg.author.id, out, channel: msg.channel });
}

// ── Slash 指令（2026-12-29 用戶要求）：Discord 原生 `/` 選單；定義與 `!` 文字指令共用 executeCommand。
const SLASH_CONTEXTS = [InteractionContextType.Guild, InteractionContextType.BotDM, InteractionContextType.PrivateChannel];
const SLASH_COMMANDS = [
  { name: 'help', description: '顯示指令列表', contexts: SLASH_CONTEXTS },
  { name: 'status', description: '連線／模型／心情／token 用量等狀態', contexts: SLASH_CONTEXTS },
  { name: 'context', description: '本頻道 session 上次 call 的 token 用量與 compact 次數', contexts: SLASH_CONTEXTS },
  { name: 'compact', description: '手動壓縮本頻道的 context（要跑一次模型摘要）', contexts: SLASH_CONTEXTS },
  { name: 'new', description: '開新對話 session（TDAI 記憶保留）', contexts: SLASH_CONTEXTS },
  { name: 'retry', description: '用上一條輸入重新生成一次回覆（包括圖片）', contexts: SLASH_CONTEXTS },
  { name: 'ping', description: '健康檢查：bridge／Discord／opencode／模型端點', contexts: SLASH_CONTEXTS },
  { name: 'recap', description: '替本頻道對話做一次回顧摘要（會順手壓縮 context）', contexts: SLASH_CONTEXTS },
  {
    name: 'voice',
    description: '語音回覆模式',
    options: [{ type: ApplicationCommandOptionType.String, name: 'state', description: 'on / mirror / off；不填＝查看', required: false }],
    contexts: SLASH_CONTEXTS,
  },
  {
    name: 'mood',
    description: '查看或設定目前心情',
    options: [{ type: ApplicationCommandOptionType.String, name: 'word', description: '心情詞（例：開心）或 auto；不填＝查看', required: false, autocomplete: true }],
    contexts: SLASH_CONTEXTS,
  },
  {
    name: 'remind',
    description: '設一個提醒（時間＋內容）',
    options: [
      { type: ApplicationCommandOptionType.String, name: 'when', description: '30m／1h30m／2d／HH:MM（香港時間）', required: true },
      { type: ApplicationCommandOptionType.String, name: 'what', description: '提醒內容', required: true },
    ],
    contexts: SLASH_CONTEXTS,
  },
  { name: 'reminders', description: '列出未到期的提醒', contexts: SLASH_CONTEXTS },
  {
    name: 'unremind',
    description: '取消一個提醒',
    options: [{ type: ApplicationCommandOptionType.String, name: 'id', description: '提醒編號（/reminders 看得到）', required: true }],
    contexts: SLASH_CONTEXTS,
  },
  { name: '問這句', type: ApplicationCommandType.Message, contexts: SLASH_CONTEXTS },
];

// /mood autocomplete：心情詞建議（自由輸入仍然接受）。
const MOOD_WORDS = ['auto', '開心', '平靜', '害羞', '不爽', '火大', '委屈', '得意', '撒嬌', '想睡', '肚餓'];

async function registerSlashCommands() {
  try {
    if (!client.application) { log('註冊 slash 指令：client.application 未就緒，略過'); return; }
    await client.application.commands.set(SLASH_COMMANDS);
    log('已註冊 slash 指令：' + SLASH_COMMANDS.map((c) => '/' + c.name).join(' '));
  } catch (e) {
    log('註冊 slash 指令失敗:', e && e.message ? e.message : String(e));
  }
}

client.on('interactionCreate', async (interaction) => {
  try {
    if (interaction.isAutocomplete()) {
      if (interaction.commandName === 'mood') {
        const q = String(interaction.options.getFocused() || '').toLowerCase();
        const hit = MOOD_WORDS.filter((w) => !q || w.includes(q) || q.includes(w)).slice(0, 25).map((w) => ({ name: w, value: w }));
        await interaction.respond(hit);
      }
      return;
    }
    if (interaction.isButton()) {
      if (interaction.customId !== 'retry') return;
      if (!isAllowedUser(interaction.user.id)) { await interaction.reply({ content: '未授權。', ephemeral: true }); return; }
      const ok = triggerRetry(interaction.channelId, interaction.channel, interaction.user.id);
      await interaction.reply({ content: ok ? '重試中…（用返上一條輸入）' : '未有可重試的輸入。', ephemeral: true });
      return;
    }
    if (interaction.isMessageContextMenuCommand()) {
      if (!isAllowedUser(interaction.user.id)) { await interaction.reply({ content: '未授權。', ephemeral: true }); return; }
      const target = interaction.targetMessage;
      const hasAtt = !!(target.attachments && target.attachments.size);
      if (!(target.content || '').trim() && !hasAtt) {
        await interaction.reply({ content: '這條訊息冇文字又冇附件，冇嘢可以問。', ephemeral: true });
        return;
      }
      log('指令: 右鍵問句', JSON.stringify((target.content || '').slice(0, 40)));
      await interaction.reply({ content: '收到，問緊…', ephemeral: true });
      enqueueBurst(interaction.channelId, target);
      return;
    }
    if (!interaction.isChatInputCommand()) return;
    if (!isAllowedUser(interaction.user.id)) {
      await interaction.reply({ content: '未授權。', ephemeral: true });
      return;
    }
    log('指令: /' + interaction.commandName);
    await interaction.deferReply();
    let first = true;
    const out = async (s) => {
      try {
        const payload = { content: s, allowedMentions: { parse: [] } };
        if (first) { first = false; await interaction.editReply(payload); }
        else await interaction.followUp(payload);
      } catch (e) { log('指令回覆失敗:', e.message); }
    };
    const rest = ['word', 'state', 'when', 'what', 'id'].map((k) => interaction.options.getString(k)).filter((v) => v != null && v !== '');
    await state.enqueue(interaction.channelId, () => executeCommand(interaction.commandName, rest, {
      chKey: interaction.channelId, userId: interaction.user.id, out, channel: interaction.channel,
    }));
  } catch (e) {
    log('interaction 出錯:', e && e.stack ? e.stack.split('\n')[0] : e);
  }
});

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

// /retry 與失敗訊息「再試一次」按鈕（2026-12-29）：由存檔輸入砌一條 pseudo 訊息，直接餵返管線。
function makePseudoMsg(channel, userId, prebuilt) {
  return {
    channelId: channel.id,
    channel,
    guild: channel.guild ?? null,
    author: { id: userId, bot: false, username: 'retry' },
    content: '',
    attachments: new Map(),
    mentions: { users: new Map() },
    reference: null,
    prebuilt,
    reply: async (payload) => channel.send(payload),
    react: async () => {},
  };
}
function triggerRetry(chKey, channel, userId) {
  const li = loadLastInput()[chKey];
  if (!li || ((!li.parts || !li.parts.length) && (!li.imgs || !li.imgs.length))) return false;
  if (!channel) return false;
  const pm = makePseudoMsg(channel, userId, { parts: li.parts || [], imgs: li.imgs || [] });
  state.submitInput(chKey, pm, () => state.enqueue(chKey, () => handleMessage(chKey)));
  return true;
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
    const turnParts = []; // 本 turn 累積的輸入（/retry 用）
    const turnImgs = [];
    let turnVoiceN = 0;
    while (true) {
      const msgs = state.takePendingInputs(chId);
      if (!msgs.length) break;
      const msg = msgs[msgs.length - 1]; // 回覆引用最後一句

      const parts = [];
      let voiceN = 0;
      const imgs = [];
      let hasReal = false;
      for (const m of msgs) {
        if (m.prebuilt) {
          parts.push(...(m.prebuilt.parts || []));
          imgs.push(...(m.prebuilt.imgs || []));
          continue;
        }
        hasReal = true;
        const text = m.content.replace(/<@!?\d+>/g, '').trim();
        const quote = await replyQuoteFor(m);
        if (quote) log('回覆引用:', JSON.stringify(quote.slice(0, 80)));
        const full = quote && text ? quote + '\n' + text : (quote || text);
        if (full) parts.push(full);
        const v = await downloadAudioParts(m); voiceN += v.length; turnVoiceN += v.length; parts.push(...v);
        parts.push(...await downloadTextParts(m));
        const pdf = await downloadPdfParts(m); parts.push(...pdf.parts); imgs.push(...pdf.imgs);
        parts.push(...unsupportedParts(m));
        imgs.push(...await downloadAttachments(m));
      }
      if (!parts.length && !imgs.length) continue;
      if (hasReal) {
        turnParts.push(...parts); turnImgs.push(...imgs);
        saveLastInput(chId, turnParts, turnImgs);
      }

      log('收到 ->', JSON.stringify(parts.join(' | ').slice(0, 100)), msgs.length > 1 ? `（合併 ${msgs.length} 條）` : '', voiceN ? `＋語音 ${voiceN}` : '', imgs.length ? `＋圖 ${imgs.length}` : '', merge ? '（同一 turn 追加）' : '', msg.prebuilt ? '（retry）' : '');

      if (cfg.typing !== false && !t) {
        try { await msg.channel.sendTyping(); } catch {}
        t = setInterval(() => { msg.channel.sendTyping().catch(() => {}); }, 8000);
      }

      // 決策全在 conversation-core module（重試、語言守門、merge）；這裡只做 Discord 的送出。
      const respT0 = Date.now();
      const plan = await core.respond({ chKey: chId, userId: msg.author.id, parts, imgs, merge: merge ? (drafts.length ? drafts : true) : false, priorInputs: merge ? priorInputs.slice() : [] });
      lastReply = { ms: Date.now() - respT0, at: Date.now() };
      {
        const inpDesc = [parts.join('；'), imgs.length ? `（圖 ${imgs.length} 張）` : ''].filter(Boolean).join(' ');
        if (inpDesc) priorInputs.push(inpDesc);
      }
      if (!plan.ok) {
        if (state.hasPendingInputs(chId)) { merge = true; continue; }
        stopTyping();
        const row = new ActionRowBuilder().addComponents(
          new ButtonBuilder().setCustomId('retry').setLabel('再試一次').setStyle(ButtonStyle.Primary),
        );
        try { await msg.reply({ content: failureMessage(plan.error), components: [row] }); }
        catch { await msg.reply(failureMessage(plan.error)); }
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
        const burst = cfg.burst === false ? null : planBurst(reply, {
          maxParts: cfg.burstMaxParts ?? 3,
          minChars: cfg.burstMinChars ?? 80,
          maxPartChars: cfg.burstMaxPartChars ?? 600,
        });
        const outParts = burst || chunks(reply);
        await msg.reply({
          content: outParts[0],
          ...(files.length ? { files } : {}),
          allowedMentions: { parse: [], repliedUser: false },
        });
        for (let i = 1; i < outParts.length; i++) {
          if (burst) {
            try { await msg.channel.sendTyping(); } catch {}
            await new Promise((r) => setTimeout(r, burstDelayMs(outParts[i], {
              perCharMs: cfg.burstDelayPerCharMs ?? 20, minMs: cfg.burstMinDelayMs ?? 500, maxMs: cfg.burstMaxDelayMs ?? 4000,
            })));
          }
          await msg.channel.send({ content: outParts[i], allowedMentions: { parse: [] } });
        }
      } else if (files.length) {
        await msg.channel.send({ files });
      }

      // 語音回覆（/voice on）：文字送出後另外合成一條語音附件；失敗只記 log、唔阻文字。
      if (reply && shouldVoiceReply(voiceMode(chId), { hadVoiceInput: turnVoiceN > 0 })) {
        try {
          const mood = state.moodOf(chId, msg.author.id);
          const vi = await voiceInputFor(reply, mood);
          const vpath = vi.text ? await synthesizeVoiceScript(vi, mood) : null;
          if (vpath) {
            const baseDir = cfg.voiceDirection === false ? null : moodDirection(mood);
            log('語音回覆:', vi.mode === 'script' ? '講稿' : '直讀', vi.text.length + '字（原文 ' + reply.length + '字）mood=' + mood, '行=' + (vi.lines ? vi.lines.length : 1), baseDir ? '方向=' + baseDir : '');
            let sentVoice = false;
            if (cfg.voiceNote !== false) {
              const note = await toVoiceNote(vpath, os.tmpdir());
              if (note.ok) {
                const file = new AttachmentBuilder(note.path, { name: 'voice-message.ogg', duration: note.durationSecs, waveform: note.waveform });
                try {
                  await msg.channel.send({ files: [file], flags: MessageFlags.IsVoiceMessage });
                  sentVoice = true;
                  log('語音回覆（voice message）:', path.basename(note.path), note.durationSecs + 's');
                } catch (e) { log('voice note 發送失敗（退 wav 附件）:', e && e.message); }
                try { fs.unlinkSync(note.path); } catch {}
              } else log('voice note 轉檔失敗（退 wav 附件）:', note.error);
            }
            if (!sentVoice) await msg.channel.send({ files: [{ attachment: vpath, name: 'reply.wav' }] });
            try { fs.unlinkSync(vpath); } catch {}
          }
        } catch (e) { log('語音回覆失敗:', e && e.message ? e.message : String(e)); }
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

// ── 重啟恢復（2026-12-29 用戶要求）：每次開機檢查已登記頻道嘅最後訊息有冇回覆；
// 冇（例如重啟殺咗 turn、或者停機期間漏接）就重播一次。已重試過嘅訊息 id 記入 recovery.json，
// 每條只重試一次（避免「模型只出 reaction 冇訊息」之類情況造成每次重啟都重試）。
async function recoverUnanswered() {
  const retried = load(RECOVERY_PATH, {});
  const chIds = state.channelIds();
  let replayed = 0;
  for (const chId of chIds) {
    try {
      const ch = await client.channels.fetch(chId).catch(() => null);
      if (!ch || !ch.messages || typeof ch.messages.fetch !== 'function') continue;
      const fetched = await ch.messages.fetch({ limit: 20 });
      const list = [...fetched.values()].map((m) => ({
        id: m.id,
        ref: m,
        authorId: m.author ? m.author.id : null,
        isBot: !!(m.author && m.author.bot),
        content: m.content || '',
        mentionsBot: !!(m.mentions && m.mentions.users && client.user && m.mentions.users.has(client.user.id)),
        createdTimestamp: m.createdTimestamp,
      }));
      const isDM = ch.type === ChannelType.DM || !ch.guild;
      const prev = Array.isArray(retried[chId]) ? retried[chId] : (retried[chId] ? [retried[chId]] : []);
      const unanswered = collectUnanswered(list, {
        botId: client.user.id,
        isDM,
        isAllowed: isAllowedUser,
        nameTriggers: cfg.nameTriggers || [],
        now: Date.now(),
        maxAgeMs: cfg.recoverMaxAgeMs ?? 24 * 60 * 60 * 1000,
        retriedIds: new Set(prev),
      });
      if (!unanswered.length) continue;
      retried[chId] = [...new Set([...prev, ...unanswered.map((u) => u.id)])].slice(-50);
      save(RECOVERY_PATH, retried);
      log('重啟恢復：頻道 ' + chId + ' 有 ' + unanswered.length + ' 條未回覆訊息（最新 ' + unanswered[unanswered.length - 1].id + '），重試一次');
      for (const u of unanswered) enqueueBurst(chId, u.ref);
      replayed++;
    } catch (e) {
      log('重啟恢復出錯（' + chId + '）：', e && e.message ? e.message : String(e));
    }
  }
  log('重啟恢復：掃 ' + chIds.length + ' 個頻道，重播 ' + replayed + ' 個');
}

// 提醒排程（2026-12-30）：每 reminderCheckMs 掃 reminders.json，到期發 <@user> 提醒。
async function reminderSweep() {
  const now = Date.now();
  let store = load(REMINDERS_PATH, { nextId: 1, items: [] });
  const { due } = takeDue(store, now);
  if (!due.length) return;
  const drop = (it) => { store = removeReminder(store, it.id, it.chId).store; save(REMINDERS_PATH, store); };
  const { deliver, late } = splitDueForDelivery(due, now, { maxLatenessMs: cfg.reminderMaxLatenessMs ?? 24 * 60 * 60 * 1000 });
  for (const it of late) {
    log('提醒過期太久略過:', it.id, formatReminderWhen(it.dueAt), String(it.text).slice(0, 40));
    drop(it);
  }
  for (const it of deliver) {
    try {
      const ch = await client.channels.fetch(it.chId);
      await ch.send({ content: '⏰ <@' + it.userId + '> 提醒：' + it.text, allowedMentions: { users: [String(it.userId)] } });
      log('提醒已發:', it.id, formatReminderWhen(it.dueAt), String(it.text).slice(0, 40));
      drop(it);
    } catch (e) {
      // 送出失敗保留在 store（下次掃描再試）；連續失敗 maxAttempts 次才放棄。
      const r = recordFailure(store, it.id, it.chId, { maxAttempts: cfg.reminderMaxAttempts ?? 3 });
      store = r.store;
      save(REMINDERS_PATH, store);
      log('提醒發送失敗（' + (r.giveUp ? '已放棄' : '下次再試') + '）:', it.id, e && e.message ? e.message : String(e));
    }
  }
}

client.once('ready', () => {
  log('Discord 已上線：' + (client.user ? client.user.tag : '?'), 'owner=' + (ownerId || '(未配對)'));
  if (cfg.presence !== false) { updatePresence(); setInterval(updatePresence, 5 * 60 * 1000); }
  recoverUnanswered().catch((e) => log('重啟恢復出錯:', e && e.message ? e.message : String(e)));
  reminderSweep().catch((e) => log('提醒掃描出錯:', e && e.message ? e.message : String(e)));
  setInterval(() => { reminderSweep().catch((e) => log('提醒掃描出錯:', e && e.message ? e.message : String(e))); }, cfg.reminderCheckMs ?? 30000).unref?.();
  registerSlashCommands().catch((e) => log('註冊 slash 指令失敗:', e && e.message ? e.message : String(e)));
});

client.on('messageCreate', async (msg) => {
  try {
    if (shuttingDown) return;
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

// ── 延後重啟（2026-12-29 事故）：agent 喺 turn 入面執行 pm2 restart Discord-Bridge 會連自己個
// opencode run 一齊被殺（橋係父進程）→ 回覆留白、Retry 再撞 → 無限失敗循環。
// 正路：agent touch 呢個 flag；橋送完回覆、turn 靜止後自行 exit(0)，pm2 autorestart 拉起新碼。
const RESTART_FLAG = path.join(cfg.workspaceDir, '.scratch/discord-bridge-restart-after-reply');
setInterval(() => {
  try {
    if (!fs.existsSync(RESTART_FLAG)) return;
    if (state.hasActiveWork()) return;
    fs.unlinkSync(RESTART_FLAG);
    log('重啟請求：turn 已靜止，退出等 pm2 拉起新碼');
    process.exit(0);
  } catch (e) { log('延後重啟檢查出錯:', e && e.message ? e.message : String(e)); }
}, 1500);

// ── 優雅關機（2026-12-29 事故：pm2 restart 喺 turn 進行中殺掉 opencode run → 嗰條回覆消失）──
// SIGINT/SIGTERM → 暫停收新訊息，等 in-flight turn（含 pending 合併）送完先 exit；
// pm2 ecosystem 的 kill_timeout 要蓋得過最長 turn（設 360000ms；超時本檔先硬退、再等 pm2 SIGKILL）。
let shuttingDown = false;
function requestShutdown(sig) {
  if (shuttingDown) return;
  shuttingDown = true;
  log('收到 ' + sig + '：等進行中嘅 turn 完成再退出');
  const started = Date.now();
  (function wait() {
    if (state.hasActiveWork()) {
      if (Date.now() - started > 350000) { log('關機等待超時，強制退出'); process.exit(0); }
      setTimeout(wait, 250);
      return;
    }
    log('關機：無進行中嘅 turn，退出');
    try { client.destroy(); } catch {}
    process.exit(0);
  })();
}
process.on('SIGINT', () => requestShutdown('SIGINT'));
process.on('SIGTERM', () => requestShutdown('SIGTERM'));

if (process.env.DISCORD_BRIDGE_SELFTEST || process.env.DISCORD_BRIDGE_SELFTEST_AUDIO || process.env.DISCORD_BRIDGE_SELFTEST_TEXT || process.env.DISCORD_BRIDGE_SELFTEST_PDF) {
  // 開發自測：唔連 Discord，餵一條假訊息入 handleMessage（測 opencode＋sticker pipeline；唔會真發 Discord）。
  // DISCORD_BRIDGE_SELFTEST_AUDIO=/path/to.ogg 可餵一條假語音附件（data: URL），測 ASR 轉錄全鏈。
  // DISCORD_BRIDGE_SELFTEST_TEXT=/path/to.txt 同理測文字檔附件進 prompt 全鏈。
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
    const textPath = process.env.DISCORD_BRIDGE_SELFTEST_TEXT;
    if (textPath) {
      const buf = fs.readFileSync(textPath);
      attachments.set('selftest-text', {
        id: 'selftest-text', name: path.basename(textPath), contentType: 'text/plain; charset=utf-8', size: buf.length,
        url: 'data:text/plain;base64,' + buf.toString('base64'),
      });
    }
    const pdfPath = process.env.DISCORD_BRIDGE_SELFTEST_PDF;
    if (pdfPath) {
      const buf = fs.readFileSync(pdfPath);
      attachments.set('selftest-pdf', {
        id: 'selftest-pdf', name: path.basename(pdfPath), contentType: 'application/pdf', size: buf.length,
        url: 'data:application/pdf;base64,' + buf.toString('base64'),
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
