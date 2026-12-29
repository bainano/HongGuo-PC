import React, { useState } from 'react';
import { useSettings, updateSettings } from '../../appSettings.js';

// 外观：深色 / 浅色两套配色（全局统一，切换即时生效并落盘）。
// 预览块是纯 CSS 画的“缩小版界面”，不依赖主题变量 —— 两张卡必须各自固定展示自己的
// 配色（否则在浅色模式下两张卡会都变成浅色，失去预览意义）。
const OPTIONS = [
  { id: 'dark', name: '深色' },
  { id: 'light', name: '浅色' }
];

// 选中对勾：与「个人页复制红果号成功」同一枚 SVG（MinePage.CheckIcon），不用字符 ✓。
function CheckIcon() {
  return (
    <svg className="stg-theme-check" viewBox="0 0 16 16" fill="none" aria-hidden="true">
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

export default function AppearanceSection() {
  const settings = useSettings();
  const current = settings.appearance.theme === 'light' ? 'light' : 'dark';
  const [saving, setSaving] = useState(false);

  const choose = async (theme) => {
    if (saving || theme === current) return;
    setSaving(true);
    await updateSettings({ appearance: { theme } });
    setSaving(false);
  };

  return (
    <section className="stg-section">
      <h2 className="stg-section-title">外观</h2>

      <div className="stg-card stg-theme-card">
        <div className="stg-theme-grid" role="radiogroup" aria-label="界面配色">
          {OPTIONS.map((opt) => {
            const active = current === opt.id;
            return (
              <button
                key={opt.id}
                type="button"
                role="radio"
                aria-checked={active}
                className={'stg-theme-option' + (active ? ' is-active' : '')}
                disabled={saving}
                onClick={() => choose(opt.id)}
              >
                <span className={'stg-theme-preview is-' + opt.id} aria-hidden="true">
                  <span className="stg-theme-preview-bar">
                    <span className="stg-theme-preview-dot" />
                    <span className="stg-theme-preview-dot" />
                    <span className="stg-theme-preview-dot" />
                  </span>
                  <span className="stg-theme-preview-body">
                    <span className="stg-theme-preview-nav" />
                    <span className="stg-theme-preview-main">
                      <span className="stg-theme-preview-line is-wide" />
                      <span className="stg-theme-preview-line" />
                      <span className="stg-theme-preview-tiles">
                        <span className="stg-theme-preview-tile" />
                        <span className="stg-theme-preview-tile" />
                        <span className="stg-theme-preview-tile" />
                      </span>
                    </span>
                  </span>
                </span>
                <span className="stg-theme-name">
                  {opt.name}
                  {active ? <CheckIcon /> : null}
                </span>
              </button>
            );
          })}
        </div>
      </div>
    </section>
  );
}
