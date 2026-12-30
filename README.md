# discord-bridge

A thin bridge between Discord and a local AI agent. Discord has no way to plug in
your own model, so this runs as a Discord bot: it forwards messages to a local
agent CLI ([opencode](https://opencode.ai)), parses the reply, and posts it back
into the channel — with typing indicators, quoting, replies, voice notes, and a
little "liveness" so the bot does not feel like a vending machine.

```
Discord user ─▶ bot (discord.js) ─▶ opencode run --agent X --model Y ─▶ reply parsed ─▶ posted back
                    │                        │
                    │                        └─ per-channel session, idle compaction, restart recovery
                    └─ owner gate, debounce, mood, presence, follow-up, turns
```

## Features

- **Owner-only.** The first user to DM the bot (or set `ownerUserId` in config)
  becomes the owner; `allowedUserIds` admits more accounts. Everyone else is
  ignored (guild channels only get an answer on @mention or a name trigger).
- **One turn, one reply.** Rapid-fire messages are debounced and merged (default
  2.5 s). Messages that arrive while the agent is still running are folded into
  the same turn: the draft reply and prior inputs are passed to the agent so
  nothing is dropped. Per-channel queues keep each opencode session serial.
- **Liveness.** A mood value, time-of-day presence activities, and an optional
  follow-up nudge. Mood is auto by default: the agent writes `[mood: 詞]` on
  every reply (mandatory in the context block), the bridge stores it with a
  decay (25 min; annoyed moods 5 min), and it steers both the reply tone and the
  voice direction. `/mood <word>` pins it manually; `/mood auto` returns to
  automatic. No extra model call is used.
- **Commands.** Slash commands and the same names with a `!` prefix:
  `/help`, `/status`, `/context`, `/compact`, `/new`, `/retry`, `/recap`,
  `/ping`, `/voice on|mirror|off`, `/mood [word|auto]`,
  `/remind <when> <text>`, `/reminders`, `/unremind <id>`. A message
  context-menu command asks the agent about a message.
- **Reply protocol.** The agent's reply is plain text plus hidden directives:
  `[sticker: <path>]`, `[photo: <path>]`, `[react: emoji]`, `[mood: word]`,
  `[followup: short]`, `[diary: one line]`. Markdown is preserved; long replies
  are chunked (<1900 chars, code fences kept intact) or split into 2–3 short
  bursts with typing pauses (`burst: false` disables splitting).
- **Quotes and retry.** If the user uses Discord's Reply on a message, the
  quoted text is fetched and passed to the agent. Failed turns get a retry
  button (`/retry` replays the last input).
- **Voice messages in.** Discord voice notes and audio attachments are
  downloaded and transcribed through an OpenAI-compatible
  `/audio/transcriptions` endpoint (e.g. a local whisper or qwen3-asr server);
  the transcript is handed to the agent as text, clearly marked as a machine
  transcript. Set `asrUrl` to enable; leave it empty to ignore audio.
- **Voice replies out.** `/voice on` attaches a voice message to every text
  reply; `/voice mirror` only answers with voice when the user sent a voice
  message; `/voice off` disables. The bridge rewrites the reply into a spoken
  script through one chat/completions call (no markdown/lists/links, mood-aware,
  may include `[笑]`/`[叹气]` style voice tags), splits it per sentence with its
  own voice direction, synthesizes each sentence through an OpenAI-compatible
  `/v1/audio/speech` endpoint (e.g. a local Breeze-TTS relay), concatenates the
  clips, and posts a native Discord voice message (ogg/opus + waveform +
  duration). Any conversion or send failure falls back to a plain wav
  attachment; `voiceNote: false` disables the native form.
- **Reminders.** `/remind 30m 收衫`, `/remind 1h30m …`, `/remind 2d …` or
  `/remind 18:00 …` (local time, UTC+8). Persisted to disk so they survive
  restarts; transient send failures are retried up to 3 times; reminders more
  than 24 h overdue are dropped.
- **Channel diary.** The agent may write `[diary: one line]`; the bridge keeps
  the last 30 per channel and feeds the most recent 6 back in the next context
  block, so small memories survive compaction.
- **Idle compaction.** When a channel session has been idle and its context is
  large, the bridge asks the agent to compact before the next message.
- **Restart recovery.** On startup the bridge scans recent messages per known
  channel and replays any addressed message that never got a reply (once per
  message id, recorded in `recovery.json`).
- **Language guard.** If an agent reply comes out in English (typical in a
  long, English-heavy session), the bridge asks the agent to rewrite it in
  Traditional Chinese and, if that still fails, translates the reply in a fresh
  stateless chat call (`translateUrl`).
- **Honest failures.** When the agent run dies, the bridge reports the real
  reason (e.g. auto-rejected permission paths) instead of a generic error.

## Requirements

- Node.js ≥ 22.5 (uses the built-in `node:sqlite`; tested on v24)
- [opencode](https://opencode.ai) CLI, installed and configured with at least
  one agent definition and model
- A Discord bot application (bot token from the Discord Developer Portal)
- Optional: ffmpeg on PATH (for native Discord voice messages)

## Setup

1. `npm install`
2. Put the bot token in `~/.config/discord-bridge/token` (chmod 600), or export
   `DISCORD_BOT_TOKEN`.
3. Copy `config.example.json` to `~/.config/discord-bridge/config.json` and fill
   in: `workspaceDir`, `opencodeBin`, `agent`, `model`. Everything else has sane
   defaults.
4. Run it: `node bridge.mjs` (or under pm2 / systemd — your choice).
5. DM the bot once to pair as owner (or set `ownerUserId` up front).

### Config notes

- `nameTriggers`: words that wake the bot when mentioned even without a reply
  pending (e.g. the bot's name). Empty by default.
- `stickerDir`: optional local directory of sticker images; leave empty to
  disable stickers.
- `asrUrl` / `asrModel` / `asrTimeoutMs`: transcription endpoint (multipart
  `model` + `file`, OpenAI `/v1/audio/transcriptions` shape), model name, and
  timeout. `asrUrl` empty (the default) disables voice messages in.
- `translateUrl` / `translateModel` / `translateTimeoutMs`: optional
  OpenAI-compatible `/chat/completions` endpoint used by the language-guard
  translation fallback; `translateUrl` empty (the default) disables it.
- `voiceScriptUrl` / `voiceScriptModel` / `voiceScriptTimeoutMs`: optional
  `/chat/completions` endpoint used to rewrite a reply into a spoken script for
  voice replies. When empty, `translateUrl` / `translateModel` are used; when
  both are empty the bridge strips markdown and reads the reply as-is.
- `ttsUrl` / `ttsModel` / `ttsVoice` / `ttsTimeoutMs`: OpenAI-compatible
  `/v1/audio/speech` endpoint for voice replies (defaults to a local relay at
  `http://127.0.0.1:8880/v1/audio/speech`, model `breeze-tts2`). The bridge
  sends `instructions` + `guidance_scale: 4` per sentence for voice direction
  and expects wav back.
- `voiceNote`: `true` posts a native Discord voice message (ogg/opus, needs
  ffmpeg); `false` posts a wav attachment.
- `burst`: `false` disables splitting long replies into multiple messages.
- `reminderCheckMs`: how often due reminders are checked (default 30 s).
- `moodDecayMs` / `followupCooldownMs` / `idleCompactMs`: the liveness dials —
  raise them if the bot feels too chatty.
- `opencodeConfig`: optional path to an extra opencode config merged on top of
  the global one (e.g. to lower the model's context limit).

## What is not included

The agent's persona/prompt is deliberately **not** part of this repo — point
`agent` at your own agent definition. This repo is the plumbing: transport,
session handling, liveness, voice, reminders, and the reply protocol.

## Attribution

The liveness design (mood decay, presence activities, follow-up nudges) was
inspired by the concept in [NICK-159/dafeiyu-discord](https://github.com/NICK-159/dafeiyu-discord).
No code was copied from that project.

## Tests

```bash
npm test
```

Unit tests cover the conversation core, state handling, idle compaction, the
reply protocol, quoting, translation, ASR formatting, voice mode/script/note,
wav helpers, TTS requests, bursts, reminders, mood mode, restart recovery, and
failure messages — all runnable without a model or a Discord connection.

## License

MIT
