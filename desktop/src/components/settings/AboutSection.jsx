import React from 'react';
import pkg from '../../../package.json';

// 关于：版本号 + 项目说明（不做检查更新）
export default function AboutSection() {
  const version = (pkg && pkg.version) || '—';
  return (
    <section className="stg-section">
      <h2 className="stg-section-title">关于</h2>
      <p className="stg-section-desc">好看的短剧尽在红果短剧 · 桌面版</p>

      <div className="stg-card stg-about">
        <div className="stg-about-row">
          <span className="stg-about-key">版本</span>
          <span className="stg-about-val">v{version}</span>
        </div>
        <div className="stg-about-row">
          <span className="stg-about-key">运行平台</span>
          <span className="stg-about-val">
            {(window.hgWin && window.hgWin.platform) || 'web'}
          </span>
        </div>
        <div className="stg-about-row">
          <span className="stg-about-key">设置存放</span>
          <span className="stg-about-val">应用数据目录 / settings.json</span>
        </div>
      </div>
    </section>
  );
}
