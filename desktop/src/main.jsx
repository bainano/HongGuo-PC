import React from 'react';
import { createRoot } from 'react-dom/client';
import App from './App.jsx';
import { useSettings, applyTheme } from './appSettings.js';
import './styles/global.css';
import './styles/meta.css';
import './styles/pagination.css';
import './styles/nav.css';
import './styles/sections.css';
import './styles/category.css';
import './styles/rank.css';
import './styles/detail.css';
import './styles/player.css';
import './styles/search.css';
import './styles/loader.css';
import './styles/mine.css';

createRoot(document.getElementById('root')).render(
  <React.StrictMode>
    <ThemeRoot>
      <App />
    </ThemeRoot>
  </React.StrictMode>
);

// 主题宿主：所有窗口共用（主窗口 / 播放窗 / 推荐窗 / 设置窗都是这一个入口）。
// 首帧用 preload 传进来的 initialTheme（已由 preload 写到 data-theme，不闪），
// 之后跟随主进程广播的 settings:changed 实时切换；网页版（无 Electron 桥）保持默认深色。
function ThemeRoot({ children }) {
  const settings = useSettings();
  React.useEffect(() => {
    applyTheme(settings.appearance.theme);
  }, [settings.appearance.theme]);
  return children;
}
