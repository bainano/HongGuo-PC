// ===== 本地「我发出的 UGC」留存（弹幕 / 评论 / 回复） =====
// 为什么需要它：官方评论/弹幕通道都有审核（实测 status=2「审核中」期间不进公开列表），
// 而本账号没有「我的弹幕/我的评论」回读接口（comment/list、reply/list 均 110001/103008），
// 所以「发出去的东西」必须由本地留存 + 公开列表比对来闭环：
//   ① 发送成功 → 本地落一条 pending 记录（前台立刻可见、带「审核中」标记）；
//   ② 每次拉公开列表/弹幕时间窗/回复列表时，用公开 id 与本地记录比对 →
//      命中了说明已通过审核并公开 → 从本地移除（此时它会从官方数据里自然出现，不会重复）。
//   ③ 7 天内仍未被公开命中的记录自动过期清理（视为未通过或长期未公开，不再占位）。
// 存储：localStorage；按当前登录账号 user.id 隔离，换号不会看到别人的记录。
// 多窗口（主窗口/设置窗）通过 storage 事件 + 'hg-pending-ugc' 自定义事件同步。
import { getAuthState } from './auth.js';

const KEY = 'hg_pending_ugc_v1';
const TTL_MS = 7 * 24 * 60 * 60 * 1000;
const MAX_ITEMS = 300;
export const PENDING_EVENT = 'hg-pending-ugc';

function ownerId() {
  const user = getAuthState()?.user;
  return String(user?.id || '');
}

function readAll() {
  try {
    const raw = JSON.parse(localStorage.getItem(KEY) || '[]');
    return Array.isArray(raw) ? raw.filter((it) => it && typeof it === 'object') : [];
  } catch (_) {
    return [];
  }
}

function writeAll(list) {
  try {
    localStorage.setItem(KEY, JSON.stringify(list.slice(-MAX_ITEMS)));
  } catch (_) {
    /* 配额满/隐私模式：功能降级为「仅本次会话」，不抛错 */
  }
  try {
    window.dispatchEvent(new CustomEvent(PENDING_EVENT));
  } catch (_) {}
}

// 订阅本地记录变化（同窗口自定义事件 + 其他窗口 storage 事件）
export function onPendingChange(fn) {
  const onLocal = () => fn();
  const onStorage = (e) => {
    if (!e || e.key === KEY) fn();
  };
  window.addEventListener(PENDING_EVENT, onLocal);
  window.addEventListener('storage', onStorage);
  return () => {
    window.removeEventListener(PENDING_EVENT, onLocal);
    window.removeEventListener('storage', onStorage);
  };
}

// 清理：过期记录 + 非当前账号的陈旧记录（换号 24h 后清掉，避免长期堆积）
function prune(list) {
  const now = Date.now();
  const owner = ownerId();
  return list.filter((it) => {
    const age = now - (Number(it.createdAt) || 0) * 1000;
    if (!(age >= 0) || age > TTL_MS) return false;
    if (owner && it.owner && it.owner !== owner) return age > 24 * 60 * 60 * 1000;
    return true;
  });
}

function currentList() {
  const list = prune(readAll());
  if (list.length !== readAll().length) writeAll(list);
  return list;
}

// 台账查询（kind: 'danmaku' | 'comment' | 'reply'；vid 可省略=该账号全部）
export function listPending(kind, vid) {
  const owner = ownerId();
  if (!owner) return [];
  return currentList().filter(
    (it) => it.kind === kind && (!vid || String(it.vid) === String(vid)) && (!it.owner || it.owner === owner)
  );
}

// 某条评论下我发的回复（回复按 parentId 挂载）
export function listPendingReplies(vid, parentId) {
  return listPending('reply', vid).filter((it) => String(it.parentId || '') === String(parentId || ''));
}

export function addPending(record) {
  const item = {
    id: String(record.id || ''),
    kind: record.kind,
    vid: String(record.vid || ''),
    seriesId: String(record.seriesId || ''),
    parentId: record.parentId ? String(record.parentId) : '',
    content: String(record.content || ''),
    offsetMs: Math.max(0, Math.round(Number(record.offsetMs) || 0)),
    createdAt: Number(record.createdAt) || Math.floor(Date.now() / 1000),
    // status: 2=审核中（官方返回）；本地统一按 pending 展示
    upstreamStatus: Number.isFinite(Number(record.status)) ? Number(record.status) : null,
    owner: ownerId(),
  };
  const rest = currentList().filter((it) => !(it.kind === item.kind && it.content === item.content && it.createdAt === item.createdAt && it.vid === item.vid && (it.id || '') === (item.id || '')));
  writeAll([...rest, item]);
  return item;
}

// 公开列表命中 → 已通过审核并公开：移除本地记录（之后由官方数据自然展示）
export function reconcile(kind, vid, publicIds) {
  const ids = publicIds instanceof Set ? publicIds : new Set((publicIds || []).map((v) => String(v)));
  if (!ids.size) return 0;
  const list = currentList();
  const kept = list.filter((it) => {
    if (it.kind !== kind) return true;
    if (vid && String(it.vid) !== String(vid)) return true;
    return !(it.id && ids.has(String(it.id)));
  });
  const removed = list.length - kept.length;
  if (removed > 0) writeAll(kept);
  return removed;
}

// 手动清掉一条（例如用户确认不再等待）
export function removePending(kind, vid, id) {
  const list = currentList();
  const kept = list.filter((it) => !(it.kind === kind && String(it.vid) === String(vid) && String(it.id) === String(id)));
  if (kept.length !== list.length) writeAll(kept);
}
