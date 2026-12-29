import React, { useEffect, useRef } from 'react';

/**
 * 播放页统一浮层（popover）基础设施
 * ------------------------------------------------------------------
 * 控制栏/画面上的所有弹出面板（画质、倍速、弹幕设置、音量、分享）共用这一套：
 *   1. 一个字符串状态集中管理「当前打开的是哪个面板」，天然互斥，不会出现两个面板同时展开；
 *   2. 点击空白处关闭 —— 在 document 捕获阶段监听 pointerdown，只要点击不在面板容器
 *      （[data-popover-root]）内就关闭；
 *   3. 点击另一个面板的触发按钮时「只关闭、不吞掉这次点击」，于是同一个 click 里
 *      旧面板关闭 + 新面板打开，不需要点两次；
 *   4. 点击画面等真正的空白区时，关闭后吞掉紧接的 click，避免「顺手把视频暂停了」；
 *      吞标记带 600ms 时效 —— pointerdown 不总有配对的 click（拖拽、右键），
 *      布尔标记会残留下来误吞之后一次无关点击；
 *   5. 监听器常驻（用 ref 读取当前 open）：关闭那一刻 effect 不会被卸载，
 *      否则「关闭 → click」之间监听器已消失，吞 click 会失效；
 *   6. 玻璃背景统一定义在 CSS 的 .pl-popover 上，各面板只覆盖尺寸/定位。
 */

/** 关闭浮层的公共 hook：open 为当前打开的面板名（null 表示没有） */
export function useDismissPopover(open, onClose) {
  const openRef = useRef(open);
  openRef.current = open;

  useEffect(() => {
    let swallowUntil = 0;
    const isInside = (target) =>
      target instanceof Element && !!target.closest('[data-popover-root]');
    const isTrigger = (target) =>
      target instanceof Element && !!target.closest('[data-popover-trigger]');

    const onPointerDown = (e) => {
      if (!openRef.current) return;
      if (isInside(e.target)) return; // 面板内部点击不关闭
      if (!isTrigger(e.target)) swallowUntil = performance.now() + 600;
      onClose();
    };
    const onClickCapture = (e) => {
      if (performance.now() > swallowUntil) return;
      swallowUntil = 0;
      e.stopPropagation();
      e.preventDefault();
    };
    document.addEventListener('pointerdown', onPointerDown, true);
    document.addEventListener('click', onClickCapture, true);
    return () => {
      document.removeEventListener('pointerdown', onPointerDown, true);
      document.removeEventListener('click', onClickCapture, true);
    };
  }, [onClose]);
}

/** 统一的弹出面板外壳：只负责玻璃基座（.pl-popover），尺寸/定位由调用方 class 决定 */
export function Popover({ className = '', children, ...rest }) {
  const ref = useRef(null);
  return (
    <div ref={ref} className={'pl-popover ' + className} {...rest}>
      {children}
    </div>
  );
}
