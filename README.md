# discord-bridge

A thin bridge between Discord and a local AI agent. Discord has no way to plug in
your own model, so this runs as a Discord bot: it forwards messages to a local
agent CLI ([opencode](https://opencode.ai)), parses the reply, and posts it back
into the channel — with typing indicators, quoting, and a little "liveness" so the
bot does not feel like a vending machine.

```
Discord user ──▶ bot (discord.js) ──▶ opencode run --agent X --model Y ──▶ reply parsed ──▶ posted back
                     │                        │
                     │                        └─ per-channel session, idle compaction
                     └─ owner-only gate, debounce, mood / presence / follow-up
```

## Features

- **Owner-only.** The first user to DM the bot (or set `ownerUserId` in config)
  becomes the owner; everyone else is ignored.
- **Message debounce.** Rapid-fire messages are merged (default 2.5 s) so the
  agent answers one thought, not five fragments.
- **Liveness.** A mood value that decays over time, time-of-day presence
  activities, and an optional follow-up nudge when a conversation goes quiet —
  tuned so the bot feels present without being noisy.
- **Voice messages.** Discord voice notes (and ordinary audio attachments) are
  downloaded and transcribed through an OpenAI-compatible
  `/audio/transcriptions` endpoint (e.g. a local whisper or qwen3-asr server);
  the transcript is handed to the agent as text, clearly marked as a machine
  transcript. Set `asrUrl` to enable; leave it empty to ignore audio.
- **Idle compaction.** When a channel session has been idle and its context is
  large, the bridge asks the agent to compact before the next message.
- **Reply protocol.** Supports multi-part replies, quoted replies, inline
  reactions, and an optional sticker quota (local image directory, min gap
  between stickers).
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
  timeout. `asrUrl` empty (the default) disables voice messages.
- `translateUrl` / `translateModel` / `translateTimeoutMs`: optional
  OpenAI-compatible `/chat/completions` endpoint used by the language-guard
  translation fallback; `translateUrl` empty (the default) disables it.
- `moodDecayMs` / `followupCooldownMs` / `idleCompactMs`: the liveness dials —
  raise them if the bot feels too chatty.

## What is not included

The agent's persona/prompt is deliberately **not** part of this repo — point
`agent` at your own agent definition. This repo is the plumbing: transport,
session handling, liveness, and the reply protocol.

## Attribution

The liveness design (mood decay, presence activities, follow-up nudges) was
inspired by the concept in [NICK-159/dafeiyu-discord](https://github.com/NICK-159/dafeiyu-discord).
No code was copied from that project.

## Tests

```bash
npm test
```

Unit tests cover the conversation core, state handling, idle compaction, the
reply protocol, quoting, and failure messages — all runnable without a model or
a Discord connection.

## License

MIT
