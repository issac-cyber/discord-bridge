import test from 'node:test';
import assert from 'node:assert/strict';
import { parseReply, sanitizeReply, pickFinalReply, isDirectiveOnly, PHOTO_MAX } from '../lib/reply-protocol.mjs';

const stageSticker = (p) => '/stage/sticker/' + p;
const stagePhoto = (p) => '/stage/photo/' + p;

test('sanitizeReply collapses 4+ newlines and trims', () => {
  assert.equal(sanitizeReply('a\r\n\n\n\n\nb\n'), 'a\n\n\nb');
});

test('plain reply passes through untouched', () => {
  const r = parseReply('你好，今天吃白飯。');
  assert.deepEqual(r, { text: '你好，今天吃白飯。', sticker: null, photos: [], reaction: null, mood: null, followup: null, diary: null });
});

test('extracts sticker (last wins), photo, react, mood, followup and strips every marker', () => {
  const raw = '吃飯了 [photo: p1.jpg] 再來一句 [sticker: a.png] [react: 😋] [mood: 開心] [followup: 晚點見]';
  const r = parseReply(raw, { stageSticker, stagePhoto });
  assert.equal(r.text, '吃飯了  再來一句');
  assert.equal(r.sticker, '/stage/sticker/a.png');
  assert.deepEqual(r.photos, ['/stage/photo/p1.jpg']);
  assert.equal(r.reaction, '😋');
  assert.equal(r.mood, '開心');
  assert.equal(r.followup, '晚點見');
});

test('sticker: second marker wins; all stripped', () => {
  const r = parseReply('x [sticker: one.png] y [sticker: two.png]', { stageSticker });
  assert.equal(r.sticker, '/stage/sticker/two.png');
  assert.equal(r.text, 'x  y');
});

test('photos are capped at PHOTO_MAX valid files and deduped', () => {
  const markers = [];
  for (let i = 0; i < 6; i++) markers.push(`[photo: f${i}.jpg]`);
  const r = parseReply('look ' + markers.join(' '), { stagePhoto });
  assert.equal(r.photos.length, PHOTO_MAX);
  assert.equal(r.text, 'look');
  // dedupe identical staged path
  const d = parseReply('[photo: same.jpg] [photo: same.jpg]', { stagePhoto: () => '/stage/photo/same.jpg' });
  assert.deepEqual(d.photos, ['/stage/photo/same.jpg']);
});

test('invalid stage (null) drops file but still strips the marker', () => {
  const r = parseReply('看 [photo: bad.jpg]', { stagePhoto: () => null });
  assert.deepEqual(r.photos, []);
  assert.equal(r.text, '看');
});

test('strip thinking fence', () => {
  const raw = '```note\nsome thinking\n```\n實際回覆';
  assert.equal(parseReply(raw).text, '實際回覆');
});

test('leak after sticker is trimmed unless it is only liveness/photo tags', () => {
  const raw = '正文 [sticker: a.png]\n這是我寫錯的東西';
  const r = parseReply(raw, { stageSticker });
  assert.equal(r.text, '正文');
  const ok = parseReply('正文 [sticker: a.png]\n[react: 🐋] [mood: 平靜]', { stageSticker });
  assert.equal(ok.text, '正文');
  assert.equal(ok.reaction, '🐋');
  assert.equal(ok.mood, '平靜');
});

test('LEAK_START trims trailing self-correction', () => {
  const raw = '答案在此\nLet me recheck this...';
  assert.equal(parseReply(raw).text, '答案在此');
});

test('custom emoji react accepted; bad react ignored', () => {
  assert.equal(parseReply('hi [react: <:whale:123>]').reaction, '<:whale:123>');
  assert.equal(parseReply('hi [react: not-an-emoji]').reaction, null);
});

test('pickFinalReply: trailing meta correction note is skipped', () => {
  const texts = [
    '食完有兩條路：\\n- **夜景線**：沙灘步行…——揀一條加塞逛街時間，啱好。',
    '（最後兩字手滑成廣東話：正確版是「剛好」——揀一條加塞逛街時間，剛剛好。）',
  ];
  assert.equal(pickFinalReply(texts), texts[0]);
  assert.equal(pickFinalReply(['只有一條']), '只有一條');
  assert.equal(pickFinalReply(['短', '這是一條正常的第二條回覆，內容足夠長']), '這是一條正常的第二條回覆，內容足夠長');
  assert.equal(pickFinalReply(['先前的答案文字內容', '手滑了，修正：剛好']), '先前的答案文字內容');
  assert.equal(pickFinalReply([]), '');
});

test('pickFinalReply: directive-only trailing message is a directive, not the reply (2026-12-29 incident)', () => {
  // 事故形狀：模型 body → tool call → 獨立一條 "[sticker: …]"。舊版 picks last = 標籤行，
  // parseReply 剝掉標籤後正文消失 → 用戶只收貼圖、或（貼圖冷卻時）什麼都收不到。
  const body = '這是「Gem Search」挖沙攤位，玩法寫在牌子上：一次 700 円。';
  const sticker = '[sticker: /home/user/stickers/memes/wg_work/wg_030_fish.gif]';
  const out = pickFinalReply([body, sticker]);
  assert.equal(out, body + '\n' + sticker);
  const p = parseReply(out, { stageSticker: (path) => 'staged:' + path });
  assert.equal(p.text, body);
  assert.equal(p.sticker, 'staged:' + sticker.slice('[sticker: '.length, -1));
  // 只有一條 directive-only 訊息時照樣當 directive 留下（parseReply 會剝標籤）
  const only = pickFinalReply([sticker]);
  assert.equal(only, sticker);
  // 兩條 directive-only 相連也一樣
  assert.equal(pickFinalReply([sticker, '[mood: 開心]']), sticker + '\n[mood: 開心]');
});

test('pickFinalReply: single body message is never replaced by undefined (review regression 2026-12-29)', () => {
  // 舊版有 arr.length === 1 早退；改動後單條正文若命中 looksLikeMetaNote（開頭括號／含「修正」等）
  // 會拿到 prev === undefined。單條正文一律原樣回傳。
  assert.equal(pickFinalReply(['手滑了，修正：剛好']), '手滑了，修正：剛好');
  assert.equal(pickFinalReply(['（笑）好喔']), '（笑）好喔');
  const sticker = '[sticker: s.gif]';
  assert.equal(pickFinalReply(['手滑了，修正：剛好', sticker]), '手滑了，修正：剛好\n' + sticker);
  assert.equal(parseReply(pickFinalReply(['手滑了，修正：剛好', sticker])).text, '手滑了，修正：剛好');
});

test('pickFinalReply: post-compaction meta line + internal compaction texts (2026-12-31 incident)', () => {
  const answer = '門面一次讀齊：磯丸水產是連鎖海鮮 izakaya，不算 IQ tax。';
  const summary = '## Objective\n- Discord 一對一大肥魚（鯨魚娘）陪聊：用戶 2026-12-31 在日本。\n\n## Important Details\n- …';
  const cont = 'Continue if you have next steps, or stop and ask for clarification if you are unsure how to proceed.';
  const meta = '補一張收尾貼圖，答案已在上一則給齊。\n[sticker: wg_058_eat-fish.gif]\n[mood: 平靜]';
  const out = pickFinalReply([answer, summary, cont, meta]);
  assert.equal(out, answer);
  // internal texts (compaction summary, continuation prompt) never become the reply or prev
  assert.equal(pickFinalReply([summary, cont]), '');
  assert.equal(isDirectiveOnly(summary), false);
  // a single meta note (no prev) is returned as-is, never undefined
  assert.equal(pickFinalReply([meta]), meta);
});

test('directive syntax matches parseReply: full-width colon sticker, [moods] tail, isDirectiveOnly', () => {
  const body = '正文內容。';
  // 全形冒號的貼圖標籤：分類與 parseReply 同一套語法，不會殘留文字
  const pfw = parseReply(pickFinalReply([body, '[sticker： /tmp/a.gif]']), { stageSticker: (x) => 'staged:' + x });
  assert.equal(pfw.text, body);
  assert.equal(pfw.sticker, 'staged:/tmp/a.gif');
  // [moods: …] 在 sticker 尾段白名單內，不會被當洩漏剪掉
  const pm = parseReply(pickFinalReply([body, '[sticker: a.gif]', '[moods: 開心]']), { stageSticker: (x) => x });
  assert.equal(pm.text, body);
  assert.equal(pm.mood, '開心');
  // 超長 mood／followup 標籤照樣剝走（值按既有上限截短），不會漏成文字
  const longMood = parseReply(pickFinalReply([body, '[mood: ' + '長'.repeat(25) + ']']));
  assert.equal(longMood.text, body);
  assert.equal(longMood.mood.length, 12);
  const longFu = parseReply(pickFinalReply([body, '[followup: ' + 'x'.repeat(130) + ']']));
  assert.equal(longFu.text, body);
  assert.equal(longFu.followup.length, 80);
  // isDirectiveOnly 邊界
  assert.equal(isDirectiveOnly('[sticker: a.gif]'), true);
  assert.equal(isDirectiveOnly('[react: 🐋]\n[mood: 開心]'), true);
  assert.equal(isDirectiveOnly('[photo: /tmp/x.jpg]'), true);
  assert.equal(isDirectiveOnly('正文 [sticker: a.gif]'), false);
  assert.equal(isDirectiveOnly(''), false);
  assert.equal(isDirectiveOnly(undefined), false);
});
