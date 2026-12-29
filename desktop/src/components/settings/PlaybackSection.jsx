import React, { useState } from 'react';
import { useSettings, updateSettings } from '../../appSettings.js';

// 播放与窗口：目前只有「在主窗口内播放」一个开关。
// 语义：开 = 播放页作为主窗口的一个页面（顶部沿用导航栏），不弹独立播放窗口；
//       推荐页同源跟随；切换立即生效（已开的独立窗口会被收回主窗口）。
export default function PlaybackSection() {
  const settings = useSettings();
  const enabled = Boolean(settings.playback.inMainWindow);
  const [saving, setSaving] = useState(false);

  const toggle = async () => {
    if (saving) return;
    setSaving(true);
    await updateSettings({ playback: { inMainWindow: !enabled } });
    setSaving(false);
  };

  return (
    <section className="stg-section">
      <h2 className="stg-section-title">播放与窗口</h2>

      <div className="stg-card stg-row-card">
        <div className="stg-row-text">
          <div className="stg-row-title">在主窗口内播放</div>
          <div className="stg-row-desc">
            开启后播放页在主窗口内打开，不再弹出独立播放窗口。
          </div>
        </div>
        <button
          type="button"
          role="switch"
          aria-checked={enabled}
          aria-label="在主窗口内播放"
          className={'stg-switch' + (enabled ? ' is-on' : '')}
          disabled={saving}
          onClick={toggle}
        >
          <span className="stg-switch-knob" />
        </button>
      </div>
    </section>
  );
}
