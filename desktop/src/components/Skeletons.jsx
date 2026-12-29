import React from 'react';
import SeriesCard from './SeriesCard.jsx';
import ReviewCard from './ReviewCard.jsx';

// 骨架屏占位组件：替代“加载中…”文字提示，样式定义在 global.css（.sk 微光动画）
//
// 【系统性约定】详情页骨架 = 真实组件的加载态：
//   直接复用真实布局类（dt-hero / dt-episode-grid / dt-section / dt-review-list /
//   dt-card-container）与真实卡片组件的 skeleton 变体，文字占位用真实文字类 + sk-text
//   （保留字体度量，高度=行高）。尺寸全部来自 detail.css 共享令牌，
//   不存在第二套手写平行尺寸 —— 改真实组件样式，骨架自动跟随，几何恒等。

// 榜单/搜索结果卡片骨架：左封面 + 右标题/标签/简介/选集行
export function SkeletonListCard() {
  return (
    <article className="rank-article sk-card" aria-hidden="true">
      <div className="sk sk-cover" />
      <div className="rank-content">
        <div className="sk sk-line" style={{ width: '42%', height: 28 }} />
        <div className="sk sk-line" style={{ width: '30%', height: 24, marginTop: 12 }} />
        <div className="sk sk-line" style={{ width: '36%', height: 20, marginTop: 12 }} />
        <div className="sk sk-line" style={{ width: '100%', height: 48, marginTop: 8 }} />
        <div className="sk-episode-row">
          <div className="sk" style={{ width: 168, height: 46, borderRadius: 12 }} />
          {Array.from({ length: 8 }, (_, i) => (
            <div key={i} className="sk" style={{ width: 46, height: 46, borderRadius: 12 }} />
          ))}
        </div>
      </div>
    </article>
  );
}

// 海报网格卡片骨架（首页栏目 / 分类页）
export function SkeletonGridCard() {
  return (
    <div className="sk-grid-card" aria-hidden="true">
      <div className="sk sk-poster" />
      <div className="sk sk-line" style={{ width: '86%', height: 20, marginTop: 8 }} />
      <div className="sk sk-line" style={{ width: '60%', height: 14, marginTop: 6 }} />
    </div>
  );
}

// 首页栏目骨架：两个栏目（标题 + 一排海报），置于 content 容器内
export function SkeletonRails() {
  return (
    <>
      {[0, 1].map((s) => (
        <section className="sk-section" key={s} aria-hidden="true">
          <div className="sk sk-line" style={{ width: 180, height: 30, marginBottom: 20 }} />
          <div className="sk-rail">
            {Array.from({ length: 6 }, (_, i) => (
              <SkeletonGridCard key={i} />
            ))}
          </div>
        </section>
      ))}
    </>
  );
}

// 详情页 hero 骨架：与真实 .dt-hero 同构（封面盒/标题行/标签行/荣誉/演员/简介/操作行），
// 文字占位复用真实文字类（sk-text 保留行高度量）。
// 骨架整体钳制到封面高度（= 真实 hero 的 min-height）：骨架表达「最小保证布局」，
// 信息行溢出裁切 —— 与真实 hero 在常规内容下几何恒等，下方区块零位移。
export function SkeletonDetail() {
  return (
    <>
      <section className="dt-hero dt-hero-skeleton" aria-hidden="true">
        <div className="dt-hero-cover-box">
          <div className="dt-hero-cover sk" />
        </div>
        <div className="dt-hero-info">
          <div className="dt-hero-title-row">
            <h1 className="dt-hero-title sk sk-text" style={{ width: '38%' }}>&nbsp;</h1>
          </div>
          <div className="dt-hero-tags">
            {[86, 72, 64, 58].map((w) => (
              <span key={w} className="hg-tag hg-tag--lg dt-hero-tag sk sk-text" style={{ width: w }}>&nbsp;</span>
            ))}
          </div>
          <div className="dt-honors">
            {[110, 96].map((w) => (
              <span key={w} className="dt-honor-badge sk sk-text" style={{ width: w }}>&nbsp;</span>
            ))}
          </div>
          <p className="dt-hero-actors sk sk-text" style={{ width: '52%' }}>&nbsp;</p>
          <div className="dt-hero-desc-wrap">
            <p className="dt-hero-desc sk sk-text">&nbsp;<br />&nbsp;<br />&nbsp;</p>
          </div>
        </div>
      </section>
      {/* 播放正片骨架：与真实布局同构（信息区之外、居中一行） */}
      <div className="dt-hero-play">
        <span className="dt-btn-play sk sk-text">&nbsp;</span>
      </div>
    </>
  );
}

// 详情页分集区块骨架：真实 .dt-episode-grid（收起态裁切一行）+ 真实展开按钮类占位
export function SkeletonDetailEpisodes() {
  return (
    <div className="dt-episode-container" aria-hidden="true">
      <div className="dt-episode-grid">
        {Array.from({ length: 20 }, (_, i) => (
          <span key={i} className="dt-episode-cell sk" />
        ))}
      </div>
      <div className="dt-episode-toggle sk" style={{ width: 150 }} />
    </div>
  );
}

// 详情页热评区块骨架：真实区块头 + 默认 2 行 × 4 张真实卡片骨架变体
export function SkeletonDetailReviews() {
  return (
    <section className="dt-section" aria-hidden="true">
      <header className="dt-section-header">
        <div className="dt-heading">
          <span className="sk sk-line" style={{ width: 120, height: '100%' }} />
        </div>
      </header>
      <div className="dt-review-list">
        {Array.from({ length: 8 }, (_, i) => (
          <ReviewCard key={i} skeleton />
        ))}
      </div>
    </section>
  );
}

// 详情页相关短剧区块骨架：真实区块头 + 一行 6 张真实卡片骨架变体（海报比例同源）
export function SkeletonDetailRelated() {
  return (
    <section className="dt-detail-section" aria-hidden="true">
      <div className="dt-detail-header sk sk-text" style={{ width: 120 }}>&nbsp;</div>
      <div className="dt-card-container">
        {Array.from({ length: 6 }, (_, i) => (
          <SeriesCard key={i} skeleton variant="detail" />
        ))}
      </div>
    </section>
  );
}

// 演员页骨架：头像 + 名称/数据 + 海报网格
export function SkeletonCharacter() {
  return (
    <div className="sk-character" aria-hidden="true">
      <div className="sk-character-head">
        <div className="sk sk-avatar" />
        <div style={{ flex: 1 }}>
          <div className="sk sk-line" style={{ width: 200, height: 32 }} />
          <div className="sk sk-line" style={{ width: '50%', height: 20, marginTop: 12 }} />
          <div className="sk sk-line" style={{ width: '70%', height: 20, marginTop: 10 }} />
        </div>
      </div>
      <div className="sk-rail" style={{ marginTop: 32 }}>
        {Array.from({ length: 6 }, (_, i) => (
          <SkeletonGridCard key={i} />
        ))}
      </div>
    </div>
  );
}
