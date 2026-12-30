// voice-script.mjs — turn a text reply into a voice-native spoken script.
//
// Reading a chat reply aloud (markdown, lists, links, tables, timestamps) sounds
// like a robot reciting a document. When /voice is on we first rewrite the reply
// into something a person would actually say, then synthesize that with TTS.
// One stateless /chat/completions call, no chat history; when the call fails the
// caller falls back to spokenFallback() (the old strip-markdown-and-read path).
//
// Acting (2026-12-30): the bridge passes the channel's current mood in. It steers
// the script's tone and lets the writer drop a few voice-event tags (whitelist:
// [笑] [叹气] [清嗓子] [咳嗽], one per sentence, at most 2 in a script), and
// moodDirection() turns the mood into a Breeze Voice Direction instruction
// (<=25 chars, standard Mandarin) sent with guidance_scale 4.

const MAX_SOURCE_CHARS = 6000;

// 心情 → 語音導演指示（instructions 欄，≤25 字、標準普通話；配 guidance_scale 4）。
// 用關鍵詞配對（心情詞由模型 [mood:…] 或 !mood 設定，可以是任意短詞）。
const MOOD_DIRECTIONS = [
  [/火大|生氣|憤怒|暴怒|惱火|氣噗噗|煩躁|氣死/, '語氣壓低急促，帶點火氣與不耐煩'],
  [/不爽|不耐煩|委屈|賭氣/, '語氣冷淡繃緊，語速偏慢，帶點不服'],
  [/開心|高興|得意|雀躍|愉快|超勇|超爽/, '語調輕快上揚，語速稍快，帶點笑意'],
  [/害羞|靦腆|臉紅|嬌羞/, '語調放軟放輕，語速稍慢，帶點靦腆'],
  [/難過|傷心|低落|沮喪|想哭/, '語氣低沉放慢，帶點委屈'],
  [/好奇|疑惑|困惑|疑問/, '語調微微上揚，帶點好奇探究'],
  [/累|疲倦|想睡|慵懶|沒力/, '語速放慢，聲音鬆散，帶點慵懶'],
  [/俏皮|調皮|壞笑/, '語調俏皮，句尾輕輕上揚'],
];
const NEUTRAL_DIRECTION = '語氣自然輕鬆，語速適中';

export function moodDirection(mood) {
  const m = String(mood ?? '').trim();
  if (m && m !== '平靜') {
    for (const [re, dir] of MOOD_DIRECTIONS) if (re.test(m)) return dir;
    if (/^[\u4e00-\u9fff]{1,8}$/.test(m)) {
      const d = `語氣帶點${m}，語速自然`;
      if (d.length <= 25) return d;
    }
  }
  return NEUTRAL_DIRECTION;
}

// 演出標籤閘（同 podcast engine.py 的 _tts_directing 同一套白名單）：
// 引擎認得 [笑] [叹气] [清嗓子] [咳嗽]，統一歸成簡體形；每句最多一個、整篇最多 maxTotal。
const VOICE_TAG_CANON = new Map([
  ['笑', '笑'],
  ['叹气', '叹气'],
  ['嘆氣', '叹气'],
  ['清嗓子', '清嗓子'],
  ['咳嗽', '咳嗽'],
]);

export function sanitizeVoiceTags(text, { maxTotal = 2 } = {}) {
  let total = 0;
  const s = String(text ?? '').replace(/［([^［］\n]{1,8})］/g, '[$1]');
  return s
    .split(/(?<=[。！？!?…\n])/)
    .map((sent) => {
      let used = false;
      return sent.replace(/\[([^\[\]\n]{1,8})\]/g, (_m, inner) => {
        const canon = VOICE_TAG_CANON.get(String(inner).trim());
        if (canon && !used && total < maxTotal) {
          used = true;
          total += 1;
          return `[${canon}]`;
        }
        return '';
      });
    })
    .join('')
    .replace(/ {2,}/g, ' ')
    .trim();
}

export function voiceScriptPrompt(maxChars = 400, mood = '平靜') {
  return `你是把文字訊息改寫成「講出口的語音講稿」的編輯。輸入是一則聊天回覆，會被合成本地語音傳給對方聽。
把整則回覆改寫成自然的口語講稿：
- 用標準繁體中文口語（普通話口語；不要粵語口語字：唔、嘅、喺、係、佢、呢、咁、嗰、啲、睇、揀、阿女）。
- 保留原意、重點、數字、名稱與語氣（輕鬆、帶點傲嬌、沙雕），不要新增原文沒有的內容或事實；英文詞可以用中文講就換成中文（例如 check-in 說「入住」）。
- 目前心情：${mood}。講稿的口吻、用詞與節奏要跟這個心情一致（例如火大時短句急促，害羞時軟一點，累時慢一點）。
- 這是「講出來的話」，不是「念文章」：短句、順口，可以加自然的語氣詞。
- 輸出格式：一句一行（每行一個完整句子，句尾有 。！？）；句子開頭可以加 〔≤12 字的演出指示〕（普通話，例：〔語速放慢〕〔語氣上揚帶笑〕），只在語氣變化時才加，大部分句子不加。
- 演出標籤（可選）：可在句子開頭或中間加 [笑]、[叹气]、[清嗓子]、[咳嗽] 幫語音帶情緒，每句最多一個、整篇最多兩個，只有自然時才加，不要硬塞。
- 除了上面允許的演出標籤，不要輸出任何 markdown、清單符號、編號、標題、粗體、表格、程式碼、URL、emoji、貼圖標籤、<t:…> 時間標籤或括號註解。要提連結就說放在文字那邊；清單用口語逐項講（第一、第二…），項目太多就講重點；程式碼用日常用語講它在做什麼，不逐字念。
- 全文以 ${maxChars} 字為上限（寧可精簡）；原文太長就用口語總結重點。
- 只輸出講稿本身，不要前言、解釋、引號或標記。`;
}

const YUE_RE = /[唔嘅喺係佢呢咁嗰啲睇揀]/;

export function isValidDirection(dir) {
  const d = String(dir ?? '').trim();
  return !!d && d.length <= 25 && !YUE_RE.test(d);
}

// 逐句講稿（2026-12-30）：每行一句，行首可選 〔指示〕；指示不合法就只剝標記、dir 設 null。
export function parseVoiceScript(raw, mood = '平靜') {
  const lines = [];
  for (const rawLine of String(raw ?? '').split(/\r?\n/)) {
    let line = rawLine.trim();
    if (!line) continue;
    let dir = null;
    const m = line.match(/^〔([^〕\n]+)〕\s*(.*)$/);
    if (m) {
      const cand = m[1].trim();
      if (isValidDirection(cand)) dir = cand;
      line = m[2].trim();
    }
    if (line) lines.push({ dir, text: line });
  }
  return { lines, text: lines.map((l) => l.text).join('') };
}

// 2026-12-30 review fix：逐句指示的 fallback 規則——單句自帶 dir 要用它（即使只有一行）、
// 其餘用 moodDirection；voiceDirection:false 時全部 null（kill switch）。
export function effectiveDirections(lines, mood, { voiceDirection = true } = {}) {
  const base = voiceDirection === false ? null : moodDirection(mood);
  const arr = Array.isArray(lines) ? lines.filter((l) => l && l.text) : [];
  return { base, directions: arr.map((l) => l.dir || base) };
}

// 在句尾斷開，避免硬切半句話；找不到句尾才硬切。
export function trimToSpeech(text, maxChars = 400) {
  const s = String(text ?? '').trim();
  if (!maxChars || s.length <= maxChars) return s;
  const head = s.slice(0, maxChars);
  const m = head.match(/^[\s\S]*[。！？!?…\.]/);
  if (m && m[0].trim().length >= Math.floor(maxChars * 0.5)) return m[0].trim();
  return head.trim();
}

// 舊行為：剝走 markdown／連結／URL 之後直接讀。
export function spokenFallback(text, maxChars = 400) {
  const s = String(text ?? '')
    .replace(/```[\s\S]*?```/g, ' ')
    .replace(/\[([^\]]+)\]\([^)]+\)/g, '$1')
    .replace(/https?:\/\/\S+/g, ' ')
    .replace(/[*_`#>|]/g, '')
    .replace(/\s+/g, ' ')
    .trim();
  return trimToSpeech(s, maxChars);
}

export async function toVoiceScript(text, { url, model = 'qwen4-35b-a3b', fetchImpl = fetch, timeoutMs = 90000, maxChars = 400, mood = '平靜' } = {}) {
  if (!url) return { ok: false, error: '未設定 voiceScriptUrl' };
  const src = String(text ?? '').slice(0, MAX_SOURCE_CHARS);
  if (!src.trim()) return { ok: false, error: '回覆是空的' };
  try {
    const body = JSON.stringify({
      model,
      messages: [
        { role: 'system', content: voiceScriptPrompt(maxChars, mood) },
        { role: 'user', content: src },
      ],
      temperature: 0.4,
    });
    const res = await fetchImpl(url, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body,
      signal: AbortSignal.timeout(timeoutMs),
    });
    if (!res.ok) {
      const b = (await res.text().catch(() => '')).trim().slice(0, 200);
      return { ok: false, error: `HTTP ${res.status}${b ? '：' + b : ''}` };
    }
    const j = await res.json();
    let out = String(j?.choices?.[0]?.message?.content ?? '').trim();
    // 模型偶爾帶 markdown 圍欄或標籤；清掉再交 TTS（保留逐句換行；演出標籤由 sanitizeVoiceTags 把關）。
    out = out.replace(/^```[^\n]*\n?/, '').replace(/\n?```\s*$/, '');
    out = out.replace(/[*_`#>|]/g, '').replace(/[ \t]+/g, ' ').replace(/\n{3,}/g, '\n\n').trim();
    const parsed = parseVoiceScript(trimToSpeech(out, maxChars), mood);
    let budget = 2;
    const lines = [];
    for (const l of parsed.lines) {
      const text = sanitizeVoiceTags(l.text, { maxTotal: budget });
      const usedN = (text.match(/\[(?:笑|叹气|清嗓子|咳嗽)\]/g) || []).length;
      budget -= usedN;
      if (text) lines.push({ dir: l.dir, text });
    }
    const text = lines.map((l) => l.text).join('');
    if (!text) return { ok: false, error: '語音稿是空的' };
    return { ok: true, text, lines };
  } catch (e) {
    const msg = e && e.name === 'TimeoutError' ? `語音稿逾時（${timeoutMs} ms）` : (e && e.message) || String(e);
    return { ok: false, error: msg };
  }
}
