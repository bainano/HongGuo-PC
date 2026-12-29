import React from 'react';

// Apple（iOS / macOS 系统）风格加载指示器：
//   12 条圆角短棒绕中心均匀旋转，透明度依次渐隐形成转动感。
//   size 为整体直径（px），颜色跟随 currentColor（父级 color 决定），便于放在任意底色上复用。
// 用法：<AppleLoader size={44} />；如果只想在当前页面覆盖颜色：<AppleLoader size={44} className="mine-loader" />
const BARS = 12;

export default function AppleLoader({ size = 44, className = '' }) {
  return (
    <div
      className={'apple-loader' + (className ? ' ' + className : '')}
      style={{ width: size, height: size, fontSize: size }}
      role="status"
      aria-label="加载中"
    >
      {Array.from({ length: BARS }).map((_, i) => (
        <span key={i} className="apple-loader-bar" style={{ '--i': i }} />
      ))}
    </div>
  );
}
