// 登录接口客户端：把后端 /api/auth/* 的代理接口封装成前端可调用的方法。
// 后端持有官方 passport 会话（cookie jar），因此这里不需要处理任何 token/cookie。
import { requestJSON } from './api.js';

// 当前登录态（启动时与登录成功后各拉一次）
export function fetchAuthState() {
  return requestJSON('/api/auth/state');
}

// 取扫码登录二维码：{ ok, qrcode(dataURL), token, expireAt, copywriting }
export function fetchLoginQrcode() {
  return requestJSON('/api/auth/qrcode', { retries: 2 });
}

// 轮询扫码状态：{ ok, status:'new'|'success'|..., user? }
export function checkLoginQrcode(token) {
  return requestJSON(`/api/auth/qrcode/check?token=${encodeURIComponent(token)}`, { retries: 0 });
}

// 发送短信验证码：官方风控开启滑块时返回 { ok:false, code:1105, message, verifyRequired:true }
export function sendLoginCode(mobile) {
  return requestJSON('/api/auth/sms/send', { method: 'POST', body: { mobile }, retries: 0 });
}

// 短信验证码登录
export function loginWithCode(mobile, code) {
  return requestJSON('/api/auth/sms/login', { method: 'POST', body: { mobile, code }, retries: 0 });
}

// 退出登录
export function logoutAuth() {
  return requestJSON('/api/auth/logout', { method: 'POST', retries: 0 });
}

// 官方网页登录窗口回传的 cookie（Electron 侧读出，交给后端建立会话）
export function importAuthCookies(cookies) {
  return requestJSON('/api/auth/cookies', { method: 'POST', body: { cookies }, retries: 1 });
}
