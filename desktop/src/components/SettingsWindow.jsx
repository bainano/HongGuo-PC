import React, { useEffect, useRef, useState } from 'react';
import WindowControls from './WindowControls.jsx';
import { macTitleBarDoubleClick } from '../platform.js';
import PlaybackSection from './settings/PlaybackSection.jsx';
import AppearanceSection from './settings/AppearanceSection.jsx';
import AboutSection from './settings/AboutSection.jsx';
import '../styles/settings.css';

// 设置窗口（?settings=1）：左侧栏 + 右侧内容区。
// 不复用 TitleBar：它的 logo 语义是「最小化窗口并回主界面」，对设置窗不成立，
// 故这里自绘一条轻标题栏（拖动区 + 标题 + 窗口三键）。
// 说明：「账号管理（账号与安全）」页已按要求移除 —— 登录/换号统一走主窗口的登录弹窗，
// 抖音换号问题改由「官方 PC 授权页（pc/auth，自带账号切换）」解决，不再靠清残留。
const NAV = [
  { id: 'appearance', label: '外观' },
  { id: 'playback', label: '播放与窗口' },
  { id: 'about', label: '关于' }
];

const TITLEBAR_H = 44;

export default function SettingsWindow() {
  const [tab, setTab] = useState('appearance');
  const contentRef = useRef(null);

  // 内容自适应：不同分页内容高度差异很大（关于页最短），窗口固定 560 会留大片空白。
  // 每页渲染后量一次内容真实高度，回传主进程收紧窗口；窗口高度变化不会反向影响内容高度，故不循环。
  useEffect(() => {
    const el = contentRef.current;
    const bridge = window.hgWin;
    if (!el || !bridge || !bridge.fitSettingsHeight) return undefined;
    const measure = () => {
      const inner = el.firstElementChild;
      if (!inner) return;
      const cs = getComputedStyle(el);
      const padTop = parseFloat(cs.paddingTop) || 0;
      const padBottom = parseFloat(cs.paddingBottom) || 0;
      const height = Math.ceil(TITLEBAR_H + padTop + padBottom + inner.getBoundingClientRect().height);
      bridge.fitSettingsHeight(height);
    };
    const raf = requestAnimationFrame(measure);
    // 内容异步变化（如账号信息、残留探测结果回填）时再量一次
    const ro = new ResizeObserver(measure);
    if (el.firstElementChild) ro.observe(el.firstElementChild);
    return () => {
      cancelAnimationFrame(raf);
      ro.disconnect();
    };
  }, [tab]);

  return (
    <div className="stg-root">
      <div className="stg-titlebar" onDoubleClick={macTitleBarDoubleClick}>
        <span className="stg-title">设置</span>
        <WindowControls />
      </div>
      <div className="stg-body">
        <nav className="stg-sidebar" aria-label="设置分类">
          {NAV.map((item) => (
            <button
              key={item.id}
              type="button"
              className={'stg-nav-item' + (tab === item.id ? ' is-active' : '')}
              aria-current={tab === item.id ? 'page' : undefined}
              onClick={() => setTab(item.id)}
            >
              {item.label}
            </button>
          ))}
        </nav>
        <main className="stg-content" ref={contentRef}>
          {tab === 'appearance' && <AppearanceSection />}
          {tab === 'playback' && <PlaybackSection />}
          {tab === 'about' && <AboutSection />}
        </main>
      </div>
    </div>
  );
}
