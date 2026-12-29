// 全局交互态管理（窗口生命周期 × 瞬态 UI 的统一收口）。
//
// 从 Tooltip.jsx 抽出：Tooltip 只是消费方之一，下拉/菜单等其它瞬态 UI 也可
// 通过 registerCleanup 注册自己的清理回调，统一受生命周期与前置关闭管理。
//
// 职责边界：
// - 本模块（渲染侧）：抑制态、生命周期同步清理、动作前置关闭、指针/键盘活跃判定。
//   清理一律 flushSync 同步移除 DOM——窗口最小化/失焦后渲染进程被挂起，异步 setState
//   的移除会被推迟到窗口恢复，造成切回瞬间残留。
// - CSS :hover 的"真值恢复"不在渲染侧 hack：由主进程在窗口 restore/show 时按真实 OS
//   光标注入一次 mouseMove（main.js attachHoverTruth），让 Chromium 自行重算悬停并派发
//   正确的 mouseleave/enter。渲染侧仅在恢复可见瞬间短暂禁用过渡（hg-hover-clearing），
//   使高亮变化瞬时、无动画。
import { flushSync } from 'react-dom';

const MOVE_THRESHOLD = 3; // px：位移超过该阈值才认为是真实移动

let suppressed = false;
let suppressX = null;
let suppressY = null;
let lastX = null;
let lastY = null;
const cleanups = new Set();
let installed = false;
let hoverGateTimer = null;

// 注册瞬态 UI 的清理回调，返回注销函数
export function registerCleanup(cb) {
  cleanups.add(cb);
  return () => cleanups.delete(cb);
}

function runCleanups() {
  cleanups.forEach((cb) => {
    try {
      cb();
    } catch (_) {
      /* 单个实例异常不影响其它 */
    }
  });
}

export function isSuppressed() {
  return suppressed;
}

// 解除抑制（指针真实移动 / 离开宿主 / 键盘活跃时调用）
export function arm() {
  suppressed = false;
}

// 指针是否自抑制以来真实移动过（坐标变化超过阈值）
export function pointerMovedSinceSuppress(e) {
  if (!e || typeof e.clientX !== 'number' || typeof e.clientY !== 'number') return false;
  if (suppressX == null || suppressY == null) return false;
  return (
    Math.abs(e.clientX - suppressX) > MOVE_THRESHOLD ||
    Math.abs(e.clientY - suppressY) > MOVE_THRESHOLD
  );
}

// 动作前置关闭（统一入口）：在会改变窗口/页面的业务动作执行前调用，
// 同步（无动画、不等 React 下一帧）清掉全部瞬态 UI 并进入抑制。
// Tip 宿主的 onClickCapture 自动调用；程序化动作也可显式调用。
export function dismissNow() {
  suppressed = true;
  suppressX = lastX;
  suppressY = lastY;
  flushSync(runCleanups);
}

// 生命周期兜底：同步清理并抑制
function suppressAll() {
  suppressed = true;
  suppressX = lastX;
  suppressY = lastY;
  flushSync(runCleanups);
}

// 恢复可见瞬间禁用过渡：主进程注入 mouseMove 引发的高亮掉落/重算瞬时完成（无动画）。
// 短暂保持后移除，不影响正常交互动效。
function pulseHoverGate() {
  if (typeof document === 'undefined') return;
  const root = document.documentElement;
  root.classList.add('hg-hover-clearing');
  clearTimeout(hoverGateTimer);
  hoverGateTimer = setTimeout(() => root.classList.remove('hg-hover-clearing'), 160);
}

function install() {
  if (installed || typeof window === 'undefined') return;
  installed = true;

  // 窗口生命周期变化：同步清空并抑制，避免切回时补发的陈旧 hover 复活瞬态 UI
  const onLifecycle = () => suppressAll();
  window.addEventListener('blur', onLifecycle);
  window.addEventListener('focus', () => {
    suppressAll();
    pulseHoverGate();
  });
  window.addEventListener('resize', onLifecycle);
  window.addEventListener('pagehide', onLifecycle);
  document.addEventListener('visibilitychange', () => {
    suppressAll();
    if (document.visibilityState === 'visible') pulseHoverGate();
  });

  // 交互 / 位移：只隐藏（定位已失效），不进入抑制
  const onDismiss = () => runCleanups();
  window.addEventListener('scroll', onDismiss, true);
  window.addEventListener('wheel', onDismiss, { passive: true, capture: true });
  document.addEventListener('mousedown', onDismiss, true);
  document.addEventListener('touchstart', onDismiss, true);

  // 记录指针位置；抑制后指针真实移动则解除
  document.addEventListener(
    'mousemove',
    (e) => {
      lastX = e.clientX;
      lastY = e.clientY;
      if (suppressed && pointerMovedSinceSuppress(e)) arm();
    },
    true
  );

  // 键盘操作（Tab 等）视为活跃操作，解除抑制
  document.addEventListener('keydown', () => arm(), true);
}

install();