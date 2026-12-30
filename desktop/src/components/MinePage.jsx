import React, { useCallback, useEffect, useRef, useState } from 'react';
import {
  fetchAccountFavorites,
  fetchAccountLikes,
  fetchAccountHistory,
  fetchAccountOverview,
  fetchAccountFollowedActors,
} from '../api.js';
import { getAuthState, onAuthChange, openLoginModal } from '../auth.js';
import { listFollowedActors, toggleActorFollow, onActorFollowChange, pushActorFollow, setActorFollowLocal } from '../actorFollow.js';
import { formatCount } from '../seriesMeta.js';
import { copyText, CopyIcon, CheckIcon } from '../clipboard.jsx';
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

// 复制图标 / 对勾图标已抽到 src/clipboard.jsx（演员页红果号也复用它），这里不再本地定义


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

// 关注列表弹窗：本机已关注的演员（数据与演员页/播放页的关注共用 actorFollow 台账）。
// 视觉沿用全局 .hg-modal（无投影、1px 边框），这里把它收窄、拉高，列表内部滚动。
function FollowListModal({ items, onClose, onOpenActor, onUnfollow }) {
  useEffect(() => {
    const onKey = (e) => {
      if (e.key === 'Escape') onClose();
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [onClose]);

  return (
    <div className="hg-modal-mask" onClick={onClose}>
      <div
        className="hg-modal mine-follow-modal"
        role="dialog"
        aria-modal="true"
        aria-label="我的关注"
        onClick={(e) => e.stopPropagation()}
      >
        <h2 className="hg-modal-title">我的关注</h2>
        <p className="mine-follow-hint">官方账号里已关注的演员 + 本机记录</p>
        {items.length === 0 ? (
          <p className="mine-follow-empty">还没有关注演员，去演员页点关注试试</p>
        ) : (
          <ul className="mine-follow-list">
            {items.map((a) => (
              <li className="mine-follow-item" key={a.id}>
                <button
                  type="button"
                  className="mine-follow-open"
                  onClick={() => {
                    onClose();
                    if (onOpenActor) onOpenActor(a.id);
                  }}
                >
                  <span className="mine-follow-avatar">
                    {a.avatar ? (
                      <img src={a.avatar} alt="" referrerPolicy="no-referrer" loading="lazy" />
                    ) : (
                      String(a.name || '演').slice(0, 1)
                    )}
                  </span>
                  <span className="mine-follow-ident">
                    <span className="mine-follow-name">{a.name || '未命名演员'}</span>
                    {a.role && <span className="mine-follow-role">{a.role}</span>}
                  </span>
                </button>
                <Tip label="取消关注">
                  <button
                    type="button"
                    className="mine-follow-un"
                    aria-label={`取消关注${a.name || ''}`}
                    onClick={() => onUnfollow(a)}
                  >
                    <svg viewBox="0 0 16 16" fill="none" aria-hidden="true">
                      <path
                        d="M4.2 4.2l7.6 7.6M11.8 4.2l-7.6 7.6"
                        stroke="currentColor"
                        strokeWidth="1.4"
                        strokeLinecap="round"
                      />
                    </svg>
                  </button>
                </Tip>
              </li>
            ))}
          </ul>
        )}
        <div className="hg-modal-actions">
          <button type="button" className="hg-modal-btn" onClick={onClose}>
            关闭
          </button>
        </div>
      </div>
    </div>
  );
}

export default function MinePage({ tab = 'favorites', onTabChange, onOpen, onOpenActor }) {
  const [auth, setAuth] = useState(getAuthState);
  const [overview, setOverview] = useState(null);
  const [state, setState] = useState({ items: [], total: 0, loading: true, error: null });
  const [tick, setTick] = useState(0);
  const [copied, setCopied] = useState(false);
  // 本机已关注的演员（与演员页/播放页共用 actorFollow 台账）
  const [follows, setFollows] = useState(listFollowedActors);
  // 官方账号侧「我关注的用户」（App 接口 /reading/user/follow/more_users）
  const [onlineFollows, setOnlineFollows] = useState([]);
  const [followsOpen, setFollowsOpen] = useState(false);
  const copyTimer = useRef(null);
  // 「刷新」按钮专用标记：记下需要绕过缓存的那一轮 tick，
  // 概览与页签列表两个 effect 同属一轮，必须都读到同一个 fresh，不能各读一次 ref。
  const freshTickRef = useRef(-1);

  useEffect(() => onAuthChange(setAuth), []);
  // 登录 / 退出 / 换号都算「账号变了」：用 uid 做 key，换号（仍处于已登录）也会重新拉数据，
  // 不然会一直挂着上一个账号的收藏、点赞、关注与粉丝获赞。
  const authKey = auth.loggedIn ? String(auth.user?.id || '') : '';
  useEffect(() => () => clearTimeout(copyTimer.current), []);
  // 关注列表跟随演员页/播放页的切换实时刷新（同一窗口内用自定义事件，跨窗口用 storage 事件）
  useEffect(() => onActorFollowChange(() => setFollows(listFollowedActors())), []);
  // 登录/退出后 owner 变了，已关注列表要按新账号重读一次
  useEffect(() => {
    setFollows(listFollowedActors());
    setOnlineFollows([]);
  }, [authKey]);

  // 官方关注列表：打开弹窗时拉一次（带缓存，失败就只用本机台账）
  useEffect(() => {
    if (!auth.loggedIn || !followsOpen) return undefined;
    let alive = true;
    fetchAccountFollowedActors()
      .then((d) => { if (alive && Array.isArray(d?.items)) setOnlineFollows(d.items); })
      .catch(() => {});
    return () => { alive = false; };
  }, [authKey, followsOpen]);

  // 合并关注列表：官方「我关注的用户」在前，本机台账补上官方还没回来的；
  // 同一个演员可能两种来源都有（红果号相同），按红果号/演员 id 去重
  const mergedFollows = (() => {
    const seen = new Set();
    const out = [];
    for (const a of [...(onlineFollows || []), ...follows]) {
      const key = String(a.redId || a.id || '');
      if (!key || seen.has(key)) continue;
      seen.add(key);
      out.push(a);
    }
    return out;
  })();
  const followCount = overview?.followCount != null
    ? Math.max(overview.followCount, mergedFollows.length)
    : mergedFollows.length;

  useEffect(() => {
    if (!auth.loggedIn) {
      setOverview(null);
      setState({ items: [], total: 0, loading: false, error: null });
      return undefined;
    }
    let alive = true;
    // 换号时先把旧账号的概览清掉，避免新数据回来之前还显示上一个人的号码与计数
    setOverview(null);
    setState((s) => ({ ...s, loading: true, error: null }));
    // 只有「刷新」按钮触发的那一轮才带 fresh（绕过后端列表缓存/红果号缓存）
    const fresh = freshTickRef.current === tick;
    fetchAccountOverview({ fresh }).then((d) => { if (alive) setOverview(d); }).catch(() => {});
    return () => { alive = false; };
  }, [authKey, tick]);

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
  }, [tab, authKey, tick]);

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

  // 复制红果号：写入顺序（主进程桥 / navigator.clipboard / execCommand）见 src/clipboard.jsx
  const copyUserId = useCallback(async () => {
    if (!userId) return;
    const ok = await copyText(userId);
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

        {/* 关注 / 粉丝 / 获赞：「关注」可点开关注列表弹窗 */}
        <div className="mine-stats">
          <Tip label="查看我关注的演员">
            <button
              type="button"
              className="mine-stat mine-stat-clickable"
              onClick={() => setFollowsOpen(true)}
              aria-haspopup="dialog"
            >
              <span className="mine-stat-value">{formatCount(followCount)}</span>
              <span className="mine-stat-label">关注</span>
            </button>
          </Tip>
          <span className="mine-stat-divider" aria-hidden="true" />
          <div className="mine-stat">
            <span className="mine-stat-value">
              {overview?.fansCount != null ? formatCount(overview.fansCount) : '—'}
            </span>
            <span className="mine-stat-label">粉丝</span>
          </div>
          <span className="mine-stat-divider" aria-hidden="true" />
          <div className="mine-stat">
            <span className="mine-stat-value">
              {overview?.diggedCount != null ? formatCount(overview.diggedCount) : '—'}
            </span>
            <span className="mine-stat-label">获赞</span>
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
      {followsOpen && (
        <FollowListModal
          items={mergedFollows}
          onClose={() => setFollowsOpen(false)}
          onOpenActor={onOpenActor}
          onUnfollow={(a) => {
            setActorFollowLocal(a, false);
            setFollows(listFollowedActors());
            // 同步通知官方取关（被风控挡回时本机状态照旧生效）
            pushActorFollow({ ...a, redId: a.redId || a.id }, false).catch(() => {});
          }}
        />
      )}
    </main>
  );
}
