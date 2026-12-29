import React from 'react';
import NavTools from './NavTools.jsx';
import WindowControls from './WindowControls.jsx';
import Tip from './Tooltip.jsx';
import iconPc from '../assets/icon-pc.svg';
import { macTitleBarDoubleClick } from '../platform.js';

// 独立播放窗口标题栏：复用主窗口标题栏组件（logo + 导航工具 + 窗口控制），
// 仅保留 logo 展示区与窗口控制区，移除导航链接与搜索框；
// logo 为无文字版红果图标，点击 = 最小化播放窗口并聚焦主窗口。
// title：窗口标题（绝对居中展示）——播放窗口为「播放XXX」，推荐窗口固定「推荐」。
export default function TitleBar({
  title = '',
  onLogoClick,
  canGoBack = false,
  canGoForward = false,
  onBack,
  onForward,
  onRefresh
}) {
  return (
    <div className="pl-titlebar" onDoubleClick={macTitleBarDoubleClick}>
      <Tip label="回到主界面">
        <button
          type="button"
          className="tb-logo"
          onClick={onLogoClick}
          aria-label="回到主界面"
        >
          <img className="tb-logo-img" src={iconPc} alt="" draggable="false" />
          <span className="tb-logo-text">回到主界面</span>
        </button>
      </Tip>
      <NavTools
        canGoBack={canGoBack}
        canGoForward={canGoForward}
        onBack={onBack}
        onForward={onForward}
        onRefresh={onRefresh}
      />
      {/* 绝对居中标题区：与左右控件区独立布局，窗口宽度变化时始终居中 */}
      {title && (
        <Tip label={title}>
          <div className="pl-titlebar-title">{title}</div>
        </Tip>
      )}
      <WindowControls />
    </div>
  );
}
