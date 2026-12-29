import React from 'react';
import { prefetchDetail, cancelPrefetch } from '../api.js';
import { parseCardTags } from '../seriesMeta.js';

// 单张剧集卡片（首页横排信息流、分类页网格与详情页推荐位共用）：
//   variant="home"（默认）→ 首页卡片：pc-* 类名；与分类页一致显示题材标签（"/" 分隔），
//                            不显示排名；兼容旧数据时过滤栏目名与"排名第x"
//   variant="category" → 分类页卡片：cat-* 类名；tags 以 / 分隔
//   variant="detail"   → 详情页「相关短剧」：dt-* 类名；封面 158/216 竖版网格
// sectionName：仅首页变体用于兼容旧数据（栏目名，如"热播短剧"）。
// onOpen(id)：点击卡片进入详情（详情页内点击则切换到该部剧）。
export default function SeriesCard({ item, variant = 'home', sectionName, onOpen, skeleton }) {
  const isCat = variant === 'category';
  const isDetail = variant === 'detail';
  const rootCls = isDetail ? 'dt-card' : isCat ? 'cat-card' : 'pc-card';
  const imgWrapCls = isDetail ? 'dt-img-container' : isCat ? 'cat-img-container' : 'pc-cover-wrap';
  const imgCls = isDetail ? 'dt-img' : isCat ? 'cat-img' : 'pc-cover';
  const titleCls = isDetail ? 'dt-card-title' : isCat ? 'cat-card-title' : 'pc-card-title';
  const tagsCls = isDetail ? 'dt-tags' : isCat ? 'cat-tags' : 'pc-tags';
  // 标签盒规格统一在 meta.css（.hg-tag / .hg-tag--card），这里只留上下文类名
  const tagCls = `hg-tag hg-tag--card ${isDetail ? 'dt-tag' : isCat ? 'cat-tag' : 'pc-tag'}`;
  // 骨架态：与真实卡片完全相同的 DOM 结构/类名（尺寸同源），仅内容换微光占位。
  // 骨架与真实卡片几何恒等，杜绝「骨架图与实际元素大小不一致」。
  if (skeleton) {
    return (
      <div className={rootCls} aria-hidden="true" style={{ pointerEvents: 'none' }}>
        <div className={imgWrapCls}>
          <div className={`${imgCls} sk`} />
        </div>
        <p className={`${titleCls} sk sk-text`}>&nbsp;</p>
        <div className={tagsCls}>
          <span className={`${tagCls} sk sk-text`}>&nbsp;</span>
          <span className={`${tagCls} sk sk-text`}>&nbsp;</span>
        </div>
      </div>
    );
  }  const open = (e) => {
    e.preventDefault();
    if (onOpen) onOpen(item.id);
  };
  // 首页与分类页题材标签均为 "/" 分隔（后端统一输出）；兼容旧数据格式（"·" 分隔、含栏目名与"排名第x"），过滤掉这两类前缀
  const tags = parseCardTags(item.tags)
    .filter((t) => isDetail || isCat || (t !== sectionName && !/^排名第\d+$/.test(t)))
    .slice(0, 3);
  return (
    <a
      className={rootCls}
      href="#"
      onClick={open}
      aria-label={item.title}
      onMouseEnter={() => prefetchDetail(item.id)}
      onMouseLeave={() => cancelPrefetch(item.id)}
    >
      <div
        className={
          isDetail
            ? 'dt-img-container'
            : isCat
              ? 'cat-img-container'
              : 'pc-cover-wrap'
        }
      >
        <img
          className={
            isDetail ? 'dt-img' : isCat ? 'cat-img' : 'pc-cover'
          }
          src={item.cover}
          alt={item.title}
          loading="lazy"
          decoding="async"
        />
        {isDetail && (
          <span className="dt-bottom-cover" aria-hidden="true" />
        )}
        {item.badge && (
          <span
            className={
              isDetail ? 'dt-episode' : isCat ? 'cat-episode' : 'pc-episode'
            }
          >
            {item.badge}
          </span>
        )}
      </div>
      <p className={isDetail ? 'dt-card-title' : isCat ? 'cat-card-title' : 'pc-card-title'}>
        {item.title}
      </p>
      {tags.length > 0 && (
        <div className={isDetail ? 'dt-tags' : isCat ? 'cat-tags' : 'pc-tags'}>
          {tags.map((t, i) => (
            <span className={tagCls} key={i}>
              {t}
            </span>
          ))}
        </div>
      )}
    </a>
  );
}
