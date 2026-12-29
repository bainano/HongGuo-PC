// App 端短信登录（passport / security.snssdk.com）
// ---------------------------------------------------------------------------
// 为什么走这条路：官网 Web 端 POST /passport/web/send_code/ 要求站内安全 SDK 生成的
// a_bogus 签名，服务端拿不到（脱离官方页面无法调用 verifycenter 滑块），无签名一律
// 返回 1105「滑动滑块进行验证」。官方 App 的短信登录走 security.snssdk.com 的
// passport 端点，只需 x-khronos / x-gorgon / x-argus / x-ladon / x-helios / x-medusa
// 这套 App 签名（纯 JS 可算，见 vendor/hgapp/passport-sign.mjs），不需要 a_bogus。
//
// 端点与错误码沿用上游实测记录（hgplus account-sms.js，GPL-3.0-only）：
//   发码 GET  /passport/mobile/send_code/v1/
//   验码     /passport/mobile/sms_login/、(sms_login_only|sms_login_continue|validate_code/v1)
//   成功判据 Set-Cookie 出现 sessionid
// 设备表刻意不含 device_id/iid：passport 靠 Cookie 识别设备，query 带上会被判 2046。
import {
  signPassportRequest,
  signedAccountRequest,
  DEVICE,
  pythonUrlEncode
} from "./vendor/hgapp/passport-sign.mjs";
import { normalizeAvatar, avatarFromUri } from "./avatar.mjs";

const PASSPORT = "https://security.snssdk.com";
const CODE_TYPE = "24";
const PORTABLE_DEVICE = {
  device_id: "1905892595378490",
  iid: "1905892595382586",
  cdid: "91d56f7e-c027-4ce9-9a3c-229d59a13c3b",
  version_code: "73932",
  version_name: "7.3.9.32",
  manifest_version_code: "73932",
  update_version_code: "73932",
  pv_player: "73932"
};
const ACCOUNT_HOST = "api5-normal-sinfonlinea.fqnovel.com";
const VERIFY_ATTEMPTS = [
  ["/passport/mobile/sms_login/", true],
  ["/passport/mobile/sms_login_only/", true],
  ["/passport/mobile/sms_login_continue/", true],
  ["/passport/mobile/validate_code/v1/", false],
  ["/passport/mobile/validate_code/v1/", true]
];
// 只保留登录态相关 cookie，避免把设备指纹 cookie 混进项目会话
const KEEP_COOKIES =
  /^(sessionid|sessionid_ss|sid_guard|sid_tt|uid_tt|uid_tt_ss|passport_csrf_token|passport_csrf_token_default|odin_tt|store-region|store-region-src|install_id)$/;

let pending = null;
let sendGateUntil = 0;

function fail(message, code, extra) {
  return Object.assign(new Error(message), { code: code || "SMS_FAILED" }, extra || {});
}

function normalizeMobile(raw) {
  const text = String(raw || "").trim();
  if (!text) throw fail("请输入手机号", "BAD_MOBILE");
  const digits = text.replace(/\D/g, "").replace(/^0+/, "");
  if (!/^1\d{10}$/.test(digits)) throw fail("手机号格式不正确", "BAD_MOBILE");
  return digits;
}

function maskMobile(value) {
  const t = String(value || "");
  return t.length <= 6 ? t : `${t.slice(0, 3)}****${t.slice(-2)}`;
}

function passportDevice() {
  return { ...DEVICE, ...PORTABLE_DEVICE };
}

async function passportCall(pathName, params, form) {
  const device = passportDevice();
  const passport = { aid: "8662", app_name: "novelread", device_platform: "android", ...params };
  const clean = Object.fromEntries(
    Object.entries(passport).filter(([, v]) => String(v == null ? "" : v).length > 0)
  );
  const body = form ? Buffer.from(pythonUrlEncode(clean)) : null;
  const queryDevice = { ...device };
  delete queryDevice.device_id;
  delete queryDevice.iid;
  const values = form ? queryDevice : { ...queryDevice, ...clean };
  const signed = signPassportRequest(`${PASSPORT}${pathName}`, values, body, device);
  const res = await fetch(signed.url, {
    method: body ? "POST" : "GET",
    headers: signed.headers,
    body: body || undefined,
    redirect: "manual",
    signal: AbortSignal.timeout(15000)
  });
  const setCookie = typeof res.headers.getSetCookie === "function" ? res.headers.getSetCookie() : [];
  const text = await res.text();
  let parsed = null;
  try {
    parsed = text ? JSON.parse(text) : null;
  } catch {
    parsed = null;
  }
  return { status: res.status, parsed, setCookie, text: text.slice(0, 300) };
}

function collectCookies(map, setCookie) {
  for (const line of setCookie || []) {
    const pair = String(line).split(";")[0];
    const eq = pair.indexOf("=");
    if (eq <= 0) continue;
    const name = pair.slice(0, eq).trim();
    const value = pair.slice(eq + 1).trim();
    if (!KEEP_COOKIES.test(name) || !value) continue;
    map[name] = value;
  }
}

function describe(parsed) {
  const data = parsed && parsed.data;
  if (!data) return "";
  const text = String(data.description || "").trim();
  const code = Number(data.error_code || 0);
  if (!text) return "";
  return code ? `${text}（错误码 ${code}）` : text;
}

export function hasPending() {
  return Boolean(pending);
}

export function maskedPendingMobile() {
  return pending ? maskMobile(pending.mobile) : "";
}

// 发码：成功后把 mobile_ticket + 回传 cookie 暂存，等 verify 用
export async function sendCode(rawMobile) {
  const wait = Math.ceil((sendGateUntil - Date.now()) / 1000);
  if (wait > 0) {
    throw fail(`平台提示操作过于频繁，请至少等待 ${wait} 秒后再试`, "RATE_LIMIT", { retryAfter: wait });
  }
  const mobile = normalizeMobile(rawMobile);
  const reply = await passportCall("/passport/mobile/send_code/v1/", { mobile, type: CODE_TYPE }, false);
  const data = (reply.parsed && reply.parsed.data) || {};
  const errorCode = Number(data.error_code || 0);
  if (data.verify_center_decision_conf) {
    throw fail("平台要求先完成滑块验证，请改用官方页面完成验证", "VERIFY_REQUIRED");
  }
  if (errorCode === 7) {
    const retry = Math.max(60, Number(data.retry_time || 60));
    sendGateUntil = Date.now() + retry * 1000;
    throw fail(`平台提示操作过于频繁（错误码 7），请 ${retry} 秒后再试`, "RATE_LIMIT", { retryAfter: retry });
  }
  // 1206：同一号码短时间内重复发码（平台按号码维度限流）
  if (errorCode === 1206) {
    const retry = Math.max(60, Number(data.retry_time || 60));
    sendGateUntil = Date.now() + retry * 1000;
    throw fail("验证码发送太频繁，请稍后再试", "RATE_LIMIT", { retryAfter: retry });
  }
  if (reply.status !== 200 || !reply.parsed || reply.parsed.message !== "success") {
    throw fail(describe(reply.parsed) || `验证码没有发出去（HTTP ${reply.status}）`, "SEND_FAILED", { errorCode });
  }
  const ticket = String(data.mobile_ticket || "");
  if (!ticket) throw fail("平台没有返回验证码凭据，请稍后重试", "SEND_FAILED");
  const cookies = {};
  collectCookies(cookies, reply.setCookie);
  pending = { mobile, ticket, cookies };
  return { ok: true, mobile: maskMobile(data.mobile || mobile), retryAfter: Number(data.retry_time || 60) || 60 };
}

// 验码：多端点依次尝试，拿到 sessionid 即成功，返回 cookie 表
export async function verify(rawCode) {
  if (!pending) throw fail("请先获取验证码", "NO_PENDING");
  const value = String(rawCode || "").trim();
  if (!/^\d{4,8}$/.test(value)) throw fail("请输入 4–8 位短信验证码", "BAD_CODE");
  let ticket = pending.ticket;
  const cookies = { ...pending.cookies };
  let lastError = null;
  for (const [pathName, form] of VERIFY_ATTEMPTS) {
    const reply = await passportCall(
      pathName,
      { mobile: pending.mobile, code: value, type: CODE_TYPE, mobile_ticket: ticket },
      form
    );
    collectCookies(cookies, reply.setCookie);
    if (cookies.sessionid) break;
    const data = (reply.parsed && reply.parsed.data) || {};
    const errorCode = Number(data.error_code || 0);
    if (errorCode === 7) {
      const retry = Math.max(60, Number(data.retry_time || 60));
      sendGateUntil = Date.now() + retry * 1000;
      throw fail(`平台提示操作过于频繁（错误码 7），请 ${retry} 秒后再试`, "RATE_LIMIT", { retryAfter: retry });
    }
    if (data.mobile_ticket) ticket = String(data.mobile_ticket);
    if (errorCode === 0 || errorCode === 1) {
      if (errorCode === 1) lastError = fail("登录会话已过期，请重新获取验证码（错误码 1）", "SESSION_EXPIRED");
      continue;
    }
    if (errorCode === 1203) {
      pending = null;
      throw fail(describe(reply.parsed) || "错误次数过多或验证码已过期，请重新获取验证码", "CODE_EXPIRED");
    }
    if (errorCode === 1002 || errorCode === 1003) {
      lastError = fail(describe(reply.parsed) || `验码参数未被接受（错误码 ${errorCode}）`, "VERIFY_PARAM", {
        errorCode
      });
      continue;
    }
    throw fail(describe(reply.parsed) || `验证码校验失败（错误码 ${errorCode}）`, "VERIFY_FAILED", {
      errorCode
    });
  }
  if (!cookies.sessionid) throw lastError || fail("登录没有成功，平台没有下发登录态", "NO_SESSION");
  const mobileMasked = maskMobile(pending.mobile);
  const mobileMobile = pending.mobile;
  pending = null;
  return { ok: true, cookies, mobile: mobileMasked, rawMobile: mobileMobile };
}

// 用 App 会话读账号资料（读不到不算登录失败，上层还有 web 兜底）
export async function readUser(cookies) {
  const cookieHeader = Object.entries(cookies || {})
    .map(([k, v]) => `${k}=${v}`)
    .join("; ");
  if (!cookieHeader) return null;
  const signed = signedAccountRequest("/reading/user/info/v1/", {}, PORTABLE_DEVICE, {});
  const res = await fetch(signed.url, {
    method: "GET",
    headers: { ...signed.headers, Cookie: cookieHeader },
    redirect: "manual",
    signal: AbortSignal.timeout(12000)
  });
  const text = await res.text();
  let payload = null;
  try {
    payload = JSON.parse(text);
  } catch {
    return null;
  }
  const data = (payload && payload.data) || {};
  const id = String(data.biz_user_id || data.user_id || data.uid || "");
  let name = String(data.user_name || data.name || data.nickname || "");
  // App 侧未设置昵称时 user_name 会回落成「用户 + device_id 前 8 位」，不是真昵称，按空处理
  if (name && name === `用户${PORTABLE_DEVICE.device_id.slice(0, 8)}`) name = "";
  const avatar = normalizeAvatar(
    data.expand_avatar_url,
    data.avatar_url,
    data.avatar_thumb?.url_list?.[0],
    data.avatar
  ) || (data.avatar_uri ? avatarFromUri(data.avatar_uri) : "");
  if (!id && !name) return null;
  return {
    id,
    nickname: name || `用户${id.slice(-4) || ""}`,
    avatar
  };
}

export { normalizeMobile, maskMobile };
