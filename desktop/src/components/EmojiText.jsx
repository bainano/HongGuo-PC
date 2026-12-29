import React from 'react';

// ===== 评论表情（原站 dragon-emoji）=====
// 原站实现（实测 + 扒自官网 player chunk）：
//   按 /\[([^[\]]{1,8})\]/g 扫描正文，命中下表则替换成
//   `${base}/emoji/${appId}/emoji_dr_${n}.png`，未命中保留原文。
//   img：16.79×16.79（= 1.2em@14px）、display:inline-block、vertical-align:middle、左右 margin 2px。
// base / appId 都是官网硬编码常量（GU.sZ === '8662'），与具体剧集无关，
// 所以可直接复用同一套资源，不必按 series 取参。
const EMOJI_BASE =
  'https://lf3-static.bytednsdoc.com/obj/eden-cn/ukj-slcvu-oadvyn/ljhwZthlaukjlkulzlp/share/emoji/8662';

const EMOJI_INDEX = {
  微笑: 1,
  偷笑: 2,
  笑: 3,
  什么: 4,
  害羞: 5,
  爱慕: 6,
  飞吻: 7,
  奸笑: 8,
  尬笑: 9,
  思考: 10,
  撇嘴: 11,
  做鬼脸: 12,
  酷: 13,
  翻白眼: 14,
  惊呆: 15,
  震惊: 16,
  送心: 17,
  委屈: 18,
  快哭了: 19,
  笑哭: 20,
  哭: 21,
  大笑: 22,
  舔屏: 23,
  怒: 24,
  捂脸: 25,
  吐: 26,
  恐惧: 27,
  抓狂: 28,
  敬礼: 29,
  石化: 30,
  OK: 31,
  赞: 32,
  爱心: 33,
  伤心: 34,
  KISS: 35,
  懂了: 36,
  探究: 37,
  重拳出击: 38,
  吃瓜: 39,
  盯: 40,
  你细品: 41,
  赶稿中: 42,
  注意: 43,
  饱了: 44,
  码住: 45,
  学会了: 46,
  顶帖: 47,
  求爆更: 48,
  求关注: 49,
  爽: 50,
  鼓掌: 51,
  没看够: 52,
  送花: 53,
};

const TOKEN_RE = /\[([^[\]]{1,8})\]/g;

export function emojiUrl(name) {
  const n = EMOJI_INDEX[name];
  return n ? `${EMOJI_BASE}/emoji_dr_${n}.png` : null;
}

// 表情选择面板用：按官方序号排序的 [名称, url] 列表（与正文解析同一套资源）
export const EMOJI_LIST = Object.keys(EMOJI_INDEX)
  .sort((a, b) => EMOJI_INDEX[a] - EMOJI_INDEX[b])
  .map((name) => ({ name, url: `${EMOJI_BASE}/emoji_dr_${EMOJI_INDEX[name]}.png` }));

// 正文里的纯文本 → React 片段（文本 + 表情 img），其余样式全部交给父级 CSS
export default function EmojiText({ text }) {
  const source = String(text || '');
  if (!source) return null;
  const parts = [];
  let last = 0;
  let m;
  TOKEN_RE.lastIndex = 0;
  while ((m = TOKEN_RE.exec(source)) !== null) {
    const url = emojiUrl(m[1]);
    if (!url) continue;
    if (m.index > last) parts.push(source.slice(last, m.index));
    parts.push(
      <img
        key={`e${m.index}`}
        className="pl-emoji"
        src={url}
        alt={m[1]}
        loading="lazy"
        decoding="async"
        draggable="false"
      />
    );
    last = m.index + m[0].length;
  }
  if (last < source.length) parts.push(source.slice(last));
  if (!parts.length) return source;
  return <>{parts}</>;
}
