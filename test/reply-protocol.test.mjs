import test from 'node:test';
import assert from 'node:assert/strict';
import { parseReply, sanitizeReply, pickFinalReply, PHOTO_MAX } from '../lib/reply-protocol.mjs';

const stageSticker = (p) => '/stage/sticker/' + p;
const stagePhoto = (p) => '/stage/photo/' + p;

test('sanitizeReply collapses 4+ newlines and trims', () => {
  assert.equal(sanitizeReply('a\r\n\n\n\n\nb\n'), 'a\n\n\nb');
});

test('plain reply passes through untouched', () => {
  const r = parseReply('你好，今天吃白飯。');
  assert.deepEqual(r, { text: '你好，今天吃白飯。', sticker: null, photos: [], reaction: null, mood: null, followup: null });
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
