// ===== 本机「演员关注」台账 =====
// 背景：官方 App 的演员页有「关注」按钮，但网页端 /character/{id} 完全没有关注能力——
//   ① SSR 里只给 user_relation_info.can_follow，没有 is_follow 状态；
//   ② 页面本体与全部 JS chunk 里都搜不到「关注」字样或关注接口（/api/pc/follow* 一律 404）；
//   ③ 详情页 celebrities 只提供 id/昵称/头像/角色，没有关注态。
// 因此这里先做「本机关注」：localStorage 台账，按当前登录账号 user.id 隔离（与 pendingUgc 一致），
// 状态即时反映在演员页与播放页的小药丸按钮上；等官方开放接口再切到真关注，存储结构不用改。
// 多窗口同步：自定义事件 'hg-follow-actors' + window storage 事件。
import { getAuthState } from './auth.js';

const KEY = 'hg_follow_actors_v1';
const EVENT = 'hg-follow-actors';
const MAX_ITEMS = 500;

function ownerId() {
  const user = getAuthState()?.user;
  return String(user?.id || '');
}

function readAll() {
  try {
    const raw = JSON.parse(localStorage.getItem(KEY) || '[]');
    return Array.isArray(raw) ? raw.filter((it) => it && typeof it === 'object' && it.id) : [];
  } catch (_) {
    return [];
  }
}

function writeAll(list) {
  try {
    localStorage.setItem(KEY, JSON.stringify(list.slice(-MAX_ITEMS)));
  } catch (_) {
    /* 配额满/隐私模式：降级为仅本次会话，不抛错 */
  }
  try {
    window.dispatchEvent(new CustomEvent(EVENT));
  } catch (_) {}
}

export function onActorFollowChange(fn) {
  const onLocal = () => fn();
  const onStorage = (e) => {
    if (!e || e.key === KEY) fn();
  };
  window.addEventListener(EVENT, onLocal);
  window.addEventListener('storage', onStorage);
  return () => {
    window.removeEventListener(EVENT, onLocal);
    window.removeEventListener('storage', onStorage);
  };
}

export function isActorFollowed(actorId) {
  const id = String(actorId || '');
  if (!id) return false;
  const owner = ownerId();
  return readAll().some((it) => String(it.id) === id && String(it.owner || '') === owner);
}

// 返回切换后的状态：true = 已关注
export function toggleActorFollow(actor) {
  const id = String(actor?.id || '');
  if (!id) return false;
  const owner = ownerId();
  const list = readAll();
  const index = list.findIndex((it) => String(it.id) === id && String(it.owner || '') === owner);
  if (index >= 0) {
    list.splice(index, 1);
    writeAll(list);
    return false;
  }
  list.push({
    id,
    owner,
    name: String(actor?.name || ''),
    avatar: String(actor?.avatar || ''),
    role: String(actor?.role || ''),
    at: Date.now(),
  });
  writeAll(list);
  return true;
}

export function listFollowedActors() {
  const owner = ownerId();
  return readAll()
    .filter((it) => String(it.owner || '') === owner)
    .sort((a, b) => (b.at || 0) - (a.at || 0));
}
