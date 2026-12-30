import test from 'node:test';
import assert from 'node:assert/strict';
import { toVoiceScript, spokenFallback, trimToSpeech, voiceScriptPrompt, moodDirection, sanitizeVoiceTags, parseVoiceScript, isValidDirection, effectiveDirections } from '../lib/voice-script.mjs';

test('voiceScriptPrompt: asks for a spoken script, no markdown, with the char budget', () => {
  const p = voiceScriptPrompt(300);
  assert.match(p, /口語講稿/);
  assert.match(p, /300 字/);
  assert.match(p, /不要輸出任何 markdown/);
  assert.match(p, /只輸出講稿本身/);
});

test('voiceScriptPrompt: carries the mood and the acting-tag rules', () => {
  const p = voiceScriptPrompt(300, '火大');
  assert.match(p, /目前心情：火大/);
  assert.match(p, /跟這個心情一致/);
  assert.match(p, /\[笑\]/);
  assert.match(p, /整篇最多兩個/);
});

test('moodDirection: maps common moods to a short Mandarin direction (<=25 chars, no Cantonese)', () => {
  const yue = /[唔嘅喺係佢呢咁嗰啲睇揀]/;
  const hot = moodDirection('火大');
  assert.match(hot, /火氣/);
  assert.ok(hot.length <= 25 && !yue.test(hot));
  assert.match(moodDirection('火大'), /不耐煩/);
  assert.match(moodDirection('不開心'), /笑意|輕快/);
  assert.match(moodDirection('害羞'), /靦腆/);
  assert.match(moodDirection('不爽'), /不服/);
  assert.match(moodDirection('很累'), /慵懶/);
  // 平靜 / 空 → 中性；不認識的短詞 → 口吻帶點 X
  assert.equal(moodDirection('平靜'), '語氣自然輕鬆，語速適中');
  assert.equal(moodDirection(''), '語氣自然輕鬆，語速適中');
  const custom = moodDirection('期待');
  assert.match(custom, /期待/);
  assert.ok(custom.length <= 25);
  for (const m of ['火大', '開心', '害羞', '不爽', '難過', '好奇', '累', '俏皮', '平靜', '期待']) {
    const d = moodDirection(m);
    assert.ok(d.length <= 25, `${m}: ${d.length}`);
    assert.ok(!yue.test(d), `${m}: ${d}`);
  }
});

test('sanitizeVoiceTags: whitelist, canonical simplified form, one per sentence, max 2 total', () => {
  assert.equal(sanitizeVoiceTags('[嘆氣]真的好累。'), '[叹气]真的好累。');
  assert.equal(sanitizeVoiceTags('[笑]早安[笑]。'), '[笑]早安。'); // 每句最多 1 個
  assert.equal(sanitizeVoiceTags('[笑]一。[笑]二。[笑]三。'), '[笑]一。[笑]二。三。'); // 整篇最多 2 個
  assert.equal(sanitizeVoiceTags('普通文字[随便]還好。'), '普通文字還好。'); // 未知標籤剝走
  assert.equal(sanitizeVoiceTags('全形［清嗓子］開場。'), '全形[清嗓子]開場。');
  assert.equal(sanitizeVoiceTags('[咳嗽]咳咳。'), '[咳嗽]咳咳。');
});

test('toVoiceScript: posts chat/completions and returns the cleaned script', async () => {
  let seen = null;
  const fetchImpl = async (url, init) => {
    seen = { url, init };
    return new Response(JSON.stringify({ choices: [{ message: { content: '```\n喂，飯糰幫你放喺文字嗰邊啦。\n```' } }] }), { status: 200, headers: { 'content-type': 'application/json' } });
  };
  const r = await toVoiceScript('# 標題\n- 第一項\n- 第二項', {
    url: 'http://127.0.0.1:8008/v1/chat/completions', model: 'qwen4-35b-a3b', fetchImpl, maxChars: 100,
  });
  assert.equal(r.ok, true);
  assert.equal(r.text, '喂，飯糰幫你放喺文字嗰邊啦。');
  assert.equal(seen.url, 'http://127.0.0.1:8008/v1/chat/completions');
  assert.equal(seen.init.method, 'POST');
  const body = JSON.parse(seen.init.body);
  assert.equal(body.model, 'qwen4-35b-a3b');
  assert.equal(body.messages.length, 2);
  assert.match(body.messages[0].content, /語音講稿/);
  assert.equal(body.messages[1].content, '# 標題\n- 第一項\n- 第二項');
});

test('toVoiceScript: passes the mood into the prompt and keeps only whitelisted acting tags', async () => {
  let seen = null;
  const fetchImpl = async (url, init) => {
    seen = { url, init };
    return new Response(JSON.stringify({ choices: [{ message: { content: '[笑]喂，飯糰幫你放喺文字嗰邊啦。[亂寫]還好[叹气]嘛。' } }] }), { status: 200 });
  };
  const r = await toVoiceScript('reply', { url: 'http://u', model: 'm', fetchImpl, maxChars: 100, mood: '火大' });
  assert.equal(r.ok, true);
  const body = JSON.parse(seen.init.body);
  assert.match(body.messages[0].content, /目前心情：火大/);
  assert.match(r.text, /^\[笑\]/);
  assert.match(r.text, /\[叹气\]/);
  assert.equal(r.text.includes('亂寫'), false);
});

test('toVoiceScript: empty url / HTTP error / network error / empty reply report without throwing', async () => {
  const r1 = await toVoiceScript('hello', { url: '' });
  assert.equal(r1.ok, false);
  assert.match(r1.error, /voiceScriptUrl/);

  const r1b = await toVoiceScript('   ', { url: 'http://u' });
  assert.equal(r1b.ok, false);

  const fetchHttp = async () => new Response('{"error":"overloaded"}', { status: 503 });
  const r2 = await toVoiceScript('hello', { url: 'http://u', model: 'm', fetchImpl: fetchHttp });
  assert.equal(r2.ok, false);
  assert.match(r2.error, /HTTP 503/);

  const fetchBoom = async () => { throw new Error('ECONNREFUSED'); };
  const r3 = await toVoiceScript('hello', { url: 'http://u', model: 'm', fetchImpl: fetchBoom });
  assert.equal(r3.ok, false);
  assert.match(r3.error, /ECONNREFUSED/);

  const fetchEmpty = async () => new Response(JSON.stringify({ choices: [{ message: { content: '   ' } }] }), { status: 200 });
  const r4 = await toVoiceScript('hello', { url: 'http://u', model: 'm', fetchImpl: fetchEmpty });
  assert.equal(r4.ok, false);
  assert.match(r4.error, /空/);
});

test('toVoiceScript: trims a long script at a sentence boundary', async () => {
  const long = '第一句話講完。第二句話都講完。第三句話開始但會被切走。第四句。';
  const fetchOk = async () => new Response(JSON.stringify({ choices: [{ message: { content: long } }] }), { status: 200 });
  const r = await toVoiceScript('x', { url: 'http://u', model: 'm', fetchImpl: fetchOk, maxChars: 15 });
  assert.equal(r.ok, true);
  assert.ok(r.text.length <= 15);
  assert.match(r.text, /。$/);
});

test('spokenFallback: strips markdown/links/code and trims to budget', () => {
  const s = spokenFallback('**重點**：[連結](https://example.com) 同 ```js\nconst a = 1;\n``` 其餘文字', 400);
  assert.equal(s.includes('```'), false);
  assert.equal(s.includes('https://example.com'), false);
  assert.equal(s.includes('**'), false);
  assert.match(s, /重點/);
  assert.match(s, /其餘文字/);
  const cut = trimToSpeech('一二三四五六七八九十。十一十二十三十四十五。', 12);
  assert.ok(cut.length <= 12);
  assert.match(cut, /。$/);
});

test('parseVoiceScript: per-line directions, invalid directions dropped but marker stripped', () => {
  const r = parseVoiceScript('〔語速放慢〕好攰啊。\n〔唔好聽〕快啲啦！\n普通一句。');
  assert.equal(r.lines.length, 3);
  assert.equal(r.lines[0].dir, '語速放慢');
  assert.equal(r.lines[0].text, '好攰啊。');
  assert.equal(r.lines[1].dir, null);
  assert.equal(r.lines[1].text, '快啲啦！');
  assert.equal(r.lines[2].dir, null);
  assert.equal(r.text, '好攰啊。快啲啦！普通一句。');
});

test('isValidDirection: length <=25 and no Cantonese characters', () => {
  assert.equal(isValidDirection('語氣急促'), true);
  assert.equal(isValidDirection(''), false);
  assert.equal(isValidDirection('一'.repeat(26)), false);
  assert.equal(isValidDirection('佢好開心'), false);
});

test('toVoiceScript: multi-line script keeps lines and shares the 2-tag budget across lines', async () => {
  const fetchImpl = async () => new Response(JSON.stringify({ choices: [{ message: { content: '〔語氣輕快〕[笑]早安。\n[笑]食飯未？\n[叹气]好啦。' } }] }), { status: 200 });
  const r = await toVoiceScript('x', { url: 'http://u', model: 'm', fetchImpl, maxChars: 200 });
  assert.equal(r.ok, true);
  assert.equal(r.lines.length, 3);
  assert.equal(r.lines[0].dir, '語氣輕快');
  assert.match(r.lines[0].text, /^\[笑\]/);
  assert.match(r.lines[1].text, /^\[笑\]/);
  assert.equal(r.lines[2].text.includes('[叹气]'), false);
});

test('voiceScriptPrompt: asks for one sentence per line with optional direction', () => {
  const p = voiceScriptPrompt(300, '開心');
  assert.match(p, /每句一行|一句一行/);
  assert.match(p, /〔/);
});

test('effectiveDirections: single explicit dir wins, mood fills gaps, voiceDirection:false disables', () => {
  const lines = [{ dir: '語氣急促', text: '一。' }, { dir: null, text: '二。' }];
  assert.deepEqual(effectiveDirections(lines, '火大').directions, ['語氣急促', moodDirection('火大')]);
  assert.deepEqual(effectiveDirections([{ dir: '語氣急促', text: '一。' }], '火大').directions, ['語氣急促']);
  assert.deepEqual(effectiveDirections([{ dir: null, text: '一。' }], '火大', { voiceDirection: false }).directions, [null]);
  assert.equal(effectiveDirections([], '火大', { voiceDirection: false }).base, null);
});
