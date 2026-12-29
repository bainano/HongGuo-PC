import React, {
  forwardRef,
  useCallback,
  useEffect,
  useImperativeHandle,
  useRef,
  useState
} from 'react';
import PlayerPage from './PlayerPage.jsx';
import LogoLoader from './LogoLoader.jsx';
import Tip from './Tooltip.jsx';
import { fetchRecommendations, prefetchDetail } from '../api.js';

// 推荐页（推荐窗口主体）：
//   完全复用播放页（PlayerPage）与播放窗口外壳，仅新增三处差异：
//   ① 上下滑动（滚轮 / 触摸拖拽）切换推荐内容；② 画面固定位置「上一个 / 下一个」按钮；
//   ③ 标题栏固定显示「推荐」（由 RecommendWindowApp 负责）。
// 数据源：后端 /api/recommend（RecommendationService 私有会话排序，必须按页顺序加载）。
// 每一项 = 一部短剧（播放其第一集），切换即重新挂载 PlayerPage（分块数据已预取，切换近乎即时）。

// 切换动画时序（out 离场 → 换数据 → in 入场），留一点余量让 transition 走完
const ANIM_OUT_MS = 200;
const ANIM_IN_MS = 260;
// 滚轮累积阈值与冷却：避免一次惯性滚动连切多条
const WHEEL_THRESHOLD = 90;
const WHEEL_COOLDOWN = 650;
// 触摸/鼠标纵向拖拽判定阈值
const SWIPE_THRESHOLD = 70;
// 距末尾还剩几条时提前拉下一页，保证「下一个」始终即时可用
const PREFETCH_AHEAD = 3;

function newSessionId() {
  const bytes = new Uint8Array(16);
  const c = typeof crypto !== 'undefined' ? crypto : null;
  if (c && c.getRandomValues) c.getRandomValues(bytes);
  else for (let i = 0; i < bytes.length; i++) bytes[i] = Math.floor(Math.random() * 256);
  return Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('');
}

// 箭头完全按官方站扒下来的那枚实现：viewBox 0 0 16 16、path "M6 3L11 8L6 13"、
// stroke-width 1.6 + 圆角端帽（官方 feed 卡片行右箭头、播放页「下一组选集」「向右查看演员」用的是同一枚，
// 官方只靠 rotate 改朝向），这里同样只用 transform 旋转，不另画路径。
function OriginalChevron({ dir }) {
  return (
    <svg
      width="16"
      height="16"
      viewBox="0 0 16 16"
      fill="none"
      aria-hidden="true"
      style={{ transform: dir === 'up' ? 'rotate(-90deg)' : 'rotate(90deg)' }}
    >
      <path
        d="M6 3L11 8L6 13"
        stroke="currentColor"
        strokeWidth="1.6"
        strokeLinecap="round"
        strokeLinejoin="round"
      />
    </svg>
  );
}

function FeedNav({ canPrev, onPrev, onNext }) {
  return (
    <div className="pl-feed-nav" role="group" aria-label="切换推荐内容">
      <Tip label="上一个">
        <button
          type="button"
          className="pl-feed-nav-btn"
          aria-label="上一个"
          disabled={!canPrev}
          onClick={(e) => {
            e.stopPropagation();
            onPrev();
          }}
        >
          <OriginalChevron dir="up" />
        </button>
      </Tip>
      <Tip label="下一个">
        <button
          type="button"
          className="pl-feed-nav-btn"
          aria-label="下一个"
          onClick={(e) => {
            e.stopPropagation();
            onNext();
          }}
        >
          <OriginalChevron dir="down" />
        </button>
      </Tip>
    </div>
  );
}

const RecommendPage = forwardRef(function RecommendPage(
  { onNavState, onOpenCharacter, startSeriesId = null, onCurrentChange = null },
  ref
) {
  const sessionRef = useRef('');
  if (!sessionRef.current) sessionRef.current = newSessionId();

  const [items, setItems] = useState([]);
  const [index, setIndex] = useState(0);
  const [anim, setAnim] = useState('idle'); // idle | out-up | out-down | in-up | in-down | in
  const [error, setError] = useState(null);

  const pageLoadingRef = useRef(false);
  const nextPageRef = useRef(1);
  const switchingRef = useRef(false);
  const animTimerRef = useRef(null);
  const suppressClickRef = useRef(false);
  const stateRef = useRef({ index: 0, len: 0 });
  stateRef.current = { index, len: items.length };

  // 顺序翻页：RecommendationService 要求 page 严格递增，失败后保留 nextPage 供重试
  const loadPage = useCallback(async (page) => {
    if (pageLoadingRef.current) return;
    pageLoadingRef.current = true;
    setError(null);
    try {
      const data = await fetchRecommendations(sessionRef.current, page);
      const list = Array.isArray(data?.items) ? data.items : [];
      setItems((prev) => {
        const seen = new Set(prev.map((x) => x && x.id));
        return prev.concat(list.filter((x) => x && x.id && !seen.has(x.id)));
      });
      nextPageRef.current = page + 1;
    } catch (e) {
      setError(e.message || '推荐加载失败');
    } finally {
      pageLoadingRef.current = false;
    }
  }, []);

  useEffect(() => {
    loadPage(1);
    return () => {
      if (animTimerRef.current) clearTimeout(animTimerRef.current);
    };
  }, [loadPage]);

  // 预取下一条详情 + 接近末尾时预拉下一页
  useEffect(() => {
    const next = items[index + 1];
    if (next && next.id) prefetchDetail(next.id);
    if (!error && index + 1 >= items.length - PREFETCH_AHEAD && items.length) {
      loadPage(nextPageRef.current);
    }
  }, [index, items, error, loadPage]);

  // 标题栏前进/后退按钮状态（推荐窗口把「上下一条」映射成前进/后退）
  useEffect(() => {
    if (onNavState) onNavState({ canBack: index > 0, canForward: true });
  }, [index, onNavState]);

  const go = useCallback(
    (dir) => {
      if (switchingRef.current) return;
      const { index: cur, len } = stateRef.current;
      if (!len) return;
      const target = cur + dir;
      if (target < 0) return;
      // 末尾且下一页还没到时：触发拉取，等数据到齐后再点即可
      if (target >= len) {
        loadPage(nextPageRef.current);
        return;
      }
      switchingRef.current = true;
      setAnim(dir > 0 ? 'out-up' : 'out-down');
      animTimerRef.current = setTimeout(() => {
        setIndex(target);
        setAnim(dir > 0 ? 'in-down' : 'in-up');
        requestAnimationFrame(() => {
          requestAnimationFrame(() => {
            setAnim('in');
            animTimerRef.current = setTimeout(() => {
              setAnim('idle');
              switchingRef.current = false;
            }, ANIM_IN_MS);
          });
        });
      }, ANIM_OUT_MS);
    },
    [loadPage]
  );
  const goRef = useRef(go);
  goRef.current = go;

  // 推荐卡点击（侧栏「为你推荐」）：已在流中则跳过去，否则插到当前之后
  const jumpTo = (sid) => {
    const id = String(sid || '');
    if (!/^\d+$/.test(id)) return;
    const at = items.findIndex((x) => x && x.id === id);
    if (at >= 0) {
      if (at !== index) setIndex(at);
      return;
    }
    const next = items.slice();
    next.splice(index + 1, 0, { id });
    setItems(next);
    setIndex(index + 1);
  };

  const jumpToRef = useRef(jumpTo);
  jumpToRef.current = jumpTo;

  // 开关「在主窗口内播放」从开到关时，主窗口的推荐页会被抬成独立推荐窗，
  // 这里按 startSeriesId 落回用户当时正在看的那一部（不在流中则插到当前之后），避免从第一条重来
  const startAppliedRef = useRef(false);
  useEffect(() => {
    if (startAppliedRef.current || !startSeriesId || !items.length) return;
    startAppliedRef.current = true;
    jumpToRef.current(startSeriesId);
  }, [items, startSeriesId]);

  // 把当前这一部的 id 报给上层：主窗口据此在“关掉开关”时把同一部交接给独立推荐窗
  useEffect(() => {
    const cur = items[index] || items[0];
    if (cur && cur.id && onCurrentChange) onCurrentChange(String(cur.id));
  }, [items, index, onCurrentChange]);

  useImperativeHandle(ref, () => ({
    next: () => goRef.current(1),
    prev: () => goRef.current(-1)
  }), []);

  // 上下滑动切换：滚轮（只作用于播放画面区，侧栏滚动不受影响）+ 纵向拖拽
  // 绑定在 document / window 上并按事件目标过滤：首条数据到达前 PlayerPage 尚未挂载，
  // 若绑在自身根节点上会因 ref 为空而永远挂不上。
  useEffect(() => {
    const inStage = (t) => {
      const el = t && t.nodeType === 1 ? t : null;
      if (!el || !el.closest) return false;
      if (!el.closest('.pl-recommend')) return false;
      return !!el.closest('.pl-left');
    };
    let acc = 0;
    let accTimer = 0;
    let lastSwitch = 0;

    const onWheel = (e) => {
      if (!inStage(e.target)) return;
      if (Math.abs(e.deltaX) > Math.abs(e.deltaY)) return;
      e.preventDefault();
      const now = performance.now();
      if (now - lastSwitch < WHEEL_COOLDOWN) {
        acc = 0;
        return;
      }
      if ((acc > 0 && e.deltaY < 0) || (acc < 0 && e.deltaY > 0)) acc = 0;
      acc += e.deltaY;
      clearTimeout(accTimer);
      accTimer = setTimeout(() => {
        acc = 0;
      }, 220);
      if (Math.abs(acc) >= WHEEL_THRESHOLD) {
        const dir = acc > 0 ? 1 : -1;
        acc = 0;
        lastSwitch = now;
        goRef.current(dir);
      }
    };

    let tracking = false;
    let startY = 0;
    let startX = 0;
    const onPointerDown = (e) => {
      if (e.pointerType === 'mouse' && e.button !== 0) return;
      if (!inStage(e.target)) return;
      tracking = true;
      startY = e.clientY;
      startX = e.clientX;
    };
    const onPointerUp = (e) => {
      if (!tracking) return;
      tracking = false;
      const dy = e.clientY - startY;
      const dx = e.clientX - startX;
      if (Math.abs(dy) < SWIPE_THRESHOLD || Math.abs(dy) <= Math.abs(dx)) return;
      // 拖拽换内容：吞掉紧随其后的 click，避免误触「暂停 / 播放」
      suppressClickRef.current = true;
      setTimeout(() => {
        suppressClickRef.current = false;
      }, 400);
      goRef.current(dy < 0 ? 1 : -1);
    };

    document.addEventListener('wheel', onWheel, { passive: false });
    document.addEventListener('pointerdown', onPointerDown, true);
    window.addEventListener('pointerup', onPointerUp, true);
    return () => {
      clearTimeout(accTimer);
      document.removeEventListener('wheel', onWheel);
      document.removeEventListener('pointerdown', onPointerDown, true);
      window.removeEventListener('pointerup', onPointerUp, true);
    };
  }, []);

  if (!items.length) {
    if (error) {
      return (
        <main className="pl-page">
          <div className="pl-container">
            <div className="pl-player">
              <div className="pl-left">
                <div className="pl-stage">
                  <div className="pl-error-overlay">
                    <p>推荐页加载失败（{error}）</p>
                    <button
                      type="button"
                      className="pl-retry-btn"
                      onClick={() => loadPage(nextPageRef.current)}
                    >
                      重试
                    </button>
                  </div>
                </div>
              </div>
            </div>
          </div>
        </main>
      );
    }
    return (
      <main className="pl-page">
        <div className="pl-container">
          <div className="pl-player">
            <div className="pl-left">
              <div className="pl-stage">
                <div className="pl-loading">
                  <LogoLoader />
                </div>
              </div>
            </div>
          </div>
        </div>
      </main>
    );
  }

  const current = items[index] || items[0];

  return (
    <main
      className="pl-page pl-recommend"
      onClickCapture={(e) => {
        if (!suppressClickRef.current) return;
        suppressClickRef.current = false;
        e.stopPropagation();
        e.preventDefault();
      }}
    >
      <div className={'pl-feed-view pl-feed-' + anim}>
        <PlayerPage
          key={current.id}
          seriesId={current.id}
          onOpen={jumpTo}
          onOpenCharacter={onOpenCharacter}
          wheelSwitch={false}
          stageOverlay={
            <FeedNav
              canPrev={index > 0}
              onPrev={() => goRef.current(-1)}
              onNext={() => goRef.current(1)}
            />
          }
        />
      </div>
    </main>
  );
});

export default RecommendPage;
