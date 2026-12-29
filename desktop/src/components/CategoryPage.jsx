import React, { useEffect, useState } from 'react';
import { API_BASE, resolveApiBase } from '../api.js';
import SeriesCard from './SeriesCard.jsx';
import Pagination from './Pagination.jsx';
import { SkeletonGridCard } from './Skeletons.jsx';

// 分类页（对照原站结构）：
// cat-bg 背景层（920px 渐变光晕）→ 面包屑 → 类型标签 → 题材标签 → 列表卡片区
// 顶部导航联动：类型（真人剧/漫剧/AI剧/漫画）+ 题材标签筛选，切换重新拉取列表
// 类型：对齐后端分类接口（无漫画源，原站漫画为独立内容体系，未接入）
const DEFAULT_TYPE = 'real-drama';
const CONTENT_TYPES = [
  { id: 'real-drama', name: '真人剧' },
  { id: 'comic-drama', name: '漫剧' },
  { id: 'ai-drama', name: 'AI剧' }
];

async function getJSON(path) {
  await resolveApiBase();
  const res = await fetch(API_BASE + path);
  if (!res.ok) throw new Error(`HTTP ${res.status} ${path}`);
  return res.json();
}

export default function CategoryPage({ initialType = DEFAULT_TYPE, initialTag = '', initialPage = 1, onParamsChange, onNavigate, onTitleChange, onOpen }) {
  const [type, setType] = useState(initialType);
  const [tag, setTag] = useState(initialTag);
  const [page, setPage] = useState(initialPage);

  // URL 驱动（后退/前进、地址直达）：外部参数变化时同步内部状态
  useEffect(() => {
    setType(initialType);
    setTag(initialTag);
    setPage(initialPage);
  }, [initialType, initialTag, initialPage]);
  const [tagList, setTagList] = useState([]);
  const [items, setItems] = useState(null);
  const [totalPages, setTotalPages] = useState(1);
  const [error, setError] = useState(null);

  // 当前类型名上报给 App：类型 tab 滚出可视区后，导航栏用它替换“分类”二字
  const currentName = CONTENT_TYPES.find((t) => t.id === type)?.name || null;
  useEffect(() => {
    onTitleChange && onTitleChange(currentName);
    return () => onTitleChange && onTitleChange(null);
  }, [currentName, onTitleChange]);

  // 题材标签池
  useEffect(() => {
    let alive = true;
    getJSON(`/api/category/tags?type=${type}`)
      .then((data) => {
        if (alive) setTagList(data.tags || []);
      })
      .catch(() => {});
    return () => {
      alive = false;
    };
  }, [type]);

  // 列表数据（类型 / 题材 / 页码联动；后端 /api/category/list 返回 pagination.totalPages）
  useEffect(() => {
    let alive = true;
    setItems(null);
    setError(null);
    const q =
      tag === ''
        ? `/api/category/list?type=${type}&page=${page}`
        : `/api/category/list?type=${type}&tag=${tag}&page=${page}`;
    getJSON(q)
      .then((data) => {
        if (!alive) return;
        setItems(data.items || []);
        setTotalPages(Math.max(Number(data.pagination?.totalPages) || 1, 1));
      })
      .catch((e) => {
        if (alive) setError(e.message);
      });
    return () => {
      alive = false;
    };
  }, [type, tag, page]);

  const switchType = (id) => {
    if (id === type) return;
    setType(id);
    setTag('');
    setPage(1);
    onParamsChange && onParamsChange(id, '', 1);
  };

  const switchTag = (id) => {
    if (id === tag) return;
    setTag(id);
    setPage(1);
    onParamsChange && onParamsChange(type, id, 1);
  };

  const gotoPage = (p) => {
    if (p < 1 || p > totalPages || p === page) return;
    setPage(p);
    onParamsChange && onParamsChange(type, tag, p);
    window.scrollTo(0, 0);
  };

  return (
    <div className="cat-root">
      {/* 背景层：920px 渐变光晕 + 深色底（类名避开首页封面的 .pc-cover，防级联冲突） */}
      <div className="cat-bg">
        <div className="cat-bg-img" />
      </div>

      {/* 分类导航：类型 + 题材标签 */}
      <nav className="pc-category-nav" aria-label="内容分类">
        <div className="pc-content-types">
          {CONTENT_TYPES.map((t) => (
            <button
              key={t.id}
              type="button"
              className={
                'pc-content-type' + (t.id === type ? ' pc-active' : '')
              }
              onClick={() => switchType(t.id)}
            >
              <span className="pc-content-type-text">{t.name}</span>
            </button>
          ))}
        </div>
        <div className="cat-nav-tags">
          <button
            type="button"
            className={'cat-nav-tag' + (tag === '' ? ' pc-active' : '')}
            onClick={() => switchTag('')}
          >
            全部
          </button>
          {tagList.map((t) => (
            <button
              key={t.id}
              type="button"
              className={'cat-nav-tag' + (tag === t.id ? ' pc-active' : '')}
              onClick={() => switchTag(t.id)}
            >
              {t.name}
            </button>
          ))}
        </div>
      </nav>

      {/* 列表区：卡片网格（图片区域） */}
      <section className="pc-list-section">
        <div className="pc-list-page">
          <div className="pc-list-container">
            {error && (
              <div className="load-error">内容服务未连接（{error}）</div>
            )}
            {!items && !error && (
              <div className="cat-card-grid" aria-hidden="true">
                {Array.from({ length: 12 }, (_, i) => (
                  <SkeletonGridCard key={i} />
                ))}
              </div>
            )}
            {items && items.length === 0 && (
              <div className="load-error">该分类下暂无内容</div>
            )}
            {items && items.length > 0 && (
              <div className="cat-card-grid">
                {items.map((it) => (
                  // 与首页共用 SeriesCard，variant="category" 走 cat-* 样式（含"全x集"细体徽标）
                  <SeriesCard key={it.id} item={it} variant="category" onOpen={onOpen} />
                ))}
              </div>
            )}
          </div>
          {/* 分页：全局统一组件（官网样式与窗口算法），cat-pagination 仅覆写页面级间距 */}
          {items && items.length > 0 && (
            <Pagination
              page={page}
              totalPages={totalPages}
              onChange={gotoPage}
              ariaLabel="分类分页"
              className="cat-pagination"
            />
          )}
        </div>
      </section>
    </div>
  );
}
