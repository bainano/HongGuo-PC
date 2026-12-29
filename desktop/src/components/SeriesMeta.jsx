// 评分 / 热度 两个原子的唯一实现：结构 + 文案在这里，视觉由 meta.css 基元 + 上下文类决定。
// 详情页 hero、播放页侧栏都用这两个组件，避免再各写一份 SVG / 文案拼装。
import { ScoreIcon, HeatIcon } from './Icons.jsx';
import { ratingTextOf, heatTextOf } from '../seriesMeta.js';

function cx(...names) {
  return names.filter(Boolean).join(' ');
}

// 评分 chip：橙色淡底 + 星标 + "评分9.1"；无评分时渲染 null（调用方无需判空）
export function ScoreChip({ social, className, ...rest }) {
  const text = ratingTextOf(social);
  if (!text) return null;
  return (
    <span className={cx('hg-meta-score', className)} {...rest}>
      <ScoreIcon />
      <span>评分{text}</span>
    </span>
  );
}

// 热度：火苗 + 上游给的整段文案（"5925万热度"）
export function HeatLabel({ social, className, ...rest }) {
  const text = heatTextOf(social);
  if (!text) return null;
  return (
    <span className={cx('hg-meta-heat', className)} {...rest}>
      <HeatIcon />
      <span>{text}</span>
    </span>
  );
}
