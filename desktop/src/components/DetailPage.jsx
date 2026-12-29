import React, { useCallback, useEffect, useRef, useState, useSyncExternalStore } from 'react';
import {
  fetchSeriesCore,
  fetchSeriesEpisodes,
  fetchSeriesRelated,
  peekSeriesCore,
  peekSeriesEpisodes,
  peekSeriesRelated,
  prefetchQualities,
} from '../api.js';
import {
  subscribeReviews,
  getReviewsSnapshot,
  ensureReviewsLoaded,
  ensureReviewsCount,
  retryReviews,
} from '../reviewsStore.js';
import SeriesCard from './SeriesCard.jsx';
import ReviewCard from './ReviewCard.jsx';
import DetailSocial from './DetailSocial.jsx';
import { PlayIcon } from './Icons.jsx';
import { ScoreChip, HeatLabel } from './SeriesMeta.jsx';
import { formatCount, parseTags } from '../seriesMeta.js';
import {
  SkeletonDetail,
  SkeletonDetailEpisodes,
  SkeletonDetailReviews,
  SkeletonDetailRelated,
} from './Skeletons.jsx';
import Tip from './Tooltip.jsx';

// 详情页（对照原站 detail 页结构）——分块加载架构：
//   hero（背景/封面/标题/热度/评分/标签/荣誉/演员/简介/播放按钮） ← /api/series/:id/core
//   分集格子（默认一行 + 展开）                                ← /api/series/:id/episodes
//   热评（默认 2 行 8 条 + 展开更多 + 查看全部热评入口）        ← reviewsStore 共享缓存
//   相关短剧网格                                              ← /api/series/:id/related-list
// 四个区块各自独立请求、独立渲染、独立局部骨架；任一区块慢/失败不拖累其他区块。
// 热评预加载：hero 到达后后台静默渐进加载（不阻塞渲染、无进度打扰），
// 数据进入共享缓存，「全部热评」页（#/reviews/:id）直接命中秒开。
// 播放按钮不等分集：分集未就绪时点击先进入按钮内 loading，就绪后自动起播。

// 热评默认展示 2 行 × 4 列 = 8 条；「展开更多」每次 +8（PC 常规分段习惯）；
// 详情页展示上限 24 条（6 行）：到顶后「展开更多」变为「查看全部热评」，
// 引导去独立页，避免详情页被数千条热评撑得过长。
const REVIEW_DEFAULT_VISIBLE = 8;
const REVIEW_EXPAND_STEP = 8;
const REVIEW_MAX_VISIBLE = 24;

// 区块级错误态：只影响本区块，提供重试
function BlockError({ label, message, onRetry }) {
  return (
    <div className="dt-block-error" role="alert">
      <span>
        {label}加载失败{message ? `（${message}）` : ''}
      </span>
      {onRetry && (
        <button type="button" className="dt-block-retry" onClick={onRetry}>
          重试
        </button>
      )}
    </div>
  );
}

export default function DetailPage({ seriesId, onOpen, onOpenCharacter, onPlay, onNavigate }) {
  // 四个区块独立 state：{ data/items, error }，互不等待。
  // 会话缓存命中时同步初始化 → 返回/再次进入同一详情页零骨架、零闪烁。
  const [core, setCore] = useState(() => ({ data: peekSeriesCore(seriesId), error: null }));
  const [eps, setEps] = useState(() => ({ data: peekSeriesEpisodes(seriesId), error: null }));
  const [related, setRelated] = useState(() => ({ data: peekSeriesRelated(seriesId), error: null }));
  // 热评走共享仓库（详情页与全部热评页共用缓存）
  const reviews = useSyncExternalStore(
    useCallback((cb) => subscribeReviews(seriesId, cb), [seriesId]),
    useCallback(() => getReviewsSnapshot(seriesId), [seriesId])
  );
  const [reviewVisible, setReviewVisible] = useState(REVIEW_DEFAULT_VISIBLE);
  const [reviewExpanding, setReviewExpanding] = useState(false);
  // 区块重试计数（变化即重新发起该区块请求）
  const [coreTick, setCoreTick] = useState(0);
  const [epsTick, setEpsTick] = useState(0);
  const [relTick, setRelTick] = useState(0);

  const [descOpen, setDescOpen] = useState(false);
  const [episodesOpen, setEpisodesOpen] = useState(false);
  const [episodeOverflow, setEpisodeOverflow] = useState(false);
  const [playPending, setPlayPending] = useState(false);
  // 详情页轻提示（收藏结果 / 复制链接成功等）
  const [toast, setToast] = useState(null);
  const toastTimer = useRef(null);
  const showToast = useCallback((msg) => {
    setToast(msg);
    if (toastTimer.current) clearTimeout(toastTimer.current);
    toastTimer.current = setTimeout(() => setToast(null), 2400);
  }, []);
  useEffect(() => () => toastTimer.current && clearTimeout(toastTimer.current), []);
  const episodeGridRef = useRef(null);
  // 分集 promise 引用：播放按钮在分集未就绪时点击 → 等它就绪自动起播
  const epsPromiseRef = useRef(null);
  const mountedRef = useRef(true);
  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  // 切换剧集时复位交互态
  useEffect(() => {
    setDescOpen(false);
    setEpisodesOpen(false);
    setEpisodeOverflow(false);
    setPlayPending(false);
    setReviewVisible(REVIEW_DEFAULT_VISIBLE);
    setReviewExpanding(false);
  }, [seriesId]);

  // ---- 区块 1：hero 核心（仅 SSR，最快到达；会话缓存命中即同步就绪） ----
  useEffect(() => {
    let alive = true;
    setCore({ data: peekSeriesCore(seriesId), error: null });
    fetchSeriesCore(seriesId)
      .then((d) => alive && setCore({ data: d, error: null }))
      .catch((e) => alive && setCore({ data: null, error: e.message }));
    return () => {
      alive = false;
    };
  }, [seriesId, coreTick]);

  // ---- 热评静默预加载：核心内容（hero）到达后才启动，不阻塞主页面 ----
  useEffect(() => {
    if (core.data) ensureReviewsLoaded(seriesId);
  }, [core.data, seriesId]);

  // ---- 区块 2：分集（openhongguo 签名接口，后端 10min 缓存 + 前端会话缓存） ----
  useEffect(() => {
    let alive = true;
    setEps({ data: peekSeriesEpisodes(seriesId), error: null });
    const p = fetchSeriesEpisodes(seriesId)
      .then((d) => {
        if (alive) setEps({ data: d, error: null });
        return d;
      })
      .catch((e) => {
        if (alive) setEps({ data: null, error: e.message });
        return null; // 播放排队方拿到 null 即知失败（错误态已在分集区块展示）
      });
    epsPromiseRef.current = p;
    return () => {
      alive = false;
    };
  }, [seriesId, epsTick]);

  // ---- 区块 4：相关短剧（SSR mergeLoaderData，后端负缓存守护 + 前端会话缓存） ----
  useEffect(() => {
    let alive = true;
    setRelated({ data: peekSeriesRelated(seriesId), error: null });
    fetchSeriesRelated(seriesId)
      .then((d) => alive && setRelated({ data: d, error: null }))
      .catch((e) => alive && setRelated({ data: null, error: e.message }));
    return () => {
      alive = false;
    };
  }, [seriesId, relTick]);

  // 测量分集区域是否超出一行（收起态 max-height 为一行高度）：
  // 只有真正溢出时才渲染展开按钮，展开后按钮保留，点击收起会重新测量。
  useEffect(() => {
    const el = episodeGridRef.current;
    if (!el || !eps.data || episodesOpen) return;
    const measure = () => {
      setEpisodeOverflow(el.scrollHeight > el.clientHeight + 1);
    };
    measure();
    let ro = null;
    if (typeof ResizeObserver !== 'undefined') {
      ro = new ResizeObserver(measure);
      ro.observe(el);
    } else {
      window.addEventListener('resize', measure);
    }
    return () => {
      if (ro) ro.disconnect();
      else window.removeEventListener('resize', measure);
    };
  }, [eps.data, episodesOpen]);

  const data = core.data;
  const social = (data && data.social) || {};
  const celebrities = data && Array.isArray(data.celebrities) ? data.celebrities : [];
  const episodes = (eps.data && eps.data.episodes) || [];
  const relatedItems = (related.data && related.data.related) || [];
  const honors = data && Array.isArray(data.honors) ? data.honors : [];
  const tags = parseTags(data && data.tags);
  const reviewTotal =
    reviews.total || Number(social.reviews && social.reviews.total) || 0;
  const reviewShown = reviews.items.slice(0, reviewVisible);
  // 还有可展示内容：缓存里还有未显示的，或后台仍在加载
  const reviewHasMore =
    reviews.items.length > reviewVisible || (!reviews.done && !reviews.error);
  // 到达详情页展示上限：不再就地展开，改为引导去全部热评页
  const reviewAtCap = reviewVisible >= REVIEW_MAX_VISIBLE;

  // 播放：指定集直接播；正片按钮在分集未就绪时排队等待（按钮内 loading）
  // 点击时顺手预热该集清晰度（/qualities），播放窗口加载时直接命中，省掉冷启动 0.1–1s。
  const play = (episodeId) => {
    if (episodeId) {
      prefetchQualities(episodeId);
      if (onPlay) onPlay(seriesId, episodeId);
      return;
    }
    if (episodes.length) {
      prefetchQualities(episodes[0].id);
      if (onPlay) onPlay(seriesId, episodes[0].id);
      return;
    }
    const pending = epsPromiseRef.current;
    if (!pending) return;
    setPlayPending(true);
    pending.then((d) => {
      if (!mountedRef.current) return;
      setPlayPending(false);
      const first = d && d.episodes && d.episodes[0];
      if (first) {
        prefetchQualities(first.id);
        if (onPlay) onPlay(seriesId, first.id);
      }
    });
  };

  // 展开更多：优先消费缓存；缓存不足时等后台补到目标条数（按钮内 loading）；
  // 目标条数不超过详情页展示上限
  const expandReviews = () => {
    const target = Math.min(reviewVisible + REVIEW_EXPAND_STEP, REVIEW_MAX_VISIBLE);
    setReviewVisible(target);
    if (reviews.items.length < target && !reviews.done && !reviews.error) {
      setReviewExpanding(true);
      ensureReviewsCount(seriesId, target).finally(() => {
        if (mountedRef.current) setReviewExpanding(false);
      });
    }
  };

  return (
    <main className="dt-page">
      {/* 背景层：封面放大虚化 + 渐变（原站 pc-cover：1920/1415 铺满顶部） */}
      {data && (
        <div className="dt-bg">
          <img className="dt-bg-img" src={data.cover} alt="" aria-hidden="true" />
        </div>
      )}

      <div className="dt-container">
        {/* ---- 区块 1：剧集 hero ---- */}
        {core.error ? (
          <BlockError
            label="详情"
            message={core.error}
            onRetry={() => setCoreTick((v) => v + 1)}
          />
        ) : !data ? (
          <SkeletonDetail />
        ) : (
          <section className="dt-hero">
            <div className="dt-hero-cover-box">
              <img className="dt-hero-cover" src={data.cover} alt={data.title} fetchpriority="high" decoding="async" />
            </div>
            <div className="dt-hero-info">
              <div className="dt-hero-title-row">
                <h1 className="dt-hero-title">{data.title}</h1>
                <HeatLabel social={social} className="dt-hero-heat" />
                {/* 右上角：收藏 / 分享（横排，动作与面板复用播放页那一套） */}
                <DetailSocial
                  key={seriesId}
                  seriesId={seriesId}
                  favoriteCount={social.favoriteCount}
                  onToast={showToast}
                />
              </div>
              <div className="dt-hero-tags">
                <ScoreChip social={social} className="dt-hero-rating" />
                {Number(social.likeCount) > 0 && (
                  <span className="dt-social-tag">{formatCount(social.likeCount)}次点赞</span>
                )}
                {Number(social.favoriteCount) > 0 && (
                  <span className="dt-social-tag">{formatCount(social.favoriteCount)}收藏</span>
                )}
                {tags.map((t, idx) => {
                  const isFirst = idx === 0;
                  const link = isFirst ? data.firstTagLink : null;
                  if (link && onNavigate) {
                    return (
                      <Tip label={`查看${t}分类`} key={t}>
                        <button
                          type="button"
                          className="hg-tag hg-tag--lg dt-hero-tag dt-hero-tag-link"
                          onClick={() => onNavigate('category', link.type, link.tag)}
                        >
                          {t}
                        </button>
                      </Tip>
                    );
                  }
                  return (
                    <span className="hg-tag hg-tag--lg dt-hero-tag" key={t}>
                      {t}
                    </span>
                  );
                })}
              </div>
              {honors.length > 0 && (
                <div className="dt-honors">
                  {honors.map((h, i) => (
                    <Tip label={h.intro || h.name} key={h.tagId || `${h.name}-${i}`}>
                      <span
                        className="dt-honor-badge"
                        style={{ '--honor-color': h.color || '153, 195, 228' }}
                      >
                        <img className="dt-honor-icon" src={h.icon} alt="" />
                        <span className="dt-honor-name">{h.name}</span>
                      </span>
                    </Tip>
                  ))}
                </div>
              )}
              {celebrities.length > 0 && (
                <p className="dt-hero-actors">
                  演员：
                  {celebrities.map((c, i) => (
                    <React.Fragment key={c.id || i}>
                      {i > 0 && ' '}
                      {c.id && onOpenCharacter ? (
                        <button
                          type="button"
                          className="dt-hero-actor dt-hero-actor-link"
                          onClick={() => onOpenCharacter(c.id)}
                        >
                          {c.name}
                        </button>
                      ) : (
                        <span className="dt-hero-actor">{c.name}</span>
                      )}
                    </React.Fragment>
                  ))}
                </p>
              )}
              {data.description && (
                <div className="dt-hero-desc-wrap">
                  <Tip label={descOpen ? '收起' : '展开简介'}>
                    <p
                      className={'dt-hero-desc' + (descOpen ? ' dt-hero-desc-open' : '')}
                      onClick={() => setDescOpen((v) => !v)}
                    >
                      简介：{data.description}
                    </p>
                  </Tip>
                </div>
              )}
            </div>
          </section>
        )}

        {/* 播放正片：移出信息区，独占一行、按页面宽度居中；分集未就绪时按钮内 loading */}
        {!core.error && data && (
          <div className="dt-hero-play">
            <button
              type="button"
              className="dt-btn-play"
              onClick={() => play()}
              onMouseEnter={() => {
                const firstId = (episodes[0] && episodes[0].id) || null;
                if (firstId) prefetchQualities(firstId);
              }}
              aria-busy={playPending}
            >
              {playPending ? (
                <span className="dt-btn-spinner" aria-hidden="true" />
              ) : (
                <PlayIcon className="dt-btn-play-icon" />
              )}
              <span className="dt-btn-play-text">
                {playPending ? '准备中…' : '播放正片'}
              </span>
            </button>
          </div>
        )}

        {/* ---- 区块 2：分集格子（独立请求；默认收起一行，溢出才显示展开按钮） ---- */}
        {eps.error ? (
          <div className="dt-episode-container">
            <BlockError
              label="分集"
              message={eps.error}
              onRetry={() => setEpsTick((v) => v + 1)}
            />
          </div>
        ) : !eps.data ? (
          <SkeletonDetailEpisodes />
        ) : (
          episodes.length > 0 && (
            <div className="dt-episode-container">
              <div
                ref={episodeGridRef}
                id="dt-episode-grid"
                className={
                  'dt-episode-grid' +
                  (episodesOpen ? ' dt-episode-grid-expanded' : '')
                }
              >
                {episodes.map((ep) => (
                  <Tip label={ep.title} key={ep.id}>
                    <button
                      type="button"
                      className="dt-episode-cell"
                      onClick={() => play(ep.id)}
                      onMouseEnter={() => prefetchQualities(ep.id)}
                    >
                      {ep.number}
                    </button>
                  </Tip>
                ))}
              </div>
              {episodeOverflow && (
                <button
                  type="button"
                  className={
                    'dt-episode-toggle' +
                    (episodesOpen ? ' dt-episode-toggle-open' : '')
                  }
                  onClick={() => setEpisodesOpen((v) => !v)}
                  aria-expanded={episodesOpen}
                  aria-controls="dt-episode-grid"
                >
                  <span className="dt-episode-toggle-text">
                    {episodesOpen ? '收起分集' : `展开全部 ${episodes.length} 集`}
                  </span>
                  <svg
                    className={
                      'dt-episode-arrow' +
                      (episodesOpen ? ' dt-episode-arrow-open' : '')
                    }
                    viewBox="0 0 24 24"
                    fill="none"
                    aria-hidden="true"
                  >
                    <path
                      d="M6 9.5 12 15.5 18 9.5"
                      stroke="currentColor"
                      strokeWidth="2"
                      strokeLinecap="round"
                      strokeLinejoin="round"
                    />
                  </svg>
                </button>
              )}
            </div>
          )
        )}

        {/* ---- 区块 3：热评（默认 8 条 + 展开更多 + 查看全部热评；数据后台静默预加载） ---- */}
        {reviews.error && reviews.items.length === 0 ? (
          <section className="dt-section">
            <BlockError
              label="热评"
              message={reviews.error}
              onRetry={() => retryReviews(seriesId)}
            />
          </section>
        ) : reviews.items.length === 0 && !reviews.done ? (
          <SkeletonDetailReviews />
        ) : (
          reviews.items.length > 0 && (
            <section className="dt-section">
              <header className="dt-section-header">
                <div className="dt-heading">
                  <strong>热评</strong>
                  <i className="dt-dot" aria-hidden="true" />
                  <span>{reviewTotal}</span>
                </div>
                {onNavigate && (
                  <button
                    type="button"
                    className="dt-review-all"
                    onClick={() => onNavigate('reviews', seriesId)}
                  >
                    查看全部热评
                    <svg viewBox="0 0 24 24" fill="none" aria-hidden="true" className="dt-review-all-arrow">
                      <path
                        d="M9 6l6 6-6 6"
                        stroke="currentColor"
                        strokeWidth="2"
                        strokeLinecap="round"
                        strokeLinejoin="round"
                      />
                    </svg>
                  </button>
                )}
              </header>
              <div className="dt-review-list">
                {reviewShown.map((r, i) => (
                  <ReviewCard review={r} key={r.id || i} />
                ))}
              </div>
              {reviewHasMore && (
                <div className="dt-review-actions">
                  {reviewAtCap ? (
                    <button
                      type="button"
                      className="dt-review-more"
                      onClick={() => onNavigate && onNavigate('reviews', seriesId)}
                    >
                      查看全部热评
                      <svg viewBox="0 0 24 24" fill="none" aria-hidden="true" className="dt-review-all-arrow">
                        <path
                          d="M9 6l6 6-6 6"
                          stroke="currentColor"
                          strokeWidth="2"
                          strokeLinecap="round"
                          strokeLinejoin="round"
                        />
                      </svg>
                    </button>
                  ) : (
                    <button
                      type="button"
                      className="dt-review-more"
                      onClick={expandReviews}
                      aria-busy={reviewExpanding}
                    >
                      {reviewExpanding && (
                        <span className="dt-reviews-spinner" aria-hidden="true" />
                      )}
                      {reviewExpanding ? '加载中…' : '展开更多'}
                    </button>
                  )}
                </div>
              )}
            </section>
          )
        )}

        {/* ---- 区块 4：相关短剧（官方 recommendations.related_list） ---- */}
        {related.error ? (
          <section className="dt-detail-section">
            <BlockError
              label="相关短剧"
              message={related.error}
              onRetry={() => setRelTick((v) => v + 1)}
            />
          </section>
        ) : !related.data ? (
          <SkeletonDetailRelated />
        ) : (
          relatedItems.length > 0 && (
            <section className="dt-detail-section">
              <div className="dt-detail-header">相关短剧</div>
              <div className="dt-card-container">
                {relatedItems.map((it) => (
                  <SeriesCard key={it.id} item={it} variant="detail" onOpen={onOpen} />
                ))}
              </div>
            </section>
          )
        )}
      </div>

      {/* 轻提示（收藏结果 / 复制链接成功）：与播放页同一套 .pl-toast */}
      {toast && (
        <div className="pl-toast" role="status">
          {toast}
        </div>
      )}
    </main>
  );
}