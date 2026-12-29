import React from 'react';

// 热评卡片（详情页热评区块 / 全部热评页共用）。
// 头像 loading="lazy"；卡片盒模型在 detail.css（定高 138px + content-visibility:auto
// 视口外跳过渲染），数千张卡片也不拖累滚动。

function formatDate(ts) {
  if (!ts) return '';
  const d = new Date(Number(ts) * 1000);
  if (Number.isNaN(d.getTime())) return '';
  const p = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`;
}

// 热评星级：原站满分 10 分 → 5 颗星（每颗 2 分），四舍五入
function RatingStars({ rating }) {
  const value = Number(rating) || 0;
  const filled = Math.max(0, Math.min(5, Math.round(value / 2)));
  return (
    <span className="dt-rating-stars" aria-label={`${value}分`}>
      {Array.from({ length: 5 }, (_, i) => (
        <svg
          className="dt-star"
          key={i}
          viewBox="0 0 12 12"
          fill="none"
          aria-hidden="true"
        >
          <path
            d="M5.36701 1.38527C5.64027 0.884214 6.35973 0.884215 6.63299 1.38527L7.96535 3.82831L10.7005 4.34052C11.2615 4.44557 11.4838 5.12982 11.0918 5.54453L9.18 7.56663L9.53808 10.3262C9.61152 10.8922 9.02947 11.3151 8.51389 11.0704L6 9.87703L3.48611 11.0704C2.97053 11.3151 2.38848 10.8922 2.46192 10.3262L2.82 7.56663L0.908249 5.54453C0.516159 5.12981 0.738485 4.44557 1.29946 4.34052L4.03465 3.82831L5.36701 1.38527Z"
            fill="currentColor"
            fillOpacity={i < filled ? 0.7 : 0.2}
          />
        </svg>
      ))}
    </span>
  );
}

export default function ReviewCard({ review: r, skeleton }) {
  // 骨架态：与真实卡片同构同类名（138px 定高、meta 24px、正文 3 行行高 22），
  // 仅内容换微光占位 —— 几何恒等，无平行手写尺寸
  if (skeleton) {
    return (
      <article className="dt-review-card" aria-hidden="true">
        <div className="dt-review-meta">
          <div className="dt-review-user">
            <span className="dt-review-avatar sk" />
            <span className="dt-review-name sk sk-text" style={{ width: 96 }}>&nbsp;</span>
          </div>
          <span className="dt-review-date sk sk-text" style={{ width: 70 }}>&nbsp;</span>
        </div>
        <p className="dt-review-content sk sk-text">
          &nbsp;<br />&nbsp;<br />&nbsp;
        </p>
      </article>
    );
  }
  return (
    <article className="dt-review-card">
      <div className="dt-review-meta">
        <div className="dt-review-user">
          {r.userAvatar ? (
            <img
              className="dt-review-avatar"
              src={r.userAvatar}
              alt=""
              loading="lazy"
              decoding="async"
            />
          ) : (
            <span className="dt-review-avatar dt-review-avatar-empty" aria-hidden="true" />
          )}
          <span className="dt-review-name">{r.userName}</span>
          {r.rating > 0 && <RatingStars rating={r.rating} />}
        </div>
        <time className="dt-review-date" dateTime={formatDate(r.createdAt)}>
          {formatDate(r.createdAt)}
        </time>
      </div>
      <p className="dt-review-content">{r.content}</p>
    </article>
  );
}
