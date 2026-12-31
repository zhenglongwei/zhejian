// 语音听写兜底纠重：系统输入法说话结束后可能把“临时错稿 + 最终整句”同时留在输入框，
// 这里只在“末尾一整段与前面刚写的一段高度相似、且后段不短于前段”时，丢掉前面的重复残稿。
// 纯前端文本工具，不依赖 wx，方便单测。
function normalizeForCompare(value) {
  return String(value || '')
    .replace(/[\s，。,.!?！？、；;：:"'“”‘’（）()【】\[\]《》<>…—\-]/g, '')
    .toLowerCase();
}

function levenshteinDistance(a, b) {
  const s = String(a || '');
  const t = String(b || '');
  if (!s.length) return t.length;
  if (!t.length) return s.length;
  const prev = new Array(t.length + 1);
  const curr = new Array(t.length + 1);
  for (let j = 0; j <= t.length; j += 1) prev[j] = j;
  for (let i = 1; i <= s.length; i += 1) {
    curr[0] = i;
    for (let j = 1; j <= t.length; j += 1) {
      const cost = s[i - 1] === t[j - 1] ? 0 : 1;
      curr[j] = Math.min(prev[j] + 1, curr[j - 1] + 1, prev[j - 1] + cost);
    }
    for (let j = 0; j <= t.length; j += 1) prev[j] = curr[j];
  }
  return prev[t.length];
}

function textSimilarity(a, b) {
  const x = normalizeForCompare(a);
  const y = normalizeForCompare(b);
  if (!x && !y) return 0;
  const maxLen = Math.max(x.length, y.length);
  if (!maxLen) return 0;
  return 1 - levenshteinDistance(x, y) / maxLen;
}

function findTailDuplicate(text, options) {
  const minLen = Number(options && options.minLen) || 6;
  const threshold = Number(options && options.threshold) || 0.68;
  const maxTailLen = Number(options && options.maxTailLen) || 120;
  const normalizedFull = normalizeForCompare(text);
  if (normalizedFull.length < minLen * 2) return null;
  const maxTail = Math.min(maxTailLen, text.length - 1);
  let overall = null;
  for (let tailLen = maxTail; tailLen >= minLen; tailLen -= 1) {
    const tailStart = text.length - tailLen;
    const tailRaw = text.slice(tailStart);
    const tailNorm = normalizeForCompare(tailRaw);
    if (tailNorm.length < minLen) continue;
    const maxPrevLen = Math.min(tailLen + 8, tailStart);
    for (let prevLen = minLen; prevLen <= maxPrevLen; prevLen += 1) {
      const prevStart = tailStart - prevLen;
      if (prevStart < 0) break;
      const prevRaw = text.slice(prevStart, tailStart);
      const prevNorm = normalizeForCompare(prevRaw);
      if (prevNorm.length < minLen) continue;
      // 只删“前残稿不短之后终稿”的情况，避免把后面的短补充误当重复删掉。
      if (tailNorm.length + 1 < prevNorm.length) continue;
      const score = textSimilarity(prevRaw, tailRaw);
      if (score < threshold) continue;
      if (!overall || score > overall.score || (score === overall.score && prevLen + tailLen > overall.span)) {
        overall = { prevStart, tailStart, prevLen, tailLen, score, span: prevLen + tailLen };
      }
    }
  }
  return overall;
}

function dedupeTailRepeat(input, options) {
  let text = String(input || '');
  let changed = 0;
  for (let pass = 0; pass < 3; pass += 1) {
    const found = findTailDuplicate(text, options || {});
    if (!found) break;
    text = `${text.slice(0, found.prevStart)}${text.slice(found.tailStart)}`;
    changed += 1;
  }
  return { text, changed };
}

module.exports = { normalizeForCompare, textSimilarity, dedupeTailRepeat };
