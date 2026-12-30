// HongguoTV 桌面版 —— 无边框主窗口 + 自定义窗口控制（IPC）
// 加载逻辑：VITE_DEV_SERVER_URL 存在时加载 Vite dev server；否则加载 dist 构建产物
const { app, BrowserWindow, ipcMain, shell, screen, clipboard, session, nativeTheme } = require('electron');
const path = require('path');
const fs = require('fs');
const { spawn } = require('child_process');
const { SettingsStore } = require('./settings-store.js');

// ===== 应用级单实例（进程级）=====
// 必须和文末「窗口级单实例」（isWindowAlive / bringToFront）区分开，两者缺一不可：
//   · 窗口级：只保证「同一个进程内」同类型窗口唯一（主窗口一个、播放窗口一个）；
//   · 应用级（本段）：保证「同一份 userData」只有一个应用进程。
// 缺了本段时的真实故障：再双击一次图标会拉起**第二个应用进程**，它有一整套自己的
// 窗口引用（win/playerWin 都是 null），于是又建一个主窗口 —— 这就是「启动两次出现两个
// 主窗口」的根因；两个进程还会各自拉起一个后端，互相抢端口、各写一份数据。
// 抢锁失败的进程立即退出，并通过 'second-instance' 把「再次启动」的意图交给已有实例，
// 由它把主窗口还原、前置、聚焦（等价于用户期望的「不重复打开，只聚焦当前主窗口」）。
const hasSingleInstanceLock = app.requestSingleInstanceLock();
if (!hasSingleInstanceLock) {
  app.quit();
  // CommonJS 模块顶层 return 合法：第二个进程不再注册 IPC、不再拉起后端、不再建窗。
  // 注意此后所有代码都只在「抢到锁的那个进程」里执行。
  return;
}

// 注意：不要禁用硬件加速。官方视频流为 HEVC (bytevc1)，Chromium 在 Windows 上依赖
// GPU/平台硬解 HEVC；禁用硬件加速会导致播放黑屏、只有声音没有画面、偶发播放失败。

// 桌面端放开自动播放限制：播放窗口打开/换集后无需用户手势即可自动起播
app.commandLine.appendSwitch('autoplay-policy', 'no-user-gesture-required');

let win = null;          // 主窗口
let playerWin = null;    // 独立播放窗口
let recommendWin = null; // 独立推荐窗口（与播放窗口同一套外壳的推荐页）
let settingsWin = null;  // 设置窗口（独立窗口，侧边栏导航）
let settingsStore = null; // 设置持久化（userData/settings.json）
let mainPlaying = false;  // 主窗口内正在播放（单窗口模式下关窗确认的拦截依据）
let lastPlayerCurrent = null; // 播放窗口上报的「当前正在播放的剧集 + 进度」，供开关切换时接管
let lastMainCurrent = null;   // 主窗口上报的「当前正在播放的剧集 + 进度」，切回独立窗口时接力
let lastRecommendCurrent = null; // 推荐窗口上报的「当前正在看的那一部」，收回主窗口时接力
let allowMainClose = false; // 关闭确认弹窗“确认关闭”后置位，跳过 close 拦截
let closeAllPending = false;     // 关闭确认流程进行中：两窗口都暂存，待确认后统一关闭
let mainCloseReceived = false;   // 本次关闭流程中主窗口是否已收到 close（区分「一键关闭全部」与「单独关播放窗」）
let playerAloneClosing = false;  // 单独关闭播放窗口（非一键全部）的放行标记
let onTopWatchdog = null;        // 主窗口临时置顶的看门狗定时器（超时自动撤销置顶）
let backendChild = null;  // 打包模式下随应用拉起的后端子进程

const isMac = process.platform === 'darwin';

// ===== 主题（深色 / 浅色）=====
// 主进程是主题的唯一事实源：落盘在 settings.json 的 appearance.theme。
// 1) 建窗前把窗口底色设成对应主题色，避免首帧白/黑闪；
// 2) 通过 additionalArguments 把主题名塞给 preload，页面在首帧前就能挂上 html[data-theme]；
// 3) 切换时对所有存活窗口 setBackgroundColor + 广播 settings:changed，渲染层各自换 data-theme。
const THEME_BG = {
  dark: { main: '#131414', player: '#121212', settings: '#17181a', login: '#131414' },
  light: { main: '#f2f3f5', player: '#f2f3f5', settings: '#f7f8fa', login: '#f2f3f5' }
};
// 每个窗口属于哪一类（背景色按类取），弱引用，窗口销毁后自动释放
const windowKind = new WeakMap();

function normalizeTheme(value) {
  return value === 'light' ? 'light' : 'dark';
}

function currentTheme() {
  try {
    return normalizeTheme(ensureSettingsStore().get().appearance.theme);
  } catch (_) {
    return 'dark';
  }
}

function themeBg(kind) {
  const palette = THEME_BG[currentTheme()] || THEME_BG.dark;
  return palette[kind] || palette.main;
}

function paintWindow(window, theme) {
  if (!window || window.isDestroyed()) return;
  const palette = THEME_BG[normalizeTheme(theme)] || THEME_BG.dark;
  const kind = windowKind.get(window) || 'main';
  try {
    window.setBackgroundColor(palette[kind] || palette.main);
  } catch (_) {}
}

// 主题真正落地：系统层（滚动条 / 原生控件 / macOS 红绿灯 hover）与所有窗口底色一起换
function applyTheme(theme) {
  const next = normalizeTheme(theme);
  try {
    nativeTheme.themeSource = next;
  } catch (_) {}
  for (const w of BrowserWindow.getAllWindows()) paintWindow(w, next);
}

// 窗口基础配置（主窗口 / 播放窗口共用）：
// - Windows / Linux：无边框（frame: false）+ 自绘右上三键窗口控制
// - macOS：保留系统窗口框架但隐藏标题栏（titleBarStyle: 'hidden'），
//   左上由系统提供「红绿灯」按钮与原生双击最大化；自绘三键在渲染层隐藏
//   （见 src/components/WindowControls.jsx），标题栏左侧留出避让区（nav.css / player.css）。
//   自绘三键无法还原 macOS 红绿灯的原生交互（悬浮展开图标、全屏并入等），故直接复用原生。
function baseWindowOptions({
  width,
  height,
  minWidth,
  minHeight,
  backgroundColor,
  titleBarHeight = 64
}) {
  const opts = {
    width,
    height,
    minWidth,
    minHeight,
    show: false,
    backgroundColor,
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: false,
      // 主题名随窗口创建传给 preload：页面首帧前即可写 html[data-theme]，不闪
      additionalArguments: [`--hg-theme=${currentTheme()}`]
    }
  };
  if (isMac) {
    opts.titleBarStyle = 'hidden';
    // 红绿灯垂直居中：灯组高 12px，按各窗口标题栏实际高度算 y（64px 栏 → 26，44px 栏 → 16）。
    // 之前所有窗口共用 y:18，在 64px 标题栏里灯会明显偏高、在 44px 栏里又偏下。
    opts.trafficLightPosition = { x: 14, y: Math.round(titleBarHeight / 2) - 6 };
  } else {
    opts.frame = false;
    opts.icon = path.join(__dirname, 'icon.ico');
  }
  return opts;
}

function loadApp(target, query) {
  const devUrl = process.env.VITE_DEV_SERVER_URL;
  if (devUrl) {
    const url = new URL(devUrl);
    if (query) url.search = new URLSearchParams(query).toString();
    target.loadURL(url.toString());
    return;
  }
  const file = path.join(__dirname, 'dist', 'index.html');
  if (query) target.loadFile(file, { query });
  else target.loadFile(file);
}

// 本机回环地址视为同一台机器（dev server 可能以 localhost / 127.0.0.1 / [::1] 任一形式出现）
function isLoopbackHost(host) {
  const h = String(host || '').replace(/^\[|\]$/g, '').toLowerCase();
  return h === 'localhost' || h === '127.0.0.1' || h === '::1';
}

// 判断一次导航是否属于「应用自身页面」。
// 打包模式=file:// 加载 dist；开发模式=加载 VITE_DEV_SERVER_URL（http://localhost:5173）。
// 只有真正的外部链接才需要交给系统浏览器，页面内刷新（location.reload）/
// 同源跳转不能当作外链，否则开发模式下点“重试”会被丢到浏览器里打开“网页版”。
function isAppUrl(url) {
  if (!url) return false;
  if (url.startsWith('file://')) return true;
  const devUrl = process.env.VITE_DEV_SERVER_URL;
  if (!devUrl) return false;
  try {
    const app_ = new URL(devUrl);
    const next = new URL(url);
    if (next.protocol !== app_.protocol) return false;
    if (next.port !== app_.port) return false;
    return (
      next.hostname.toLowerCase() === app_.hostname.toLowerCase() ||
      (isLoopbackHost(next.hostname) && isLoopbackHost(app_.hostname))
    );
  } catch (_) {
    return false;
  }
}

// 外链统一交系统默认浏览器，应用自身页面的导航则放行
function attachNavigationGuard(target) {
  if (!target || target.isDestroyed()) return;
  target.webContents.on('will-navigate', (e, url) => {
    if (isAppUrl(url)) return;
    e.preventDefault();
    shell.openExternal(url);
  });
  target.webContents.setWindowOpenHandler(({ url }) => {
    shell.openExternal(url);
    return { action: 'deny' };
  });
}

// 首帧绘制完成后显示窗口，避免白屏闪烁；3s 兜底防渲染异常导致窗口永不出现
function showWhenReady(target) {
  let shown = false;
  const showWindow = () => {
    if (shown || !target || target.isDestroyed()) return;
    shown = true;
    target.show();
  };
  target.once('ready-to-show', showWindow);
  setTimeout(showWindow, 3000);
}

// 取发送 IPC 消息的渲染进程所属窗口，使窗口控制在任意窗口内均生效
function senderWin(event) {
  try {
    return event.sender.getOwnerBrowserWindow();
  } catch (_) {
    return null;
  }
}

// —— 窗口级单实例控制 ——
// ===== 应用允许多个不同类型窗口并存（主窗口 + 播放窗口），但同一类型窗口全局只允许一个：
// 重复打开请求一律前置激活已有窗口，而非重复创建或报错。
// 进程内只做「窗口级」约束；跨进程的「应用级」单实例由文件头的 requestSingleInstanceLock 负责。
// 窗口关闭后对应引用置空，可正常重新创建。
function isWindowAlive(w) {
  return !!w && !w.isDestroyed();
}

// 前置激活：还原最小化 → 显示 → 聚焦；窗口已销毁时返回 false
function bringToFront(w) {
  if (!isWindowAlive(w)) return false;
  if (w.isMinimized()) w.restore();
  w.show();
  w.focus();
  return true;
}

// 向已有播放窗口投递导航消息。页面仍在加载时直接 send 会丢消息，
// 延迟到 did-finish-load 再投递，保证启动期重复打开也不丢导航。
function sendPlayerNavigate(target, seriesId, episodeId, startTime) {
  const payload = {
    seriesId: String(seriesId),
    episodeId: episodeId ? String(episodeId) : null,
    startTime: Number(startTime) > 0 ? Number(startTime) : 0
  };
  if (target.webContents.isLoadingMainFrame()) {
    target.webContents.once('did-finish-load', () => {
      if (isWindowAlive(target)) target.webContents.send('player:navigate', payload);
    });
  } else {
    target.webContents.send('player:navigate', payload);
  }
}

// 按真实 OS 光标向窗口注入一次 mouseMove，让 Chromium 把悬停态对齐到真实光标。
// 窗口刚 restore 时可能尚不可见，短暂重试直到可见，确保注入生效。
function injectRealCursor(w, attempt = 0) {
  if (!w || w.isDestroyed() || w.webContents.isDestroyed()) return;
  if (w.isMinimized() || !w.isVisible()) {
    if (attempt < 5) setTimeout(() => injectRealCursor(w, attempt + 1), 60);
    return;
  }
  const cur = screen.getCursorScreenPoint();
  const b = w.getContentBounds();
  w.webContents.sendInputEvent({ type: 'mouseMove', x: cur.x - b.x, y: cur.y - b.y });
}

// 窗口恢复/显示时对齐悬停真值（时刻②）：最小化期间光标移动不会派发给被挂起的渲染
// 进程，恢复后 :hover / mouseenter 停留在陈旧位置（高亮残留、真实移入不触发 enter）。
// 注入真实光标位置的 mouseMove 让浏览器派发正确的 mouseleave/enter，从窗口层根除残留。
function attachHoverTruth(w) {
  // 延迟一帧让窗口尺寸/位置 settles 后再按内容区坐标注入
  w.on('restore', () => setTimeout(() => injectRealCursor(w), 30));
  w.on('show', () => setTimeout(() => injectRealCursor(w), 30));
}

// 窗口动作前先把悬停高亮清掉再执行（时刻①，"点击即消失"）：
// 注入一次移到中性点（内容区底部中央，避开标题栏控件）的 mouseMove，让 Chromium
// 派发 mouseleave 并重绘出一帧无高亮内容，等一帧后再最小化/最大化/关闭——
// 保证冻结帧/缩放动画帧干净，高亮在点击当下消失，而非拖到窗口恢复才清。
// 统一作用所有窗口动作；restoreAfter 用于动作后窗口仍可见（最大化/还原）时，
// 再按真实光标对齐一次，避免高亮该有却没有。未来新增窗口动作复用本 helper 即可。
function resetHoverThen(w, action, restoreAfter = false) {
  if (!w || w.isDestroyed() || w.webContents.isDestroyed()) {
    action();
    return;
  }
  const b = w.getContentBounds();
  w.webContents.sendInputEvent({
    type: 'mouseMove',
    x: Math.round(b.width / 2),
    y: Math.round(b.height - 40)
  });
  setTimeout(() => {
    if (w.isDestroyed()) return;
    action();
    if (restoreAfter) setTimeout(() => injectRealCursor(w), 40);
  }, 40);
}

function createWindow() {
  // 窗口级单实例：主窗口已存在则前置激活，不重复创建（防止任何调用路径产生第二个主窗口）
  if (isWindowAlive(win)) {
    bringToFront(win);
    return;
  }

  win = new BrowserWindow(
    baseWindowOptions({
      width: 1440,
      height: 900,
      minWidth: 960,
      minHeight: 600,
      backgroundColor: themeBg('main')
    })
  );
  windowKind.set(win, 'main');
  attachHoverTruth(win);

  // 直接加载应用页面
  loadApp(win);
  showWhenReady(win);

  win.webContents.on('did-fail-load', (_e, code, desc) => {
    console.error('[hongguo] did-fail-load:', code, desc);
  });

  // 记录渲染进程崩溃，便于排查“窗口不出现”问题
  win.webContents.on('render-process-gone', (_e, details) => {
    console.error('[hongguo] render-process-gone:', details);
  });

  // 最大化 / 还原状态同步给渲染进程（含系统手势触发的变化）
  win.on('maximize', () => win.webContents.send('win:state', 'maximized'));
  win.on('unmaximize', () => win.webContents.send('win:state', 'restored'));

  // 页面内的外链一律交给系统默认浏览器，不让壳子自己被导航走；
  // 应用自身页面（file:// / dev server 同源）的导航放行，避免刷新被误判为外链
  attachNavigationGuard(win);

  // 关闭拦截：两种需要在播放中确认的情况——存在活跃播放窗口；或主窗口内正在播放（在主窗口内播放模式）
  win.on('close', (e) => {
    if (allowMainClose) return;
    if ((playerWin && !playerWin.isDestroyed()) || mainPlaying) {
      e.preventDefault();
      mainCloseReceived = true;
      if (!closeAllPending) {
        closeAllPending = true;
        raiseMainForConfirm();
        win.webContents.send('win:confirm-close');
      }
    }
  });

  win.on('closed', () => {
    win = null;
    // 主窗口销毁：播放中标记必须复位，否则下次启动会误弹「当前有内容正在播放」
    mainPlaying = false;
    // 主窗口关闭时一并收起推荐窗口，避免留下没有主界面的孤儿窗口
    //（播放窗口走「关闭确认」流程后同样会被关闭）
    if (recommendWin && !recommendWin.isDestroyed()) recommendWin.close();
  });
}

// 进入播放：自动最小化主窗口，把屏幕让给播放窗口；
// 回主界面（logo / 演员入口）走 focusMainWindow()，其 isMinimized→restore 会还原主窗
function minimizeMainForPlayer() {
  if (win && !win.isDestroyed() && !win.isMinimized()) win.minimize();
}

// 创建独立播放窗口：左侧播放器 + 右侧信息栏，自带原生风格自绘标题栏
function createPlayerWindow(seriesId, episodeId, startTime) {
  // 窗口级单实例：已有播放窗口则复用前置激活，不重复创建。
  // 向渲染进程推送导航消息（SPA 内部切换并压入播放历史，不再整页重载）
  if (isWindowAlive(playerWin)) {
    // 窗口正处于「单独关闭」放行期（即将销毁）：等它真正关闭后再重建，
    // 避免把导航投给一个马上要消失的窗口
    if (playerAloneClosing) {
      playerWin.once('closed', () => createPlayerWindow(seriesId, episodeId, startTime));
      return;
    }
    sendPlayerNavigate(playerWin, seriesId, episodeId, startTime);
    bringToFront(playerWin);
    minimizeMainForPlayer();
    return;
  }

  playerWin = new BrowserWindow(
    baseWindowOptions({
      width: 1600,
      height: 940,
      minWidth: 1200,
      minHeight: 700,
      backgroundColor: themeBg('player')
    })
  );
  windowKind.set(playerWin, 'player');
  attachHoverTruth(playerWin);

  // 直接加载播放页（startTime 用于开关切换接力进度，普通打开为 0）
  loadApp(playerWin, {
    player: '1',
    seriesId,
    episodeId: episodeId || '',
    startTime: Number(startTime) > 0 ? String(Math.floor(Number(startTime))) : ''
  });
  showWhenReady(playerWin);
  // 播放窗口实际显示后再最小化主窗口，避免「主窗已最小化、播放窗还没画出来」的双不可见空档
  playerWin.once('show', minimizeMainForPlayer);

  playerWin.webContents.on('did-fail-load', (_e, code, desc) => {
    console.error('[hongguo-player] did-fail-load:', code, desc);
  });

  playerWin.webContents.on('render-process-gone', (_e, details) => {
    console.error('[hongguo-player] render-process-gone:', details);
  });

  // 播放窗口自身的最大化/还原状态同步
  playerWin.on('maximize', () => playerWin && playerWin.webContents.send('win:state', 'maximized'));
  playerWin.on('unmaximize', () => playerWin && playerWin.webContents.send('win:state', 'restored'));

  // 播放窗口内的外链交系统浏览器；自身页面导航（刷新等）放行
  attachNavigationGuard(playerWin);

  // 关闭拦截：配合「任务栏一键关闭全部窗口」。
  // 单独关闭播放窗口时，200ms 内若主窗口未收到 close，判定为单独关闭，正常放行；
  // 若主窗口也收到 close（一键关闭全部），则聚焦主窗口并弹确认，两窗口均暂存，确认后统一关闭。
  playerWin.on('close', (e) => {
    if (allowMainClose || playerAloneClosing) return;
    if (closeAllPending) {
      e.preventDefault();
      return;
    }
    if (win && !win.isDestroyed()) {
      e.preventDefault();
      // 注意：此处不再抢先置顶/聚焦主窗口。
      // 仅在确认真的进入「一键关闭全部」流程（主窗口也收到 close）时才提升主窗口，
      // 且主窗口自身的 close 处理里已经完成提升。否则每次单独关闭播放窗口都会
      // 把主窗口置顶并抢焦点，且没有复位路径，导致主窗口永久压在其他窗口之上。
      setTimeout(() => {
        if (mainCloseReceived) {
          // 主窗口也进入关闭流程 → 一键关闭全部：聚焦主窗口并弹确认
          if (!closeAllPending) {
            closeAllPending = true;
            raiseMainForConfirm();
            if (isWindowAlive(win)) win.webContents.send('win:confirm-close');
          }
        } else {
          // 仅关闭播放窗口：复位协调状态（含撤销可能的置顶）后放行
          resetCloseCoordination();
          if (isWindowAlive(playerWin)) {
            playerAloneClosing = true;
            playerWin.close();
          }
        }
      }, 200);
    }
  });

  playerWin.on('closed', () => {
    playerWin = null;
    lastPlayerCurrent = null;
    // 状态同步：单独关闭放行标记必须复位，否则下一个播放窗口的关闭协调会被永久跳过
    playerAloneClosing = false;
    // 兜底：播放窗口已销毁，关闭确认流程不可能继续，撤销主窗口的临时置顶
    clearMainOnTop();
  });
}

// 创建独立推荐窗口：与播放窗口同一套窗口外壳（标题栏 + 播放器页布局），
// 页面为推荐流（上下滑动切换），标题栏固定显示「推荐」。
// 窗口级单实例：已有推荐窗口则前置激活，不重复创建。
function createRecommendWindow(startSeriesId) {
  if (isWindowAlive(recommendWin)) {
    bringToFront(recommendWin);
    minimizeMainForPlayer();
    return;
  }

  recommendWin = new BrowserWindow(
    baseWindowOptions({
      width: 1600,
      height: 940,
      minWidth: 1200,
      minHeight: 700,
      backgroundColor: themeBg('player')
    })
  );
  windowKind.set(recommendWin, 'player');
  attachHoverTruth(recommendWin);

  loadApp(
    recommendWin,
    startSeriesId ? { recommend: '1', startSeriesId: String(startSeriesId) } : { recommend: '1' }
  );
  showWhenReady(recommendWin);
  // 与播放窗口一致：推荐窗口实际显示后再最小化主窗口
  recommendWin.once('show', minimizeMainForPlayer);

  recommendWin.webContents.on('did-fail-load', (_e, code, desc) => {
    console.error('[hongguo-recommend] did-fail-load:', code, desc);
  });
  recommendWin.webContents.on('render-process-gone', (_e, details) => {
    console.error('[hongguo-recommend] render-process-gone:', details);
  });

  recommendWin.on('maximize', () => {
    if (isWindowAlive(recommendWin)) recommendWin.webContents.send('win:state', 'maximized');
  });
  recommendWin.on('unmaximize', () => {
    if (isWindowAlive(recommendWin)) recommendWin.webContents.send('win:state', 'restored');
  });

  attachNavigationGuard(recommendWin);

  // 单独关闭推荐窗口：直接放行（不参与播放窗口的关闭确认流程）
  recommendWin.on('closed', () => {
    recommendWin = null;
    lastRecommendCurrent = null;
  });
}

// ===== 设置模块：持久化 / 设置窗口 / 变更副作用 =====
// 设计要点：设置写盘发生在主进程（settings-store.js），变更后广播 settings:changed 给所有窗口，
// 因为设置窗与主窗口是两个渲染进程，单靠任一侧的局部 state 无法互相同步。

function ensureSettingsStore() {
  if (!settingsStore) settingsStore = new SettingsStore(app.getPath('userData'));
  return settingsStore;
}

// 广播给所有存活窗口（设置变更、账号态变更共用）
function broadcastToAll(channel, payload) {
  for (const w of BrowserWindow.getAllWindows()) {
    if (!w || w.isDestroyed() || w.webContents.isDestroyed()) continue;
    w.webContents.send(channel, payload);
  }
}

// 向主窗口投递指令：页面仍在加载时延迟到 did-finish-load，避免启动期丢消息
function sendToMain(channel, payload) {
  if (!isWindowAlive(win)) return;
  if (win.webContents.isLoadingMainFrame()) {
    win.webContents.once('did-finish-load', () => {
      if (isWindowAlive(win)) win.webContents.send(channel, payload);
    });
  } else {
    win.webContents.send(channel, payload);
  }
}

// 设置窗口：独立、单实例、紧凑自适应（初始 760×560，可拉伸/最大化），复用无边框自绘三键。
// 不设 parent：设置窗不应被主窗口的显示/最小化带走。
function createSettingsWindow() {
  if (isWindowAlive(settingsWin)) {
    bringToFront(settingsWin);
    return;
  }
  settingsWin = new BrowserWindow(
    baseWindowOptions({
      width: 760,
      height: 560,
      minWidth: 680,
      minHeight: 320,
      backgroundColor: themeBg('settings'),
      // 设置窗标题栏只有 44px（见 settings.css .stg-titlebar），macOS 红绿灯按此高度居中
      titleBarHeight: 44
    })
  );
  windowKind.set(settingsWin, 'settings');
  attachHoverTruth(settingsWin);

  loadApp(settingsWin, { settings: '1' });
  showWhenReady(settingsWin);

  settingsWin.webContents.on('did-fail-load', (_e, code, desc) => {
    console.error('[hongguo-settings] did-fail-load:', code, desc);
  });
  settingsWin.webContents.on('render-process-gone', (_e, details) => {
    console.error('[hongguo-settings] render-process-gone:', details);
  });

  settingsWin.on('maximize', () => {
    if (isWindowAlive(settingsWin)) settingsWin.webContents.send('win:state', 'maximized');
  });
  settingsWin.on('unmaximize', () => {
    if (isWindowAlive(settingsWin)) settingsWin.webContents.send('win:state', 'restored');
  });

  attachNavigationGuard(settingsWin);

  settingsWin.on('closed', () => {
    settingsWin = null;
  });
}

// 从播放窗口地址取当前剧集：SPA 内部换剧不改地址，故仅作 player:report-current 尚未到达时的兜底
function readPlayerQuery(w) {
  try {
    const u = new URL(w.webContents.getURL());
    const seriesId = u.searchParams.get('seriesId');
    if (!seriesId) return null;
    return { seriesId: String(seriesId), episodeId: u.searchParams.get('episodeId') || null };
  } catch (_) {
    return null;
  }
}

// 打开「在主窗口内播放」时，把已存在的独立播放窗/推荐窗收回主窗口：
// 播放窗先取当前剧集与进度（优先 report-current，其次地址参数），再以「单独关闭」放行关闭，
// 最后把播放指令投给主窗口，由它作为路由页接管（从同一进度继续）。
function takeOverWindowsIntoMain() {
  let tookOver = false;
  if (isWindowAlive(playerWin)) {
    const target =
      (lastPlayerCurrent && lastPlayerCurrent.seriesId ? lastPlayerCurrent : readPlayerQuery(playerWin)) || null;
    playerAloneClosing = true;
    playerWin.close();
    tookOver = true;
    if (target) {
      sendToMain('app:play-in-main', {
        seriesId: target.seriesId,
        episodeId: target.episodeId || null,
        startTime: Number(target.positionSec) > 0 ? Number(target.positionSec) : 0
      });
    }
  }
  if (isWindowAlive(recommendWin)) {
    // 先取「正在看的这一部」再关窗：closed 回调会把 lastRecommendCurrent 清空
    const recId = lastRecommendCurrent || null;
    recommendWin.close();
    sendToMain('app:open-recommend-in-main', { seriesId: recId });
    tookOver = true;
  }
  // 收回窗口后必须把主窗口还原并提到前台：独立播放窗/推荐窗创建时主窗口被最小化，
  // 若只改路由不还原，用户看到的是「窗口消失了、屏幕上什么都没出现」，会判定开关没生效。
  if (tookOver) raiseMainWindow();
}

// 还原 + 显示 + 聚焦主窗口（Windows 上再补一次 moveTop 拿 z 序），
// 用于本进程主动把内容挪回主窗口后，确保用户立刻看得见。
function raiseMainWindow() {
  if (!isWindowAlive(win)) {
    createWindow();
    return;
  }
  if (win.isMinimized()) win.restore();
  win.show();
  win.focus();
  try {
    win.moveTop();
  } catch (_) {}
}

// 关掉「在主窗口内播放」时反向移交给独立播放窗口：
// 主窗口此刻真有播放内容（mainPlaying 为真且有上报），就带着同一剧集/同一集/同一进度
// 开独立播放窗（它会按既有规则最小化主窗口），并让主窗口退出播放路由回到该剧详情页，
// 避免同一个内容在两个窗口里各播一遍。主窗口没在播则什么都不做（下次点播自然走独立窗）。
function handOffMainPlaybackToWindow() {
  if (!isWindowAlive(win) || !mainPlaying) return false;
  const target =
    (lastMainCurrent && lastMainCurrent.seriesId ? lastMainCurrent : readPlayerQuery(win)) || null;
  if (!target || !target.seriesId) return false;
  mainPlaying = false;
  lastMainCurrent = null;
  createPlayerWindow(target.seriesId, target.episodeId || null, Number(target.positionSec) || 0);
  sendToMain('app:exit-player', { seriesId: target.seriesId });
  return true;
}

ipcMain.handle('settings:get', () => ensureSettingsStore().get());

ipcMain.handle('settings:set', (_event, patch) => {
  const store = ensureSettingsStore();
  const before = store.get();
  const next = store.set(patch);
  const switchedToMain = !before.playback.inMainWindow && next.playback.inMainWindow;
  const switchedToWindow = before.playback.inMainWindow && !next.playback.inMainWindow;
  // 开关即时生效：开 → 收回已开窗口；关 → 把主窗口正在播的内容交回独立播放窗
  if (switchedToMain) takeOverWindowsIntoMain();
  else if (switchedToWindow) handOffMainPlaybackToWindow();
  // 主题切换：先换窗口底色与系统层，再广播（渲染层随之换 html[data-theme]）
  if (before.appearance.theme !== next.appearance.theme) applyTheme(next.appearance.theme);
  broadcastToAll('settings:changed', next);
  return next;
});

ipcMain.on('settings:open', () => createSettingsWindow());

// 登录弹窗统一在主窗口：独立窗口（播放窗 / 推荐窗 / 设置窗）里点登录时，
// 先把主窗口提到前台（从最小化恢复、必要时重建），再把「打开登录弹窗」投给它。
// 注意聚焦：这一步由别的窗口的点击事件触发，主窗口可能已被播放模式最小化，
// 必须 restore + show + focus；Windows 上再用 moveTop 补一次 z 序，确保弹窗真的看得见。
ipcMain.on('app:request-login', (_event, intent) => {
  focusMainWindow();
  if (isWindowAlive(win)) {
    try { win.moveTop(); } catch (_) {}
    win.focus();
  }
  sendToMain('app:open-login', { intent: String(intent || '') });
});

// 设置窗内容自适应：渲染层按当前页内容算好目标高度后回传，主进程据此收紧窗口高度，
// 保持「内容多高窗口多高」的紧凑观感（用户最大化/最小化时不干预）。
ipcMain.on('settings:fit-height', (event, height) => {
  if (!isWindowAlive(settingsWin) || event.sender !== settingsWin.webContents) return;
  if (settingsWin.isMaximized() || settingsWin.isMinimized() || settingsWin.isFullScreen()) return;
  const want = Math.round(Number(height) || 0);
  if (want < 260) return;
  const [w, h] = settingsWin.getContentSize();
  const target = Math.min(Math.max(want, 320), 900);
  if (Math.abs(h - target) < 8) return;
  settingsWin.setContentSize(w, target);
});

// ===== 账号管理：登录分区残留探测与清除 =====
// 内嵌登录窗（官网短信登录 / 抖音授权）共用 persist:hongguo-login 分区：
// 「抖音登录自动复用历史账号」与「手机号换号被顶回原账号」都出自这个分区的残留 cookie，
// 因此清除范围必须同时覆盖抖音域与 hongguoduanju.com，且必须在主进程里做。
const LOGIN_PARTITION = 'persist:hongguo-login';
const LOGIN_DOMAINS = ['douyin.com', 'iesdouyin.com', 'hongguoduanju.com'];

function loginSession() {
  return session.fromPartition(LOGIN_PARTITION);
}

function bareDomain(host) {
  return String(host || '').replace(/^\./, '').toLowerCase();
}

function isLoginDomain(host) {
  const h = bareDomain(host);
  return LOGIN_DOMAINS.some((d) => h === d || h.endsWith(`.${d}`));
}

function isDouyinDomain(host) {
  const h = bareDomain(host);
  return h === 'douyin.com' || h.endsWith('.douyin.com') || h === 'iesdouyin.com' || h.endsWith('.iesdouyin.com');
}

async function collectLoginCookies() {
  const list = await loginSession().cookies.get({});
  return (Array.isArray(list) ? list : []).filter((c) => isLoginDomain(c.domain));
}

ipcMain.handle('auth:storage-residue', async () => {
  try {
    const mine = await collectLoginCookies();
    const douyin = mine.filter((c) => isDouyinDomain(c.domain)).length;
    return {
      ok: true,
      total: mine.length,
      douyin,
      web: mine.length - douyin,
      hasDouyin: douyin > 0
    };
  } catch (error) {
    return { ok: false, message: error.message || '探测失败' };
  }
});

ipcMain.handle('auth:clear-storage', async () => {
  // ① 先关掉正在使用的登录窗，避免边清边写回 cookie
  const closing = [officialLoginWin, douyinLoginWin].filter((w) => isWindowAlive(w));
  for (const w of closing) {
    try {
      w.close();
    } catch (_) {}
  }
  const ses = loginSession();
  let cleared = 0;
  try {
    // ② 精确按域删 cookie（不用 clearStorageData 一把梭 cookie，避免误伤同分区其它站点）
    for (const c of await collectLoginCookies()) {
      const host = bareDomain(c.domain);
      const url = `https://${host}${c.path || '/'}`;
      try {
        await ses.cookies.remove(url, c.name);
        cleared += 1;
      } catch (_) {}
    }
    // ③ 清网页存储（该分区只被登录窗使用，清空安全）
    await ses.clearStorageData({
      storages: ['localstorage', 'indexeddb', 'websql', 'cachestorage', 'serviceworkers']
    });
    if (typeof ses.cookies.flushStore === 'function') await ses.cookies.flushStore();
  } catch (error) {
    return { ok: false, message: error.message || '清除失败' };
  }
  const residue = await collectLoginCookies().catch(() => []);
  const hasDouyin = residue.some((c) => isDouyinDomain(c.domain));
  console.log('[hongguo] 已清除登录分区:', cleared, '条 cookie，剩余', residue.length);
  return { ok: true, cleared, residue: residue.length, hasDouyin };
});

// 窗口控制：作用于发送消息的窗口本身（主窗口 / 播放窗口通用）
// 统一经 resetHoverThen：先清悬停高亮再执行窗口变更（点击即消失，冻结帧干净）
ipcMain.on('win:minimize', (event) => {
  const w = senderWin(event);
  if (w) resetHoverThen(w, () => w.minimize());
});
ipcMain.on('win:toggle-maximize', (event) => {
  const w = senderWin(event);
  if (!w) return;
  resetHoverThen(
    w,
    () => {
      if (w.isMaximized()) w.unmaximize();
      else w.maximize();
    },
    true
  );
});
ipcMain.on('win:close', (event) => {
  const w = senderWin(event);
  if (w) resetHoverThen(w, () => w.close());
});

// 由渲染进程请求打开独立播放窗口
ipcMain.on('player:open', (_event, seriesId, episodeId, startTime) => {
  if (seriesId) createPlayerWindow(String(seriesId), episodeId ? String(episodeId) : null, Number(startTime) || 0);
});

// 由渲染进程请求打开独立推荐窗口（顶部导航「推荐」）
ipcMain.on('recommend:open', (_event, startSeriesId) => createRecommendWindow(startSeriesId || null));

// 推荐窗口上报当前在看的那一部（SPA 内滑动换剧不改地址），开关切到「开」时据此接回同一部
ipcMain.on('recommend:report-current', (event, seriesId) => {
  const w = senderWin(event);
  if (w !== recommendWin) return;
  lastRecommendCurrent = seriesId ? String(seriesId) : null;
});

// 主窗口上报「当前是否正在播放」：在主窗口内播放模式下作为关窗确认的拦截依据
ipcMain.on('main:playing', (event, playing) => {
  const w = senderWin(event);
  if (w !== win) return;
  mainPlaying = Boolean(playing);
});

// 播放窗口 / 主窗口上报当前剧集与进度：SPA 内换剧不改地址，开关切换接力时以该值为准
ipcMain.on('player:report-current', (event, payload) => {
  const w = senderWin(event);
  if (!w || !payload) return;
  const seriesId = payload.seriesId ? String(payload.seriesId) : '';
  if (!seriesId) return;
  const entry = {
    seriesId,
    episodeId: payload.episodeId ? String(payload.episodeId) : null,
    positionSec: Number(payload.positionSec) > 0 ? Number(payload.positionSec) : 0
  };
  if (w === playerWin) lastPlayerCurrent = entry;
  else if (w === win) lastMainCurrent = entry;
});

// 账号态变更：任一窗口完成登录/退出/清除后通知主进程广播，令其它窗口同步刷新
ipcMain.on('auth:changed', () => broadcastToAll('auth:changed', {}));

// ===== 官方页面登录（短信被风控要求滑块时的兜底路径）=====
// 官方 web 的 send_code 依赖站点安全 SDK 签名（a_bogus）+ mix_mode 加密手机号 + csrf 头，
// 自建请求无法签名，服务端一律要求滑块验证（error_code 1105）。因此在应用内嵌一次官方页面，
// 让用户在官方页里正常完成（含滑块）登录，再把该页面写下的 cookie 交给后端建立会话。
const OFFICIAL_LOGIN_URL = 'https://hongguoduanju.com/';
const OFFICIAL_LOGIN_UA =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/139.0.0.0 Safari/537.36';
let officialLoginWin = null;
let officialLoginTimer = null;
let officialLoginTarget = null;
let officialLoginPhone = '';

// 官方页面在窄于约 1400px 的视口会把头部「登录/注册」整体隐藏（响应式断点），
// 所以按 CSS 视口宽度补偿缩放：窗口再窄也能拿到 ≥1440 的桌面版布局，自动点「登录」才不会落空。
const OFFICIAL_LOGIN_CSS_WIDTH = 1440;
function applyOfficialLoginZoom() {
  const w = officialLoginWin;
  if (!w || w.isDestroyed()) return;
  try {
    const bounds = w.getContentBounds();
    const zoom = Math.min(1, Math.max(0.5, bounds.width / OFFICIAL_LOGIN_CSS_WIDTH));
    w.webContents.setZoomFactor(zoom);
  } catch (_) {}
}

function stopOfficialLoginPoll() {
  if (officialLoginTimer) {
    clearInterval(officialLoginTimer);
    officialLoginTimer = null;
  }
}

// 给官方页面叠加最小外壳：顶部 8px 拖动条 + 右上关闭按钮；并自动打开官方登录弹窗、
// 把用户在自建弹窗里已填的手机号带过去，让「滑块验证」出现在官方页里由用户直接完成。
function injectOfficialLoginChrome() {
  if (!isWindowAlive(officialLoginWin)) return;
  const code = `
(function () {
  window.__hgPhone = window.__hgPhone || ${JSON.stringify(officialLoginPhone || '')};
  // macOS 走系统原生标题栏（自带红绿灯 / 拖动 / 关闭），不再叠自绘外壳
  var __hgNativeFrame = ${isMac ? 'true' : 'false'};
  if (!__hgNativeFrame && !document.getElementById("hg-login-drag")) {
    var css = document.createElement("style");
    css.textContent = [
      "#hg-login-drag{position:fixed;top:0;left:0;right:0;height:8px;z-index:2147483646;-webkit-app-region:drag;}",
      "#hg-login-close{position:fixed;top:76px;right:16px;width:32px;height:32px;margin:0;padding:0;border:0;border-radius:8px;background:rgba(255,255,255,.06);cursor:pointer;z-index:2147483647;display:flex;align-items:center;justify-content:center;transition:background .2s ease-out;}",
      "#hg-login-close:hover{background:rgba(255,255,255,.12);}",
      "#hg-login-close svg{width:14px;height:14px;display:block;stroke:rgba(255,255,255,.55);stroke-width:1.6;}"
    ].join("\\n");
    document.head.appendChild(css);
    var drag = document.createElement("div");
    drag.id = "hg-login-drag";
    document.documentElement.appendChild(drag);
    var btn = document.createElement("button");
    btn.id = "hg-login-close";
    btn.type = "button";
    btn.title = "关闭";
    btn.innerHTML = '<svg viewBox="0 0 14 14" fill="none" stroke-linecap="round"><path d="M3 3l8 8M11 3l-8 8"/></svg>';
    btn.addEventListener("click", function () { window.close(); });
    document.documentElement.appendChild(btn);
  }
  function fillPhone() {
    var phone = window.__hgPhone || "";
    window.__hgFillLog = window.__hgFillLog || [];
    if (!phone) { window.__hgFillLog.push("no-phone"); return; }
    var tries = 0;
    var t = setInterval(function () {
      tries++;
      var input = Array.prototype.slice.call(document.querySelectorAll("input")).filter(function (i) {
        return /手机号/.test(i.placeholder || "") && i.offsetParent !== null;
      })[0];
      if (input) {
        var setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value").set;
        setter.call(input, phone);
        input.dispatchEvent(new Event("input", { bubbles: true }));
        input.dispatchEvent(new Event("change", { bubbles: true }));
        window.__hgFillLog.push("filled:" + input.value);
        clearInterval(t);
        return;
      }
      window.__hgFillLog.push("wait" + tries);
      if (tries > 20) clearInterval(t);
    }, 300);
  }
  if (window.__hgOpenTries === undefined) window.__hgOpenTries = 0;
  var timer = setInterval(function () {
    window.__hgOpenTries++;
    if (document.querySelector(".web-login-union")) {
      clearInterval(timer);
      setTimeout(fillPhone, 300);
      return;
    }
    var el = Array.prototype.slice.call(document.querySelectorAll("button,a,div,span")).filter(function (e) {
      return /^(登录|登录\\/注册)$/.test((e.textContent || "").trim()) && e.offsetParent !== null;
    })[0];
    if (el) el.click();
    if (window.__hgOpenTries > 60) clearInterval(timer);
  }, 600);
})();`;
  officialLoginWin.webContents.executeJavaScript(code).catch(() => {});
}

// 轮询官方页面的 cookie：出现登录态后读 account/info，成功就把 cookie 回传渲染层
// 官方页面登录窗口与抖音授权登录窗口共用这段逻辑（同一个 partition，cookie 落点相同）
async function sniffAuthWindow(w, target) {
  if (!w || w.isDestroyed()) return;
  let list = [];
  try {
    list = await w.webContents.session.cookies.get({});
  } catch (_) {
    return;
  }
  const mine = list.filter((c) => /hongguoduanju\.com$/.test(String(c.domain || '').replace(/^\./, '')));
  const cookieHeader = mine.map((c) => `${c.name}=${c.value}`).join('; ');
  if (!/(^|;\s*)sessionid_ss=|(^|;\s*)sessionid=/.test(cookieHeader)) return;
  try {
    // 旧接口 /passport/web/account/info/ 对 aid=513755 的会话固定回 1011「用户不存在」，
    // 必须用 v2（站点自己也是用它判断登录态），否则明明登录成功也会被判成未登录
    const res = await fetch('https://hongguoduanju.com/passport/account/info/v2/?aid=513755', {
      headers: {
        'User-Agent': OFFICIAL_LOGIN_UA,
        Referer: 'https://hongguoduanju.com/',
        Accept: 'application/json, text/javascript',
        Cookie: cookieHeader
      }
    });
    const json = await res.json().catch(() => null);
    const data = json && json.data;
    if (!data || data.is_visitor_account) return;
    const uid = data.user_id_str || data.userId || data.user_id || data.uid;
    if (!uid) return;
    stopOfficialLoginPoll();
    stopDouyinLoginPoll();
    console.log('[hongguo] official login success:', String(uid));
    const payload = { ok: true, cookies: mine.map((c) => ({ name: c.name, value: c.value })), user: data };
    const dst = target || officialLoginTarget || douyinLoginTarget;
    if (dst && !dst.isDestroyed()) {
      dst.send('auth:official-cookies', payload);
    }
    if (!w.isDestroyed()) w.close();
  } catch (_) {
    // 网络抖动：下一轮再试
  }
}

function createOfficialLoginWindow(event, phone) {
  const sender = event && event.sender && !event.sender.isDestroyed() ? event.sender : null;
  officialLoginPhone = typeof phone === 'string' ? phone.replace(/\D/g, '') : '';
  if (isWindowAlive(officialLoginWin)) {
    officialLoginTarget = sender || officialLoginTarget;
    bringToFront(officialLoginWin);
    // 复用已有窗口时刷新预填手机号并再次尝试打开官方登录弹窗
    injectOfficialLoginChrome();
    return;
  }
  officialLoginTarget = sender;
  const parent = isWindowAlive(win) ? win : undefined;
  const opts = {
    width: 1180,
    height: 840,
    minWidth: 900,
    minHeight: 620,
    parent,
    show: false,
    backgroundColor: '#131414',
    webPreferences: {
      partition: 'persist:hongguo-login',
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true
    }
  };
  // macOS：窗口里是第三方页面（官网登录页 / 抖音授权页），保留系统原生标题栏——
  // 隐藏标题栏会让红绿灯直接压在页面自身左上角内容上；原生标题栏的红绿灯自成一条带，
  // 页面正文整体落在带下。此时注入的拖动条 / 关闭键也不需要（系统标题栏已提供）。
  if (!isMac) {
    opts.frame = false;
    opts.icon = path.join(__dirname, 'icon.ico');
  }
  officialLoginWin = new BrowserWindow(opts);
  officialLoginWin.webContents.setUserAgent(OFFICIAL_LOGIN_UA);
  officialLoginWin.loadURL(OFFICIAL_LOGIN_URL);
  officialLoginWin.once('ready-to-show', () => {
    if (isWindowAlive(officialLoginWin)) officialLoginWin.show();
  });
  officialLoginWin.webContents.on('did-finish-load', () => {
    applyOfficialLoginZoom();
    injectOfficialLoginChrome();
  });
  officialLoginWin.webContents.on('did-stop-loading', injectOfficialLoginChrome);
  officialLoginWin.on('resize', applyOfficialLoginZoom);
  officialLoginWin.on('closed', () => {
    stopOfficialLoginPoll();
    officialLoginWin = null;
    officialLoginTarget = null;
  });
  stopOfficialLoginPoll();
  officialLoginTimer = setInterval(() => sniffAuthWindow(officialLoginWin, officialLoginTarget), 2000);
  if (typeof officialLoginTimer.unref === 'function') officialLoginTimer.unref();
  // 用户主动关掉官方窗口（未登录）也要让渲染层复位等待态
  officialLoginWin.on('close', () => {
    if (officialLoginTarget && !officialLoginTarget.isDestroyed()) {
      officialLoginTarget.send('auth:official-closed', {});
    }
  });
}

ipcMain.on('auth:open-official', (event, phone) => createOfficialLoginWindow(event, phone));

// ===== 抖音账号登录（官方 OAuth 授权码流程）=====
// 站点前端源码（xz 模块）里抖音登录就是这么拼链接的，没有服务端签名：
//   state         = 'hongguo_pc_' + 24 字节随机值的 hex（48 位）
//   redirect_uri  = origin + '#' + 'next=' + encodeURIComponent(当前路径)
//   state 存 sessionStorage['hongguo:pc-douyin-login']（含 next/createdAt/pageType，10 分钟有效）
//                  + cookie 'hg_douyin_return_<state>'（JOSN: next/createdAt，Max-Age=600）
//   跳转          = https://open.douyin.com/platform/oauth/connect/?client_key=awq615vmv7onbdx9
//                   &scope=user_info&optionalScope=&response_type=code&state=…&redirect_uri=…
// 用户在抖音授权页扫码/登录 → 回跳 hongguoduanju.com?code=…&state=…#next=%2F，官方页面自己去换会话：
//   WebInterfaceSdk({aid:513755, host:origin}).login.bindWithMobileLogin({code, platform:'aweme',
//   platform_app_id:23377, change_bind:0, need_mobile:0}) → 写 sessionid cookie。
// 我们只做三件事：在官方页里把 state/sessionStorage 摆好、把窗口带到抖音授权页、轮询 cookie 判成功。
const DOUYIN_CLIENT_KEY = 'awq615vmv7onbdx9';
const DOUYIN_ORIGIN = 'https://hongguoduanju.com';
const DOUYIN_REDIRECT_URI = `${DOUYIN_ORIGIN}#${new URLSearchParams({ next: '/' }).toString()}`;
// 抖音授权成功后，页面会尝试跳自定义协议 bitbrowser://…（client_key 归属方是比特浏览器）。
// Windows 上没注册这个协议就会弹「获取打开此 link 的应用」系统框，且页面 JS 被挂住、登录走不完。
// 处理方式：在 will-navigate 里拦下来（Electron 此时还未交给系统），从 URL 里取 code，
// 直接让后端换会话（/api/auth/douyin/exchange），不再依赖页面回调。
const DOUYIN_BACKEND_BASE = 'http://127.0.0.1:8788';
let douyinLoginWin = null;
let douyinLoginTimer = null;
let douyinLoginTarget = null;

// 从自定义协议回跳 URL 里取授权码，交给后端换会话；成功则回传渲染层并关窗口
async function exchangeDouyinCode(rawUrl) {
  let code = '';
  try {
    const u = new URL(String(rawUrl || ''));
    code =
      u.searchParams.get('code') ||
      u.searchParams.get('authorization_code') ||
      u.searchParams.get('auth_code') ||
      '';
    // 少数实现把参数塞在 hash 里（#code=…&state=…），补一层兜底
    if (!code && u.hash) {
      const hp = new URLSearchParams(u.hash.replace(/^#/, ''));
      code = hp.get('code') || hp.get('authorization_code') || hp.get('auth_code') || '';
    }
  } catch (_) {
    return false;
  }
  if (!code) {
    console.log('[hongguo] douyin 回跳无 code:', String(rawUrl).slice(0, 160));
    return false;
  }
  try {
    const res = await fetch(`${DOUYIN_BACKEND_BASE}/api/auth/douyin/exchange`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ code })
    });
    const r = await res.json().catch(() => null);
    if (!r || !r.ok) {
      console.log('[hongguo] douyin code 换会话失败:', JSON.stringify(r || {}).slice(0, 220));
      notifyDouyinWindow('登录未完成，请重新扫码或更换登录方式');
      return false;
    }
    // 顺手把窗口里已经下发的红果 cookie 一起交给后端（站点若已自行登录，jar 会更完整）
    let winCookies = [];
    if (isWindowAlive(douyinLoginWin)) {
      try {
        const list = await douyinLoginWin.webContents.session.cookies.get({});
        winCookies = list
          .filter((c) => /hongguoduanju\.com$/.test(String(c.domain || '').replace(/^\./, '')))
          .map((c) => ({ name: c.name, value: c.value }));
      } catch (_) {}
    }
    stopDouyinLoginPoll();
    const t = douyinLoginTarget;
    if (t && !t.isDestroyed()) {
      t.send('auth:official-cookies', { ok: true, cookies: winCookies, user: r.user, channel: 'douyin' });
    }
    if (isWindowAlive(douyinLoginWin)) douyinLoginWin.close();
    console.log('[hongguo] douyin login success:', String((r.user && r.user.id) || ''), 'cookies=' + winCookies.length);
    return true;
  } catch (error) {
    console.log('[hongguo] douyin code 换会话异常:', error.message);
    notifyDouyinWindow('网络异常，登录未完成，请重试');
    return false;
  }
}

// 授权窗口内的轻量提示（不引官网 UI，只在抖音页角落浮一条，几秒后自动淡出）
function notifyDouyinWindow(text) {
  if (!isWindowAlive(douyinLoginWin)) return;
  const payload = JSON.stringify(String(text || ''));
  const code = `(function(){
  try {
    var id = "hg-login-toast";
    var old = document.getElementById(id);
    if (old) old.remove();
    var d = document.createElement("div");
    d.id = id;
    d.textContent = ${payload};
    d.style.cssText = "position:fixed;left:50%;top:16px;transform:translateX(-50%);z-index:2147483647;padding:8px 16px;border-radius:999px;background:rgba(0,0,0,.82);color:#fff;font:13px/1.5 -apple-system,BlinkMacSystemFont,'Segoe UI',sans-serif;box-shadow:0 6px 20px rgba(0,0,0,.3);pointer-events:none;opacity:0;transition:opacity .2s ease-out;";
    document.documentElement.appendChild(d);
    requestAnimationFrame(function(){ d.style.opacity = "1"; });
    setTimeout(function(){ d.style.opacity = "0"; setTimeout(function(){ d.remove(); }, 260); }, 3600);
  } catch (e) {}
})();`;
  douyinLoginWin.webContents.executeJavaScript(code).catch(() => {});
}

function stopDouyinLoginPoll() {
  if (douyinLoginTimer) {
    clearInterval(douyinLoginTimer);
    douyinLoginTimer = null;
  }
}

function buildDouyinAuthorizeUrl(state) {
  // 端点必须是官方 PC 授权页 /platform/oauth/pc/auth（实测抓自官网「登录注册」点击后的跳转）：
  // 旧的 /platform/oauth/connect/（含 /connect）会直接拿浏览器里已有的抖音登录态静默授权，
  // 页面连"换账号"都不给，于是永远登回同一个抖音号；pc/auth 才会渲染带账号切换的授权页。
  const u = new URL('https://open.douyin.com/platform/oauth/pc/auth');
  u.search = new URLSearchParams({
    client_key: DOUYIN_CLIENT_KEY,
    scope: 'user_info',
    optionalScope: '',
    state,
    response_type: 'code',
    redirect_uri: DOUYIN_REDIRECT_URI
  }).toString();
  return u.toString();
}

// 官方页里摆好 state（sessionStorage + cookie）后跳授权页；官方回调返回时靠它校验 state。
function douyinStartScript() {
  const state = 'hongguo_pc_' + require('crypto').randomBytes(24).toString('hex');
  const authorize = buildDouyinAuthorizeUrl(state);
  const now = Date.now();
  return `(function () {
  var state = ${JSON.stringify(state)};
  var authorize = ${JSON.stringify(authorize)};
  try {
    sessionStorage.setItem("hongguo:pc-douyin-login", JSON.stringify({
      state: state, next: ${JSON.stringify(DOUYIN_ORIGIN + '/')}, createdAt: ${now}, pageType: 1
    }));
    sessionStorage.setItem("hg:douyin-started", "1");
    document.cookie = "hg_douyin_return_" + state + "=" + encodeURIComponent(JSON.stringify({
      next: "/", createdAt: ${now}
    })) + "; Path=/; Max-Age=600; SameSite=Lax; Secure";
  } catch (e) {}
  location.href = authorize;
  return state;
})();`;
}

// 抖音授权窗口的页面外壳（拖动条 + 关闭键），与官方登录窗口一致；同时决定是否要起授权跳转
function injectDouyinLoginChrome() {
  if (!isWindowAlive(douyinLoginWin)) return;
  const w = douyinLoginWin;
  const url = String(w.webContents.getURL() || '');
  const chromeCode = `(function () {
  // macOS 走系统原生标题栏（自带红绿灯 / 拖动 / 关闭），不再叠自绘外壳
  if (${isMac ? 'true' : 'false'}) return;
  if (document.getElementById("hg-login-drag")) return;
  // 关窗键同时适配深色的红果页与近白的抖音授权页：深色半透明底 + 白叉 + 浅色描边环，
  // 在两种底色下都能看清（不做主题判定，避免页面还没上色时判错）
  var css = document.createElement("style");
  css.textContent = [
    "#hg-login-drag{position:fixed;top:0;left:0;right:0;height:8px;z-index:2147483646;-webkit-app-region:drag;}",
    "#hg-login-close{position:fixed;top:12px;right:16px;width:32px;height:32px;margin:0;padding:0;border:0;border-radius:8px;background:rgba(0,0,0,.55);box-shadow:0 0 0 1px rgba(255,255,255,.18);cursor:pointer;z-index:2147483647;display:flex;align-items:center;justify-content:center;transition:background .2s ease-out;}",
    "#hg-login-close:hover{background:rgba(0,0,0,.72);}",
    "#hg-login-close svg{width:14px;height:14px;display:block;stroke:rgba(255,255,255,.92);stroke-width:1.6;}"
  ].join("\\n");
  document.head.appendChild(css);
  var drag = document.createElement("div");
  drag.id = "hg-login-drag";
  document.documentElement.appendChild(drag);
  var btn = document.createElement("button");
  btn.id = "hg-login-close";
  btn.type = "button";
  btn.title = "关闭";
  btn.innerHTML = '<svg viewBox="0 0 14 14" fill="none" stroke-linecap="round"><path d="M3 3l8 8M11 3l-8 8"/></svg>';
  btn.addEventListener("click", function () { window.close(); });
  document.documentElement.appendChild(btn);
})();`;
  w.webContents.executeJavaScript(chromeCode).catch(() => {});
  // 授权码由后端直接换会话，不需要官方页面配合，窗口直接落在抖音授权页，
  // 不再注入 state / 二次跳转（旧逻辑会让窗口先闪一下官网首页）。
}

function createDouyinLoginWindow(event) {
  const sender = event && event.sender && !event.sender.isDestroyed() ? event.sender : null;
  if (isWindowAlive(douyinLoginWin)) {
    douyinLoginTarget = sender || douyinLoginTarget;
    bringToFront(douyinLoginWin);
    return;
  }
  douyinLoginTarget = sender;
  const parent = isWindowAlive(win) ? win : undefined;
  const opts = {
    width: 1180,
    height: 840,
    minWidth: 860,
    minHeight: 640,
    parent,
    show: false,
    backgroundColor: '#131414',
    webPreferences: {
      partition: 'persist:hongguo-login',
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true
    }
  };
  // macOS：抖音授权页同样是第三方页面，用系统原生标题栏承载红绿灯（理由同官方登录窗）
  if (!isMac) {
    opts.frame = false;
    opts.icon = path.join(__dirname, 'icon.ico');
  }
  douyinLoginWin = new BrowserWindow(opts);
  douyinLoginWin.webContents.setUserAgent(OFFICIAL_LOGIN_UA);
  // 直接打开抖音授权页：不经过官网首页（授权码由后端换会话，不需要页面侧 state）
  const douyinState = 'hongguo_pc_' + require('crypto').randomBytes(24).toString('hex');
  douyinLoginWin.loadURL(buildDouyinAuthorizeUrl(douyinState));
  let douyinShown = false;
  const showDouyinWindow = () => {
    if (douyinShown || !isWindowAlive(douyinLoginWin)) return;
    douyinShown = true;
    douyinLoginWin.show();
  };
  douyinLoginWin.webContents.on('did-navigate', (_e, url) => {
    try {
      if (/douyin\.com$/i.test(new URL(String(url)).hostname)) showDouyinWindow();
    } catch (_) {}
  });
  douyinLoginWin.once('ready-to-show', () => setTimeout(showDouyinWindow, 2500));
  // 授权完成后的所有"回跳"都在这里截住，一律不真的离开授权页：
  // ① 自定义协议（bitbrowser://…，抖音页会拿它去唤起比特浏览器）→ 阻止系统弹外部应用框；
  // ② 带 code 的 http 回跳（官网回调页）→ 不再回官网，直接后端换会话。
  douyinLoginWin.webContents.on('will-navigate', (e, url) => {
    const text = String(url || '');
    if (!/^https?:/i.test(text)) {
      e.preventDefault();
      console.log('[hongguo] douyin 自定义协议回跳:', text.slice(0, 200));
      exchangeDouyinCode(text);
      return;
    }
    let hasCode = false;
    try {
      hasCode = Boolean(new URL(text).searchParams.get('code'));
    } catch (_) {}
    if (hasCode && /hongguoduanju\.com$/i.test(new URL(text).hostname)) {
      e.preventDefault();
      console.log('[hongguo] douyin 官网回调截获:', text.slice(0, 160));
      exchangeDouyinCode(text);
    }
  });
  douyinLoginWin.webContents.setWindowOpenHandler(({ url }) => {
    if (!/^https?:/i.test(String(url))) exchangeDouyinCode(url);
    return { action: 'deny' };
  });
  douyinLoginWin.webContents.on('did-finish-load', injectDouyinLoginChrome);
  douyinLoginWin.webContents.on('did-stop-loading', injectDouyinLoginChrome);
  // 用户主动关掉授权窗口（未完成登录）也要让渲染层复位等待态。
  // 只在 closed 里发一次：close 事件在 destroy / window.close 下都会走到 closed，避免重复/漏发。
  douyinLoginWin.on('closed', () => {
    stopDouyinLoginPoll();
    douyinLoginWin = null;
    const t = douyinLoginTarget;
    douyinLoginTarget = null;
    if (t && !t.isDestroyed()) {
      t.send('auth:official-closed', {});
    }
  });
  stopDouyinLoginPoll();
  douyinLoginTimer = setInterval(() => sniffAuthWindow(douyinLoginWin, douyinLoginTarget), 2000);
  if (typeof douyinLoginTimer.unref === 'function') douyinLoginTimer.unref();
}

ipcMain.on('auth:open-douyin', (event) => createDouyinLoginWindow(event));


// 关闭确认弹窗“确认关闭”：联动关闭主窗口与播放窗口
ipcMain.on('win:close-confirmed', () => {
  allowMainClose = true;
  resetCloseCoordination();
  if (isWindowAlive(playerWin)) playerWin.close();
  if (isWindowAlive(win)) win.close();
  allowMainClose = false;
});

// 关闭确认弹窗“取消”：放弃本次关闭，复位协调状态，后续关闭恢复正常
ipcMain.on('win:close-cancel', () => {
  resetCloseCoordination();
});

// 一次性读取系统剪贴板文本：仅供分享弹窗的「读取剪贴板」按钮在用户点击时调用。
// 不做后台轮询、不自动弹窗——读取动作完全由用户触发。
ipcMain.handle('clip:read', () => {
  try {
    return clipboard.readText() || '';
  } catch (_) {
    return '';
  }
});

// 分享「复制链接」：写入系统剪贴板（与 clip:read 同族的唯一写入口）
ipcMain.handle('clip:write', (_e, text) => {
  try {
    clipboard.writeText(String(text || ''));
    return true;
  } catch (_) {
    return false;
  }
});

// 聚焦主窗口：隐藏/最小化则还原显示；已关闭则兜底重建，保证“回到主界面”可靠可用
function focusMainWindow() {
  if (!isWindowAlive(win)) {
    createWindow();
    return;
  }
  bringToFront(win);
}

// 「用户又双击了一次图标」：抢锁失败的进程已自杀，这里负责把已有实例的主窗口亮出来。
// 三步走，对应三个常见状态：
//   1) 主窗口在（可能被播放模式最小化了）→ focusMainWindow 负责 restore + show + focus；
//   2) 主窗口已销毁（极端情况）→ createWindow 兜底重建，绝不返回「什么都没发生」；
//   3) Windows 前台锁定：第二个进程此刻才是前台进程，首个进程的 SetForegroundWindow 常常
//      只闪任务栏而不真正抢到焦点，所以短暂置顶 1.2s 保证用户确实看到窗口，随后撤销。
//      撤销复用 clearMainOnTop（连同看门狗一起清），不会残留 WS_EX_TOPMOST。
function raiseMainFromSecondInstance() {
  focusMainWindow();
  if (!isWindowAlive(win)) return;
  try { win.moveTop(); } catch (_) {}
  win.focus();
  // 关闭确认流程进行中（主窗口已被 raiseMainForConfirm 置顶）时不抢它的看门狗
  if (closeAllPending) return;
  try { win.setAlwaysOnTop(true); } catch (_) {}
  if (onTopWatchdog) clearTimeout(onTopWatchdog);
  onTopWatchdog = setTimeout(() => clearMainOnTop(), 1200);
  if (onTopWatchdog && typeof onTopWatchdog.unref === 'function') onTopWatchdog.unref();
}

// 撤销主窗口的临时置顶。任何会结束「关闭确认流程」的路径都必须调用它，
// 否则主窗口会残留 WS_EX_TOPMOST，永久压在其他应用窗口之上（曾导致无法把焦点切走）。
function clearMainOnTop() {
  if (onTopWatchdog) {
    clearTimeout(onTopWatchdog);
    onTopWatchdog = null;
  }
  try {
    if (win && !win.isDestroyed()) win.setAlwaysOnTop(false);
  } catch (_) {}
}

// 复位关闭协调状态，并保证主窗口不残留置顶
function resetCloseCoordination() {
  closeAllPending = false;
  mainCloseReceived = false;
  playerAloneClosing = false;
  clearMainOnTop();
}

// 「关闭全部窗口」场景下播放窗口仍开着，临时置顶主窗口以确保确认弹窗可见，待确认/取消后还原。
// 同时挂看门狗：若确认弹窗因渲染进程异常等原因始终没有回应，30s 后自动撤销置顶，
// 避免主窗口无限期抢占焦点。
function raiseMainForConfirm() {
  focusMainWindow();
  try {
    if (win && !win.isDestroyed()) win.setAlwaysOnTop(true);
  } catch (_) {}
  if (onTopWatchdog) clearTimeout(onTopWatchdog);
  onTopWatchdog = setTimeout(() => {
    onTopWatchdog = null;
    clearMainOnTop();
  }, 30000);
  if (onTopWatchdog && typeof onTopWatchdog.unref === 'function') onTopWatchdog.unref();
}

// 播放窗口 logo 点击：最小化播放窗口并聚焦主窗口
ipcMain.on('player:minimize-focus-main', (event) => {
  const w = senderWin(event);
  if (w) resetHoverThen(w, () => w.minimize());
  focusMainWindow();
});

// 播放窗口内点击演员：聚焦主窗口并在主窗口中打开演员详情页
ipcMain.on('player:open-character', (_event, id) => {
  if (!id) return;
  if (!isWindowAlive(win)) {
    // 主窗口已关闭：兜底重建，待页面加载完成后再投递演员详情导航
    createWindow();
    if (isWindowAlive(win)) {
      win.webContents.once('did-finish-load', () => {
        if (isWindowAlive(win)) win.webContents.send('app:open-character', String(id));
      });
    }
    return;
  }
  focusMainWindow();
  win.webContents.send('app:open-character', String(id));
});

// 打包模式下，随应用拉起内置后端（custom-server），使安装包开箱即用。
// 以 ELECTRON_RUN_AS_NODE 复用 Electron 自带的 Node 运行后端入口，无需额外分发 Node。
// dev 模式下后端由开发者单独启动（见 README），此处跳过。
function startBackend() {
  if (!app.isPackaged) return;
  try {
    const backendEntry = path.join(process.resourcesPath, 'backend', 'custom-server', 'index.mjs');
    const dataDir = path.join(app.getPath('userData'), 'backend-data');
    fs.mkdirSync(dataDir, { recursive: true });
    backendChild = spawn(process.execPath, [backendEntry], {
      cwd: dataDir,
      env: {
        ...process.env,
        ELECTRON_RUN_AS_NODE: '1',
        HG_DATA_DIR: dataDir
      },
      stdio: 'ignore'
    });
    backendChild.on('error', (e) => console.error('[backend] spawn error:', e));
    backendChild.on('exit', (code) => console.log('[backend] exited with', code));
    console.log('[backend] started:', backendEntry);
  } catch (e) {
    console.error('[backend] failed to start:', e);
  }
}

function stopBackend() {
  if (backendChild && !backendChild.killed) {
    try {
      backendChild.kill('SIGTERM');
    } catch (_) {}
    backendChild = null;
  }
}

// 再次启动（双击图标 / 任务栏重新打开）：第二个进程已退出，这里把它变成「聚焦当前主窗口」
app.on('second-instance', () => {
  raiseMainFromSecondInstance();
});

app.whenReady().then(() => {
  // 先同步系统层主题（滚动条 / 原生控件 / macOS 红绿灯），再建窗口，
  // 这样首个窗口从创建起就是用户上次选的主题，不会先暗后亮。
  try {
    nativeTheme.themeSource = currentTheme();
  } catch (_) {}
  startBackend();
  createWindow();
  app.on('activate', () => {
    if (BrowserWindow.getAllWindows().length === 0) createWindow();
  });
});

app.on('before-quit', () => {
  stopBackend();
});

app.on('window-all-closed', () => app.quit());

