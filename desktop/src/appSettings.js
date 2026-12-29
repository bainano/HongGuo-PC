// 设置读写（渲染层）：持久化在主进程（settings-store.js），这里只做取值、订阅与写入。
// 纯浏览器（网页版）无 Electron 桥：返回默认值，调用 setSettings 时静默失败。
import { useEffect, useState } from 'react';

export const SETTINGS_DEFAULTS = { playback: { inMainWindow: false }, appearance: { theme: 'dark' } };

export function normalizeSettings(raw) {
  const out = { playback: { inMainWindow: false }, appearance: { theme: 'dark' } };
  if (raw && raw.playback && typeof raw.playback === 'object') {
    out.playback.inMainWindow = raw.playback.inMainWindow === true;
  }
  if (raw && raw.appearance && typeof raw.appearance === 'object') {
    out.appearance.theme = raw.appearance.theme === 'light' ? 'light' : 'dark';
  }
  return out;
}

// 把主题写到 <html data-theme>：全局所有 CSS 令牌都挂在这个属性上（见 styles/global.css）
export function applyTheme(theme) {
  const next = theme === 'light' ? 'light' : 'dark';
  if (typeof document !== 'undefined' && document.documentElement) {
    if (document.documentElement.dataset.theme !== next) {
      document.documentElement.dataset.theme = next;
    }
  }
  return next;
}

function bridge() {
  return typeof window !== 'undefined' ? window.hgWin || null : null;
}

// 订阅式读取：启动拉一次，之后跟随主进程 settings:changed 广播更新
export function useSettings() {
  const [settings, setSettings] = useState(() => normalizeSettings(SETTINGS_DEFAULTS));
  useEffect(() => {
    const c = bridge();
    if (!c || !c.getSettings) return undefined;
    let alive = true;
    c.getSettings()
      .then((v) => {
        if (alive) setSettings(normalizeSettings(v));
      })
      .catch(() => {});
    const off = c.onSettingsChange ? c.onSettingsChange((v) => setSettings(normalizeSettings(v))) : null;
    return () => {
      alive = false;
      if (off) off();
    };
  }, []);
  return settings;
}

// 写入：主进程落盘后广播，本窗口通过 settings:changed 收到同一份结果
export async function updateSettings(patch) {
  const c = bridge();
  if (!c || !c.setSettings) return null;
  try {
    return normalizeSettings(await c.setSettings(patch));
  } catch (_) {
    return null;
  }
}
