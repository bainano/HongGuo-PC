// 设置持久化：userData/settings.json
// - 默认值合并 + 字段类型校验：文件缺失、JSON 损坏、字段非法一律回落默认，绝不抛错
// - 原子写：先写 settings.json.tmp 再 rename，避免断电/并发写入留下半截文件
const fs = require('fs');
const path = require('path');

const SETTINGS_DEFAULTS = {
  version: 1,
  // playback.inMainWindow：在播放时把播放页作为主窗口的一个路由页面打开（不弹独立播放窗口）
  playback: { inMainWindow: false },
  // appearance.theme：整体配色方案 'dark' | 'light'（所有窗口统一，主进程落盘 + 广播）
  appearance: { theme: 'dark' }
};

function clone(value) {
  return JSON.parse(JSON.stringify(value));
}

// 把磁盘上的原始对象规整成"结构固定、类型正确"的设置对象
function normalize(raw) {
  const out = clone(SETTINGS_DEFAULTS);
  if (!raw || typeof raw !== 'object') return out;
  if (Number.isInteger(raw.version)) out.version = raw.version;
  const p = raw.playback;
  if (p && typeof p === 'object') {
    out.playback.inMainWindow = p.inMainWindow === true;
  }
  const a = raw.appearance;
  if (a && typeof a === 'object') {
    out.appearance.theme = a.theme === 'light' ? 'light' : 'dark';
  }
  return out;
}

// 只接受已知字段的 patch；未知字段丢弃（防止渲染层写脏数据）
function applyPatch(current, patch) {
  const next = clone(current);
  if (!patch || typeof patch !== 'object') return next;
  const p = patch.playback;
  if (p && typeof p === 'object' && typeof p.inMainWindow === 'boolean') {
    next.playback.inMainWindow = p.inMainWindow;
  }
  const a = patch.appearance;
  if (a && typeof a === 'object' && (a.theme === 'dark' || a.theme === 'light')) {
    next.appearance.theme = a.theme;
  }
  return next;
}

class SettingsStore {
  constructor(dir) {
    this.file = path.join(dir, 'settings.json');
    this.dir = dir;
    this.data = clone(SETTINGS_DEFAULTS);
    this.load();
  }

  load() {
    try {
      const raw = JSON.parse(fs.readFileSync(this.file, 'utf8'));
      this.data = normalize(raw);
    } catch (_) {
      // 首次运行 / 文件损坏：静默回落默认值（不覆盖磁盘，等第一次 set 时再写）
      this.data = clone(SETTINGS_DEFAULTS);
    }
  }

  get() {
    return clone(this.data);
  }

  set(patch) {
    this.data = applyPatch(this.data, patch);
    this.save();
    return this.get();
  }

  save() {
    const tmp = `${this.file}.tmp`;
    try {
      fs.mkdirSync(this.dir, { recursive: true });
      fs.writeFileSync(tmp, JSON.stringify(this.data, null, 2), 'utf8');
      fs.renameSync(tmp, this.file);
    } catch (error) {
      console.error('[settings] 保存失败:', error.message);
      try {
        fs.rmSync(tmp, { force: true });
      } catch (_) {}
    }
  }
}

module.exports = { SettingsStore, SETTINGS_DEFAULTS, normalize };
