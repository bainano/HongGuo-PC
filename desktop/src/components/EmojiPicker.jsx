import React, { useEffect, useRef, useState } from 'react';
import { EMOJI_LIST } from './EmojiText.jsx';
import Tip from './Tooltip.jsx';

// ===== 评论表情选择（复用 EmojiText 的官方 dragon-emoji 资源）=====
// 只做「插入 token」这一件事：点击表情把 `[名称]` 交给上层按光标插入，
// 渲染仍由 EmojiText 统一解析，保证自己发的评论与官方评论同一套表情。
export default function EmojiPicker({ onPick, className = '' }) {
  const [open, setOpen] = useState(false);
  const rootRef = useRef(null);

  useEffect(() => {
    if (!open) return undefined;
    const onDown = (e) => {
      if (rootRef.current && !rootRef.current.contains(e.target)) setOpen(false);
    };
    document.addEventListener('mousedown', onDown);
    return () => document.removeEventListener('mousedown', onDown);
  }, [open]);

  return (
    <span className={'pl-emoji-picker ' + className} ref={rootRef} data-popover-root>
      <button
        type="button"
        className="pl-emoji-btn"
        aria-label="插入表情"
        aria-expanded={open}
        onClick={() => setOpen((v) => !v)}
      >
        <svg width="18" height="18" viewBox="0 0 24 24" fill="none" aria-hidden="true">
          <circle cx="12" cy="12" r="9" stroke="currentColor" strokeWidth="1.5" />
          <circle cx="9" cy="10" r="1.1" fill="currentColor" />
          <circle cx="15" cy="10" r="1.1" fill="currentColor" />
          <path d="M8.2 14.2c1.1 1.5 2.4 2.2 3.8 2.2s2.7-.7 3.8-2.2" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" />
        </svg>
      </button>
      {open && (
        <span className="pl-emoji-panel" role="listbox" aria-label="表情">
          {EMOJI_LIST.map((e) => (
            <Tip key={e.name} label={e.name}>
              <button
                type="button"
                role="option"
                className="pl-emoji-option"
                onClick={() => {
                  onPick?.(e.name);
                  setOpen(false);
                }}
              >
                <img src={e.url} alt={e.name} loading="lazy" decoding="async" draggable="false" />
              </button>
            </Tip>
          ))}
        </span>
      )}
    </span>
  );
}
