import React, { useEffect, useRef, useState, useCallback, useMemo } from 'react';
import {
  fetchSeriesCore,
  fetchSeriesEpisodes,
  fetchSeriesRelated,
  peekSeriesCore,
  peekSeriesEpisodes,
  peekSeriesRelated,
  fetchQualities,
  prefetchQualities,
  streamUrl,
  prefetchDetail,
  cancelPrefetch,
  fetchEpisodeSocial,
  fetchEpisodeComments,
  fetchEpisodeDanmaku,
  toggleSeriesFavorite,
  toggleEpisodeLike,
  submitEpisodeComment,
  submitDanmaku,
  fetchAccountFavorites,
  fetchAccountLikes,
  reportAccountProgress,
} from '../api.js';
import { getCachedVideo, prefetchEpisodeCache } from '../videoCache.js';
import { requireLogin, isLoggedIn, onAuthChange } from '../auth.js';
import { addPending, listPending, reconcile, onPendingChange } from '../pendingUgc.js';
import { isActorFollowed, toggleActorFollow, onActorFollowChange } from '../actorFollow.js';
import Tip from './Tooltip.jsx';
import { FavoriteSvg, ShareSvg } from './SocialIcons.jsx';
import Danmaku from './Danmaku.jsx';
import PlayerCommentItem, { CommentSkeleton } from './PlayerCommentItem.jsx';
import EmojiPicker from './EmojiPicker.jsx';
import CommentEditor from './CommentEditor.jsx';
import EmojiText from './EmojiText.jsx';
import { Popover, useDismissPopover } from './PlayerPopover.jsx';
import playingIcon from '../assets/playing.png';
import LogoLoader from './LogoLoader.jsx';
import { ScoreChip, HeatLabel } from './SeriesMeta.jsx';
import { hasMetrics, parseTags } from '../seriesMeta.js';

// 播放页（对照原站 player 页结构，数据来自本地后端）：
//   左侧：视频播放器（自定义控制栏：播放/下一集/进度/时间/清屏/弹幕/清晰度/倍速/音量/全屏）
//        + 画面互动浮层（收藏/评论/点赞/分享，登录类为占位框架）
//   右侧：详情/评论双 Tab —— 详情：封面+标题+标签 → 简介 → 演员 → 选集 → 为你推荐；
//        评论：本集评论分页 + 二级回复（评论区完全对齐原站播放页）
// 忽略：顶部导航栏、App 引流二维码。

const SEGMENT_SIZE = 30;
// 倍速档位对齐原站（tw.js：new Set([.75,1,1.25,1.5,2,3])），会话持久化同键名
const SPEEDS = [0.75, 1, 1.25, 1.5, 2, 3];
// 倍速菜单顺序与文案对齐原站（3.0x → 0.75x，整数补 .0）
const SPEED_MENU = [3, 2, 1.5, 1.25, 1, 0.75];
const fmtSpeed = (s) => (Number.isInteger(s) ? `${s.toFixed(1)}x` : `${s}x`);
const RATE_STORE_KEY = 'hg_pc_playback_rate_v1';
function readStoredRate() {
  try {
    const v = Number(sessionStorage.getItem(RATE_STORE_KEY));
    return SPEEDS.includes(v) ? v : 1;
  } catch (_) {
    return 1;
  }
}
function storeRate(v) {
  try { sessionStorage.setItem(RATE_STORE_KEY, String(v)); } catch (_) {}
}

// 弹幕设置持久化（不透明度 0-100 / 显示区域 / 速度），默认对齐原站面板（1/2 区域、中速）
const DANMAKU_STORE_KEY = 'hg_player_danmaku_v1';
const DANMAKU_DEFAULT = { on: true, opacity: 100, area: 0.5, speed: 'normal' };
function readDanmakuPrefs() {
  try {
    const raw = JSON.parse(localStorage.getItem(DANMAKU_STORE_KEY) || 'null');
    if (!raw || typeof raw !== 'object') return { ...DANMAKU_DEFAULT };
    return {
      on: typeof raw.on === 'boolean' ? raw.on : true,
      opacity: Number.isFinite(Number(raw.opacity)) ? Math.max(0, Math.min(100, Number(raw.opacity))) : 100,
      area: [0.25, 0.5, 0.75, 1].includes(Number(raw.area)) ? Number(raw.area) : 0.5,
      speed: ['slow', 'normal', 'fast'].includes(raw.speed) ? raw.speed : 'normal',
    };
  } catch (_) {
    return { ...DANMAKU_DEFAULT };
  }
}

// 互动计数格式化（原站 z()：≥1万 → x.x万，整万不带小数）
function fmtCount(v, fallback) {
  const n = Number(v);
  if (v == null || v === '' || !Number.isFinite(n) || n <= 0) return fallback;
  if (n < 10000) return String(n);
  const w = Math.floor(n / 1000) / 10;
  return `${Number.isInteger(w) ? w.toFixed(0) : w.toFixed(1)}万`;
}
// 加载失败提示的宽限期：加载过程中的瞬时波动（网络抖动/解码重试）会先冒 error
// 再自行恢复，若立即弹“加载失败”会闪现；这里延迟一段时间，期间恢复则自动取消，
// 到期时还会复核视频真实播放状态（见 schedulePlayError），确实不可播放才展示。
const ERR_GRACE_MS = 2500;

function fmtTime(sec) {
  if (!Number.isFinite(sec) || sec < 0) return '00:00';
  const s = Math.floor(sec);
  const h = Math.floor(s / 3600);
  const m = Math.floor((s % 3600) / 60);
  const r = s % 60;
  const p = (n) => String(n).padStart(2, '0');
  return h > 0 ? `${p(h)}:${p(m)}:${p(r)}` : `${p(m)}:${p(r)}`;
}

// 本地台账/评论区用的墙上时间（MM-DD HH:mm，与评论项 fmtTime 一致）
function fmtWallTime(ts) {
  const n = Number(ts) || 0;
  if (!n) return '';
  const d = new Date(n * 1000);
  if (Number.isNaN(d.getTime())) return '';
  const p = (x) => String(x).padStart(2, '0');
  return `${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}`;
}

// 将分集按 30 个一组分段（对齐原站 PC 端），返回 [{ label:'1-30', episodes:[...] }, ...]
function buildSegments(episodes) {
  const segs = [];
  for (let i = 0; i < episodes.length; i += SEGMENT_SIZE) {
    const slice = episodes.slice(i, i + SEGMENT_SIZE);
    const first = slice[0].number;
    const last = slice[slice.length - 1].number;
    segs.push({ label: `${first}-${last}`, episodes: slice });
  }
  return segs;
}

/* ===== 播放器控制栏图标（逐一取自原版 player 页内联 SVG，保持原生观感） ===== */
// 播放键：官方底栏与中央使用的是同一枚“圆润有机播放形”（center-play），
// 而非锐角三角——原站 SSR 控制栏 <button aria-label> 内联的就是这枚 path（带柔和右下投影）。
const PAUSE_D =
  'M9.21875 5.625C10.3692 5.625 11.3016 6.55756 11.3018 7.70801V22.292C11.3016 23.4424 10.3692 24.375 9.21875 24.375H8.17676C7.02642 24.3748 6.09393 23.4423 6.09375 22.292V7.70801C6.09393 6.55767 7.02642 5.62518 8.17676 5.625H9.21875ZM21.8184 5.625C22.9688 5.62507 23.9012 6.55761 23.9014 7.70801V22.292C23.9012 23.4424 22.9688 24.3749 21.8184 24.375H20.7764C19.626 24.3749 18.6935 23.4424 18.6934 22.292V7.70801C18.6935 6.55763 19.626 5.62511 20.7764 5.625H21.8184Z';
const VOLUME_D =
  'M16.1816 6.58192C17.106 5.71984 18.613 6.37473 18.6133 7.63856V24.3622C18.6132 25.6262 17.106 26.2819 16.1816 25.4198L12.8386 22.3021C12.4817 21.9692 12.0118 21.7841 11.5237 21.7841H8.00977C6.67896 21.7841 5.59989 20.7056 5.59961 19.3749V12.6268C5.59961 11.2959 6.67879 10.2167 8.00977 10.2167H11.5247C12.0128 10.2167 12.4827 10.0316 12.8396 9.69869L16.1816 6.58192ZM23.3809 8.5536C23.6896 8.18753 24.1893 8.18763 24.498 8.5536C27.9645 12.6667 27.9655 19.3359 24.499 23.4491C24.1903 23.8151 23.6886 23.8152 23.3799 23.4491C23.0713 23.0827 23.0722 22.4883 23.3809 22.122C26.2297 18.7415 26.2298 13.2601 23.3809 9.87977C23.0722 9.5134 23.0721 8.91995 23.3809 8.5536ZM20.8477 11.7069C21.1564 11.3408 21.6561 11.3409 21.9648 11.7069C23.9635 14.0784 23.9635 17.9234 21.9648 20.2948C21.6561 20.6606 21.1563 20.6606 20.8477 20.2948C20.5389 19.9285 20.5391 19.335 20.8477 18.9686C22.2288 17.33 22.2287 14.6718 20.8477 13.0331C20.539 12.6667 20.5389 12.0733 20.8477 11.7069Z';
// 音量（静音）：原版 player 页“音量”内联 SVG（带斜线）
const VOLUME_MUTE_D =
  'M18.614 24.365c0 1.264-1.508 1.92-2.433 1.058l-3.344-3.12a2 2 0 0 0-.45-.313l6.227-6.227zm4.985-18.859a.87.87 0 0 1 1.32 1.123L6.338 25.21a.869.869 0 0 1-1.124-1.32L7.4 21.706A2.41 2.41 0 0 1 5.6 19.377V12.63a2.41 2.41 0 0 1 2.41-2.41h3.515a1.93 1.93 0 0 0 1.316-.518l3.34-3.116c.925-.862 2.433-.207 2.433 1.057v2.85zm1.472 3.8c2.882 4.137 2.693 10.274-.57 14.146-.31.367-.81.366-1.12 0a1.066 1.066 0 0 1 .001-1.326c2.679-3.178 2.838-8.212.48-11.612zm-2.803 2.802c1.688 2.385 1.588 5.947-.303 8.191-.31.366-.809.366-1.118 0a1.065 1.065 0 0 1 0-1.326c1.306-1.55 1.376-4.008.213-5.656z';
// 中央大播放键：原版 center-play 内联 SVG（圆润三角 + 柔和投影）
const CENTER_PLAY_D =
  'M23.973 8c1.095 0 2.2.196 3.27.605 7.969 3.021 14.948 7.487 21.628 13.243 6.814 5.871 6.792 10.682 0 16.582-6.48 5.629-13.512 9.951-21.688 12.98a9.6 9.6 0 0 1-3.285.59c-2.784 0-5.486-1.242-7.225-3.64-6.089-8.396-6.23-27.289-.412-36.152C18.045 9.491 20.96 8 23.973 8';
// 下一集：原版 next-episode 内联 SVG（竖条 + 圆润三角）
const NEXT_BAR = { x: 48.102, y: 15.125, w: 5.625, h: 33.75, rx: 1.406 };
const NEXT_TRI_D =
  'M38.977 28.709c2.385 1.54 2.385 5.042 0 6.582L18.921 48.247c-2.591 1.674-6-.196-6-3.291V19.044c0-3.096 3.409-4.965 6-3.291z';

function PlaySvg({ size = 32 }) {
  return (
    <svg viewBox="0 0 64 64" width={size} height={size} fill="none" aria-hidden="true" className="pl-play-shadow">
      <path d={CENTER_PLAY_D} fill="#fff" fillOpacity="0.95" />
    </svg>
  );
}

function PauseSvg({ size = 32 }) {
  return (
    <svg viewBox="0 0 30 30" width={size} height={size} fill="none" aria-hidden="true">
      <path d={PAUSE_D} fill="white" fillOpacity="0.95" shapeRendering="crispEdges" />
    </svg>
  );
}

function CenterPlaySvg({ size = 70 }) {
  return (
    <svg
      viewBox="0 0 64 64"
      width={size}
      height={size}
      fill="none"
      aria-hidden="true"
      className="pl-center-play-icon"
    >
      <path d={CENTER_PLAY_D} fill="#fff" />
    </svg>
  );
}

function NextSvg({ size = 32 }) {
  return (
    <svg viewBox="0 0 64 64" width={size} height={size} fill="none" aria-hidden="true" className="pl-next-shadow">
      <rect
        x={NEXT_BAR.x}
        y={NEXT_BAR.y}
        width={NEXT_BAR.w}
        height={NEXT_BAR.h}
        rx={NEXT_BAR.rx}
        fill="#fff"
        fillOpacity="0.95"
      />
      <path fillRule="evenodd" clipRule="evenodd" d={NEXT_TRI_D} fill="#fff" fillOpacity="0.95" />
    </svg>
  );
}

function VolumeSvg({ size = 30 }) {
  return (
    <svg viewBox="0 0 32 32" width={size} height={size} fill="none" aria-hidden="true">
      <path d={VOLUME_D} fill="white" fillOpacity="0.95" />
    </svg>
  );
}

function VolumeMuteSvg({ size = 30 }) {
  return (
    <svg viewBox="0 0 32 32" width={size} height={size} fill="none" aria-hidden="true">
      <path d={VOLUME_MUTE_D} fill="white" fillOpacity="0.95" />
    </svg>
  );
}

function FullscreenSvg({ size = 30 }) {
  return (
    <svg viewBox="0 0 64 64" width={size} height={size} fill="none" aria-hidden="true">
      <path
        d="M32 16h12a4 4 0 0 1 4 4v12M32 48H20a4 4 0 0 1-4-4V32"
        stroke="#fff"
        strokeOpacity="0.95"
        strokeWidth="3"
        strokeLinecap="round"
        strokeLinejoin="round"
      />
    </svg>
  );
}

function FullscreenExitSvg({ size = 30 }) {
  return (
    <svg viewBox="0 0 64 64" width={size} height={size} fill="none" aria-hidden="true">
      <path
        d="M20 28v-4a4 4 0 0 1 4-4h4M44 36v4a4 4 0 0 1-4 4h-4"
        stroke="#fff"
        strokeOpacity="0.95"
        strokeWidth="3"
        strokeLinecap="round"
        strokeLinejoin="round"
      />
    </svg>
  );
}

/* ===== 新增控制栏/互动图标（弹幕取自原站内联 SVG；收藏/评论/分享按原站 46px 白填充风格绘制） ===== */
// 弹幕开关：原站 pc-yCum2O 按钮为「主图标 16×17 + 右下 10×10 状态角标」两枚 SVG（路径原样扒取）
const DANMU_GLYPH_D =
  'M10.6694 0.335062C10.8806 3.23245e-05 11.3244 -0.100767 11.6598 0.110035C11.9951 0.321082 12.0956 0.764896 11.8848 1.10035L11.3713 1.91521C12.2747 1.93957 12.9995 2.67841 13 3.58754V6.78748C12.1403 7.204 11.4054 7.83651 10.8618 8.61248H9.83575V9.68309H10.2749C10.0887 10.1348 9.96088 10.6162 9.89919 11.1185H9.83575V12.6312C9.83557 13.0275 9.51435 13.3489 9.11804 13.3489C8.72174 13.3489 8.40051 13.0275 8.40034 12.6312V11.1185H5.60882C5.2124 11.1185 4.89111 10.7972 4.89111 10.4008C4.89141 10.0046 5.21259 9.68309 5.60882 9.68309H8.40034V8.61248H6.97186C6.04708 8.61225 5.29754 7.86199 5.29754 6.93717V3.58754C5.29804 2.71327 5.96838 1.99557 6.82317 1.92016L6.28786 1.11522C6.0687 0.785211 6.15821 0.339404 6.4881 0.119948C6.818 -0.0992352 7.2638 -0.00943366 7.48338 0.320192L8.54209 1.91322H9.67714L10.6694 0.335062ZM2.63192 0.705811C3.55653 0.705853 4.30571 1.45564 4.30624 2.38013V4.41627C4.30624 5.07684 3.77124 5.61258 3.11072 5.61278H1.43541V7.28412H3.11072C3.77106 7.28432 4.30594 7.82032 4.30624 8.48063V10.1183C4.30624 11.836 2.91421 13.2289 1.19651 13.229H0.717706C0.321456 13.229 0.000208653 12.9075 0 12.5113C0.000300957 12.1152 0.321513 11.7936 0.717706 11.7936H1.19651C2.12138 11.7935 2.87083 11.0432 2.87083 10.1183V8.71954H1.19651C0.535817 8.71954 0 8.18372 0 7.52303V5.37388C0.000301419 4.71344 0.536003 4.17737 1.19651 4.17737H2.87083V2.38013C2.8703 2.24846 2.7637 2.14126 2.63192 2.14122H0.717706C0.321327 2.14118 0 1.81991 0 1.42352C0.000301088 1.02738 0.321513 0.705852 0.717706 0.705811H2.63192ZM6.73296 6.93717C6.73296 7.06917 6.83992 7.17684 6.97186 7.17706H8.40034V5.79617H6.73296V6.93717ZM9.83575 7.17706H11.3257C11.4576 7.17686 11.5646 7.06918 11.5646 6.93717V5.79617H9.83575V7.17706ZM6.97186 3.34864C6.84024 3.34886 6.73348 3.45599 6.73296 3.58754V4.64824H8.40034V3.34963H7.77383L7.77284 3.34864H6.97186ZM10.4692 3.34963H9.83575V4.64824H11.5646V3.58754C11.5641 3.45597 11.4573 3.34884 11.3257 3.34864H10.4702L10.4692 3.34963Z';
const DANMU_CHECK_D =
  'M4.00098 -0.472656C5.91916 -0.472524 7.47363 1.08276 7.47363 3.00098C7.4735 4.91908 5.91908 6.4735 4.00098 6.47363C2.08276 6.47363 0.527476 4.91916 0.527344 3.00098C0.527344 1.08268 2.08268 -0.472656 4.00098 -0.472656ZM5.97852 1.63477C5.78325 1.43959 5.46672 1.43954 5.27148 1.63477L3.625 3.28125L2.97852 2.63477C2.78325 2.43957 2.46672 2.43953 2.27148 2.63477C2.07627 2.83001 2.0763 3.14654 2.27148 3.3418L3.27148 4.3418C3.46674 4.53705 3.78325 4.53704 3.97852 4.3418L5.97852 2.3418C6.17378 2.14654 6.17378 1.83003 5.97852 1.63477Z';
// 关闭态角标：原站 viewBox `-0.27 -1 8 8`，白圈 + 白斜杠（stroke 1.2，round）
const DANMU_SLASH_RING_D =
  'M3.9043 -0.467773C5.73942 -0.374629 7.19922 1.1427 7.19922 3.00098L7.19434 3.17969C7.10121 5.01474 5.58376 6.47448 3.72559 6.47461L3.54688 6.46973C1.77079 6.37984 0.346981 4.9557 0.256836 3.17969L0.251953 3.00098C0.251953 1.08268 1.80729 -0.472656 3.72559 -0.472656L3.9043 -0.467773ZM3.72559 0.727539C2.47003 0.727539 1.45215 1.74542 1.45215 3.00098C1.45228 4.25642 2.47011 5.27441 3.72559 5.27441C4.98095 5.27428 5.99889 4.25634 5.99902 3.00098C5.99902 1.7455 4.98103 0.727671 3.72559 0.727539Z';
const DANMU_SLASH_D = 'M1.68359 0.957031L5.76782 5.04126';
function DanmakuSvg({ enabled }) {
  return (
    <span className="pl-danmaku-ico" aria-hidden="true">
      <svg className="pl-danmaku-ico-main" viewBox="0 0 13 14" width="16" height="17" fill="none">
        <path d={DANMU_GLYPH_D} fill="#fff" />
      </svg>
      {enabled ? (
        <svg className="pl-danmaku-ico-badge" viewBox="0 -1 8 8" width="10" height="10" fill="none">
          <path d={DANMU_CHECK_D} fill="#fff" />
        </svg>
      ) : (
        <svg className="pl-danmaku-ico-badge" viewBox="-0.27 -1 8 8" width="10" height="10" fill="none">
          <path d={DANMU_SLASH_RING_D} fill="#fff" />
          <path d={DANMU_SLASH_D} stroke="#fff" strokeWidth="1.2" strokeLinecap="round" strokeLinejoin="round" />
        </svg>
      )}
    </span>
  );
}

// 收藏 / 分享图标已抽到 components/SocialIcons.jsx（详情页 hero 共用同一份 path）

// 评论（圆角气泡 + 三点）
function CommentSvg() {
  return (
    <svg viewBox="0 0 46 46" width="46" height="46" fill="none" aria-hidden="true">
      <path
        d="M23 8c9.4 0 17 6.6 17 14.8 0 8.2-7.6 14.8-17 14.8-1.6 0-3.2-.2-4.7-.6l-6.4 3.5c-.6.3-1.3.2-1.8-.2-.5-.4-.7-1.1-.5-1.7l1.5-5.4C8.1 30.5 6 26.8 6 22.8 6 14.6 13.6 8 23 8Z"
        fill="#fff" fillOpacity="0.95"
      />
      <circle cx="15.5" cy="22.8" r="2" fill="#121212" />
      <circle cx="23" cy="22.8" r="2" fill="#121212" />
      <circle cx="30.5" cy="22.8" r="2" fill="#121212" />
    </svg>
  );
}

// 点赞（原站 global_like46 心形 path 原样）
const LIKE_D =
  'M22.1258 36.3348C22.6434 36.7367 23.3564 36.7367 23.874 36.3346C28.6142 32.652 36.4378 27.3334 37.7979 20.9682C37.8683 20.6621 37.9174 20.3576 37.9451 20.0551C37.9816 19.722 38 19.3858 38 19.0475C38 14.0507 33.9982 10 29.0619 10C26.775 10 24.6281 11.1073 23 12.6297C21.3719 11.1073 19.225 10 16.9381 10C12.0018 10 8 14.0507 8 19.0475C7.99998 19.2911 8.00957 19.5345 8.02873 19.7773C8.02926 20.5605 8.2109 21.3738 8.56347 22.2152C10.6974 27.9936 17.4996 32.7423 22.1258 36.3348Z';
function LikeSvg() {
  return (
    <svg viewBox="0 0 46 46" width="46" height="46" fill="none" aria-hidden="true">
      <path d={LIKE_D} fill="#fff" fillOpacity="0.95" />
    </svg>
  );
}

// 分享图标同上（SocialIcons.jsx 中的 ShareSvg，原站 46×46 纸飞机 path）

export default function PlayerPage({
  seriesId,
  episodeId,
  startTime = 0,
  onOpen,
  onOpenCharacter,
  onEpisodeChange,
  onTitle,
  stageOverlay,
  wheelSwitch = true
}) {
  // 数据分块加载（与详情页同一套分块接口，不再等整包 /api/series）：
  //   core    → 封面/标题/简介/标签/演员（/api/series/:id/core）
  //   episodes→ 全量分集列表（/api/series/:id/episodes，后端 10min 缓存，JSON 仅几 KB）
  //   related → 推荐（/api/series/:id/related-list），独立到达，不阻塞播放器与选集渲染
  // 从详情页进入时 peek 会话缓存直接命中 → 首帧零等待。
  const [coreData, setCoreData] = useState(() => (seriesId ? peekSeriesCore(seriesId) || null : null));
  const [episodesData, setEpisodesData] = useState(() =>
    seriesId ? peekSeriesEpisodes(seriesId) || null : null
  );
  const [relatedData, setRelatedData] = useState(() =>
    seriesId ? peekSeriesRelated(seriesId) || null : null
  );
  const [error, setError] = useState(null);
  // 详情拉取失败后的重试计数：变化即重新请求，不再整页刷新（整页刷新在开发模式下会被
  // 导航守卫当成外链丢进浏览器打开“网页版”）
  const [loadTick, setLoadTick] = useState(0);
  const [descOpen, setDescOpen] = useState(false);
  const [segIndex, setSegIndex] = useState(0);

  // 播放状态
  const [currentEpId, setCurrentEpId] = useState(episodeId || null);
  const [qualities, setQualities] = useState([]);
  const [quality, setQuality] = useState(null);
  const [videoSrc, setVideoSrc] = useState('');
  const [playing, setPlaying] = useState(false);
  const [currentTime, setCurrentTime] = useState(0);
  const [duration, setDuration] = useState(0);
  const [buffered, setBuffered] = useState(0);
  const [volume, setVolume] = useState(1);
  const [muted, setMuted] = useState(false);
  const [rate, setRate] = useState(readStoredRate);
  // 统一浮层：同一时刻只可能有一个面板展开（'quality'|'speed'|'danmaku'|'volume'|'share'|null）
  const [popover, setPopover] = useState(null);
  const togglePopover = useCallback((name) => {
    setPopover((cur) => (cur === name ? null : name));
  }, []);
  const closePopover = useCallback(() => setPopover(null), []);
  useDismissPopover(popover, closePopover);
  const [volDrag, setVolDrag] = useState(false);
  // 音量条是「悬浮出现」的面板（对齐原站交互）：离开时给 140ms 宽限，
  // 中途回到按钮/面板就取消关闭，避免鼠标在边界抖动时面板忽隐忽现
  const volHideTimer = useRef(null);
  const enterVolume = useCallback(() => {
    if (volHideTimer.current) { clearTimeout(volHideTimer.current); volHideTimer.current = null; }
    setPopover((cur) => cur || 'volume');
  }, []);
  const leaveVolume = useCallback(() => {
    if (volDrag) return;
    if (volHideTimer.current) clearTimeout(volHideTimer.current);
    volHideTimer.current = setTimeout(() => {
      volHideTimer.current = null;
      setPopover((cur) => (cur === 'volume' ? null : cur));
    }, 140);
  }, [volDrag]);
  useEffect(() => () => { if (volHideTimer.current) clearTimeout(volHideTimer.current); }, []);
  const [dragging, setDragging] = useState(false);
  const [seekPreview, setSeekPreview] = useState(null); // 拖动预览位置（秒）；非 null 表示正在拖动
  const [hovering, setHovering] = useState(false); // 鼠标是否正悬浮在进度条上（控制提示显隐）
  const [hoverTime, setHoverTime] = useState(null); // 悬浮预览位置（秒）；移出后保留以便提示淡出时冻结位置、不回跳
  const [controlsVisible, setControlsVisible] = useState(true);
  const [isFullscreen, setIsFullscreen] = useState(false);
  const [loading, setLoading] = useState(true);
  const [playError, setPlayError] = useState(null);

  // ===== 新增功能状态 =====
  // 清屏：隐藏画面互动浮层 + 收起右侧栏（视频铺满）+ 强制关弹幕（原站同款联动）
  const [cleanScreen, setCleanScreen] = useState(false);
  // 弹幕：开关 + 设置（不透明度/显示区域/速度），localStorage 持久化
  const [danmakuPrefs, setDanmakuPrefs] = useState(readDanmakuPrefs);
  // 小窗：页内浮动迷你播放器（同一 <video> 不卸载，播放无缝衔接）
  // 小窗模式已下线（等待新的实现方案；原页内浮动小窗代码已移除）
  // 侧栏 Tab：详情 / 评论（原站同款双 Tab）
  const [sidebarTab, setSidebarTab] = useState('detail');
  // 互动计数：收藏数来自 core.social；本集点赞/评论数来自播放页 SSR 社交接口
  const [epSocial, setEpSocial] = useState(null);
  // 当前账号的互动状态（登录后从官方账号数据回填；作用于按钮高亮与动作方向）
  const [favOn, setFavOn] = useState(false);
  const [likeOn, setLikeOn] = useState(false);
  // 发表评论：展开态 + 内容 + 发送中
  const [composerOpen, setComposerOpen] = useState(false);
  const [composerText, setComposerText] = useState('');
  const [composerSending, setComposerSending] = useState(false);
  const composerRef = useRef(null);
  // 分享面板与复制状态
  const [shareStatus, setShareStatus] = useState(null); // 'success' | 'failed'
  // 本集评论（评论 Tab）
  const [epComments, setEpComments] = useState({ items: [], total: 0, nextOffset: 0, hasMore: false, loading: false, error: null });
  const [commentsTick, setCommentsTick] = useState(0); // 重试计数：变化即重新拉取首页
  // 发弹幕：输入内容 + 发送中（本地待审核弹幕台账见 pendingUgc.js）
  const [danmakuText, setDanmakuText] = useState('');
  const [danmakuSending, setDanmakuSending] = useState(false);
  // 本地「我发出的待审核」台账：弹幕（本集，供弹幕层立即上屏）/ 评论（置顶展示）
  const [pendingDanmaku, setPendingDanmaku] = useState([]);
  const [pendingComments, setPendingComments] = useState([]);
  // 播放页轻提示（登录占位/复制成功等）
  const [toast, setToast] = useState(null);
  const toastTimer = useRef(null);
  const showToast = useCallback((msg) => {
    setToast(msg);
    if (toastTimer.current) clearTimeout(toastTimer.current);
    toastTimer.current = setTimeout(() => setToast(null), 2400);
  }, []);
  useEffect(() => () => toastTimer.current && clearTimeout(toastTimer.current), []);
  // 登录拦截：未登录时由 auth.requireLogin 直接唤起登录弹窗（LoginHost 全局挂载，见 App.jsx）

  // 合并后的渲染数据：core + episodes 都到齐即可渲染（不等 related/hot）；
  // 字段形状与原整包 /api/series 对齐，后续渲染逻辑无需改动。
  const data = useMemo(() => {
    if (!coreData || !episodesData) return null;
    return {
      ...coreData,
      episodes: Array.isArray(episodesData.episodes) ? episodesData.episodes : [],
      related: Array.isArray(relatedData?.related) ? relatedData.related : [],
      hot: Array.isArray(relatedData?.hot) ? relatedData.hot : [],
    };
  }, [coreData, episodesData, relatedData]);

  // 上报当前剧名：播放窗口标题栏据此显示「播放XXX」
  // （core 未到达时先清空，标题栏回落到「播放」，到达后补全）
  useEffect(() => {
    if (onTitle) onTitle(coreData?.title || '');
  }, [coreData, onTitle]);

  const videoRef = useRef(null);
  const stageRef = useRef(null);
  const volBarRef = useRef(null);
  const hideTimer = useRef(null);
  const draggingRef = useRef(false);
  // 待显示的“加载失败”提示定时器：宽限期内若恢复则取消
  const errTimer = useRef(null);
  // 当前由缓存 Blob 生成的 objectURL（用于切集/卸载时释放，避免内存泄漏）
  const objectUrlRef = useRef(null);
  // 待后台缓存的当前网络源（首播可播后再触发落盘，避免与 <video> 首播请求抢资源）
  const pendingCacheRef = useRef(null);
  // 用户主动暂停标记：区分“用户点了暂停”与“自动播放被策略拦截的暂停”，
  // 保证新源就绪后能自动起播，但用户暂停后不会被意外拉起
  const userPausedRef = useRef(false);
  // 用 ref 保存最新值，避免视频事件回调（onEnded 等）闭包过期
  const episodesRef = useRef([]);
  const currentEpIdRef = useRef(null);
  useEffect(() => {
    episodesRef.current = Array.isArray(data?.episodes) ? data.episodes : [];
  }, [data]);
  useEffect(() => {
    currentEpIdRef.current = currentEpId;
  }, [currentEpId]);

  // ===== 加载失败提示的统一宽限机制（所有失败入口共用） =====
  // 取消“待显示的加载失败提示”。每个新加载意图入口（切集/换源/重置/重试）都必须调用，
  // 防止上一段加载遗留的定时器在新源加载过程中到期，弹出又立即被恢复事件清掉（闪现）。
  const clearPendingError = useCallback(() => {
    if (errTimer.current) {
      clearTimeout(errTimer.current);
      errTimer.current = null;
    }
  }, []);
  // 延迟展示失败提示：瞬时波动（网络抖动/解码重试）会先冒 error 再自行恢复。
  // 宽限期内恢复事件（playing/canplay/loadeddata）会取消提示；到期时还要复核视频
  // 真实状态——自愈不一定重新触发恢复事件（readyState 未再次跨越阈值就没有新 canplay），
  // 只有确实不可播放时才稳定展示失败提示：
  //   - 正在播放 / 已有可播数据 → 视为已恢复，取消提示并清除加载态
  //   - 无致命错误且仍在加载 → 保持加载状态，不弹提示
  //   - 其余（错误仍在且暂停无数据 / 无源可加载）→ 稳定展示失败提示
  const schedulePlayError = useCallback((msg) => {
    clearPendingError();
    errTimer.current = setTimeout(() => {
      errTimer.current = null;
      const v = videoRef.current;
      const err = v ? v.error : null;
      const fatal = Boolean(err && err.code !== 1); // code 1 = ABORTED，换源正常流程
      const playingNow = Boolean(v && !v.paused && !v.ended);
      const hasData = Boolean(v && v.readyState >= 3); // HAVE_FUTURE_DATA
      const loadingFine = Boolean(v && v.src && !fatal && v.networkState === 2); // NETWORK_LOADING
      if (playingNow || hasData || loadingFine) {
        if (playingNow || hasData) setLoading(false);
        return;
      }
      setLoading(false);
      setPlayError(msg);
    }, ERR_GRACE_MS);
  }, [clearPendingError]);

  // ===== 选集分段（30 集一组）：组同步 / 箭头 bar（对齐原站 player 页）=====
  const segListRef = useRef(null);
  const [showLeftArrow, setShowLeftArrow] = useState(false);

  // 当前集变化（切集/自动下一集/深链初选）→ 同步到其所在分组；
  // 仅依赖 data/currentEpId，用户点标签浏览其它组不会被拉回
  useEffect(() => {
    const eps = Array.isArray(data?.episodes) ? data.episodes : [];
    const idx = eps.findIndex((e) => e.id === currentEpId);
    if (idx >= 0) setSegIndex(Math.floor(idx / SEGMENT_SIZE));
  }, [data, currentEpId]);

  // 左箭头显隐：标签条出现横向滚动（scrollLeft>1）才显示；监听滚动与尺寸变化
  useEffect(() => {
    const el = segListRef.current;
    if (!el) {
      setShowLeftArrow(false);
      return;
    }
    const update = () => setShowLeftArrow(el.scrollLeft > 1);
    update();
    el.addEventListener('scroll', update, { passive: true });
    const ro = new ResizeObserver(update);
    ro.observe(el);
    return () => {
      el.removeEventListener('scroll', update);
      ro.disconnect();
    };
  }, [data]);

  // 切组后把活动标签滚入可视区：第 0 组回起点，其余按越界差值平滑滚动
  useEffect(() => {
    const el = segListRef.current;
    if (!el) return;
    if (segIndex === 0) {
      el.scrollTo({ left: 0, behavior: 'smooth' });
      return;
    }
    const item = el.children[segIndex];
    if (!item) return;
    const lr = el.getBoundingClientRect();
    const ir = item.getBoundingClientRect();
    const cs = window.getComputedStyle(el);
    const padL = parseFloat(cs.scrollPaddingLeft) || 0;
    const padR = parseFloat(cs.scrollPaddingRight) || 0;
    const left = ir.left - lr.left - padL;
    const right = ir.right - lr.right + padR;
    if (left < 0 || right > 0) {
      el.scrollBy({ left: left < 0 ? left : right, behavior: 'smooth' });
    }
  }, [segIndex, data]);

  // ===== URL 换集同步（仅主窗口网页版传入 onEpisodeChange）=====
  // 外部 episodeId 变化（浏览器后退/前进）→ 同步内部换集
  useEffect(() => {
    if (!episodeId) return;
    setCurrentEpId((cur) => (episodeId !== cur ? episodeId : cur));
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [episodeId]);
  // 内部换集（点选集/自动下一集/首集自动选定）→ 上报给 App 替换当前地址
  const onEpisodeChangeRef = useRef(onEpisodeChange);
  onEpisodeChangeRef.current = onEpisodeChange;
  const prevEpNotifyRef = useRef(episodeId || null);
  useEffect(() => {
    if (currentEpId && currentEpId !== prevEpNotifyRef.current) {
      prevEpNotifyRef.current = currentEpId;
      if (onEpisodeChangeRef.current) onEpisodeChangeRef.current(currentEpId);
    }
  }, [currentEpId]);

  // 拉取剧集分块数据
  useEffect(() => {
    let alive = true;
    setCoreData(seriesId ? peekSeriesCore(seriesId) || null : null);
    setEpisodesData(seriesId ? peekSeriesEpisodes(seriesId) || null : null);
    setRelatedData(seriesId ? peekSeriesRelated(seriesId) || null : null);
    setError(null);
    fetchSeriesCore(seriesId)
      .then((d) => {
        if (alive) setCoreData(d);
      })
      .catch((e) => {
        if (alive) setError(e.message);
      });
    fetchSeriesEpisodes(seriesId)
      .then((d) => {
        if (!alive) return;
        setEpisodesData(d);
        const eps = Array.isArray(d?.episodes) ? d.episodes : [];
        if (!currentEpId && eps.length) {
          setCurrentEpId(eps[0].id);
        }
      })
      .catch((e) => {
        if (alive) setError(e.message);
      });
    fetchSeriesRelated(seriesId)
      .then((d) => {
        if (alive) setRelatedData(d);
      })
      .catch(() => {
        /* 推荐失败不影响播放 */
      });
    return () => {
      alive = false;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [seriesId, loadTick]);

  // 切换集数时：拉取清晰度 + 设置视频源
  useEffect(() => {
    if (!currentEpId) return;
    let alive = true;
    setLoading(true);
    setPlayError(null);
    clearPendingError();
    setQualities([]);
    fetchQualities(currentEpId)
      .then((q) => {
        if (!alive) return;
        const list = Array.isArray(q.qualities) ? q.qualities : [];
        setQualities(list);
        const def = list.find((x) => x.isDefault) || list[0];
        setQuality(def ? def.key : null);
      })
      // 清晰度接口失败也走统一宽限：切集时旧清晰度仍在，视频可能已照常加载/播放，
      // 立即弹失败会盖在正常画面上、随后又被恢复事件清掉（闪现）；到期复核后再定
      .catch((e) => alive && schedulePlayError(e.message));
    return () => {
      alive = false;
    };
  }, [currentEpId, clearPendingError, schedulePlayError]);

  // 解析视频源（缓存优先，未命中直接流式起播）：
  //   命中磁盘缓存 → 读 Blob 生成 objectURL（本地零网络，瞬时起播）；
  //   未命中 → 直接把 /stream 地址交给 <video>，由浏览器走 HTTP Range 边下边播
  //           （不再整集 await blob() 后才起播）；该源 canplay 后再由后台静默落盘缓存。
  const resolveSource = useCallback(async (epId, q, sid) => {
    const netUrl = streamUrl(epId, q, sid);
    try {
      const cached = await getCachedVideo(epId, q, sid);
      if (cached) {
        const blob = await cached.blob();
        return { url: URL.createObjectURL(blob), isBlob: true };
      }
    } catch {
      /* 缓存读取失败：按未命中处理，走网络流 */
    }
    return { url: netUrl, isBlob: false };
  }, []);

  // 设置解析出的视频源，并释放上一个 blob objectURL（避免泄漏）
  const setResolvedSource = useCallback((url, isBlob) => {
    if (objectUrlRef.current) {
      URL.revokeObjectURL(objectUrlRef.current);
      objectUrlRef.current = null;
    }
    if (isBlob) objectUrlRef.current = url;
    setVideoSrc(url);
  }, []);

  // 根据清晰度生成视频源（异步、缓存优先）
  useEffect(() => {
    if (!currentEpId || !quality) return;
    let alive = true;
    setLoading(true);
    setPlayError(null);
    clearPendingError();
    resolveSource(currentEpId, quality, seriesId)
      .then(({ url, isBlob }) => {
        if (!alive) {
          if (isBlob) URL.revokeObjectURL(url);
          return;
        }
        // 记录本次网络源参数：等该源真正 canplay 后再后台缓存（blob 源本就在缓存里，无需记录）
        pendingCacheRef.current = isBlob ? null : { epId: currentEpId, q: quality, sid: seriesId, url };
        setResolvedSource(url, isBlob);
      })
      .catch(() => {});
    return () => {
      alive = false;
    };
  }, [currentEpId, quality, seriesId, resolveSource, setResolvedSource, clearPendingError]);

  // 组件卸载时释放缓存 blob 的 objectURL，避免内存泄漏
  useEffect(
    () => () => {
      if (objectUrlRef.current) {
        URL.revokeObjectURL(objectUrlRef.current);
        objectUrlRef.current = null;
      }
    },
    []
  );

  // 视频源变化时重置进度，并恢复自动起播意图
  useEffect(() => {
    if (!videoRef.current) return;
    setCurrentTime(0);
    setDuration(0);
    setBuffered(0);
    setLoading(true);
    setPlayError(null);
    clearPendingError();
    userPausedRef.current = false;
    videoRef.current.load();
  }, [videoSrc, clearPendingError]);

  // video 事件绑定
  useEffect(() => {
    const v = videoRef.current;
    if (!v) return;
    const onPlay = () => setPlaying(true);
    const onPause = () => setPlaying(false);
    const onTime = () => setCurrentTime(v.currentTime);
    const onDur = () => setDuration(v.duration || 0);
    const onProg = () => {
      try {
        if (v.buffered.length) {
          setBuffered(v.buffered.end(v.buffered.length - 1));
        }
      } catch (_) {}
    };
    const onWaiting = () => setLoading(true);
    // 恢复播放/可播放/已拿到首帧数据：清除等待态与可能存在的待显示错误，
    // 只要能继续播放就不弹出失败提示（覆盖加载过程中的瞬时波动）
    const recover = () => {
      clearPendingError();
      setLoading(false);
      setPlayError(null);
    };
    const onPlaying = recover;
    const onCanPlay = () => {
      recover();
      // 首播可播后再延迟触发后台缓存：不与 <video> 的 Range 首播请求抢带宽/排队
      const job = pendingCacheRef.current;
      if (job && job.url === videoSrc) {
        pendingCacheRef.current = null;
        setTimeout(() => prefetchEpisodeCache(job.epId, job.q, job.sid, job.url), 800);
      }
      // 自动起播：新源就绪后若仍暂停且非用户主动暂停，直接拉起播放
      //（配合 Electron autoplay-policy=no-user-gesture-required 开关，
      //  播放窗口打开/换集后无需手动点击）
      if (v.paused && !userPausedRef.current) v.play().catch(() => {});
    };
    const onLoadedData = recover;
    const onErr = () => {
      const err = v.error;
      // 忽略 MEDIA_ERR_ABORTED(code=1)：切换剧集/清晰度或重复 load() 会中止在途请求，
      // 属于正常流程，新源仍在继续加载，不应提示"加载失败"
      if (!err || err.code === 1) return;
      // 统一宽限：不立即弹失败提示；宽限期内恢复则取消，到期还会复核真实播放状态
      //（自愈不触发恢复事件的路径也能被兜住），确实不可播放才稳定展示
      schedulePlayError('视频加载失败，请切换清晰度或重试');
    };
    const onVol = () => {
      setVolume(v.volume);
      setMuted(v.muted);
    };
    const onEnded = () => {
      // 自动播下一集
      goNext();
    };
    v.addEventListener('play', onPlay);
    v.addEventListener('pause', onPause);
    v.addEventListener('timeupdate', onTime);
    v.addEventListener('durationchange', onDur);
    v.addEventListener('loadedmetadata', onDur);
    v.addEventListener('progress', onProg);
    v.addEventListener('waiting', onWaiting);
    v.addEventListener('playing', onPlaying);
    v.addEventListener('canplay', onCanPlay);
    v.addEventListener('loadeddata', onLoadedData);
    v.addEventListener('error', onErr);
    v.addEventListener('volumechange', onVol);
    v.addEventListener('ended', onEnded);
    return () => {
      clearPendingError();
      v.removeEventListener('play', onPlay);
      v.removeEventListener('pause', onPause);
      v.removeEventListener('timeupdate', onTime);
      v.removeEventListener('durationchange', onDur);
      v.removeEventListener('loadedmetadata', onDur);
      v.removeEventListener('progress', onProg);
      v.removeEventListener('waiting', onWaiting);
      v.removeEventListener('playing', onPlaying);
      v.removeEventListener('canplay', onCanPlay);
      v.removeEventListener('loadeddata', onLoadedData);
      v.removeEventListener('error', onErr);
      v.removeEventListener('volumechange', onVol);
      v.removeEventListener('ended', onEnded);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [videoSrc, data, clearPendingError, schedulePlayError]);

  // 倍速：会话持久化（原站同键 hg_pc_playback_rate_v1）+ 切集/换源保持。
  // <video>.load() 会把 playbackRate 重置回 defaultPlaybackRate，
  // 因此除 rate 变化外，每次 loadedmetadata 也要重应用当前倍速。
  useEffect(() => {
    if (videoRef.current) videoRef.current.playbackRate = rate;
    storeRate(rate);
  }, [rate]);
  useEffect(() => {
    const v = videoRef.current;
    if (!v) return;
    const onMeta = () => { v.playbackRate = rate; };
    v.addEventListener('loadedmetadata', onMeta);
    return () => v.removeEventListener('loadedmetadata', onMeta);
  }, [rate, videoSrc]);

  // ===== 弹幕偏好持久化 =====
  useEffect(() => {
    try { localStorage.setItem(DANMAKU_STORE_KEY, JSON.stringify(danmakuPrefs)); } catch (_) {}
  }, [danmakuPrefs]);

  // ===== 清屏开关（原站联动：开启清屏同时关闭弹幕） =====
  // 坑（经典）：不能把 setDanmakuPrefs 写进 setCleanScreen 的 updater —— updater 必须是纯函数，
  // React 在重放/重复调用 updater 时会重复触发副作用，实测表现为「点一下开关先亮→弹回→再亮」，
  // 状态自己翻多次。所以先算出 next，再做两个彼此独立的 setState。
  const toggleCleanScreen = useCallback(() => {
    const next = !cleanScreen;
    setCleanScreen(next);
    if (next) setDanmakuPrefs((p) => ({ ...p, on: false }));
  }, [cleanScreen]);

  // ===== 单集社交计数（本集点赞/评论数；收藏数用 core.social.favoriteCount） =====
  useEffect(() => {
    if (!currentEpId || !seriesId) return undefined;
    let alive = true;
    setEpSocial(null);
    fetchEpisodeSocial(seriesId, currentEpId)
      .then((d) => { if (alive) setEpSocial(d); })
      .catch(() => {}); // 计数失败不影响播放与互动入口（显示文案兜底）
    return () => { alive = false; };
  }, [seriesId, currentEpId]);

  // ===== 账号互动状态回填（收藏=整剧、点赞=本集；登录态变化时重新同步） =====
  useEffect(() => {
    let alive = true;
    const sync = async () => {
      if (!isLoggedIn()) {
        if (alive) { setFavOn(false); setLikeOn(false); }
        return;
      }
      try {
        const [fav, likes] = await Promise.all([fetchAccountFavorites(), fetchAccountLikes()]);
        if (!alive) return;
        setFavOn(Boolean(fav?.items?.some((row) => String(row.seriesId) === String(seriesId))));
        setLikeOn(Boolean(likes?.items?.some((row) => String(row.vid) === String(currentEpId))));
      } catch (_) {
        /* 账号数据不可用不阻塞播放；按钮按未互动展示 */
      }
    };
    sync();
    const off = onAuthChange(() => sync());
    return () => { alive = false; off(); };
  }, [seriesId, currentEpId]);

  // ===== 开关切换接力：带 startTime 进场时首帧就跳到该进度 =====
  // 「在主窗口内播放」开/关时，主进程把当前剧集+已播秒数一起移交过来，
  // 新窗口接管后从这里继续，用户不觉得播放被打断（只跳一次，之后由用户控制）。
  const startAppliedRef = useRef(false);
  useEffect(() => {
    startAppliedRef.current = false;
  }, [seriesId, currentEpId, videoSrc, startTime]);
  useEffect(() => {
    const want = Number(startTime) || 0;
    if (want <= 0) return undefined;
    const v = videoRef.current;
    if (!v) return undefined;
    const apply = () => {
      if (startAppliedRef.current) return;
      const dur = v.duration;
      if (!Number.isFinite(dur) || dur <= 0) return;
      v.currentTime = Math.min(want, Math.max(0, dur - 1));
      startAppliedRef.current = true;
    };
    if (v.readyState >= 1) apply();
    v.addEventListener('loadedmetadata', apply);
    return () => v.removeEventListener('loadedmetadata', apply);
  }, [startTime, videoSrc, currentEpId]);

  // ===== 播放内容+进度上报主进程（供开关切换时反向接力） =====
  // 每 3 秒一次 + 换集/卸载时补报一帧，主进程记住「当前在播什么、播到哪」。
  useEffect(() => {
    const c = window.hgWin;
    if (!c || !c.reportPlayerCurrent || !seriesId) return undefined;
    const report = () => {
      const v = videoRef.current;
      c.reportPlayerCurrent({
        seriesId: String(seriesId),
        episodeId: currentEpId ? String(currentEpId) : null,
        positionSec: Math.max(0, Math.round((v && v.currentTime) || 0)),
      });
    };
    report();
    const timer = setInterval(report, 3000);
    return () => {
      clearInterval(timer);
      report();
    };
  }, [seriesId, currentEpId]);

  // ===== 观看历史同步：官方 read_progress/upload（write_mode=1） =====
  // 起播 3s 后首次上报，之后每 30s 一次；切集/离开页面前补报最后一帧。
  // 只有拿到纯数字 vid 才上报（官方接口只认数字视频号）。
  useEffect(() => {
    if (!seriesId || !currentEpId || !/^\d+$/.test(String(currentEpId))) return undefined;
    const eps = Array.isArray(data?.episodes) ? data.episodes : [];
    const index = eps.findIndex((e) => e.id === currentEpId) + 1;
    if (!index) return undefined;
    const send = () => {
      const v = videoRef.current;
      if (!v) return;
      const position = v.currentTime || 0;
      const duration = v.duration || 0;
      if (position < 1 || !Number.isFinite(duration) || duration <= 0) return;
      reportAccountProgress({
        seriesId,
        vid: currentEpId,
        episodeIndex: index,
        positionSec: position,
        durationSec: duration,
        episodeCount: eps.length,
      });
    };
    const first = setTimeout(send, 3000);
    const timer = setInterval(() => {
      if (videoRef.current && !videoRef.current.paused) send();
    }, 30000);
    return () => {
      clearTimeout(first);
      clearInterval(timer);
      send();
    };
  }, [seriesId, currentEpId, data]);

  // ===== 本地「我发出的待审核」台账（弹幕 / 评论）=====
  // 官方审核期（status=2）内容不进公开列表，只有本地台账能让用户立刻看到自己发的东西；
  // 台账按账号隔离、7 天过期，命中公开列表（id 出现）时自动移除 → 改由官方数据展示。
  const refreshPending = useCallback(() => {
    if (!currentEpId) {
      setPendingDanmaku([]);
      setPendingComments([]);
      return;
    }
    setPendingDanmaku(listPending('danmaku', currentEpId));
    setPendingComments(listPending('comment', currentEpId));
  }, [currentEpId]);
  useEffect(() => { refreshPending(); }, [refreshPending]);
  useEffect(() => onPendingChange(refreshPending), [refreshPending]);
  // 换号/退出：台账归属变了，重新读一遍（旧账号记录不会展示）
  useEffect(() => onAuthChange(() => refreshPending()), [refreshPending]);

  // 待审核弹幕的状态核对：进本集（或台账新增）时，按每条弹幕的播放位置各拉一个小窗，
  // 公开数据里出现该 id 即视为已通过审核 → reconcile 移除本地记录。
  // 只核对前 3 条，避免开集时打太多上游请求。
  useEffect(() => {
    if (!currentEpId || !seriesId || !pendingDanmaku.length) return undefined;
    let alive = true;
    const targets = pendingDanmaku.slice(0, 3);
    (async () => {
      const ids = [];
      for (const it of targets) {
        const sec = Math.max(0, Math.floor((Number(it.offsetMs) || 0) / 1000));
        try {
          const r = await fetchEpisodeDanmaku(seriesId, currentEpId, {
            start: Math.max(0, sec - 2),
            end: sec + 3,
            duration: videoRef.current?.duration || 0,
          });
          for (const x of r?.items || []) if (x?.id) ids.push(String(x.id));
        } catch (_) {
          /* 核对失败不影响展示，下次再试 */
        }
        if (!alive) return;
      }
      if (ids.length) reconcile('danmaku', currentEpId, ids);
    })();
    return () => { alive = false; };
  }, [currentEpId, seriesId, pendingDanmaku.length]);

  // ===== 本集评论（评论 Tab 打开或切集时拉取首页；翻页累加） =====
  useEffect(() => {
    if (sidebarTab !== 'comments' || !currentEpId || !seriesId) return undefined;
    let alive = true;
    setEpComments({ items: [], total: 0, nextOffset: 0, hasMore: false, loading: true, error: null });
    fetchEpisodeComments(seriesId, currentEpId, 0, 20)
      .then((d) => {
        if (!alive) return;
        const items = Array.isArray(d.items) ? d.items : [];
        setEpComments({
          items,
          total: Number(d.total) || 0,
          nextOffset: Number(d.nextOffset) || 0,
          hasMore: Boolean(d.hasMore),
          loading: false,
          error: null,
        });
        // 我此前发的评论/回复若已通过审核会出现在公开列表 → 移除本地「审核中」记录
        // （回复走主评论通道发布，所以核对的是本集评论列表，而不是某条评论下的回复列表）
        const ids = items.map((x) => x?.id).filter(Boolean);
        if (ids.length) {
          reconcile('comment', currentEpId, ids);
          reconcile('reply', currentEpId, ids);
        }
      })
      .catch((e) => {
        if (alive) setEpComments((c) => ({ ...c, loading: false, error: e.message || '加载失败' }));
      });
    return () => { alive = false; };
  }, [sidebarTab, seriesId, currentEpId, commentsTick]);

  const loadMoreComments = useCallback(() => {
    if (!currentEpId || epComments.loading || !epComments.hasMore) return;
    setEpComments((c) => ({ ...c, loading: true }));
    fetchEpisodeComments(seriesId, currentEpId, epComments.nextOffset, 20)
      .then((d) => {
        setEpComments((c) => ({
          ...c,
          items: [...c.items, ...(Array.isArray(d.items) ? d.items : [])],
          total: Number(d.total) || c.total,
          nextOffset: Number(d.nextOffset) || c.nextOffset,
          hasMore: Boolean(d.hasMore),
          loading: false,
          error: null,
        }));
      })
      .catch((e) => setEpComments((c) => ({ ...c, loading: false, error: e.message || '加载失败' })));
  }, [seriesId, currentEpId, epComments.loading, epComments.hasMore, epComments.nextOffset]);

  // 整剧热评已从播放页移除（原站「评论」页签只有本集评论），不再预取

  // ===== 互动动作（官方账号真写：收藏整剧 / 点赞本集 / 发表评论） =====
  // 失败一律回滚到点击前的状态，避免界面与账号实际不一致。
  const onFavorite = useCallback(async () => {
    if (!requireLogin('收藏')) return;
    const next = !favOn;
    setFavOn(next);
    try {
      const r = await toggleSeriesFavorite(seriesId, next);
      if (r?.ok) {
        setFavOn(Boolean(r.favorited));
        showToast(r.favorited ? '已加入我的收藏' : '已取消收藏');
      } else {
        setFavOn(!next);
        showToast(r?.error || '收藏失败，请稍后重试');
      }
    } catch (e) {
      setFavOn(!next);
      showToast(e?.data?.error || e?.message || '收藏失败，请稍后重试');
    }
  }, [seriesId, favOn, showToast]);
  const onLike = useCallback(async () => {
    if (!requireLogin('点赞')) return;
    const next = !likeOn;
    setLikeOn(next);
    if (next) setEpSocial((s) => (s ? { ...s, likeCount: Number(s.likeCount || 0) + 1 } : s));
    else setEpSocial((s) => (s ? { ...s, likeCount: Math.max(0, Number(s.likeCount || 0) - 1) } : s));
    try {
      const r = await toggleEpisodeLike(currentEpId, next);
      if (r?.ok) {
        setLikeOn(Boolean(r.liked));
        showToast(r.liked ? '已点赞' : '已取消点赞');
      } else {
        setLikeOn(!next);
        if (next) setEpSocial((s) => (s ? { ...s, likeCount: Math.max(0, Number(s.likeCount || 0) - 1) } : s));
        else setEpSocial((s) => (s ? { ...s, likeCount: Number(s.likeCount || 0) + 1 } : s));
        showToast(r?.error || '点赞失败，请稍后重试');
      }
    } catch (e) {
      setLikeOn(!next);
      if (next) setEpSocial((s) => (s ? { ...s, likeCount: Math.max(0, Number(s.likeCount || 0) - 1) } : s));
      else setEpSocial((s) => (s ? { ...s, likeCount: Number(s.likeCount || 0) + 1 } : s));
      showToast(e?.data?.error || e?.message || '点赞失败，请稍后重试');
    }
  }, [currentEpId, likeOn, showToast]);
  const onCommentActivate = useCallback(() => {
    setSidebarTab('comments');
    if (cleanScreen) setCleanScreen(false);
  }, [cleanScreen]);
  // 表情：富文本输入框里直接插入表情图（DOM 存 img，序列化回官方 [名称] token）
  const insertComposerEmoji = useCallback((name) => {
    composerRef.current?.insertEmoji?.(name);
  }, []);
  // 发表评论：走官方评论接口（真写）；新评论在审核期不出现在公开列表，按状态提示
  const sendComment = useCallback(async () => {
    if (!requireLogin('发表评论')) return;
    const text = composerText.trim();
    if (!text || composerSending) return;
    setComposerSending(true);
    try {
      const r = await submitEpisodeComment(seriesId, currentEpId, text);
      if (!r?.ok) {
        showToast(r?.error || '评论发送失败');
        return;
      }
      composerRef.current?.clear?.();
      setComposerText('');
      setComposerOpen(false);
      // 落本地台账：审核期用户仍能在「我」的置顶条目里看到这条评论
      addPending({
        id: r.id || '',
        kind: 'comment',
        vid: currentEpId,
        seriesId,
        content: text,
        createdAt: r.createdAt,
        status: r.status,
      });
      setCommentsTick((n) => n + 1);
      showToast(r.status === 1 ? '评论已发布' : '评论已提交，审核通过后展示');
    } catch (e) {
      showToast(e?.data?.error || e?.message || '评论发送失败');
    } finally {
      setComposerSending(false);
    }
  }, [seriesId, currentEpId, composerText, composerSending, showToast]);

  // 发弹幕：走官方弹幕通道（comment/add，data_type=20）真写；
  // 播放位置取当前 currentTime（毫秒），审核期由弹幕层用本地台账立刻上屏。
  const sendDanmaku = useCallback(async () => {
    const text = danmakuText.trim();
    if (!text || danmakuSending) return;
    if (!requireLogin('发送弹幕')) return;
    const v = videoRef.current;
    const offsetMs = Math.round((v?.currentTime || 0) * 1000);
    const durationMs = Math.round((v?.duration || 0) * 1000);
    if (!currentEpId || durationMs <= 0) {
      showToast('视频还没准备好，稍后再发');
      return;
    }
    if (offsetMs >= durationMs) {
      showToast('播放位置超出本集范围');
      return;
    }
    setDanmakuSending(true);
    try {
      const r = await submitDanmaku(seriesId, currentEpId, text, offsetMs, durationMs);
      if (!r?.ok) {
        showToast(r?.error || '弹幕发送失败');
        return;
      }
      addPending({
        id: r.id || '',
        kind: 'danmaku',
        vid: currentEpId,
        seriesId,
        content: text,
        offsetMs: Number.isFinite(Number(r.offsetMs)) ? Number(r.offsetMs) : offsetMs,
        createdAt: r.createdAt,
        status: r.status,
      });
      setDanmakuText('');
      showToast(r.status === 1 ? '弹幕已发布' : '弹幕已发送，审核通过后展示');
    } catch (e) {
      showToast(e?.data?.error || e?.message || '弹幕发送失败');
    } finally {
      setDanmakuSending(false);
    }
  }, [seriesId, currentEpId, danmakuText, danmakuSending, showToast]);

  // ===== 分享：复制当前剧集播放页链接（原站面板的「复制链接」能力） =====
  const shareUrl = `https://hongguoduanju.com/player/${seriesId}${currentEpId ? `/${currentEpId}` : ''}`;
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
        // 兜底：临时 textarea + execCommand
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
    setShareStatus(ok ? 'success' : 'failed');
    if (ok) showToast('复制链接成功 可粘贴 (Ctrl+V) 使用');
  }, [shareUrl, showToast]);

  // 全屏监听
  useEffect(() => {
    const onFs = () => setIsFullscreen(Boolean(document.fullscreenElement));
    document.addEventListener('fullscreenchange', onFs);
    return () => document.removeEventListener('fullscreenchange', onFs);
  }, []);

  // 控制栏自动隐藏（任一浮层打开 / 音量拖动 / 进度拖动时保持可见）
  const showControls = useCallback(() => {
    setControlsVisible(true);
    if (hideTimer.current) clearTimeout(hideTimer.current);
    hideTimer.current = setTimeout(() => {
      if (playing && !popover && !volDrag && !dragging) setControlsVisible(false);
    }, 2800);
  }, [playing, popover, volDrag, dragging]);

  useEffect(() => {
    showControls();
    return () => hideTimer.current && clearTimeout(hideTimer.current);
  }, [playing, showControls]);

  // 播放控制
  const togglePlay = useCallback(() => {
    const v = videoRef.current;
    if (!v) return;
    if (v.paused) {
      userPausedRef.current = false;
      v.play().catch(() => {});
    } else {
      userPausedRef.current = true;
      v.pause();
    }
  }, []);

  const goNext = useCallback(() => {
    const eps = episodesRef.current;
    const idx = eps.findIndex((e) => e.id === currentEpIdRef.current);
    if (idx >= 0 && idx < eps.length - 1) {
      setCurrentEpId(eps[idx + 1].id);
    }
  }, []);

  const goPrev = useCallback(() => {
    const eps = episodesRef.current;
    const idx = eps.findIndex((e) => e.id === currentEpIdRef.current);
    if (idx > 0) setCurrentEpId(eps[idx - 1].id);
  }, []);

  const selectEpisode = (ep) => {
    setCurrentEpId(ep.id);
  };

  // 进度条交互：点击直接跳转；拖动过程中只更新预览位置、屏蔽跳转，
  // 待用户松开（释放拖动）后才执行进度跳转
  const onProgressMouseDown = (e) => {
    const v = videoRef.current;
    if (!v || !duration) return;
    e.preventDefault();
    const bar = e.currentTarget;
    const pctFromClientX = (clientX) => {
      const rect = bar.getBoundingClientRect();
      return Math.max(0, Math.min(1, (clientX - rect.left) / rect.width));
    };
    // 进入拖动：屏蔽跳转，仅记录预览位置
    draggingRef.current = true;
    setDragging(true);
    setSeekPreview(pctFromClientX(e.clientX) * duration);
    const onMove = (ev) => {
      if (!draggingRef.current) return;
      // 拖动中：只更新预览，绝不设置 v.currentTime
      setSeekPreview(pctFromClientX(ev.clientX) * duration);
    };
    const onUp = (ev) => {
      draggingRef.current = false;
      setDragging(false);
      // 释放后：执行一次跳转
      const target = pctFromClientX(ev.clientX) * duration;
      setSeekPreview(null);
      if (v) {
        v.currentTime = target;
        // 同步 React 进度，避免 timeupdate 到来前进度条回跳闪烁
        setCurrentTime(target);
      }
      document.removeEventListener('mousemove', onMove);
      document.removeEventListener('mouseup', onUp);
    };
    document.addEventListener('mousemove', onMove);
    document.addEventListener('mouseup', onUp);
  };

  // 鼠标悬浮进度条：仅预览对应位置时间（不改变进度），方便查看后点击跳转
  const onProgressHover = (e) => {
    if (draggingRef.current || !duration) return;
    const bar = e.currentTarget;
    const rect = bar.getBoundingClientRect();
    const pct = Math.max(0, Math.min(1, (e.clientX - rect.left) / rect.width));
    setHovering(true);
    setHoverTime(pct * duration);
  };
  // 移出：仅隐藏提示，保留 hoverTime 使淡出时位置冻结，不回跳到进度条头部
  const onProgressLeave = () => setHovering(false);

  // 竖直音量条：按 Y 坐标计算音量（底部=0，顶部=1），支持点击与拖动
  const setVolumeFromClientY = (clientY) => {
    const v = videoRef.current;
    const bar = volBarRef.current;
    if (!v || !bar) return;
    const rect = bar.getBoundingClientRect();
    const pct = Math.max(0, Math.min(1, (rect.bottom - clientY) / rect.height));
    v.volume = pct;
    v.muted = pct === 0;
  };

  const onVolumeMouseDown = (e) => {
    e.preventDefault();
    e.stopPropagation();
    setVolDrag(true);
    setVolumeFromClientY(e.clientY);
    const onMove = (ev) => setVolumeFromClientY(ev.clientY);
    const onUp = () => {
      setVolDrag(false);
      document.removeEventListener('mousemove', onMove);
      document.removeEventListener('mouseup', onUp);
    };
    document.addEventListener('mousemove', onMove);
    document.addEventListener('mouseup', onUp);
  };

  const toggleMute = () => {
    const v = videoRef.current;
    if (!v) return;
    v.muted = !v.muted;
  };

  const toggleFullscreen = () => {
    const el = stageRef.current;
    if (!el) return;
    if (!document.fullscreenElement) {
      el.requestFullscreen().catch(() => {});
    } else {
      document.exitFullscreen().catch(() => {});
    }
  };

  // 键盘快捷键
  useEffect(() => {
    const isEditable = (el) =>
      !!el &&
      (el.tagName === 'INPUT' ||
        el.tagName === 'TEXTAREA' ||
        el.isContentEditable);

    const onKey = (e) => {
      // Esc 优先：即便焦点落在浮层内部的滑杆/输入框上也要能收起面板
      if (e.key === 'Escape') {
        closePopover();
        return;
      }
      if (isEditable(e.target)) return;
      const v = videoRef.current;
      // 空格：优先拦截，且必须在“视频未就绪”的早退之前。
      // 若焦点残留在某个按钮上（刚点过的播放键/选集卡片等），浏览器默认会在
      // keyup 阶段触发该按钮的 click，并给它加 :focus-visible 高亮——
      // 表现为“按空格反而选中了一个按钮”。这里统一 preventDefault，
      // 把焦点归还 body，再执行播放/暂停。
      if (e.key === ' ' || e.code === 'Space') {
        e.preventDefault();
        const ae = document.activeElement;
        if (ae && ae !== document.body && typeof ae.blur === 'function') {
          ae.blur();
        }
        if (v) togglePlay();
        showControls();
        return;
      }
      if (!v) return;
      switch (e.key) {
        case 'k':
          e.preventDefault();
          togglePlay();
          break;
        case 'ArrowRight':
          v.currentTime = Math.min(duration, v.currentTime + 5);
          break;
        case 'ArrowLeft':
          v.currentTime = Math.max(0, v.currentTime - 5);
          break;
        case 'ArrowUp':
          e.preventDefault();
          v.volume = Math.min(1, v.volume + 0.1);
          break;
        case 'ArrowDown':
          e.preventDefault();
          v.volume = Math.max(0, v.volume - 0.1);
          break;
        case 'f':
          toggleFullscreen();
          break;
        case 'm':
          toggleMute();
          break;
        default:
          break;
      }
      showControls();
    };
    // keyup 兜底：Space 对聚焦按钮的激活发生在 keyup 阶段，这里再拦一次
    const onKeyUp = (e) => {
      if ((e.key === ' ' || e.code === 'Space') && !isEditable(e.target)) {
        e.preventDefault();
      }
    };
    window.addEventListener('keydown', onKey);
    window.addEventListener('keyup', onKeyUp);
    return () => {
      window.removeEventListener('keydown', onKey);
      window.removeEventListener('keyup', onKeyUp);
    };
  }, [duration, togglePlay, showControls, closePopover]);

  // 滚轮换集（常规播放页，无单独按钮）：只在画面区滚轮时切上一集/下一集。
  //   - 事件绑 window（Loading 态下 stage 还没挂载也能用），再按事件目标过滤到 `.pl-left`；
  //   - 右侧信息栏、底部控制条、各类浮层内部滚动一律放过，不换集；
  //   - 推荐页复用本组件时由 RecommendPage 接管滚轮（传 wheelSwitch=false），避免双重触发。
  useEffect(() => {
    if (wheelSwitch === false) return undefined;
    let acc = 0;
    let lockUntil = 0;
    const onWheel = (e) => {
      if (!stageRef.current || !(e.target instanceof Element)) return;
      if (!e.target.closest('.pl-left')) return;
      if (
        e.target.closest(
          '.pl-right, .pl-controls, .pl-desc, .pl-popover, .pl-menu-panel, .pl-vol-panel, .pl-share-panel, [data-popover-root]'
        )
      ) {
        return;
      }
      if (popover || draggingRef.current) return;
      if (!e.deltaY) return;
      const now = Date.now();
      if (now < lockUntil) {
        // 冷却期内仍吞掉滚动，避免连续小步滚动把播放页整体滚起来
        e.preventDefault();
        return;
      }
      if ((acc > 0 && e.deltaY < 0) || (acc < 0 && e.deltaY > 0)) acc = 0; // 反向清零
      acc += e.deltaY;
      if (Math.abs(acc) < 90) return;
      const dir = acc > 0 ? 1 : -1;
      acc = 0;
      lockUntil = now + 650;
      e.preventDefault();
      if (dir > 0) goNext();
      else goPrev();
    };
    window.addEventListener('wheel', onWheel, { passive: false });
    return () => window.removeEventListener('wheel', onWheel);
  }, [wheelSwitch, goNext, goPrev, popover]);

  if (error) {
    return (
      <main className="pl-page">
        <div className="pl-container">
          <div className="pl-player">
            <div className="pl-left">
              <div className="pl-stage">
                <div className="pl-error-overlay">
                  <p>播放页加载失败（{error}）</p>
                  <button
                    type="button"
                    className="pl-retry-btn"
                    onClick={() => setLoadTick((v) => v + 1)}
                  >
                    重试
                  </button>
                </div>
                {stageOverlay}
              </div>
            </div>
          </div>
        </div>
      </main>
    );
  }

  if (!data) {
    return (
      <main className="pl-page">
        <div className="pl-container">
          <div className="pl-player">
            <div className="pl-left">
              <div className="pl-stage">
                <div className="pl-loading">
                  <LogoLoader />
                </div>
                {stageOverlay}
              </div>
            </div>
          </div>
        </div>
      </main>
    );
  }

  const episodes = Array.isArray(data.episodes) ? data.episodes : [];
  const currentEp = episodes.find((e) => e.id === currentEpId) || episodes[0];
  const segments = buildSegments(episodes);
  const curSeg = segments[segIndex] || segments[0];
  // 右箭头：下一组，末组循环回首组（原站 (i+1)%count）
  const onSegNext = () => {
    if (segments.length > 1) setSegIndex((segIndex + 1) % segments.length);
  };
  // 左箭头：上一组；已在首组则把标签条滚回起点（原站同款）
  const onSegPrev = () => {
    if (segIndex > 0) setSegIndex(segIndex - 1);
    else if (segListRef.current) segListRef.current.scrollTo({ left: 0, behavior: 'smooth' });
  };
  const celebrities = Array.isArray(data.celebrities) ? data.celebrities : [];
  const hot = Array.isArray(data.hot) ? data.hot : [];
  const tags = parseTags(data.tags);

  // 评分 / 热度：文案与渲染统一走 SeriesMeta（与详情页 hero 同一真源）
  const social = data.social && typeof data.social === 'object' ? data.social : null;

  // 拖动时使用预览位置，避免进度条随 currentTime 抖动；释放后回到真实进度
  const displayTime = dragging && seekPreview != null ? seekPreview : currentTime;
  const progressPct = duration ? (displayTime / duration) * 100 : 0;
  const bufferedPct = duration ? (buffered / duration) * 100 : 0;
  // 悬浮/拖动提示：悬浮时显示光标位置时间（不改变进度），拖动时显示预览位置时间
  const tipTime = dragging ? displayTime : hoverTime != null ? hoverTime : displayTime;
  const tipPct = duration ? (tipTime / duration) * 100 : 0;
  const showTip = dragging || hovering;

  return (
    <main className="pl-page">
      <div className="pl-container">
        <div className="pl-player">
          {/* 左侧：播放器 */}
          <div className="pl-left">
            <div
              className="pl-stage"
              ref={stageRef}
              onMouseMove={showControls}
            >
              <div className="pl-video-wrap" onClick={togglePlay}>
                <video
                  ref={videoRef}
                  className="pl-video"
                  src={videoSrc}
                  autoPlay
                  playsInline
                  preload="auto"
                />
                {/* 弹幕层：随播放滚动，暂停/seek 联动，设置实时生效；
                    pendingItems = 本地「我发出的待审核弹幕」，由本层立刻上屏（带「我」标记） */}
                <Danmaku
                  videoRef={videoRef}
                  seriesId={seriesId}
                  episodeId={currentEpId}
                  enabled={danmakuPrefs.on}
                  settings={danmakuPrefs}
                  pendingItems={pendingDanmaku}
                />
                {loading && !playError && (
                  <div className="pl-loading">
                    <LogoLoader />
                  </div>
                )}
                {playError && (
                  <div className="pl-error-overlay">
                    <p>{playError}</p>
                    <button
                      type="button"
                      className="pl-retry-btn"
                      onClick={(e) => {
                        e.stopPropagation();
                        // 重试：立即清除待显示/已显示的失败提示并恢复加载态，
                        // 避免旧定时器随后又弹出失败浮层
                        clearPendingError();
                        setPlayError(null);
                        setLoading(true);
                        if (videoRef.current) videoRef.current.load();
                      }}
                    >
                      重试
                    </button>
                  </div>
                )}
                {!playing && !loading && !playError && (
                  <div className="pl-center-play" onClick={togglePlay}>
                    <CenterPlaySvg size={70} />
                  </div>
                )}

                {/* 画面互动浮层（原站右下竖排：收藏/评论/点赞/分享）；清屏时隐藏 */}
                {!cleanScreen && (
                  <div className="pl-social" onClick={(e) => e.stopPropagation()}>
                    {/* 互动图标激活态的极轻渐变（收藏偏黄、点赞偏橙红；渐变幅度很小，肉眼只微微可察） */}
                    <svg width="0" height="0" aria-hidden="true" style={{ position: 'absolute' }}>
                      <defs>
                        <linearGradient id="hg-fav-grad" x1="0" y1="0" x2="0.65" y2="1">
                          <stop offset="0%" stopColor="#ffc53a" />
                          <stop offset="100%" stopColor="#ffa51c" />
                        </linearGradient>
                        <linearGradient id="hg-like-grad" x1="0" y1="0" x2="0.65" y2="1">
                          <stop offset="0%" stopColor="#ff7a3d" />
                          <stop offset="100%" stopColor="#ff4b26" />
                        </linearGradient>
                      </defs>
                    </svg>
                    <Tip label={favOn ? '取消收藏' : '收藏'}>
                      <button
                        type="button"
                        className={'pl-social-btn pl-social-fav' + (favOn ? ' pl-social-btn-on' : '')}
                        aria-label="收藏"
                        aria-pressed={favOn}
                        onClick={onFavorite}
                      >
                        <FavoriteSvg />
                        <span>{fmtCount(epSocial?.favoriteCount ?? coreData?.social?.favoriteCount, '收藏')}</span>
                      </button>
                    </Tip>
                    <Tip label="评论">
                      <button type="button" className="pl-social-btn" aria-label="评论" onClick={onCommentActivate}>
                        <CommentSvg />
                        <span>{fmtCount(epSocial?.reviewCount, '评论')}</span>
                      </button>
                    </Tip>
                    <Tip label={likeOn ? '取消点赞' : '点赞'}>
                      <button
                        type="button"
                        className={'pl-social-btn pl-social-like' + (likeOn ? ' pl-social-btn-on' : '')}
                        aria-label="点赞"
                        aria-pressed={likeOn}
                        onClick={onLike}
                      >
                        <LikeSvg />
                        <span>{fmtCount(epSocial?.likeCount, '点赞')}</span>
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
                          onClick={() => { togglePopover('share'); setShareStatus(null); }}
                        >
                          <ShareSvg />
                          <span>分享</span>
                        </button>
                      </Tip>
                      {popover === 'share' && (
                        <Popover className="pl-share-panel" role="group" aria-label="分享当前剧集">
                          <div className="pl-share-title">分享当前剧集</div>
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
                )}

                {/* 控制栏（左区：播放/下一集/时间；右区：清屏/弹幕/画质/倍速/音量/全屏，对齐原站排布） */}
                <div
                  className={'pl-controls' + (controlsVisible ? ' pl-controls-show' : '')}
                  onClick={(e) => e.stopPropagation()}
                >
                  {/* 进度条 */}
                  <div
                    className={'pl-progress' + (dragging ? ' pl-progress-dragging' : '')}
                    onMouseDown={onProgressMouseDown}
                    onMouseMove={onProgressHover}
                    onMouseLeave={onProgressLeave}
                    role="slider"
                    aria-label="播放进度"
                    aria-valuemin={0}
                    aria-valuemax={Math.round(duration) || 0}
                    aria-valuenow={Math.round(displayTime) || 0}
                  >
                    <div className="pl-progress-bg" />
                    <div className="pl-progress-buffered" style={{ width: `${bufferedPct}%` }} />
                    <div className="pl-progress-played" style={{ width: `${progressPct}%` }} />
                    <div
                      className="pl-progress-thumb"
                      style={{ left: `${progressPct}%`, opacity: showTip ? 1 : undefined }}
                    />
                    {/* 悬浮/拖动预览时间提示：跟随光标或拖动位置 */}
                    <div
                      className="pl-progress-tip"
                      style={{ left: `${tipPct}%`, opacity: showTip ? 1 : 0 }}
                    >
                      {fmtTime(tipTime)}
                    </div>
                  </div>

                  <div className="pl-controls-row">
                    <button type="button" className="pl-ctrl-btn" onClick={togglePlay} aria-label={playing ? '暂停' : '播放'}>
                      {playing ? <PauseSvg size={32} /> : <PlaySvg size={32} />}
                    </button>

                    <Tip label="下一集">
                      <button type="button" className="pl-ctrl-btn pl-next-btn" onClick={goNext} aria-label="下一集">
                        <NextSvg size={32} />
                      </button>
                    </Tip>

                    <span className="pl-time">
                      {fmtTime(displayTime)} / {fmtTime(duration)}
                    </span>

                    {/* 发弹幕：控制栏内的小号圆角输入框（与评论/搜索框同语汇，无发送按钮，回车发送）；
                        未登录时点输入框即唤起登录弹窗；发送位置=当前播放进度 */}
                    {danmakuPrefs.on && (
                      <div className="pl-dm-composer" onClick={(e) => e.stopPropagation()}>
                        <input
                          className="pl-dm-input"
                          value={danmakuText}
                          maxLength={50}
                          placeholder={isLoggedIn() ? '发条弹幕…' : '登录后发弹幕…'}
                          aria-label="发弹幕"
                          onFocus={() => { if (!isLoggedIn()) requireLogin('发送弹幕'); }}
                          onChange={(e) => setDanmakuText(e.target.value.slice(0, 50))}
                          onKeyDown={(e) => {
                            if (e.key === 'Enter') {
                              e.preventDefault();
                              sendDanmaku();
                            }
                          }}
                        />
                      </div>
                    )}

                    <div className="pl-spacer" />

                    {/* 右侧控制区（原站 .xg-right-grid：右区间距 32px） */}
                    <div className="pl-controls-right">

                    {/* 清屏开关（严格复刻原站 pc-_NbR8c：[滑轨]清屏，role=switch；
                        开启隐藏右下互动浮层并强制关弹幕，侧栏保持原状；点击阻止冒泡避免误触播放） */}
                    <button
                      type="button"
                      className="pl-clean-switch"
                      role="switch"
                      aria-checked={cleanScreen}
                      aria-label={cleanScreen ? '退出清屏' : '开启清屏'}
                      data-testid="player-clean-screen-switch"
                      onClick={(e) => { e.stopPropagation(); toggleCleanScreen(); }}
                    >
                      <span className="pl-clean-track" aria-hidden="true" />
                      清屏
                    </button>

                    {/* 弹幕开关 + 设置 */}
                    <div className="pl-menu pl-danmaku-ctrl" data-popover-root>
                      <Tip label={danmakuPrefs.on ? '关闭弹幕' : '开启弹幕'}>
                        <button
                          type="button"
                          className="pl-ctrl-btn pl-danmaku-btn"
                          aria-label={danmakuPrefs.on ? '关闭弹幕' : '开启弹幕'}
                          aria-pressed={danmakuPrefs.on}
                          onClick={() => setDanmakuPrefs((p) => ({ ...p, on: !p.on }))}
                        >
                          <DanmakuSvg enabled={danmakuPrefs.on} />
                        </button>
                      </Tip>
                      <Tip label="弹幕设置">
                        <button
                          type="button"
                          className="pl-ctrl-btn pl-danmaku-settings-btn"
                          aria-label="弹幕设置"
                          aria-expanded={popover === 'danmaku'}
                          data-popover-trigger
                          onClick={() => togglePopover('danmaku')}
                        >
                          <svg viewBox="0 0 20 20" width="16" height="16" fill="none" aria-hidden="true">
                            <path d="M3 6h14M3 14h14" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round" />
                            <circle cx="8" cy="6" r="2.4" fill="#121212" stroke="currentColor" strokeWidth="1.7" />
                            <circle cx="13" cy="14" r="2.4" fill="#121212" stroke="currentColor" strokeWidth="1.7" />
                          </svg>
                        </button>
                      </Tip>
                      {popover === 'danmaku' && (
                        <Popover className="pl-menu-panel pl-danmaku-panel">
                          <div className="pl-danmaku-row">
                            <span className="pl-danmaku-label">不透明度</span>
                            <input
                              type="range"
                              className="pl-danmaku-range"
                              min={0}
                              max={100}
                              step={1}
                              value={danmakuPrefs.opacity}
                              aria-label="弹幕不透明度"
                              onChange={(e) => setDanmakuPrefs((p) => ({ ...p, opacity: Number(e.target.value) }))}
                            />
                            <span className="pl-danmaku-value">{danmakuPrefs.opacity}%</span>
                          </div>
                          <div className="pl-danmaku-row">
                            <span className="pl-danmaku-label">显示区域</span>
                            <div className="pl-danmaku-seg">
                              {[[0.25, '1/4'], [0.5, '1/2'], [0.75, '3/4'], [1, '全屏']].map(([v, label]) => (
                                <button
                                  type="button"
                                  key={v}
                                  className={'pl-danmaku-opt' + (danmakuPrefs.area === v ? ' pl-danmaku-opt-active' : '')}
                                  onClick={() => setDanmakuPrefs((p) => ({ ...p, area: v }))}
                                >
                                  {label}
                                </button>
                              ))}
                            </div>
                          </div>
                          <div className="pl-danmaku-row">
                            <span className="pl-danmaku-label">弹幕速度</span>
                            <div className="pl-danmaku-seg">
                              {[['slow', '慢'], ['normal', '中'], ['fast', '快']].map(([v, label]) => (
                                <button
                                  type="button"
                                  key={v}
                                  className={'pl-danmaku-opt' + (danmakuPrefs.speed === v ? ' pl-danmaku-opt-active' : '')}
                                  onClick={() => setDanmakuPrefs((p) => ({ ...p, speed: v }))}
                                >
                                  {label}
                                </button>
                              ))}
                            </div>
                          </div>
                        </Popover>
                      )}
                    </div>

                    {/* 画质（原站 xgplayer-pc-textbtn：文字按钮显示当前档位 + 右对齐菜单） */}
                    <div className="pl-menu" data-popover-root>
                      <button
                        type="button"
                        className="pl-ctrl-btn pl-text-btn"
                        aria-label="画质"
                        aria-expanded={popover === 'quality'}
                        data-popover-trigger
                        onClick={() => togglePopover('quality')}
                      >
                        {quality || '画质'}
                      </button>
                      {popover === 'quality' && (
                        <Popover className="pl-menu-panel pl-menu-panel-quality" role="menu">
                          {qualities.map((q) => (
                            <button
                              type="button"
                              key={q.key}
                              role="menuitemradio"
                              aria-checked={q.key === quality}
                              className="pl-menu-item"
                              onClick={() => { setQuality(q.key); closePopover(); }}
                            >
                              <span className="pl-menu-item-label">{q.label}</span>
                            </button>
                          ))}
                        </Popover>
                      )}
                    </div>

                    {/* 倍速（原站文案固定为「倍速」，菜单项 3.0x→0.75x） */}
                    <div className="pl-menu" data-popover-root>
                      <button
                        type="button"
                        className="pl-ctrl-btn pl-text-btn"
                        aria-label="倍速"
                        aria-expanded={popover === 'speed'}
                        data-popover-trigger
                        onClick={() => togglePopover('speed')}
                      >
                        倍速
                      </button>
                      {popover === 'speed' && (
                        <Popover className="pl-menu-panel" role="menu">
                          {SPEED_MENU.map((s) => (
                            <button
                              type="button"
                              key={s}
                              role="menuitemradio"
                              aria-checked={s === rate}
                              className="pl-menu-item"
                              onClick={() => { setRate(s); closePopover(); }}
                            >
                              <span className="pl-menu-item-label">{fmtSpeed(s)}</span>
                            </button>
                          ))}
                        </Popover>
                      )}
                    </div>

                    {/* 音量（悬浮竖直滑块：上方数值 + 120px 橙色轨道 + 白色圆头，对齐原版） */}
                    <div
                      className="pl-volume"
                      data-popover-root
                      onMouseEnter={enterVolume}
                      onMouseLeave={leaveVolume}
                    >
                      <button type="button" className="pl-ctrl-btn" onClick={toggleMute} aria-label={muted ? '取消静音' : '静音'} data-popover-trigger>
                        {muted || volume === 0 ? <VolumeMuteSvg /> : <VolumeSvg />}
                      </button>
                      <Popover
                        className={'pl-vol-panel' + (popover === 'volume' ? ' pl-vol-panel-show' : '')}
                        aria-hidden={popover === 'volume' ? undefined : 'true'}
                      >
                        <div className="pl-vol-value">
                          {Math.round((muted ? 0 : volume) * 100)}
                        </div>
                        <div
                          className="pl-vol-bar"
                          ref={volBarRef}
                          onMouseDown={onVolumeMouseDown}
                          role="slider"
                          aria-label="音量"
                          aria-valuemin={0}
                          aria-valuemax={100}
                          aria-valuenow={Math.round((muted ? 0 : volume) * 100)}
                        >
                          <div
                            className="pl-vol-fill"
                            style={{ height: `${(muted ? 0 : volume) * 100}%` }}
                          >
                            <span className="pl-vol-thumb" />
                          </div>
                        </div>
                      </Popover>
                    </div>

                    <button type="button" className="pl-ctrl-btn" onClick={toggleFullscreen} aria-label={isFullscreen ? '退出全屏' : '全屏'}>
                      {isFullscreen ? <FullscreenExitSvg /> : <FullscreenSvg />}
                    </button>
                    </div>
                  </div>
                </div>
              </div>

            </div>
            {/* 页面级浮层（推荐窗口的「上一个 / 下一个」切换按钮）；播放页不传即不渲染。
                清屏同样要把它清掉：清屏语义是「画面上只剩视频」，任何覆盖画面的浮层都应消失 */}
            {!cleanScreen && stageOverlay}
          </div>

          {/* 右侧：信息栏（清屏时不收起，与原站一致：清屏只隐藏画面浮层+关弹幕） */}
          <aside className="pl-right">
            <div className="pl-sidebar">
              {/* 详情 / 评论 双 Tab（原站播放页侧栏同款） */}
              <div className="pl-side-tabs" role="tablist" aria-label="播放页侧栏">
                <button
                  type="button"
                  role="tab"
                  aria-selected={sidebarTab === 'detail'}
                  className={'pl-side-tab' + (sidebarTab === 'detail' ? ' pl-side-tab-active' : '')}
                  onClick={() => setSidebarTab('detail')}
                >
                  详情
                </button>
                <button
                  type="button"
                  role="tab"
                  aria-selected={sidebarTab === 'comments'}
                  className={'pl-side-tab' + (sidebarTab === 'comments' ? ' pl-side-tab-active' : '')}
                  onClick={() => setSidebarTab('comments')}
                >
                  评论
                </button>
              </div>
              {sidebarTab === 'detail' && (
              <>
              {/* 顶部：封面 + 标题 + 标签 */}
              <div className="pl-top">
                <div className="pl-cover-box">
                  <img className="pl-cover" src={data.cover} alt={data.title} />
                </div>
                <div className="pl-top-right">
                  <h1 className="pl-title">{data.title}</h1>
                  {hasMetrics(social) && (
                    <div className="pl-metrics" aria-label="剧评分和热度">
                      <ScoreChip social={social} className="pl-metric-score" />
                      <HeatLabel social={social} className="pl-metric-heat" />
                    </div>
                  )}
                  {tags.length > 0 && (
                    <div className="pl-tags">
                      {tags.map((t) => (
                        <span className="hg-tag hg-tag--lg pl-tag" key={t}>{t}</span>
                      ))}
                    </div>
                  )}
                </div>
              </div>

              {/* 简介 */}
              {data.description && (
                <div className="pl-section">
                  <div className="pl-section-header">简介</div>
                  <div className="pl-desc-box">
                    <p className={'pl-desc' + (descOpen ? ' pl-desc-open' : '')}>
                      {data.description}
                    </p>
                    <button
                      type="button"
                      className="pl-desc-toggle"
                      onClick={() => setDescOpen((v) => !v)}
                    >
                      {descOpen ? '收起' : '展开'}
                    </button>
                  </div>
                </div>
              )}

              {/* 演员 */}
              {celebrities.length > 0 && (
                <div className="pl-section">
                  <div className="pl-actors">
                    {celebrities.slice(0, 8).map((c) => (
                      <PlayerActorCell
                        key={c.id || c.name}
                        actor={c}
                        onOpenCharacter={onOpenCharacter}
                      />
                    ))}
                  </div>
                </div>
              )}

              {/* 选集 */}
              {episodes.length > 0 && (
                <div className="pl-section">
                  <div className="pl-section-header">选集</div>
                  {segments.length > 1 && (
                    <div className="pl-segments">
                      {showLeftArrow && (
                        <button
                          type="button"
                          aria-label="上一组选集"
                          className="pl-seg-arrow pl-seg-arrow-left"
                          onClick={onSegPrev}
                        >
                          <svg width="16" height="16" viewBox="0 0 16 16" fill="none" aria-hidden="true">
                            <path d="M10 3L5 8L10 13" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round" />
                          </svg>
                        </button>
                      )}
                      <div className="pl-seg-list" ref={segListRef}>
                        {segments.map((seg, i) => (
                          <button
                            type="button"
                            key={seg.label}
                            className={'pl-seg' + (i === segIndex ? ' pl-seg-active' : '')}
                            onClick={() => setSegIndex(i)}
                          >
                            {seg.label}
                          </button>
                        ))}
                      </div>
                      <button
                        type="button"
                        aria-label="下一组选集"
                        className="pl-seg-arrow pl-seg-arrow-right"
                        onClick={onSegNext}
                      >
                        <svg width="16" height="16" viewBox="0 0 16 16" fill="none" aria-hidden="true">
                          <path d="M6 3L11 8L6 13" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round" />
                        </svg>
                      </button>
                    </div>
                  )}
                  <div className="pl-episodes">
                    {curSeg?.episodes.map((ep) => {
                      const active = ep.id === currentEpId;
                      return (
                        <Tip label={`第${ep.number}集`} key={ep.id}>
                          <button
                            type="button"
                            className={
                              'pl-episode' +
                              (active ? ' pl-episode-active' : '')
                            }
                            onClick={() => selectEpisode(ep)}
                            onMouseEnter={() => prefetchQualities(ep.id)}
                          >
                            <span className={'pl-episode-text' + (active ? ' pl-episode-text-active' : '')}>
                              {ep.number}
                            </span>
                            {active && <img className="pl-playing" src={playingIcon} alt="正在播放" />}
                          </button>
                        </Tip>
                      );
                    })}
                  </div>
                </div>
              )}

              {/* 为你推荐 */}
              {hot.length > 0 && (
                <div className="pl-section">
                  <div className="pl-section-header">为你推荐</div>
                  <div className="pl-card-list">
                    {hot.map((it) => (
                      <RecCard key={it.id} item={it} onOpen={onOpen} />
                    ))}
                  </div>
                </div>
              )}
              </>
              )}
              {sidebarTab === 'comments' && (
                <div className="pl-comments">
                  {/* 原站「评论」页签无可见标题，列表直接接在页签条下方 */}
                  {epComments.error && !epComments.items.length ? (
                    <div className="pl-comments-status" role="status">
                      本集评论暂时无法加载
                      <button
                        type="button"
                        className="pl-retry-btn"
                        onClick={() => setCommentsTick((v) => v + 1)}
                      >
                        重试
                      </button>
                    </div>
                  ) : epComments.loading && !epComments.items.length ? (
                    <div className="pl-comments-list">
                      <CommentSkeleton />
                      <CommentSkeleton />
                      <CommentSkeleton />
                    </div>
                  ) : epComments.items.length || pendingComments.length ? (
                    <div className="pl-comments-list">
                      {/* 我发出的、仍在审核的评论：置顶展示 + 「审核中」标记（本地台账，
                          公开列表出现同 id 后自动移除，改由下方官方条目展示） */}
                      {pendingComments.map((p) => (
                        <article className="pl-comment pl-comment-mine" key={`mine-${p.id || ''}-${p.createdAt}-${p.content.slice(0, 8)}`}>
                          <div className="pl-comment-author">
                            <span className="pl-comment-avatar pl-comment-avatar-empty" aria-hidden="true" />
                            <span className="pl-comment-name">我</span>
                          </div>
                          <p className="pl-comment-text">
                            <EmojiText text={p.content} />
                          </p>
                          <div className="pl-comment-actions">
                            <time className="pl-comment-time">{fmtWallTime(p.createdAt)}</time>
                            <span className="pl-reply-badge pl-comment-badge">审核中</span>
                          </div>
                        </article>
                      ))}
                      {epComments.items.map((r) => (
                        <PlayerCommentItem
                          key={r.id}
                          review={r}
                          seriesId={seriesId}
                          episodeId={currentEpId}
                          onToast={showToast}
                        />
                      ))}
                    </div>
                  ) : (
                    <div className="pl-comments-status" role="status">还没有评论</div>
                  )}
                  {epComments.hasMore && (
                    <button
                      type="button"
                      className="pl-comments-more"
                      disabled={epComments.loading}
                      onClick={loadMoreComments}
                    >
                      {epComments.loading ? '加载中…' : '展开更多评论'}
                    </button>
                  )}
                  {/* 整剧热评已去掉：原站播放页「评论」页签只有本集评论，不混入整剧热评 */}
                </div>
              )}
            </div>
            {/* 发表评论：固定在侧栏底部；输入框展开后走官方评论接口真写 */}
            {sidebarTab === 'comments' && (
              <div className="pl-comments-footer">
                {composerOpen ? (
                  <div className="pl-composer">
                    <CommentEditor
                      ref={composerRef}
                      value={composerText}
                      onChange={setComposerText}
                      maxLength={500}
                      placeholder="说点什么…"
                      autoFocus
                      onSend={sendComment}
                      onEscape={() => setComposerOpen(false)}
                    />
                    <div className="pl-composer-actions">
                      <EmojiPicker onPick={insertComposerEmoji} />
                      <span className="pl-composer-count">{composerText.length}/500</span>
                      <button
                        type="button"
                        className="pl-composer-cancel"
                        onClick={() => setComposerOpen(false)}
                        disabled={composerSending}
                      >
                        取消
                      </button>
                      <button
                        type="button"
                        className="pl-composer-send"
                        onClick={sendComment}
                        disabled={composerSending || !composerText.trim()}
                      >
                        {composerSending ? '发送中…' : '发送'}
                      </button>
                    </div>
                  </div>
                ) : (
                  <button
                    type="button"
                    className="pl-comment-input"
                    onClick={() => {
                      if (!requireLogin('发表评论')) return;
                      setComposerOpen(true);
                    }}
                  >
                    说点什么…
                  </button>
                )}
              </div>
            )}
          </aside>
        </div>
      </div>
      {/* 播放页轻提示（登录占位/复制成功等） */}
      {toast && <div className="pl-toast" role="status">{toast}</div>}
    </main>
  );
}

// 推荐卡片（同系列 / 为你推荐 共用）
function RecCard({ item, onOpen }) {
  const tags = parseTags(item.tags).slice(0, 3);
  return (
    <a className="pl-card" href="#" onClick={(e) => { e.preventDefault(); onOpen && onOpen(item.id); }}
      onMouseEnter={() => prefetchDetail(item.id)} onMouseLeave={() => cancelPrefetch(item.id)}>
      <div className="pl-card-cover-box">
        <img className="pl-card-cover" src={item.cover} alt={item.title} loading="lazy" />
        {item.badge && <span className="pl-card-badge">{item.badge}</span>}
      </div>
      <p className="pl-card-title">{item.title}</p>
      {tags.length > 0 && (
        <div className="pl-card-tags">
          {tags.map((t, i) => (
            <span className="hg-tag hg-tag--mini pl-card-tag" key={i}>{t}</span>
          ))}
        </div>
      )}
    </a>
  );
}

// 播放页右侧「演员」格：头像 → 小药丸「＋关注」→ 姓名 → 角色。
// 药丸刻意做得很小，并上提压在头像下沿之上（允许覆盖头像一小块），目的是一眼能看到、但不抢姓名。
// 关注是「本机关注」（见 src/actorFollow.js：官方网页端没有演员关注接口），
// 因此药丸只是本机状态，点击时 stopPropagation，避免连带触发整格的「打开演员页」。
function PlayerActorCell({ actor, onOpenCharacter }) {
  const id = String(actor?.id || '');
  const [followed, setFollowed] = useState(() => (id ? isActorFollowed(id) : false));

  useEffect(() => {
    if (!id) return undefined;
    setFollowed(isActorFollowed(id));
    return onActorFollowChange(() => setFollowed(isActorFollowed(id)));
  }, [id]);

  const clickable = !!(id && onOpenCharacter);
  const onToggleFollow = (e) => {
    e.stopPropagation();
    if (!id) return;
    setFollowed(
      toggleActorFollow({ id, name: actor.name, avatar: actor.avatar, role: actor.role }),
    );
  };

  return (
    <div
      className={'pl-actor' + (clickable ? ' pl-actor-clickable' : '')}
      onClick={clickable ? () => onOpenCharacter(id) : undefined}
      role={clickable ? 'button' : undefined}
      tabIndex={clickable ? 0 : undefined}
      aria-label={clickable ? actor.name : undefined}
      onKeyDown={
        clickable
          ? (e) => {
              if (e.key === 'Enter' || e.key === ' ') {
                e.preventDefault();
                onOpenCharacter(id);
              }
            }
          : undefined
      }
    >
      <div className="pl-avatar-box">
        {actor.avatar ? (
          <img className="pl-avatar" src={actor.avatar} alt={actor.name} />
        ) : (
          <span className="pl-avatar pl-avatar-empty" />
        )}
      </div>
      {id && (
        <div className="pl-actor-follow">
          <Tip label={followed ? '已关注（本机记录）' : '关注该演员（本机记录）'}>
            <button
              type="button"
              className={'pl-follow-pill' + (followed ? ' pl-follow-pill-on' : '')}
              aria-pressed={followed}
              onClick={onToggleFollow}
            >
              {followed ? '已关注' : '＋关注'}
            </button>
          </Tip>
        </div>
      )}
      <div className="pl-actor-name">{actor.name}</div>
      {actor.role && <div className="pl-actor-role">{actor.role}</div>}
    </div>
  );
}
