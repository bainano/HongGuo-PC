import React, { useCallback, useEffect, useRef, useState } from 'react';
import {
  fetchAccountFavorites,
  fetchAccountLikes,
  fetchAccountHistory,
  fetchAccountOverview,
} from '../api.js';
import { getAuthState, onAuthChange, openLoginModal } from '../auth.js';
import { formatCount } from '../seriesMeta.js';
import AppleLoader from './AppleLoader.jsx';
import Tip from './Tooltip.jsx';

// 账号中心：我的收藏 / 我的点赞 / 观看历史
// 数据全部来自官方账号（登录态 cookie），不是本地缓存副本，和手机 App 看到的一致。
const TABS = [
  { id: 'favorites', label: '我的收藏' },
  { id: 'likes', label: '我的点赞' },
  { id: 'history', label: '观看历史' },
];

const LOADERS = {
  favorites: fetchAccountFavorites,
  likes: fetchAccountLikes,
  history: fetchAccountHistory,
};

const EMPTY_TEXT = {
  favorites: '还没有收藏，去播放页点收藏试试',
  likes: '还没有点赞记录',
  history: '还没有观看记录',
};

function pickId(row) {
  return String(row.seriesId || row.bookId || '');
}

// 复制图标（同形两层纸），复制成功后换成对勾
function CopyIcon({ className }) {
  return (
    <svg className={className || 'mine-icon-copy'} viewBox="0 0 16 16" fill="none" aria-hidden="true">
      <rect x="5.6" y="5.6" width="8" height="8" rx="1.6" stroke="currentColor" strokeWidth="1.2" />
      <path
        d="M10.4 5.6V4a1.6 1.6 0 0 0-1.6-1.6H4A1.6 1.6 0 0 0 2.4 4v4.8A1.6 1.6 0 0 0 4 10.4h1.6"
        stroke="currentColor"
        strokeWidth="1.2"
        strokeLinecap="round"
      />
    </svg>
  );
}

function CheckIcon({ className }) {
  return (
    <svg className={className || 'mine-icon-check'} viewBox="0 0 16 16" fill="none" aria-hidden="true">
      <path
        d="M3.2 8.4l3.2 3.2 6.4-6.8"
        stroke="currentColor"
        strokeWidth="1.5"
        strokeLinecap="round"
        strokeLinejoin="round"
      />
    </svg>
  );
}

function MineCard({ row, tab, onOpen }) {
  const id = pickId(row);
  const title = row.title || '未命名剧集';
  const meta = [];
  if (row.episodeCount) meta.push(`全${row.episodeCount}集`);
  if (tab === 'likes' && row.episodeIndex) meta.push(`第${row.episodeIndex}集`);
  if (tab === 'history' && row.episodeIndex) meta.push(`看到第${row.episodeIndex}集`);
  return (
    // 悬停提示走全局 Tip（.hg-tip），不要用原生 title —— title 会弹浏览器自带的灰色框，
    // 样式与站内其他提示不一致（项目规范：禁止原生 title，详见 AGENTS.md）
    <Tip label={title}>
      <button type="button" className="mine-card" onClick={() => onOpen && id && onOpen(id)}>
        <span className="mine-card-cover">
          {row.cover ? (
            <img
              src={row.cover}
              alt=""
              loading="lazy"
              decoding="async"
              referrerPolicy="no-referrer"
              // 缩略图模板偶发缺图时换原图（后端 coverFallback），只兜一次，避免死循环
              onError={(e) => {
                const img = e.currentTarget;
                if (row.coverFallback && img.src !== row.coverFallback) img.src = row.coverFallback;
              }}
            />
          ) : (
            <span className="mine-card-cover-text">{title.slice(0, 2)}</span>
          )}
        </span>
        <span className="mine-card-title">{title}</span>
        {meta.length > 0 && <span className="mine-card-meta">{meta.join(' · ')}</span>}
      </button>
    </Tip>
  );
}

export default function MinePage({ tab = 'favorites', onTabChange, onOpen }) {
  const [auth, setAuth] = useState(getAuthState);
  const [overview, setOverview] = useState(null);
  const [state, setState] = useState({ items: [], total: 0, loading: true, error: null });
  const [tick, setTick] = useState(0);
  const [copied, setCopied] = useState(false);
  const copyTimer = useRef(null);
  // 「刷新」按钮专用标记：记下需要绕过缓存的那一轮 tick，
  // 概览与页签列表两个 effect 同属一轮，必须都读到同一个 fresh，不能各读一次 ref。
  const freshTickRef = useRef(-1);

  useEffect(() => onAuthChange(setAuth), []);
  useEffect(() => () => clearTimeout(copyTimer.current), []);

  useEffect(() => {
    if (!auth.loggedIn) {
      setOverview(null);
      setState({ items: [], total: 0, loading: false, error: null });
      return undefined;
    }
    let alive = true;
    setState((s) => ({ ...s, loading: true, error: null }));
    // 只有「刷新」按钮触发的那一轮才带 fresh（绕过后端列表缓存/红果号缓存）
    const fresh = freshTickRef.current === tick;
    fetchAccountOverview({ fresh }).then((d) => { if (alive) setOverview(d); }).catch(() => {});
    return () => { alive = false; };
  }, [auth.loggedIn, tick]);

  useEffect(() => {
    if (!auth.loggedIn) return undefined;
    let alive = true;
    setState((s) => ({ ...s, loading: true, error: null }));
    // 本轮 fresh 由概览 effect 未消费前的标记决定；用完即清，避免之后切页签又重打上游
    const fresh = freshTickRef.current === tick;
    if (fresh) freshTickRef.current = -1;
    const loader = LOADERS[tab] || fetchAccountFavorites;
    loader({ fresh })
      .then((d) => {
        if (!alive) return;
        setState({
          items: Array.isArray(d.items) ? d.items : [],
          total: Number(d.total) || 0,
          loading: false,
          error: null,
        });
      })
      .catch((e) => {
        if (alive) setState({ items: [], total: 0, loading: false, error: e?.data?.error || e.message || '加载失败' });
      });
    return () => { alive = false; };
  }, [tab, auth.loggedIn, tick]);

  const refresh = useCallback(() => {
    // 下一轮 tick 标记为 fresh：两个 effect 都会读到（概览 effect 先跑，不被提前清掉）
    setTick((n) => {
      freshTickRef.current = n + 1;
      return n + 1;
    });
  }, []);

  // 切页签时回到顶部（以前靠整页重挂载顺带把滚动重置，现在不重挂载了，单独做）
  useEffect(() => {
    window.scrollTo({ top: 0 });
  }, [tab]);

  // 吸顶头部不再做滚动阴影（浅色模式下那条灰影不自然，已整体去掉），
  // 内容穿过头部时只靠 .mine-top::before 的页面底色淡出提示“上方还有内容”。

  // 红果号：App「我的」页那个号码（后端从 App 资料接口取 biz_user_id）。
  // 不要用 auth.user.id —— 那是抖音 passport uid，和手机上显示的红果号不是一个号。
  const userId = String(overview?.redId || '');

  // 复制红果号：优先走主进程剪贴板桥，再退回 navigator.clipboard / execCommand
  const copyUserId = useCallback(async () => {
    if (!userId) return;
    let ok = false;
    try {
      if (window.hgWin && window.hgWin.writeClipboard) {
        await window.hgWin.writeClipboard(userId);
        ok = true;
      }
    } catch (_) {}
    if (!ok) {
      try {
        await navigator.clipboard.writeText(userId);
        ok = true;
      } catch (_) {
        try {
          const ta = document.createElement('textarea');
          ta.value = userId;
          ta.style.position = 'fixed';
          ta.style.opacity = '0';
          document.body.appendChild(ta);
          ta.select();
          ok = document.execCommand('copy');
          ta.remove();
        } catch (_) {}
      }
    }
    if (!ok) return;
    setCopied(true);
    clearTimeout(copyTimer.current);
    copyTimer.current = setTimeout(() => setCopied(false), 1600);
  }, [userId]);

  if (!auth.loggedIn) {
    return (
      <main className="mine-page">
        <div className="mine-empty">
          <p className="mine-empty-title">登录后可查看收藏、点赞与观看记录</p>
          <button type="button" className="mine-login-btn" onClick={() => openLoginModal('账号中心')}>
            登录 / 注册
          </button>
        </div>
      </main>
    );
  }

  const user = auth.user || {};
  const name = user.nickname || '红果用户';

  return (
    <main className="mine-page">
      {/* 头部（头像/红果号/收藏点赞 + 页签）吸顶：自身 padding-top 吃掉 64px 导航高度，
          底色一路铺到窗口顶端，卡片越过吸附边就被它遮住（见 mine.css .mine-top） */}
      <div className="mine-top">
        <header className="mine-head">
        <span className="mine-avatar">
          {user.avatar ? (
            <img src={user.avatar} alt="" referrerPolicy="no-referrer" />
          ) : (
            name.slice(0, 1)
          )}
        </span>
        <div className="mine-ident">
          <p className="mine-name">{name}</p>
          <div className="mine-id-row">
            <span className="mine-id-label">红果号</span>
            <span className="mine-id-value">{userId || '—'}</span>
            <Tip label={copied ? '已复制' : '复制红果号'}>
              <button
                type="button"
                className={'mine-id-copy' + (copied ? ' mine-id-copy-done' : '')}
                onClick={copyUserId}
                disabled={!userId}
                aria-label="复制红果号"
              >
                {copied ? <CheckIcon /> : <CopyIcon />}
              </button>
            </Tip>
          </div>
        </div>

        <div className="mine-stats">
          <div className="mine-stat">
            <span className="mine-stat-value">
              {overview?.favoriteCount != null ? formatCount(overview.favoriteCount) : '—'}
            </span>
            <span className="mine-stat-label">收藏</span>
          </div>
          <span className="mine-stat-divider" aria-hidden="true" />
          <div className="mine-stat">
            <span className="mine-stat-value">
              {overview?.likeCount != null ? formatCount(overview.likeCount) : '—'}
            </span>
            <span className="mine-stat-label">点赞</span>
          </div>
        </div>

        <button type="button" className="mine-refresh" onClick={refresh} disabled={state.loading}>
          {state.loading ? '刷新中…' : '刷新'}
        </button>
        </header>

        <nav className="mine-tabs" role="tablist">
          {TABS.map((t) => (
            <button
              key={t.id}
              type="button"
              role="tab"
              aria-selected={tab === t.id}
              className={'mine-tab' + (tab === t.id ? ' mine-tab-active' : '')}
              onClick={() => onTabChange && onTabChange(t.id)}
            >
              {t.label}
            </button>
          ))}
        </nav>
      </div>

      {state.loading ? (
        <div className="mine-loading">
          <AppleLoader size={56} />
        </div>
      ) : state.error ? (
        <div className="mine-empty">
          <p className="mine-empty-title">{state.error}</p>
          <button type="button" className="mine-login-btn" onClick={refresh}>重试</button>
        </div>
      ) : state.items.length === 0 ? (
        <div className="mine-empty">
          <p className="mine-empty-title">{EMPTY_TEXT[tab]}</p>
        </div>
      ) : (
        <div className="mine-grid">
          {state.items.map((row) => (
            <MineCard key={`${tab}-${pickId(row)}-${row.vid || ''}`} row={row} tab={tab} onOpen={onOpen} />
          ))}
        </div>
      )}
    </main>
  );
}
