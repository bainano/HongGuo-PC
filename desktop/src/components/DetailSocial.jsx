import React, { useCallback, useEffect, useState } from 'react';
import { fetchAccountFavorites, toggleSeriesFavorite } from '../api.js';
import { isLoggedIn, onAuthChange, requireLogin } from '../auth.js';
import { FavoriteSvg, ShareSvg } from './SocialIcons.jsx';
import { Popover, useDismissPopover } from './PlayerPopover.jsx';
import { formatCount } from '../seriesMeta.js';
import Tip from './Tooltip.jsx';

// 详情页 hero 右上角的「收藏 / 分享」——直接把播放页画面浮层那两个按钮搬过来，
// 只把竖排改成横排（样式、图标、hover/点按反馈、激活渐变、分享浮层全部沿用 .pl-social*）。
// 收藏：与播放页同一套动作——requireLogin 拦截 → toggleSeriesFavorite 真写 → 失败回滚；
//       进入页面时按账号收藏列表回填激活态，登录态变化会重新同步。
// 分享：与播放页共用 Popover 浮层与 .pl-share-* 面板，链接换成详情页官方地址。
export default function DetailSocial({ seriesId, favoriteCount, onToast }) {
  const [favOn, setFavOn] = useState(false);
  const [favBusy, setFavBusy] = useState(false);
  const [popover, setPopover] = useState(null); // 'share' | null
  const [shareStatus, setShareStatus] = useState(null); // 'failed'
  const closePopover = useCallback(() => setPopover(null), []);
  useDismissPopover(popover, closePopover);

  // 账号收藏状态回填（未登录按未收藏展示；账号接口不可用不阻塞页面）
  useEffect(() => {
    let alive = true;
    const sync = async () => {
      if (!isLoggedIn()) {
        if (alive) setFavOn(false);
        return;
      }
      try {
        const fav = await fetchAccountFavorites();
        if (!alive) return;
        setFavOn(Boolean(fav?.items?.some((row) => String(row.seriesId) === String(seriesId))));
      } catch (_) {
        /* 忽略：按钮先按未收藏展示 */
      }
    };
    sync();
    const off = onAuthChange(sync);
    return () => {
      alive = false;
      off();
    };
  }, [seriesId]);

  const onFavorite = useCallback(async () => {
    if (favBusy) return;
    if (!requireLogin('收藏')) return;
    const next = !favOn;
    setFavOn(next);
    setFavBusy(true);
    try {
      const r = await toggleSeriesFavorite(seriesId, next);
      if (r?.ok) {
        setFavOn(Boolean(r.favorited));
        if (onToast) onToast(r.favorited ? '已加入我的收藏' : '已取消收藏');
      } else {
        setFavOn(!next);
        if (onToast) onToast(r?.error || '收藏失败，请稍后重试');
      }
    } catch (e) {
      setFavOn(!next);
      if (onToast) onToast(e?.data?.error || e?.message || '收藏失败，请稍后重试');
    } finally {
      setFavBusy(false);
    }
  }, [favOn, favBusy, seriesId, onToast]);

  // 详情页分享的是「这一部剧」的官方详情地址
  const shareUrl = `https://hongguoduanju.com/detail?series_id=${seriesId}`;
  const copyShareLink = useCallback(async () => {
    let ok = false;
    try {
      if (window.hgWin && window.hgWin.writeClipboard) {
        await window.hgWin.writeClipboard(shareUrl);
        ok = true;
      }
    } catch (_) {}
    if (!ok) {
      try {
        await navigator.clipboard.writeText(shareUrl);
        ok = true;
      } catch (_) {
        try {
          const ta = document.createElement('textarea');
          ta.value = shareUrl;
          ta.style.position = 'fixed';
          ta.style.opacity = '0';
          document.body.appendChild(ta);
          ta.select();
          ok = document.execCommand('copy');
          ta.remove();
        } catch (_) {}
      }
    }
    setShareStatus(ok ? null : 'failed');
    if (ok && onToast) onToast('复制链接成功 可粘贴 (Ctrl+V) 使用');
  }, [shareUrl, onToast]);

  return (
    <div className="dt-hero-social">
      {/* 收藏激活态的极轻渐变（与播放页同一套定义；.pl-social-fav.pl-social-btn-on 的 path fill 引它） */}
      <svg width="0" height="0" aria-hidden="true" style={{ position: 'absolute' }}>
        <defs>
          <linearGradient id="hg-fav-grad" x1="0" y1="0" x2="0.65" y2="1">
            <stop offset="0%" stopColor="#ffc53a" />
            <stop offset="100%" stopColor="#ffa51c" />
          </linearGradient>
        </defs>
      </svg>
      <Tip label={favOn ? '取消收藏' : '收藏'}>
        <button
          type="button"
          className={'pl-social-btn pl-social-fav' + (favOn ? ' pl-social-btn-on' : '')}
          aria-label="收藏"
          aria-pressed={favOn}
          aria-busy={favBusy}
          onClick={onFavorite}
        >
          <FavoriteSvg />
          <span>{Number(favoriteCount) > 0 ? formatCount(favoriteCount) : '收藏'}</span>
        </button>
      </Tip>
      <div className="pl-share" data-popover-root>
        <Tip label="分享">
          <button
            type="button"
            className="pl-social-btn"
            aria-label="分享"
            aria-expanded={popover === 'share'}
            data-popover-trigger
            onClick={() => {
              setPopover(popover === 'share' ? null : 'share');
              setShareStatus(null);
            }}
          >
            <ShareSvg />
            <span>分享</span>
          </button>
        </Tip>
        {popover === 'share' && (
          <Popover className="pl-share-panel dt-share-panel" role="group" aria-label="分享当前短剧">
            <div className="pl-share-title">分享当前短剧</div>
            <Tip label={shareUrl} multiline>
              <div className="pl-share-link">{shareUrl}</div>
            </Tip>
            <button type="button" className="pl-share-copy" onClick={copyShareLink}>
              复制链接
            </button>
            {shareStatus === 'failed' && (
              <input
                className="pl-share-fallback"
                aria-label="手动复制分享链接"
                readOnly
                value={shareUrl}
                onClick={(e) => e.currentTarget.select()}
                onFocus={(e) => e.currentTarget.select()}
              />
            )}
          </Popover>
        )}
      </div>
    </div>
  );
}
