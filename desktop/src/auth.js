// ===== 登录态框架 =====
// 状态 + 订阅 + 登录弹窗总线。登录本身由 LoginModal（官方 passport 扫码/短信）完成，
// 完成后调用 setAuthState({ loggedIn:true, user }) 广播；互动类功能统一经
// requireLogin(intent) 判断，未登录时直接唤起登录弹窗，各业务组件无需各自处理。

import { fetchAuthState } from './authApi.js';

const state = {
  loggedIn: false,
  user: null, // { id, nickname, avatar }
  channel: '', // 登录渠道：'douyin' | 'app' | 'web' | ''
  mobile: '' // 掩码手机号（后端下发，仅用于展示）
};

const authListeners = new Set();
const modalListeners = new Set();
// 登录成功后是否回到触发登录的动作（例如继续收藏）——暂由调用方自行处理
let lastIntent = null;

export function getAuthState() {
  return { ...state };
}

export function isLoggedIn() {
  return state.loggedIn;
}

// 订阅登录态变化（登录/退出）；返回取消订阅函数
export function onAuthChange(fn) {
  authListeners.add(fn);
  return () => authListeners.delete(fn);
}

// 写入登录态并广播
export function setAuthState(next) {
  Object.assign(state, next);
  for (const fn of authListeners) {
    try { fn(getAuthState()); } catch (_) {}
  }
}

// 订阅登录弹窗开关（UI 层注册，如 LoginHost）；返回取消订阅函数
export function onLoginModal(fn) {
  modalListeners.add(fn);
  return () => modalListeners.delete(fn);
}

// 打开登录弹窗；intent 为触发登录的动作名（如「收藏」「点赞」），供弹窗展示上下文
// 统一策略：登录弹窗只在主窗口里存在一份。独立窗口（播放窗/推荐窗/设置窗）里点登录时，
// 不弹自己那份，而是把请求交给主进程 —— 主进程负责把主窗口提到前台，再让主窗口弹出登录框。
// 这样账号授权、滑块验证、登录成功后的状态广播都收敛在同一处，不会出现两个窗口各弹一个登录框。
export function openLoginModal(intent) {
  const c = typeof window !== 'undefined' ? window.hgWin : null;
  if (!isMainRenderer() && c && c.requestLogin) {
    c.requestLogin(intent || '');
    return;
  }
  openLoginModalLocal(intent);
}

// 只在当前渲染进程里打开登录弹窗（主窗口，或主进程把请求转交回来的场景）
export function openLoginModalLocal(intent) {
  lastIntent = intent || null;
  for (const fn of modalListeners) {
    try { fn({ open: true, intent: lastIntent }); } catch (_) {}
  }
}

// 判断当前渲染进程是不是主窗口：独立窗口都带查询参数（?player=1 / ?recommend=1 / ?settings=1）
function isMainRenderer() {
  try {
    const q = new URLSearchParams(window.location.search);
    return !(q.has('player') || q.has('recommend') || q.has('settings'));
  } catch (_) {
    return true;
  }
}

export function getLoginIntent() {
  return lastIntent;
}

// 关闭登录弹窗（弹窗自身关闭时清理上下文）
export function clearLoginIntent() {
  lastIntent = null;
}

// 登录拦截统一入口：已登录返回 true 放行；未登录唤起登录弹窗并返回 false。
export function requireLogin(intent) {
  if (state.loggedIn) return true;
  openLoginModal(intent);
  return false;
}

// 后端 /api/auth/state → 前端登录态（统一字段，含登录渠道与掩码手机号）
export function normalizeAuthPayload(raw) {
  if (!raw || typeof raw !== 'object') {
    return { loggedIn: false, user: null, channel: '', mobile: '' };
  }
  return {
    loggedIn: Boolean(raw.loggedIn),
    user: raw.user || null,
    channel: typeof raw.channel === 'string' ? raw.channel : '',
    mobile: typeof raw.mobile === 'string' ? raw.mobile : ''
  };
}

// 从后端重新拉取登录态并写入本地。用于收到其它窗口的账号变更通知；
// 本函数不广播（否则会「广播→拉取→广播」回环）。
export async function syncAuthFromServer() {
  try {
    setAuthState(normalizeAuthPayload(await fetchAuthState()));
  } catch (_) {}
  return getAuthState();
}

// 账号态变更后通知主进程广播给所有窗口：设置窗与主窗口是两个渲染进程，必须经主进程同步
export function broadcastAuthChanged() {
  const c = typeof window !== 'undefined' ? window.hgWin : null;
  if (c && c.notifyAuthChanged) c.notifyAuthChanged();
}
