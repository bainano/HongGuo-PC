import React from 'react';

// 全局统一数字分页组件（榜单 / 分类 / 搜索共用，全项目唯一实现）：
// 样式基准 = 官网实测（原搜索页 sr-* 段，现收敛到 styles/pagination.css 的 hg-* 类）：
//   页码纯文字无底色、当前页橙字 #fa6725、左右箭头 32×32 圆角8 半透明白底。
// 窗口算法取官网：≤7 页全显；否则 start=clamp(cur-2,1,total-4) 连续 5 页 + 首/末页 + 省略号。
// 行为语义留在页面侧：onChange(p) 对任何页码/箭头都会调用，
//   是否允许点当前页（搜索=失败重试）、是否回滚顶部等由各页 gotoPage 决定；
//   disabled 仅用于加载期整体禁用箭头（页码是否响应仍由页面 gotoPage 守卫）。
// totalPages<=1 时不渲染（全站一致）；页面级上下间距经 className 覆写 margin（见 rank/category.css）。

const clamp = (v, min, max) => Math.min(Math.max(v, min), max);

// 官网窗口算法（导出供纯逻辑测试）
export function buildPageItems(page, totalPages) {
  const mk = (n) => ({ type: 'page', page: n });
  if (totalPages <= 7) return Array.from({ length: totalPages }, (_, i) => mk(i + 1));
  const start = clamp(page - 2, 1, totalPages - 4);
  const end = start + 4;
  const list = [];
  if (start > 1) list.push(mk(1), { type: 'gap', key: 'gap-1' });
  for (let n = start; n <= end; n++) list.push(mk(n));
  if (end < totalPages) list.push({ type: 'gap', key: `gap-${end}` }, mk(totalPages));
  return list;
}

// 分页箭头（对照原站 pc-direction：禁用态淡、可用态亮，两方向同一规则）
function Arrow({ dir, disabled }) {
  const d =
    dir === 'prev'
      ? 'M8.123 1.89a.563.563 0 0 0-.796 0L3.615 5.602a.563.563 0 0 0 0 .796l3.712 3.712a.563.563 0 0 0 .796-.795L4.808 6l3.315-3.315a.563.563 0 0 0 0-.795'
      : 'M3.877 10.11c.22.22.576.22.796 0l3.712-3.712a.563.563 0 0 0 0-.796L4.673 1.89a.563.563 0 0 0-.796.795L7.192 6 3.877 9.315a.563.563 0 0 0 0 .795';
  return (
    <svg
      xmlns="http://www.w3.org/2000/svg"
      width="12"
      height="12"
      fill="none"
      overflow="visible"
      preserveAspectRatio="none"
      style={{ display: 'block' }}
      viewBox="0 0 12 12"
      aria-hidden="true"
    >
      <path fill="currentColor" fillOpacity={disabled ? '0.2' : '0.7'} fillRule="evenodd" d={d} clipRule="evenodd" />
    </svg>
  );
}

export default function Pagination({
  page,
  totalPages,
  onChange,
  disabled = false,
  ariaLabel = '分页',
  className = ''
}) {
  const total = Math.max(Number(totalPages) || 1, 1);
  const cur = clamp(Number(page) || 1, 1, total);
  if (total <= 1) return null;
  const prevDisabled = disabled || cur <= 1;
  const nextDisabled = disabled || cur >= total;
  const items = buildPageItems(cur, total);
  return (
    <nav className={'hg-pagination' + (className ? ' ' + className : '')} aria-label={ariaLabel}>
      <button
        type="button"
        className="hg-page-arrow"
        disabled={prevDisabled}
        onClick={() => onChange(cur - 1)}
        aria-label="上一页"
      >
        <Arrow dir="prev" disabled={prevDisabled} />
      </button>
      {items.map((it) =>
        it.type === 'gap' ? (
          <span key={it.key} className="hg-page-gap" aria-hidden="true">
            …
          </span>
        ) : (
          <button
            key={it.page}
            type="button"
            className={'hg-page' + (it.page === cur ? ' hg-page-active' : '')}
            onClick={() => onChange(it.page)}
            aria-label={`第 ${it.page} 页`}
            aria-current={it.page === cur ? 'page' : undefined}
          >
            {it.page}
          </button>
        )
      )}
      <button
        type="button"
        className="hg-page-arrow"
        disabled={nextDisabled}
        onClick={() => onChange(cur + 1)}
        aria-label="下一页"
      >
        <Arrow dir="next" disabled={nextDisabled} />
      </button>
    </nav>
  );
}
