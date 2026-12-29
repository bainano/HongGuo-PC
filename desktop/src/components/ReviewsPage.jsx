import React, { useCallback, useEffect, useRef, useState, useSyncExternalStore } from 'react';
import { fetchSeriesCore } from '../api.js';
import {
  subscribeReviews,
  getReviewsSnapshot,
  ensureReviewsLoaded,
  retryReviews,
} from '../reviewsStore.js';
import ReviewCard from './ReviewCard.jsx';
import { SkeletonDetailReviews } from './Skeletons.jsx';

// 全部热评页（#/reviews/:seriesId）——路由级 React.lazy 懒加载入口。
// 数据来自共享 reviewsStore：详情页停留期间已后台静默预加载，
// 进入本页直接命中缓存秒开；未预加载完成的部分继续后台补全。
// 渲染 lazy：首屏只渲染 40 张，滚动接近底部时IntersectionObserver 追加，
// 卡片 content-visibility:auto 视口外跳过绘制。

const RENDER_CHUNK = 40;

export default function ReviewsPage({ seriesId, onOpen }) {
  const snap = useSyncExternalStore(
    useCallback((cb) => subscribeReviews(seriesId, cb), [seriesId]),
    useCallback(() => getReviewsSnapshot(seriesId), [seriesId])
  );
  const [core, setCore] = useState(null);
  const [visible, setVisible] = useState(RENDER_CHUNK);
  const sentinelRef = useRef(null);
  const prevLenRef = useRef(0);

  useEffect(() => {
    setVisible(RENDER_CHUNK);
    prevLenRef.current = 0;
    ensureReviewsLoaded(seriesId);
    let alive = true;
    fetchSeriesCore(seriesId)
      .then((d) => alive && setCore(d))
      .catch(() => {});
    return () => {
      alive = false;
    };
  }, [seriesId]);

  // 后台新数据到达时：若用户已看到当前末尾，自动延伸渲染（无感续载）
  useEffect(() => {
    const len = snap.items.length;
    if (prevLenRef.current && visible >= prevLenRef.current && len > visible) {
      setVisible(len);
    }
    prevLenRef.current = len;
  }, [snap.items.length, visible]);

  // 滚动 lazy 渲染：哨兵进入视口前 600px 即追加一批
  useEffect(() => {
    const el = sentinelRef.current;
    if (!el || typeof IntersectionObserver === 'undefined') return;
    const io = new IntersectionObserver(
      (entries) => {
        if (entries[0] && entries[0].isIntersecting) {
          setVisible((v) => v + RENDER_CHUNK);
        }
      },
      { rootMargin: '600px 0px' }
    );
    io.observe(el);
    return () => io.disconnect();
  }, [snap.items.length, visible]);

  const items = snap.items;
  const shown = items.slice(0, visible);
  const hasMoreToRender = visible < items.length;
  const loading = !snap.done && !snap.error;

  return (
    <main className="dt-page rv-page">
      <div className="dt-container">
        <header className="rv-header">
          <div className="rv-title-row">
            <h1 className="rv-title">全部热评</h1>
            {snap.total > 0 && (
              <span className="rv-total">
                <i className="dt-dot" aria-hidden="true" />
                {snap.total}
              </span>
            )}
          </div>
          {core && (
            <button
              type="button"
              className="rv-series-link"
              onClick={() => onOpen && onOpen(seriesId)}
            >
              {core.title}
              <svg viewBox="0 0 24 24" fill="none" aria-hidden="true" className="rv-series-arrow">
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

        {snap.error && items.length === 0 ? (
          <div className="dt-block-error" role="alert">
            <span>热评加载失败（{snap.error}）</span>
            <button type="button" className="dt-block-retry" onClick={() => retryReviews(seriesId)}>
              重试
            </button>
          </div>
        ) : items.length === 0 ? (
          <SkeletonDetailReviews />
        ) : (
          <>
            <div className="dt-review-list rv-list">
              {shown.map((r, i) => (
                <ReviewCard review={r} key={r.id || i} />
              ))}
            </div>
            {/* lazy 渲染哨兵 + 手动加载更多兜底 */}
            <div ref={sentinelRef} className="rv-sentinel" aria-hidden="true" />
            <div className="rv-footer">
              {hasMoreToRender && (
                <button
                  type="button"
                  className="dt-review-more"
                  onClick={() => setVisible((v) => v + RENDER_CHUNK)}
                >
                  加载更多（{items.length - visible} 条待显示）
                </button>
              )}
              {loading && (
                <span className="dt-reviews-progress" role="status">
                  <span className="dt-reviews-spinner" aria-hidden="true" />
                  已加载 {items.length} / {snap.total}，后台继续加载中
                </span>
              )}
              {snap.error && items.length > 0 && (
                <span className="dt-reviews-progress">
                  后续热评加载失败
                  <button type="button" className="dt-block-retry" onClick={() => retryReviews(seriesId)}>
                    重试
                  </button>
                </span>
              )}
              {snap.done && !hasMoreToRender && (
                <span className="rv-done">已展示全部可加载热评（{items.length} 条）</span>
              )}
            </div>
          </>
        )}
      </div>
    </main>
  );
}