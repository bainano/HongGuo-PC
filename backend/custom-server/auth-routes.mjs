// /api/auth/* 登录路由：官方 passport 扫码/短信登录的后端代理
// 与 history-routes / library-routes 同构：返回 true 表示已处理。
import { readJson, sendJson } from '../shared/http-json.mjs';

export function createAuthHandler(auth, hooks = {}) {
  // 登录 / 换号 / 退出后要清掉「按 cookie 算出来」的账号缓存（收藏、点赞、关注、本人粉丝获赞），
  // 否则新会话会拿上一个账号的缓存继续展示。
  const afterSessionChange = async (run) => {
    const result = await run;
    try {
      hooks.onSessionChange?.(result);
    } catch (_) {}
    return result;
  };
  return async (req, res, url) => {
    if (!url.pathname.startsWith('/api/auth')) return false;
    const path = url.pathname;
    try {
      if (req.method === 'GET' && path === '/api/auth/state') {
        sendJson(res, auth.state());
      } else if (req.method === 'GET' && path === '/api/auth/qrcode') {
        sendJson(res, await auth.createQr());
      } else if (req.method === 'GET' && path === '/api/auth/qrcode/check') {
        sendJson(res, await auth.checkQr(url.searchParams.get('token') || ''));
      } else if (req.method === 'POST' && path === '/api/auth/sms/send') {
        const body = await readJson(req);
        sendJson(res, await auth.sendCode(body.mobile));
      } else if (req.method === 'POST' && path === '/api/auth/sms/login') {
        const body = await readJson(req);
        sendJson(res, await afterSessionChange(auth.loginWithSms(body.mobile, body.code)));
      } else if (req.method === 'POST' && path === '/api/auth/douyin/exchange') {
        const body = await readJson(req);
        sendJson(res, await afterSessionChange(auth.loginWithDouyin(body.code)));
      } else if (req.method === 'POST' && path === '/api/auth/cookies') {
        const body = await readJson(req);
        sendJson(res, await afterSessionChange(auth.importCookies(body.cookies)));
      } else if (req.method === 'POST' && path === '/api/auth/logout') {
        sendJson(res, await afterSessionChange(Promise.resolve(auth.logout())));
      } else {
        sendJson(res, { error: '未知的登录接口' }, 404);
      }
    } catch (error) {
      sendJson(res, { ok: false, error: error?.message || '登录服务暂不可用' }, 502);
    }
    return true;
  };
}
