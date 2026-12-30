// burst.mjs — split a long reply into 2..maxParts short messages with pauses.
//
// Pure functions only. The bridge sends the parts one by one, showing typing and
// waiting burstDelayMs() between them. Anything that could break markdown
// (code fences) or a single oversized sentence returns null (send as before).
//
// 2026-12-30 review fix: parts are sliced from the original text using unit
// ranges, so the newlines between list items / paragraphs survive grouping
// (the old join('') glued list lines onto one line).

function paragraphRanges(t) {
  const ranges = [];
  let pos = 0;
  const sepRe = /\n{2,}/g;
  let m;
  while ((m = sepRe.exec(t))) {
    ranges.push([pos, m.index]);
    pos = m.index + m[0].length;
  }
  ranges.push([pos, t.length]);
  return ranges
    .map(([a, b]) => {
      while (a < b && /\s/.test(t[a])) a++;
      while (b > a && /\s/.test(t[b - 1])) b--;
      return [a, b];
    })
    .filter(([a, b]) => b > a);
}

function sentenceRanges(t) {
  const ranges = [];
  let i = 0;
  while (i < t.length) {
    while (i < t.length && /\s/.test(t[i])) i++;
    if (i >= t.length) break;
    let j = i;
    while (j < t.length && t[j] !== '\n') {
      if (/[。！？!?…]/.test(t[j])) {
        j++;
        while (j < t.length && /[。！？!?…]/.test(t[j])) j++;
        break;
      }
      j++;
    }
    let e = j;
    while (e > i && /\s/.test(t[e - 1])) e--;
    if (e > i) ranges.push([i, e]);
    i = j;
  }
  return ranges;
}

function groupIndexes(unitTexts, k) {
  const out = [];
  let i = 0;
  for (let pi = 0; pi < k; pi++) {
    const partsLeft = k - pi;
    if (partsLeft === 1) {
      out.push(unitTexts.map((_, j) => j).slice(i));
      i = unitTexts.length;
      break;
    }
    let remainingLen = 0;
    for (let j = i; j < unitTexts.length; j++) remainingLen += unitTexts[j].length;
    const target = remainingLen / partsLeft;
    let cur = [];
    let curLen = 0;
    while (i < unitTexts.length) {
      const unitsAfter = unitTexts.length - (i + 1);
      if (cur.length && (curLen >= target || unitsAfter < partsLeft - 1)) break;
      cur.push(i);
      curLen += unitTexts[i].length;
      i++;
    }
    out.push(cur);
  }
  if (i < unitTexts.length) out[out.length - 1].push(...unitTexts.map((_, j) => j).slice(i));
  return out;
}

export function planBurst(text, { maxParts = 3, minChars = 80, maxPartChars = 600 } = {}) {
  const t = String(text ?? '').trim();
  if (t.length < minChars) return null;
  if (t.includes('```')) return null;
  let ranges = paragraphRanges(t);
  if (ranges.length < 2) ranges = sentenceRanges(t);
  if (ranges.length < 2) return null;
  const unitTexts = ranges.map(([a, b]) => t.slice(a, b));
  if (unitTexts.some((u) => u.length > maxPartChars)) return null;
  let groups;
  if (ranges.length <= maxParts) groups = ranges.map((_, i) => [i]);
  else groups = groupIndexes(unitTexts, Math.min(maxParts, ranges.length));
  const parts = groups.map((idxs) => t.slice(ranges[idxs[0]][0], ranges[idxs[idxs.length - 1]][1]).trim());
  if (parts.length < 2 || parts.length > maxParts) return null;
  if (parts.some((p) => !p.trim() || p.length > maxPartChars)) return null;
  if (parts.join('').replace(/\s+/g, '') !== t.replace(/\s+/g, '')) return null;
  return parts;
}

export function burstDelayMs(part, { perCharMs = 20, minMs = 500, maxMs = 4000 } = {}) {
  return Math.min(maxMs, Math.max(minMs, Math.round(String(part ?? '').length * perCharMs)));
}
