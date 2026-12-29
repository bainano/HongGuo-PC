// HongguoTV 桌面版 —— 预加载脚本：向页面暴露窗口控制 API
const { contextBridge, ipcRenderer } = require('electron');

// 主题名由主进程通过 additionalArguments 传进来（--hg-theme=dark|light）。
// preload 在页面脚本之前执行，这里先把 html[data-theme] 挂上：
// 首帧就按正确主题上色，避免「先暗后亮」的白/黑闪。
const THEME_ARG = process.argv.find((arg) => arg.startsWith('--hg-theme=')) || '';
const INITIAL_THEME = THEME_ARG.endsWith('light') ? 'light' : 'dark';

function stampTheme() {
  try {
    if (document && document.documentElement) {
      document.documentElement.dataset.theme = INITIAL_THEME;
      return true;
    }
  } catch (_) {}
  return false;
}
if (!stampTheme()) {
  // 极早期 document 尚未就绪时的兜底（正常不会走到）
  document.addEventListener('readystatechange', stampTheme, { once: true });
}

contextBridge.exposeInMainWorld('hgWin', {
  // 运行平台（'darwin' | 'win32' | 'linux'）：渲染层据此切换 macOS 原生标题栏布局
  platform: process.platform,
  // 窗口创建时的主题（渲染层首帧先用它，随后以 settings:changed 广播为准）
  initialTheme: INITIAL_THEME,
  minimize: () => ipcRenderer.send('win:minimize'),
  toggleMaximize: () => ipcRenderer.send('win:toggle-maximize'),
  close: () => ipcRenderer.send('win:close'),
  onStateChange: (cb) => {
    const handler = (_event, state) => cb(state);
    ipcRenderer.on('win:state', handler);
    return () => ipcRenderer.removeListener('win:state', handler);
  },
  // 打开独立播放窗口（传剧集 ID、单集 ID、可选起播秒数以接力进度）
  openPlayer: (seriesId, episodeId, startTime) =>
    ipcRenderer.send('player:open', seriesId, episodeId || null, Number(startTime) || 0),
  // 打开独立推荐窗口（顶部导航「推荐」）
  openRecommend: (startSeriesId) => ipcRenderer.send('recommend:open', startSeriesId || ''),
  // 推荐窗上报「当前正在看的那一部」，主窗口切开关接管时据此落到同一部
  reportRecommendCurrent: (seriesId) => ipcRenderer.send('recommend:report-current', seriesId || ''),
  // 播放窗口 logo：最小化当前播放窗口并聚焦主窗口
  minimizeAndFocusMain: () => ipcRenderer.send('player:minimize-focus-main'),
  // 播放窗口内点击演员：在主窗口中打开演员详情页
  openCharacterInMain: (id) => ipcRenderer.send('player:open-character', id),
  // 主窗口监听：主进程转发的“打开演员详情页”请求
  onOpenCharacter: (cb) => {
    const handler = (_event, id) => cb(id);
    ipcRenderer.on('app:open-character', handler);
    return () => ipcRenderer.removeListener('app:open-character', handler);
  },
  // 播放窗口监听：主窗口在已有播放窗口中打开新剧（SPA 内部切换）
  onPlayerNavigate: (cb) => {
    const handler = (_event, payload) => cb(payload || {});
    ipcRenderer.on('player:navigate', handler);
    return () => ipcRenderer.removeListener('player:navigate', handler);
  },
  // 主窗口监听：存在活跃播放窗口时，主进程拦截关闭并请求用户确认
  onConfirmClose: (cb) => {
    const handler = () => cb();
    ipcRenderer.on('win:confirm-close', handler);
    return () => ipcRenderer.removeListener('win:confirm-close', handler);
  },
  // 用户在关闭确认弹窗中点击“确认关闭”：联动关闭主窗口与播放窗口
  confirmClose: () => ipcRenderer.send('win:close-confirmed'),
  // 用户在关闭确认弹窗中点击“取消”：放弃本次关闭，复位主进程协调状态
  cancelClose: () => ipcRenderer.send('win:close-cancel'),
  // 一次性读取系统剪贴板文本（分享弹窗「读取剪贴板」按钮点击时调用；非自动监听）
  readClipboard: () => ipcRenderer.invoke('clip:read'),
  // 写入系统剪贴板文本（播放页分享「复制链接」按钮点击时调用）
  writeClipboard: (text) => ipcRenderer.invoke('clip:write', text),
  // 短信被官方风控要求滑块时：打开内嵌官方页面完成登录（官方页自带真实滑块，可带手机号预填）
  openOfficialLogin: (phone) => ipcRenderer.send('auth:open-official', phone || ''),
  // 抖音账号登录：在应用内浏览器窗口里打开官方抖音 OAuth 授权页（扫码/登录后自动回跳建立会话）
  openDouyinLogin: () => ipcRenderer.send('auth:open-douyin'),
  // 官方页面登录成功后回传的 cookie（渲染层交给后端 /api/auth/cookies 建立会话）
  onOfficialLoginCookies: (cb) => {
    const handler = (_event, payload) => cb(payload || {});
    ipcRenderer.on('auth:official-cookies', handler);
    return () => ipcRenderer.removeListener('auth:official-cookies', handler);
  },
  // 官方登录窗口被用户主动关闭（未完成登录）
  onOfficialLoginClosed: (cb) => {
    const handler = () => cb();
    ipcRenderer.on('auth:official-closed', handler);
    return () => ipcRenderer.removeListener('auth:official-closed', handler);
  },
  // ===== 设置（持久化在主进程，变更后广播给所有窗口）=====
  getSettings: () => ipcRenderer.invoke('settings:get'),
  setSettings: (patch) => ipcRenderer.invoke('settings:set', patch || {}),
  onSettingsChange: (cb) => {
    const handler = (_event, settings) => cb(settings || {});
    ipcRenderer.on('settings:changed', handler);
    return () => ipcRenderer.removeListener('settings:changed', handler);
  },
  openSettings: () => ipcRenderer.send('settings:open'),
  // 独立窗口里的登录请求：交给主进程把主窗口提到前台并弹出登录框
  requestLogin: (intent) => ipcRenderer.send('app:request-login', String(intent || '')),
  onOpenLogin: (cb) => {
    const handler = (_event, payload) => cb(payload || {});
    ipcRenderer.on('app:open-login', handler);
    return () => ipcRenderer.removeListener('app:open-login', handler);
  },
  // 设置窗内容自适应：渲染层量出内容高度后回传，由主进程调整窗口高度
  fitSettingsHeight: (height) => ipcRenderer.send('settings:fit-height', Number(height) || 0),
  // ===== 账号管理：登录分区残留探测与清除 =====
  getLoginResidue: () => ipcRenderer.invoke('auth:storage-residue'),
  clearLoginStorage: () => ipcRenderer.invoke('auth:clear-storage'),
  // 账号态变更：通知主进程广播，让其它窗口（设置窗/主窗口）同步刷新
  notifyAuthChanged: () => ipcRenderer.send('auth:changed'),
  onAuthChanged: (cb) => {
    const handler = () => cb();
    ipcRenderer.on('auth:changed', handler);
    return () => ipcRenderer.removeListener('auth:changed', handler);
  },
  // ===== 在主窗口内播放 =====
  // 主窗口上报「当前是否正在播放」（播放中关窗确认的拦截依据）
  reportPlaying: (playing) => ipcRenderer.send('main:playing', Boolean(playing)),
  // 播放窗口上报当前剧集（开关切换接管时以该值为准，而非地址参数）
  reportPlayerCurrent: (payload) => ipcRenderer.send('player:report-current', payload || {}),
  // 主窗口监听：把独立播放窗的内容接管进主窗口（payload 含 seriesId/episodeId/startTime）
  onPlayInMain: (cb) => {
    const handler = (_event, payload) => cb(payload || {});
    ipcRenderer.on('app:play-in-main', handler);
    return () => ipcRenderer.removeListener('app:play-in-main', handler);
  },
  // 主窗口监听：播放已移交回独立播放窗口，主窗口退出播放路由
  onExitPlayer: (cb) => {
    const handler = (_event, payload) => cb(payload || {});
    ipcRenderer.on('app:exit-player', handler);
    return () => ipcRenderer.removeListener('app:exit-player', handler);
  },
  // 主窗口监听：把推荐接管进主窗口（payload 含 seriesId = 推荐窗当时正在看的那一部）
  onOpenRecommendInMain: (cb) => {
    const handler = (_event, payload) => cb(payload || {});
    ipcRenderer.on('app:open-recommend-in-main', handler);
    return () => ipcRenderer.removeListener('app:open-recommend-in-main', handler);
  }
});
