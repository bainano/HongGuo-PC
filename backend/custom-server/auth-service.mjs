// 官方 passport 登录服务（后端侧）
// ---------------------------------------------------------------------------
// 逆向自 https://hongguoduanju.com/ 登录弹窗的真实请求（CDP 抓包）：
//   GET  /passport/web/get_qrcode/?next=...&passport_jssdk_version=2.4.13&aid=513755
//   GET  /passport/web/check_qrconnect/?next=...&token=<token>
//   POST /passport/web/send_code/          （短信发码；官方开启滑块风控时返回 1105）
//   GET  /passport/web/account/info/       （登录态用户信息；未登录返回 error_code 1「会话过期」）
// aid=513755 是红果短剧在 passport 的应用 ID，缺省会返回 error_code 22「非法应用」。
// 会话用 cookie jar 维护（内存 + data/auth.json 落盘），登录成功后所有用户态请求复用。
import fs from "node:fs";
import path from "node:path";
import {
  sendCode as appSendCode,
  verify as appVerify,
  readUser as appReadUser,
  hasPending as appHasPending
} from "./auth-app-sms.mjs";
import { normalizeAvatar, avatarFromUri } from "./avatar.mjs";

const PASSPORT_BASE = "https://hongguoduanju.com";
const AID = "513755";
const NEXT = "https://hongguoduanju.com/";
const UA =
  "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36";

function parseCopywriting(value) {
  if (typeof value !== "string" || !value) return null;
  try {
    return JSON.parse(value);
  } catch {
    return null;
  }
}

function pickUser(data) {
  if (!data || typeof data !== "object") return null;
  const id =
    data.user_id_str || data.userId || data.user_id || data.uid || data.uid_str || data.id || "";
  const nickname =
    data.screen_name || data.name || data.nickname || data.user_name || data.userName || "";
  // 头像：优先生成 public CDN 的可解码 JPEG（官网下发的是带签名、几小时就 403 的 .heic 地址）
  let avatar = normalizeAvatar(
    data.expand_avatar_url,
    data.avatar_url,
    data.avatarUrl,
    data.avatar_big,
    data.avatar_thumb?.url_list?.[0],
    data.avatar
  );
  if (!avatar && data.avatar_uri) avatar = avatarFromUri(data.avatar_uri);
  if (!id && !nickname) return null;
  return {
    id: String(id || ""),
    nickname: String(nickname || (id ? `用户${String(id).slice(-4)}` : "红果用户")),
    avatar: String(avatar || "")
  };
}

export class AuthService {
  constructor({ dataFile, log = () => {} } = {}) {
    this.dataFile = dataFile || null;
    this.log = log;
    this.cookies = {};
    this.user = null;
    this.mobileMasked = "";
    // 红果号（App biz_user_id）内存缓存：{ id, at }
    this.redIdCache = null;
    // 登录渠道：'douyin' | 'app' | 'web' | ''（未知/未登录），随 auth.json 落盘供设置页展示
    this.channel = "";
    this.savedAt = 0;
    this.load();
    // 有会话 cookie 但用户资料没落盘（上一次登录在"已拿到 sessionid、还没读到资料"时中断）：
    // 启动后补读一次，恢复登录态，不要求用户重新扫码
    if (!this.user && this.cookies.sessionid) {
      this.readAccount().catch((error) => this.log(`[auth] 启动补读账号失败: ${error.message}`));
    }
  }

  // ---------- 持久化 ----------
  load() {
    if (!this.dataFile) return;
    try {
      const raw = JSON.parse(fs.readFileSync(this.dataFile, "utf8"));
      if (raw && typeof raw === "object") {
        this.cookies = raw.cookies && typeof raw.cookies === "object" ? raw.cookies : {};
        this.user = raw.user ? pickUser(raw.user) || raw.user : null;
        this.mobileMasked = typeof raw.mobile === "string" ? raw.mobile : "";
        this.channel = typeof raw.channel === "string" ? raw.channel : "";
        this.savedAt = Number(raw.savedAt) || 0;
      }
    } catch {
      // 首次运行没有文件：静默
    }
  }

  save() {
    if (!this.dataFile) return;
    try {
      fs.mkdirSync(path.dirname(this.dataFile), { recursive: true });
      fs.writeFileSync(
        this.dataFile,
        JSON.stringify(
          { cookies: this.cookies, user: this.user, mobile: this.mobileMasked || "", channel: this.channel || "", savedAt: Date.now() },
          null,
          1
        ),
        "utf8"
      );
    } catch (error) {
      this.log(`[auth] 保存登录态失败: ${error.message}`);
    }
  }

  cookieHeader() {
    return Object.entries(this.cookies)
      .map(([name, value]) => `${name}=${value}`)
      .join("; ");
  }

  // Set-Cookie 吸收：Max-Age=0 / 过期时间已过 → 删除
  absorb(setCookieList) {
    if (!Array.isArray(setCookieList)) return;
    for (const line of setCookieList) {
      const [pair, ...attrs] = String(line).split(";");
      const eq = pair.indexOf("=");
      if (eq < 0) continue;
      const name = pair.slice(0, eq).trim();
      const value = pair.slice(eq + 1).trim();
      if (!name) continue;
      let remove = false;
      for (const attr of attrs) {
        const [k, v] = attr.split("=");
        const key = String(k || "").trim().toLowerCase();
        if (key === "max-age" && Number(v) <= 0) remove = true;
        if (key === "expires") {
          const t = Date.parse(String(v || "").trim());
          if (Number.isFinite(t) && t <= Date.now()) remove = true;
        }
      }
      if (remove) delete this.cookies[name];
      else this.cookies[name] = value;
    }
  }

  async request(pathname, { method = "GET", query = null, form = null } = {}) {
    const qs = query ? new URLSearchParams(query).toString() : "";
    const url = `${PASSPORT_BASE}${pathname}${qs ? `?${qs}` : ""}`;
    const headers = {
      "user-agent": UA,
      referer: `${PASSPORT_BASE}/`,
      accept: "application/json, text/javascript"
    };
    const jar = this.cookieHeader();
    if (jar) headers.cookie = jar;
    let body;
    if (method === "POST") {
      headers["content-type"] = "application/x-www-form-urlencoded";
      body = new URLSearchParams(form || {}).toString();
    }
    const res = await fetch(url, {
      method,
      headers,
      body,
      signal: AbortSignal.timeout(9000)
    });
    const setCookies =
      typeof res.headers.getSetCookie === "function" ? res.headers.getSetCookie() : [];
    if (setCookies.length) {
      this.absorb(setCookies);
      this.save();
    }
    const text = await res.text();
    let json = null;
    try {
      json = JSON.parse(text);
    } catch {
      // 非 JSON：多半被风控拦截
    }
    return { status: res.status, json, text: text.slice(0, 300) };
  }

  // ---------- 登录态 ----------
  state() {
    return {
      loggedIn: Boolean(this.user),
      user: this.user,
      mobile: this.mobileMasked || "",
      channel: this.channel || ""
    };
  }

  setUser(user) {
    this.user = user || null;
    this.redIdCache = null; // 换账号后红果号必须重读，否则还挂着上一个号的号码
    this.save();
    return this.state();
  }

  // assumeChannel：本次登录走的是哪条通道（'douyin' | 'app' | 'web'），随账号资料一起落盘。
  // 由各登录流程显式传入，不在 readAccount 里猜渠道。
  async readAccount(assumeChannel = "") {
    if (assumeChannel) this.channel = assumeChannel;
    // ① 新版账号接口（扫码登录拿到的 web 会话在这个接口上是有效的；
    //    旧版 /passport/web/account/info/ 对 aid=513755 的会话会回 1011「用户不存在」）
    const v2 = await this.request("/passport/account/info/v2/", { query: { aid: AID } });
    const d2 = v2.json?.data || {};
    const v2User = d2.is_visitor_account ? null : pickUser(d2);
    if (v2User && (d2.user_id_str || d2.user_id)) {
      this.setUser(v2User);
      return { ok: true, user: v2User };
    }
    // ② 旧版接口兜底
    const r = await this.request("/passport/web/account/info/");
    const data = r.json?.data || {};
    if (data.error_code !== 0) {
      return {
        ok: false,
        code: data.error_code,
        message: data.description || d2.description || "未登录"
      };
    }
    const user = pickUser(data);
    if (!user) return { ok: false, code: "NO_USER", message: "账号信息缺失" };
    this.setUser(user);
    return { ok: true, user };
  }

  logout() {
    this.cookies = {};
    this.user = null;
    this.mobileMasked = "";
    this.redIdCache = null;
    this.channel = "";
    this.save();
    return { ok: true, ...this.state() };
  }

  // ---------- 扫码登录 ----------
  async createQr() {
    const r = await this.request("/passport/web/get_qrcode/", {
      query: { next: NEXT, passport_jssdk_version: "2.4.13", aid: AID }
    });
    const data = r.json?.data || {};
    if (data.error_code) {
      return {
        ok: false,
        code: data.error_code,
        message: data.description || "获取二维码失败"
      };
    }
    if (!data.qrcode || !data.token) {
      return { ok: false, code: "NO_QR", message: "二维码响应异常" };
    }
    return {
      ok: true,
      qrcode: data.qrcode,
      token: data.token,
      expireAt: (Number(data.expire_time) || 0) * 1000,
      copywriting: parseCopywriting(data.copywriting)
    };
  }

  // 轮询扫码状态：官方返回文字或数字状态（new/1、scanned/2、confirmed/3、canceled/4、expired/5）。
  // 关键：手机点「确认」后只拿到 redirect_url，必须跟一遍该地址，登录态 cookie 才会下发；
  // 只读 account/info 是拿不到会话的（表现为一直停在"请在手机上确认"）。
  async checkQr(token) {
    if (!token) return { ok: false, message: "缺少 token" };
    const r = await this.request("/passport/web/check_qrconnect/", {
      query: { next: NEXT, token, aid: AID, passport_jssdk_version: "2.4.13" }
    });
    const data = r.json?.data || {};
    if (data.error_code) {
      return { ok: false, code: data.error_code, message: data.description || "二维码校验失败" };
    }
    const raw = String(data.status ?? "").toLowerCase();
    const status =
      raw === "3" || raw === "confirmed"
        ? "confirmed"
        : raw === "4" || raw === "canceled" || raw === "cancelled"
          ? "canceled"
          : raw === "5" || raw === "expired"
            ? "expired"
            : raw === "2" || raw === "scanned"
              ? "scanned"
              : raw || "new";

    if (status === "confirmed") {
      const redirect = data.redirect_url || data.redirect || data.redirect_uri || "";
      if (redirect) {
        const hop = await this.followRedirect(redirect);
        if (!hop.ok) this.log(`[auth] 扫码确认跟跳失败: ${hop.message}`);
      }
      const account = await this.readAccount("web");
      if (account.ok) return { ok: true, status: "success", user: account.user };
      // 跟跳成功但账号信息还没就绪：下一轮继续试，别让界面卡住
      return { ok: true, status: "confirmed", message: "已确认，正在读取账号信息" };
    }
    if (status === "canceled" || status === "expired") {
      // 已经确认过、只是二维码被消费掉：会话其实已建立，先按成功处理，别把用户打回登录态
      if (this.cookies.sessionid) {
        const account = await this.readAccount("web");
        if (account.ok) return { ok: true, status: "success", user: account.user };
      }
      return {
        ok: true,
        status,
        message: status === "canceled" ? "已在手机上取消登录" : "二维码已过期，请刷新"
      };
    }

    // 官方状态码未公开时用结果反推：非 new/scanned 的值也尝试直接读账号
    if (status !== "new" && status !== "scanned") {
      const account = await this.readAccount("web");
      if (account.ok) return { ok: true, status: "success", user: account.user };
    }
    return { ok: true, status };
  }

  // ---------- 短信登录 ----------
  // 两条通道：① App 端 passport（security.snssdk.com，App 签名，不需要 a_bogus，
  // 实测可发码）② 官网 Web 端（需 a_bogus，缺签名必 1105）。App 通道优先。
  async sendCode(mobile) {
    try {
      const viaApp = await appSendCode(mobile);
      return { ...viaApp, channel: "app" };
    } catch (error) {
      const code = error?.code || "SEND_FAILED";
      // 号码格式、平台限频、平台要求滑块：都是明确结论，不再落到 Web 通道（那边必 1105）
      if (["BAD_MOBILE", "RATE_LIMIT", "VERIFY_REQUIRED", "SEND_FAILED"].includes(code)) {
        return {
          ok: false,
          code,
          message: error.message || "验证码发送失败",
          retryAfter: error.retryAfter || 0,
          verifyRequired: code === "VERIFY_REQUIRED",
          channel: "app"
        };
      }
      this.log(`[auth] App 通道发码异常，回落 Web 通道: ${error.message}`);
      return this.sendCodeViaWeb(mobile);
    }
  }

  async sendCodeViaWeb(mobile) {
    const phone = String(mobile || "").replace(/\D/g, "");
    if (!/^1\d{10}$/.test(phone)) return { ok: false, code: "BAD_MOBILE", message: "手机号格式不正确" };
    const r = await this.request("/passport/web/send_code/", {
      method: "POST",
      form: { mobile: `+86${phone}`, type: "24", aid: AID, language: "zh", account_sdk_source: "web" }
    });
    const data = r.json?.data || {};
    if (data.error_code) {
      return {
        ok: false,
        code: data.error_code,
        message: data.description || "验证码发送失败",
        verifyRequired: Boolean(data.verify_center_decision_conf),
        channel: "web"
      };
    }
    this.webPendingMobile = phone;
    return { ok: true, channel: "web" };
  }

  // App 会话接管：App 端 sessionid 落到本项目 cookie jar，
  // 资料先试 App 接口（/reading/user/info/v1/），失败再试官网 web 账号接口。
  async adoptAppSession(cookies, rawMobile) {
    for (const [name, value] of Object.entries(cookies || {})) {
      if (!name || !value) continue;
      this.cookies[name] = value;
    }
    this.mobileMasked = rawMobile ? `${rawMobile.slice(0, 3)}****${rawMobile.slice(-4)}` : "";
    this.channel = "app";
    this.save();
    let user = null;
    try {
      user = await appReadUser(cookies);
    } catch (error) {
      this.log(`[auth] App 资料接口失败: ${error.message}`);
    }
    if (!user) {
      const account = await this.readAccount().catch(() => ({ ok: false }));
      if (account.ok) user = account.user;
    }
    if (!user) {
      const tail = rawMobile ? rawMobile.slice(-4) : "";
      user = { id: "", nickname: tail ? `红果用户${tail}` : "红果用户", avatar: "" };
    }
    this.user = user;
    this.save();
    return { ok: true, channel: "app", user, mobile: this.mobileMasked, ...this.state() };
  }

  // 红果号：App「我的」页展示的号码，来自 App 资料接口的 biz_user_id（如 225966398968）。
  // 注意：官网上只给抖音 passport uid（20 位左右），和 App 里的红果号不是同一个号，
  // 所以不能拿 this.user.id 当红果号用。这里单独读、缓存 30 分钟，失败返回空串不影响其它功能。
  async redId({ fresh = false } = {}) {
    if (!this.cookies?.sessionid) return "";
    const hit = this.redIdCache;
    if (!fresh && hit && Date.now() - hit.at < 30 * 60 * 1000) return hit.id;
    try {
      const user = await appReadUser(this.cookies);
      const id = String(user?.id || "").trim();
      if (id) {
        this.redIdCache = { id, at: Date.now() };
        return id;
      }
      return "";
    } catch (error) {
      this.log(`[auth] 红果号读取失败: ${error.message}`);
      return "";
    }
  }

  async loginWithSms(mobile, code) {
    // 有 App 端待验会话时优先走 App 通道
    if (appHasPending()) {
      try {
        const verified = await appVerify(code);
        return await this.adoptAppSession(verified.cookies, verified.rawMobile);
      } catch (error) {
        if (error?.code !== "NO_PENDING") {
          return {
            ok: false,
            code: error?.code || "VERIFY_FAILED",
            message: error?.message || "验证码校验失败",
            retryAfter: error?.retryAfter || 0,
            channel: "app"
          };
        }
      }
    }
    return this.loginWithSmsViaWeb(mobile, code);
  }

  async loginWithSmsViaWeb(mobile, code) {
    if (!this.webPendingMobile) {
      return { ok: false, code: "NO_PENDING", message: "请先点击「获取验证码」" };
    }
    const phone = String(mobile || "").replace(/\D/g, "");
    const smsCode = String(code || "").replace(/\D/g, "");
    if (!/^1\d{10}$/.test(phone)) return { ok: false, code: "BAD_MOBILE", message: "手机号格式不正确" };
    if (smsCode.length < 4) return { ok: false, code: "BAD_CODE", message: "验证码格式不正确" };
    const r = await this.request("/passport/web/login/", {
      method: "POST",
      form: {
        mobile: `+86${phone}`,
        code: smsCode,
        type: "24",
        aid: AID,
        language: "zh",
        account_sdk_source: "web"
      }
    });
    const data = r.json?.data || {};
    if (data.error_code) {
      return { ok: false, code: data.error_code, message: data.description || "登录失败" };
    }
    const account = await this.readAccount("web");
    if (account.ok) {
      this.webPendingMobile = "";
      return { ok: true, user: account.user, channel: "web" };
    }
    return { ok: false, code: "NO_ACCOUNT", message: "登录成功但读取账号失败" };
  }

  // 手动跟跳（最多 5 跳，只允许官方域）：扫码确认后必须走一遍 redirect_url，
  // 登录态 cookie（sessionid 等）只在这串重定向的过程中下发。
  async followRedirect(rawUrl, maxHops = 5) {
    let current = String(rawUrl || "");
    const isAllowed = (host) =>
      /(^|\.)hongguoduanju\.com$/i.test(host) || /(^|\.)snssdk\.com$/i.test(host);
    for (let hop = 0; hop <= maxHops; hop += 1) {
      let target;
      try {
        target = new URL(current);
      } catch {
        return { ok: false, message: "跳转地址无效" };
      }
      if (target.protocol !== "https:" && target.protocol !== "http:") {
        return { ok: false, message: "跳转协议不被允许" };
      }
      if (!isAllowed(target.hostname)) {
        return { ok: false, message: `跳转指向非官方站点：${target.hostname}` };
      }
      const headers = {
        "user-agent": UA,
        referer: `${PASSPORT_BASE}/`,
        accept: "text/html,application/json,text/javascript"
      };
      const jar = this.cookieHeader();
      if (jar) headers.cookie = jar;
      const res = await fetch(target.href, {
        headers,
        redirect: "manual",
        signal: AbortSignal.timeout(9000)
      });
      const setCookies =
        typeof res.headers.getSetCookie === "function" ? res.headers.getSetCookie() : [];
      if (setCookies.length) {
        this.absorb(setCookies);
        this.save();
      }
      const location = res.headers.get("location");
      if ([301, 302, 303, 307, 308].includes(res.status) && location) {
        current = new URL(location, target).href;
        continue;
      }
      return { ok: true, status: res.status, url: target.href };
    }
    return { ok: false, message: "跳转次数过多" };
  }

  // ---------- 抖音 OAuth 登录 ----------
  // 站点前端拿到抖音回跳的 code 后调的就是这个接口（WebInterfaceSdk.login.bindWithMobileLogin）：
  //   { code, platform:'aweme', platform_app_id:23377, change_bind:0, need_mobile:0 }
  // 成功后 passport 直接下发 sessionid，不需要页面再参与（页面那条路会被 bitbrowser:// 协议打断）。
  async loginWithDouyin(code) {
    const value = String(code || "").trim();
    if (!/^[A-Za-z0-9_-]{8,}$/.test(value)) {
      return { ok: false, code: "BAD_CODE", message: "抖音授权码无效" };
    }
    const r = await this.request("/passport/web/auth/bind_with_mobile_login/", {
      method: "POST",
      query: { aid: AID, language: "zh", account_sdk_source: "web" },
      form: {
        code: value,
        platform: "aweme",
        platform_app_id: "23377",
        change_bind: "0",
        need_mobile: "0",
        aid: AID
      }
    });
    const data = r.json?.data || {};
    if (data.error_code) {
      return {
        ok: false,
        code: data.error_code,
        message: data.description || "抖音授权登录失败"
      };
    }
    if (!this.cookies.sessionid && !this.cookies.sessionid_ss) {
      return { ok: false, code: "NO_SESSION", message: "抖音授权未返回登录态" };
    }
    const account = await this.readAccount("douyin");
    if (account.ok) return { ok: true, user: account.user, channel: "douyin" };
    return { ok: false, code: "NO_ACCOUNT", message: account.message || "登录成功但读取账号失败" };
  }

  // 官方网页登录窗口回传的 cookie（Electron 侧读出后写入本服务）
  async importCookies(list) {
    if (!Array.isArray(list)) return { ok: false, message: "cookie 列表无效" };
    for (const item of list) {
      const name = String(item?.name || "").trim();
      const value = String(item?.value ?? "");
      if (!name || !value) continue;
      this.cookies[name] = value;
    }
    this.save();
    const account = await this.readAccount("web");
    if (account.ok) return { ok: true, user: account.user };
    return { ok: false, code: account.code, message: account.message || "cookie 无效" };
  }
}
