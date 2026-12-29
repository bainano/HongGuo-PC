import React, { useCallback, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import {
  registerCleanup,
  isSuppressed,
  pointerMovedSinceSuppress,
  arm,
  dismissNow
} from '../interactionState.js';

/*
 * 全局统一悬浮提示（替代原生 title）。
 *
 * 本组件只负责渲染与注册；抑制态、生命周期同步清理、动作前置关闭、指针/键盘活跃
 * 判定统一由 interactionState.js 管理（全局交互态收口，非提示组件私有逻辑）。
 * - 点击前置关闭：宿主 onClickCapture 在控件自身 onClick 之前同步关掉全部提示，
 *   覆盖窗口三键 / 回主界面 / 导航等一切被 Tip 包裹的控件（含键盘 Enter/Space）。
 * - 聚焦显示仅限键盘（:focus-visible），鼠标点击获焦不点亮。
 * - CSS :hover 高亮残留由主进程按真实光标注入 mouseMove 恢复真值（main.js
 *   attachHoverTruth），不在渲染侧做 pointer-events hack。
 */
export default function Tip({ label, multiline = false, children }) {
  const hostRef = useRef(null);
  const [tip, setTip] = useState(null);

  const show = useCallback(
    (e) => {
      // 抑制期间：非真实移动（补发的陈旧 hover）一律忽略，不显示
      if (isSuppressed()) {
        if (!pointerMovedSinceSuppress(e)) return;
        arm();
      }
      const host = hostRef.current;
      if (!host || !label) return;
      const el = host.firstElementChild || host;
      const r = el.getBoundingClientRect();
      if (!r.width && !r.height) return;
      setTip({
        cx: r.left + r.width / 2,
        // 元素距顶不足 64px（如标题栏按钮）时提示显示在下方
        below: r.top < 64,
        y: r.top < 64 ? r.bottom : r.top
      });
    },
    [label]
  );

  const hide = useCallback(() => setTip(null), []);

  // 指针真正离开宿主：隐藏并解除抑制（重新悬停时提示可正常出现）
  const onLeave = useCallback(() => {
    hide();
    arm();
  }, [hide]);

  // 把本实例清理回调注册到全局交互态（生命周期/前置关闭时统一清空）
  React.useEffect(() => registerCleanup(hide), [hide]);

  // 组件卸载（如导航离开播放窗口）时确保清理提示状态
  React.useEffect(() => () => setTip(null), []);

  if (!label) return children;

  return (
    <span
      ref={hostRef}
      className="hg-tip-host"
      onMouseEnter={show}
      onMouseLeave={onLeave}
      onClickCapture={dismissNow}
      onFocus={(e) => {
        // 仅键盘聚焦（:focus-visible）显示；抑制期间（窗口刚切回）不显示
        if (isSuppressed()) return;
        const t = e.target;
        if (t && typeof t.matches === 'function' && t.matches(':focus-visible')) {
          show();
        }
      }}
      onBlur={hide}
    >
      {children}
      {tip &&
        createPortal(
          <span
            role="tooltip"
            className={
              'hg-tip' +
              (tip.below ? ' hg-tip-below' : '') +
              (multiline ? ' hg-tip-multiline' : '')
            }
            style={{ left: tip.cx, top: tip.y }}
          >
            {label}
          </span>,
          document.body
        )}
    </span>
  );
}