// 剪贴板写入 + 两个复制/对勾图标（个人页红果号、演员页红果号共用）。
// 写入顺序：主进程剪贴板桥 → navigator.clipboard → execCommand 兜底，
// 三路都失败返回 false，调用方据此不显示「已复制」。

export async function copyText(text) {
  const value = String(text || '');
  if (!value) return false;
  try {
    if (window.hgWin && window.hgWin.writeClipboard) {
      await window.hgWin.writeClipboard(value);
      return true;
    }
  } catch (_) {}
  try {
    await navigator.clipboard.writeText(value);
    return true;
  } catch (_) {}
  try {
    const ta = document.createElement('textarea');
    ta.value = value;
    ta.style.position = 'fixed';
    ta.style.opacity = '0';
    document.body.appendChild(ta);
    ta.select();
    const ok = document.execCommand('copy');
    ta.remove();
    return ok;
  } catch (_) {
    return false;
  }
}

// 复制图标（同形两层纸）
export function CopyIcon({ className }) {
  return (
    <svg className={className || 'hg-icon-copy'} viewBox="0 0 16 16" fill="none" aria-hidden="true">
      <rect x="5.6" y="5.6" width="8" height="8" rx="1.6" stroke="currentColor" strokeWidth="1.2" />
      <path
        d="M10.4 5.6V4a1.6 1.6 0 0 0-1.6-1.6H4A1.6 1.6 0 0 0 2.4 4v4.8A1.6 1.6 0 0 0 4 10.4h1.6"
        stroke="currentColor"
        strokeWidth="1.2"
        strokeLinecap="round"
      />
    </svg>
  );
}

// 复制成功的对勾
export function CheckIcon({ className }) {
  return (
    <svg className={className || 'hg-icon-check'} viewBox="0 0 16 16" fill="none" aria-hidden="true">
      <path
        d="M3.2 8.4l3.2 3.2 6.4-6.8"
        stroke="currentColor"
        strokeWidth="1.5"
        strokeLinecap="round"
        strokeLinejoin="round"
      />
    </svg>
  );
}
