import React, { forwardRef, useCallback, useEffect, useImperativeHandle, useRef } from 'react';
import { emojiUrl } from './EmojiText.jsx';

// ===== 评论输入框（富文本：表情直接显示成图，而不是一串 [名称] 标记）=====
// 为什么不用 <textarea>：textarea 只能显示字符，插入表情只能看到 `[赞]` 这样的 token 文本。
// 这里改成 contenteditable：表情以官方 dragon-emoji <img> 内联显示（与列表里的表情同一张图），
// 发送时再序列化回 `[名称]` token（官方评论协议不变，列表仍由 EmojiText 解析）。
// 高度：min-height 64px / max-height 160px —— 内容多了自己长高，超过上限后内部滚动，
// 不再用 rows/固定高度，也不出现浏览器右下角的拖拽手柄。
// 输入约定：Enter 换行（统一插 <br>）、Ctrl/Cmd+Enter 发送、Esc 交给上层关闭。

const TOKEN_RE = /\[([^[\]]{1,8})\]/g;
const BLOCK_RE = /^(DIV|P|LI)$/;

function imgToken(img) {
  const name = img && img.dataset ? img.dataset.emojiName : '';
  return name ? `[${name}]` : '';
}

function createEmojiImg(name) {
  const url = emojiUrl(name);
  if (!url) return null;
  const img = document.createElement('img');
  img.className = 'pl-emoji';
  img.src = url;
  img.alt = name;
  img.draggable = false;
  img.loading = 'lazy';
  img.decoding = 'async';
  img.contentEditable = 'false';
  img.dataset.emojiName = name;
  return img;
}

// DOM → token 文本（img=[名称]、br=换行、块级元素前补换行）
function serialize(node) {
  let out = '';
  const walk = (n) => {
    for (const c of Array.from(n.childNodes)) {
      if (c.nodeType === 3) out += c.nodeValue;
      else if (c.nodeName === 'IMG') out += imgToken(c);
      else if (c.nodeName === 'BR') out += '\n';
      else if (c.nodeType === 1) {
        if (BLOCK_RE.test(c.nodeName) && out && !out.endsWith('\n')) out += '\n';
        walk(c);
      }
    }
  };
  walk(node);
  return out;
}

// 当前光标在「token 文本」里的偏移（img 按 token 长度计）——纯读取，不改 DOM
function caretTextOffset(root) {
  const sel = window.getSelection();
  if (!sel || !sel.rangeCount) return null;
  const range = sel.getRangeAt(0);
  if (!root.contains(range.startContainer)) return null;
  const target = range.startContainer;
  const targetOffset = range.startOffset;
  let acc = 0;
  let found = null;
  const walk = (n) => {
    for (const c of Array.from(n.childNodes)) {
      if (found != null) return;
      if (c.nodeType === 3) {
        if (c === target) { found = acc + targetOffset; return; }
        acc += c.nodeValue.length;
      } else if (c.nodeName === 'IMG') {
        if (c === target) { found = acc; return; }
        acc += imgToken(c).length;
      } else if (c.nodeName === 'BR') {
        if (c === target) { found = acc; return; }
        acc += 1;
      } else if (c.nodeType === 1) {
        if (BLOCK_RE.test(c.nodeName) && acc) acc += 1;
        if (c === target) { found = acc; return; }
        walk(c);
      }
    }
  };
  walk(root);
  return found;
}

// 按 token 文本偏移还原光标
function setCaretByTextOffset(root, target) {
  const sel = window.getSelection();
  if (!sel) return;
  const wanted = Math.max(0, Number(target) || 0);
  let acc = 0;
  let done = false;
  const placeBefore = (node) => {
    const r = document.createRange();
    r.setStartBefore(node);
    r.collapse(true);
    sel.removeAllRanges();
    sel.addRange(r);
    done = true;
  };
  const placeIn = (node, off) => {
    const r = document.createRange();
    r.setStart(node, off);
    r.collapse(true);
    sel.removeAllRanges();
    sel.addRange(r);
    done = true;
  };
  const walk = (n) => {
    for (const c of Array.from(n.childNodes)) {
      if (done) return;
      if (c.nodeType === 3) {
        const len = c.nodeValue.length;
        if (acc + len >= wanted) { placeIn(c, Math.min(len, Math.max(0, wanted - acc))); return; }
        acc += len;
      } else if (c.nodeName === 'IMG') {
        const len = imgToken(c).length;
        if (acc + len >= wanted) { placeIn(c.parentNode, Array.from(c.parentNode.childNodes).indexOf(c) + 1); return; }
        acc += len;
      } else if (c.nodeName === 'BR') {
        if (acc + 1 >= wanted) { placeBefore(c); return; }
        acc += 1;
      } else if (c.nodeType === 1) {
        if (BLOCK_RE.test(c.nodeName) && acc) acc += 1;
        walk(c);
      }
    }
  };
  walk(root);
  if (!done) {
    const r = document.createRange();
    r.selectNodeContents(root);
    r.collapse(false);
    sel.removeAllRanges();
    sel.addRange(r);
  }
}

// 纯文本 → 文本节点 + 表情 img（粘贴、初始化共用）
function buildFragment(text) {
  const frag = document.createDocumentFragment();
  const source = String(text || '');
  TOKEN_RE.lastIndex = 0;
  let last = 0;
  let m;
  while ((m = TOKEN_RE.exec(source)) !== null) {
    const img = createEmojiImg(m[1]);
    if (!img) continue;
    if (m.index > last) frag.appendChild(document.createTextNode(source.slice(last, m.index)));
    frag.appendChild(img);
    last = m.index + m[0].length;
  }
  if (last < source.length) frag.appendChild(document.createTextNode(source.slice(last)));
  return frag;
}

// 文本节点里漏网的 [名称] 就地换成表情 img（打字/粘贴带 token 时也始终显示成图）
function hydrateTokens(root) {
  const textNodes = [];
  const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
  while (walker.nextNode()) textNodes.push(walker.currentNode);
  let changed = false;
  for (const node of textNodes) {
    const value = node.nodeValue || '';
    if (!value.includes('[')) continue;
    TOKEN_RE.lastIndex = 0;
    let m;
    let last = 0;
    const frag = document.createDocumentFragment();
    let localChanged = false;
    while ((m = TOKEN_RE.exec(value)) !== null) {
      const img = createEmojiImg(m[1]);
      if (!img) continue;
      localChanged = true;
      if (m.index > last) frag.appendChild(document.createTextNode(value.slice(last, m.index)));
      frag.appendChild(img);
      last = m.index + m[0].length;
    }
    if (!localChanged) continue;
    if (last < value.length) frag.appendChild(document.createTextNode(value.slice(last)));
    node.parentNode.replaceChild(frag, node);
    changed = true;
  }
  return changed;
}

const CommentEditor = forwardRef(function CommentEditor(
  { value = '', onChange, maxLength = 500, placeholder = '', autoFocus = false, onSend, onEscape, className = '' },
  ref
) {
  const rootRef = useRef(null);
  const savedCaret = useRef(null);
  const lastText = useRef(String(value || ''));

  const emit = useCallback(() => {
    const root = rootRef.current;
    if (!root) return;
    const text = serialize(root);
    lastText.current = text;
    onChange?.(text);
    root.classList.toggle('pl-composer-input-empty', text.trim() === '');
  }, [onChange]);

  const resetDom = useCallback((text) => {
    const root = rootRef.current;
    if (!root) return;
    root.textContent = '';
    root.appendChild(buildFragment(text));
    root.classList.toggle('pl-composer-input-empty', String(text || '').trim() === '');
  }, []);

  // 初始化：把外部文本（可能含 [名称]）渲染成图；autoFocus 时聚焦到末尾
  useEffect(() => {
    resetDom(value);
    lastText.current = String(value || '');
    if (autoFocus && rootRef.current) {
      const root = rootRef.current;
      root.focus();
      try {
        const r = document.createRange();
        r.selectNodeContents(root);
        r.collapse(false);
        const sel = window.getSelection();
        sel.removeAllRanges();
        sel.addRange(r);
      } catch (_) {}
    }
    // 只在挂载时执行：value 之后仅作镜像，DOM 是唯一事实源
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // 记录光标位置：表情面板点击会让输入框失焦，插入时要回到用户原来的位置
  useEffect(() => {
    const onSel = () => {
      const root = rootRef.current;
      if (!root) return;
      const sel = window.getSelection();
      if (!sel || !sel.rangeCount) return;
      if (!root.contains(sel.getRangeAt(0).startContainer)) return;
      const off = caretTextOffset(root);
      if (off != null) savedCaret.current = off;
    };
    document.addEventListener('selectionchange', onSel);
    return () => document.removeEventListener('selectionchange', onSel);
  }, []);

  useImperativeHandle(ref, () => ({
    focus() {
      rootRef.current?.focus();
    },
    getText() {
      return rootRef.current ? serialize(rootRef.current) : '';
    },
    clear() {
      savedCaret.current = 0;
      lastText.current = '';
      resetDom('');
      onChange?.('');
    },
    insertEmoji(name) {
      const root = rootRef.current;
      if (!root) return;
      const img = createEmojiImg(name);
      if (!img) return;
      root.focus();
      if (savedCaret.current != null) setCaretByTextOffset(root, savedCaret.current);
      const sel = window.getSelection();
      const range = sel && sel.rangeCount ? sel.getRangeAt(0) : null;
      if (!range || !root.contains(range.startContainer)) {
        root.appendChild(img);
      } else {
        range.deleteContents();
        range.insertNode(img);
        const after = document.createRange();
        after.setStartAfter(img);
        after.collapse(true);
        sel.removeAllRanges();
        sel.addRange(after);
      }
      savedCaret.current = serialize(root).length;
      emit();
    },
  }));

  const insertRichText = (text) => {
    const sel = window.getSelection();
    const range = sel && sel.rangeCount ? sel.getRangeAt(0) : null;
    if (!range) return;
    range.deleteContents();
    const frag = buildFragment(text);
    const lastNode = frag.lastChild;
    range.insertNode(frag);
    if (lastNode) {
      const after = document.createRange();
      after.setStartAfter(lastNode);
      after.collapse(true);
      sel.removeAllRanges();
      sel.addRange(after);
    }
  };

  return (
    <div
      ref={rootRef}
      className={`pl-composer-input pl-composer-input-empty ${className}`.trim()}
      role="textbox"
      aria-multiline="true"
      aria-label={placeholder || '评论输入框'}
      contentEditable
      suppressContentEditableWarning
      data-placeholder={placeholder}
      onFocus={() => {
        const root = rootRef.current;
        if (!root) return;
        const off = caretTextOffset(root);
        savedCaret.current = off != null ? off : serialize(root).length;
      }}
      onBlur={() => {
        const root = rootRef.current;
        if (!root) return;
        const off = caretTextOffset(root);
        if (off != null) savedCaret.current = off;
      }}
      onPaste={(e) => {
        e.preventDefault();
        const text = e.clipboardData.getData('text/plain');
        insertRichText(text.slice(0, maxLength));
        emit();
      }}
      onKeyDown={(e) => {
        if (e.key === 'Enter') {
          if (e.metaKey || e.ctrlKey) {
            e.preventDefault();
            onSend?.();
            return;
          }
          e.preventDefault();
          // 统一插入 <br>（浏览器默认会造 <div>，序列化和光标计算都更脏）
          document.execCommand('insertLineBreak');
          emit();
          return;
        }
        if (e.key === 'Escape') onEscape?.();
      }}
      onInput={() => {
        const root = rootRef.current;
        if (!root) return;
        const hadTokens = hydrateTokens(root);
        const text = serialize(root);
        if (text.length > maxLength) {
          // 超上限：退回上一次合法内容（不做尾随截断，避免光标乱跳）
          resetDom(lastText.current);
          return;
        }
        if (hadTokens) {
          try { setCaretByTextOffset(root, text.length); } catch (_) {}
        }
        emit();
      }}
    />
  );
});

export default CommentEditor;
