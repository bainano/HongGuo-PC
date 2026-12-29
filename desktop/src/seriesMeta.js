// 剧集元信息（评分 / 热度 / 人数 / 标签）的唯一取值与格式化真源。
// 原来 DetailPage / PlayerPage / SeriesCard / CharacterPage / RankPage / SearchPage
// 各自写了一遍 split、各自写了一遍万/亿换算、评分文案还一个带空格一个不带 —— 全部收口到这里。

// 计数文案："23000" → "2.3万"，"1.2亿" → "1.2亿"；非纯数字原样返回（上游有时直接给 "41.9万"）
export function formatCount(text) {
  const s = String(text == null ? '' : text).trim();
  if (!/^\d+$/.test(s)) return s;
  const n = Number(s);
  if (n >= 100000000) {
    const y = n / 100000000;
    return `${Number.isInteger(y) ? y : y.toFixed(1)}亿`;
  }
  if (n >= 10000) {
    const w = n / 10000;
    return `${Number.isInteger(w) ? w : w.toFixed(1)}万`;
  }
  return s;
}

// 题材/标签字符串 → 数组。默认按 "/" 分隔；传 altSep 时按该分隔符（榜单数据用 "·"）
export function parseTags(value, altSep) {
  const raw = String(value == null ? '' : value);
  if (!raw) return [];
  return raw
    .split(altSep || '/')
    .map((t) => t.trim())
    .filter(Boolean);
}

// 卡片数据：优先 "/"，无 "/" 时兼容旧格式的 "·"
export function parseCardTags(value) {
  const raw = String(value == null ? '' : value);
  return parseTags(raw, raw.includes('/') ? '/' : '·');
}

// 评分文案：9.1 → "9.1"、9 → "9"（整数不带 .0），无效/0 → ""
export function ratingTextOf(social) {
  const n = Number(social && social.rating) || 0;
  if (!(n > 0)) return '';
  return Number.isInteger(n) ? String(n) : n.toFixed(1);
}

// 热度文案：上游直接给 "5925万热度"，原样展示（不自己换算）
export function heatTextOf(social) {
  const t = social && social.hotScore && social.hotScore.text;
  return t ? String(t) : '';
}

// 是否还有可展示的评分/热度（决定是否渲染整行容器）
export function hasMetrics(social) {
  return !!(ratingTextOf(social) || heatTextOf(social));
}
