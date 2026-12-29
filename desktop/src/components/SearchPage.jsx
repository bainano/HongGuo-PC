import React, { useEffect, useRef, useState } from 'react';
import { fetchSearch, fetchSeries, prefetchDetail, cancelPrefetch } from '../api.js';
import { HeatIcon, PlayIcon } from './Icons.jsx';
import { SkeletonListCard } from './Skeletons.jsx';
import Pagination from './Pagination.jsx';
import { parseCardTags } from '../seriesMeta.js';

// 搜索页（对照原站 /search/:keyword 真实 DOM/CSS 1:1）：
//   页头（「kw」的搜索结果）→ 结果列表 → 分页
// 数据源：后端 /api/search 首选官网同源签名接口（字段/排序/分页与官网一致），
// 回退链自动 detail 增强并剔除死卡，因此卡片的热度/题材/收藏点赞/简介均有值。
// 与官网对齐的关键决策：
//   - 卡片复用 rank-* 结构，本作用域内以 sr 覆写为搜索页专属尺寸（gap24/圆角12/按钮48）
//   - 题材行直接展示后端 categories（首位即内容形态：漫剧/AI剧…），不再硬编码「短剧」
//   - 分页用全局统一组件 Pagination.jsx（官网窗口算法与样式收敛在该组件）
//   - 当前页仍可点击（失败后点当前页 = 重试），官网用 a 链接、应用内用按钮等价
//   - 429（上游限流）按后端 retryAfterMs 倒计时自动重试，期间不清空已有内容
//   - 简介两行截断，溢出时 hover 展示全文浮层（官网 pc-tooltip）

// 选集展开/收起箭头
function ExpandIcon() {
  return (
    <svg viewBox="0 0 24 24" fill="none" preserveAspectRatio="none" aria-hidden="true">
      <path
        stroke="currentColor"
        strokeOpacity="0.95"
        strokeWidth="1.5"
        strokeLinecap="round"
        strokeLinejoin="round"
        d="M5.5 9.5L11.6143 15.6143C11.8273 15.8273 12.1727 15.8273 12.3857 15.6143L18.5 9.5"
      />
    </svg>
  );
}

// 题材分隔圆点
function CategoryDot() {
  return (
    <svg className="rank-tag-dot" viewBox="0 0 2 2" fill="none" preserveAspectRatio="none" aria-hidden="true">
      <path
        fillRule="evenodd"
        clipRule="evenodd"
        fill="currentColor"
        fillOpacity="0.5"
        d="M1 2C1.55228 2 2 1.55228 2 1C2 0.447715 1.55228 0 1 0C0.447715 0 0 0.447715 0 1C0 1.55228 0.447715 2 1 2Z"
      />
    </svg>
  );
}

// 标题关键词高亮（对照原站 pc-highlight：命中片段 #fa7705）
function Highlight({ text, keyword }) {
  const kw = String(keyword || '').trim();
  if (!kw) return <>{text}</>;
  const escaped = kw.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const parts = String(text).split(new RegExp(`(${escaped})`, 'gi'));
  return (
    <>
      {parts.map((p, i) =>
        p.toLowerCase() === kw.toLowerCase() ? (
          <span className="sr-highlight" key={i}>
            {p}
          </span>
        ) : (
          <React.Fragment key={i}>{p}</React.Fragment>
        )
      )}
    </>
  );
}

// 总集数：优先后端 episodeCount，兜底从 badge（如「全46集」「更新了46集」）解析
function totalEpisodes(it) {
  return (
    it.episodeCount ||
    parseInt(String(it.badge || '').match(/\d+/)?.[0] || '', 10) ||
    0
  );
}

const clamp = (v, min, max) => Math.min(Math.max(v, min), max);

export default function SearchPage({ keyword, initialPage = 1, onParamsChange, onOpen, onPlay, onNavigate }) {
  // 关键词+页码合并为单一状态：换词必然回到第 1 页，
  // 从根上消灭旧实现「重置 effect 与请求 effect 同帧竞争」导致的废请求/闪烁
  const [query, setQuery] = useState({ keyword, page: Math.max(1, Number(initialPage) || 1) });
  if (query.keyword !== keyword) {
    // render 期同步（React 官方推荐的 props 派生 state 模式），不会多渲染一帧旧内容
    setQuery({ keyword, page: 1 });
  }

  const [data, setData] = useState(null);
  const [error, setError] = useState(null);
  const [loading, setLoading] = useState(true);
  const [expandedId, setExpandedId] = useState(null);
  const [pendingEp, setPendingEp] = useState(null); // 正在解析单集 ID 的 `${id}:${n}`
  const [rateUntil, setRateUntil] = useState(0); // 429 限流倒计时截止时间戳
  const [tick, setTick] = useState(0); // 驱动倒计时文案
  const [tip, setTip] = useState(null); // 简介浮层 {title, text, x, y}
  const dataRef = useRef(null);

  const commitData = (d) => {
    dataRef.current = d;
    setData(d);
  };

  // URL 驱动（前进/后退、地址直达）：外部页码变化时同步
  useEffect(() => {
    setQuery((q) => (q.keyword === keyword && q.page === (Number(initialPage) || 1) ? q : { keyword, page: Math.max(1, Number(initialPage) || 1) }));
  }, [keyword, initialPage]);

  // 数据请求：唯一触发源是 query，一次变更一次请求
  useEffect(() => {
    let alive = true;
    setLoading(true);
    setError(null);
    setTip(null);
    fetchSearch(query.keyword, query.page)
      .then((d) => {
        if (alive) commitData(d);
      })
      .catch((e) => {
        if (!alive) return;
        if (e.status === 429) {
          setRateUntil(Date.now() + Math.max(Number(e.retryAfterMs) || 0, 4000));
        }
        // 内容加载完成前不截断已有内容：有旧页则保留展示，仅首屏失败才报错
        if (!dataRef.current) setError(e);
      })
      .finally(() => {
        if (alive) setLoading(false);
      });
    return () => {
      alive = false;
    };
  }, [query]);

  // 换关键词：滚动回顶并清空旧数据（新关键词首屏展示骨架，而非残留旧词结果）
  const lastKeywordRef = useRef(keyword);
  useEffect(() => {
    if (lastKeywordRef.current === keyword) return;
    lastKeywordRef.current = keyword;
    commitData(null);
    window.scrollTo(0, 0);
  }, [keyword]);

  // 换页/换词收起展开的选集
  useEffect(() => {
    setExpandedId(null);
  }, [query]);

  // 限流倒计时：归零自动重试一次
  useEffect(() => {
    if (!rateUntil) return undefined;
    const timer = setInterval(() => {
      setTick(Date.now());
      if (Date.now() >= rateUntil) {
        clearInterval(timer);
        setRateUntil(0);
        setQuery((q) => ({ ...q })); // 新对象引用触发重新请求
      }
    }, 500);
    return () => clearInterval(timer);
  }, [rateUntil]);

  const items = data?.items || null;
  const totalPages = Math.max(Number(data?.totalPages) || 0, 1);

  const gotoPage = (p) => {
    if (p < 1 || p > totalPages || loading) return;
    // 允许点击当前页重试（此前 p===page 直接 return，页码加载失败后再点无反应）
    setQuery({ keyword: query.keyword, page: p });
    onParamsChange && onParamsChange(p);
    window.scrollTo(0, 0);
  };

  // 选集点击：按集号播放（详情接口补该集 ID；失败则从第 1 集播）
  const playEpisode = async (it, n) => {
    if (!onPlay || pendingEp) return;
    setPendingEp(`${it.id}:${n}`);
    let episodeId = null;
    try {
      const detail = await fetchSeries(it.id);
      const ep = detail && Array.isArray(detail.episodes) ? detail.episodes[n - 1] : null;
      if (ep && ep.id) episodeId = ep.id;
    } catch (_) {
    } finally {
      setPendingEp(null);
    }
    onPlay(it.id, episodeId);
  };

  const openDetail = (e, id) => {
    e.preventDefault();
    if (onOpen) onOpen(id);
  };

  // 简介溢出时 hover 展示全文浮层（对照官网 pc-tooltip：320px 深灰卡片）
  const showTip = (e, it) => {
    const el = e.currentTarget;
    if (el.scrollHeight <= el.clientHeight + 2) return;
    const rect = el.getBoundingClientRect();
    const x = clamp(rect.left, 16, window.innerWidth - 336);
    const y = Math.max(rect.top - 12, 84);
    setTip({ title: it.title, text: String(it.description || ''), x, y });
  };

  const rateLeft = rateUntil ? Math.max(0, Math.ceil((rateUntil - (tick || Date.now())) / 1000)) : 0;
  const isLimited = error && error.status === 429;
  const firstTag = (it) => String(it.title || '剧').slice(0, 1);

  return (
    <div className="sr-root">
      <main className="sr-main">
        {/* 页头：仅「kw」的搜索结果（按要求去掉面包屑路径） */}
        <h1 className="sr-page-title">“{keyword}”的搜索结果</h1>

        {/* 限流/错误态 */}
        {isLimited && !items && (
          <div className="sr-ratelimit" role="alert">
            <p className="sr-ratelimit-title">搜索太频繁，上游暂时限流</p>
            <p className="sr-ratelimit-desc">
              {rateLeft > 0 ? `${rateLeft} 秒后自动重试` : '正在重试…'}
            </p>
            <button
              type="button"
              className="sr-ratelimit-btn"
              onClick={() => {
                setRateUntil(0);
                setQuery((q) => ({ ...q }));
              }}
            >
              立即重试
            </button>
          </div>
        )}
        {!isLimited && error && !items && (
          <div className="sr-error">
            <div className="load-error">内容服务未连接（{error.message}）</div>
            <button type="button" className="sr-ratelimit-btn" onClick={() => setQuery((q) => ({ ...q }))}>
              重试
            </button>
          </div>
        )}
        {/* 已有内容时遇到限流：顶部细条提示，不打断浏览 */}
        {isLimited && items && rateLeft > 0 && !loading && (
          <div className="sr-ratelimit-chip" role="status">
            上游限流中，{rateLeft} 秒后自动恢复翻页
          </div>
        )}

        {!items && !error && (
          <ol className="rank-list sr-list" aria-hidden="true">
            {Array.from({ length: 10 }, (_, i) => (
              <li className="rank-item" key={i}>
                <SkeletonListCard />
              </li>
            ))}
          </ol>
        )}
        {items && items.length === 0 && (
          <div className="sr-empty">
            <p className="sr-empty-title">没有找到与“{keyword}”相关的内容</p>
            <p className="sr-empty-desc">换个关键词试试吧</p>
          </div>
        )}
        {items && items.length > 0 && (
          <>
            <ol
              className="rank-list sr-list"
              aria-label={`“${keyword}”的搜索结果`}
              aria-busy={loading || undefined}
              style={loading ? { opacity: 0.55 } : undefined}
            >
              {items.map((it) => {
                const total = totalEpisodes(it);
                const expanded = expandedId === it.id;
                // 收起态一行 14 格（48px 按钮）：13 集 + 1 个展开箭头
                const shown = expanded ? total : total <= 14 ? total : 13;
                const showToggle = expanded ? total > 0 : total > 14;
                const categories = Array.isArray(it.categories)
                  ? it.categories
                  : parseCardTags(it.tags);
                return (
                  <li className="rank-item" key={it.id}>
                    <article
                      className={'rank-article' + (expanded ? ' rank-article-expanded' : '')}
                      onMouseEnter={() => prefetchDetail(it.id)}
                      onMouseLeave={() => cancelPrefetch(it.id)}
                    >
                      {it.cover ? (
                        <a
                          className="rank-cover-link"
                          href="#"
                          onClick={(e) => openDetail(e, it.id)}
                          aria-label={`查看${it.title}`}
                        >
                          <img
                            className="rank-cover"
                            src={it.cover}
                            alt={it.title}
                            loading="lazy"
                            decoding="async"
                            width="160"
                            height="224"
                          />
                        </a>
                      ) : (
                        <a
                          className="rank-cover-link sr-cover-empty"
                          href="#"
                          onClick={(e) => openDetail(e, it.id)}
                          aria-label={`查看${it.title}`}
                        >
                          <span className="sr-cover-letter" aria-hidden="true">
                            {firstTag(it)}
                          </span>
                        </a>
                      )}
                      <div className="rank-content">
                        <div className="rank-heading">
                          <h2 className="rank-title">
                            <a
                              className="rank-title-link"
                              href="#"
                              onClick={(e) => openDetail(e, it.id)}
                              aria-label={`查看${it.title}`}
                            >
                              <Highlight text={it.title} keyword={keyword} />
                            </a>
                          </h2>
                          {it.heatText && (
                            <p className="rank-heat">
                              <HeatIcon />
                              {it.heatText}
                            </p>
                          )}
                        </div>
                        {(it.favoriteText || it.likeText) && (
                          <ul className="rank-engagement" aria-label="作品互动数据">
                            {it.favoriteText && <li>{it.favoriteText}</li>}
                            {it.likeText && <li>{it.likeText}</li>}
                          </ul>
                        )}
                        {categories.length > 0 && (
                          <p className="rank-tags">
                            {categories.map((t, i) => (
                              <React.Fragment key={i}>
                                {i > 0 && <CategoryDot />}
                                <span>{t}</span>
                              </React.Fragment>
                            ))}
                          </p>
                        )}
                        {it.description && (
                          <div className="sr-desc-wrap" onMouseLeave={() => setTip(null)}>
                            <p className="rank-desc" onMouseEnter={(e) => showTip(e, it)}>
                              {it.description}
                            </p>
                          </div>
                        )}
                        <div className="rank-episodes" aria-label={`${it.title}选集`}>
                          <a
                            className={
                              'rank-play-button' + (pendingEp === `${it.id}:1` ? ' rank-episode-pending' : '')
                            }
                            href="#"
                            onClick={(e) => {
                              e.preventDefault();
                              playEpisode(it, 1);
                            }}
                            aria-label={`播放${it.title}`}
                          >
                            <PlayIcon />
                            播放正片
                          </a>
                          <div className="rank-episode-list-container">
                            <div className="rank-episode-list">
                              {Array.from({ length: shown }, (_, i) => i + 1).map((n) => (
                                <a
                                  key={n}
                                  className={
                                    'rank-episode' + (pendingEp === `${it.id}:${n}` ? ' rank-episode-pending' : '')
                                  }
                                  href="#"
                                  onClick={(e) => {
                                    e.preventDefault();
                                    playEpisode(it, n);
                                  }}
                                  aria-label={`播放${it.title}第${n}集`}
                                >
                                  {n}
                                </a>
                              ))}
                              {showToggle && (
                                <button
                                  type="button"
                                  className={'rank-more' + (expanded ? ' rank-more-open' : '')}
                                  aria-expanded={expanded}
                                  aria-label={expanded ? `收起${it.title}剧集` : `查看${it.title}全部剧集`}
                                  onClick={() => setExpandedId(expanded ? null : it.id)}
                                >
                                  <ExpandIcon />
                                </button>
                              )}
                            </div>
                          </div>
                        </div>
                      </div>
                    </article>
                  </li>
                );
              })}
            </ol>

            {/* 分页：全局统一组件（官网样式与窗口算法）；loading 禁用箭头，点当前页=重试由 gotoPage 保留 */}
            {totalPages > 1 && (
              <Pagination
                page={query.page}
                totalPages={totalPages}
                onChange={gotoPage}
                disabled={loading}
                ariaLabel="搜索结果分页"
              />
            )}
          </>
        )}
      </main>

      {/* 简介全文浮层（对照官网 pc-tooltip，仅溢出时出现） */}
      {tip && (
        <div className="sr-tip" style={{ left: tip.x, top: tip.y }} role="tooltip" aria-label={`${tip.title}简介`}>
          {tip.text}
        </div>
      )}
    </div>
  );
}
