// 平台判定：以 Electron 运行时 UA 为权威依据（Electron 渲染进程 UA 必含 "Electron/"）。
// window.hgWin（preload 桥）只是能力接口，不是平台判据——preload 加载/执行失败时
// 应用绝不能静默降级成“网页版模式”（窗口三键消失、播放回退应用内路由等）。
// 网页版行为只允许出现在真正的纯浏览器里（UA 无 Electron 且无桥）。
// macOS 下窗口使用系统原生红绿灯（main.js: titleBarStyle 'hidden'），自绘窗口三键隐藏，
// 标题栏左侧需留出避让区，故在 <html> 上打 is-mac 标记供 CSS 使用。
const UA = typeof navigator !== 'undefined' ? navigator.userAgent : '';
const UA_ELECTRON = /\bElectron\//.test(UA);
const HAS_BRIDGE = typeof window !== 'undefined' && !!window.hgWin;

export const IS_ELECTRON = HAS_BRIDGE || UA_ELECTRON;

// 在 Electron 里运行却拿不到桥 = preload 故障：显式报错，保持桌面模式，绝不按网页版跑
if (UA_ELECTRON && !HAS_BRIDGE) {
  console.error(
    '[platform] 检测到 Electron 运行时但 window.hgWin 桥缺失：preload 加载或执行失败。' +
      '应用仍按桌面模式运行（禁止降级网页版），请检查窗口 webPreferences.preload 配置与 preload.js。'
  );
}

// macOS 判定：优先用桥上报的 platform；桥缺失时退回 UA（Electron mac 渲染 UA 含 Macintosh）
export const IS_MAC =
  IS_ELECTRON &&
  (HAS_BRIDGE ? window.hgWin.platform === 'darwin' : /\bMacintosh\b/.test(UA));

if (typeof document !== 'undefined' && IS_MAC) {
  document.documentElement.classList.add('is-mac');
}

// macOS 隐藏标题栏后，双击标题栏空白处切换最大化（对齐系统原生行为）。
// 交互元素（输入框/按钮/链接/下拉）上的双击不触发，避免误操作。
export function macTitleBarDoubleClick(e) {
  if (!IS_MAC) return;
  const target = e && e.target;
  if (target && typeof target.closest === 'function') {
    if (target.closest('input, textarea, button, a, select, .pc-dropdown-menu')) return;
  }
  if (window.hgWin && window.hgWin.toggleMaximize) window.hgWin.toggleMaximize();
}