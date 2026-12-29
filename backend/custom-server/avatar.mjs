// 头像地址归一
// ---------------------------------------------------------------------------
// 账号接口（App 与官网）下发的头像常见形态：
//   http://p3-reading-sign.fqnovelpic.com/tos-cn-i-0000/<32位hash>~tplv-xxx-v1:144:0.heic?lk3s=…&x-signature=…
// 问题有三层：① http 明文（Electron 里会被拦）；② 带签名参数，几小时后就 403；
// ③ .heic 格式 Chromium 不解码 → 头像位置空白。
// 同一张图在公共 CDN（byteimg）上有一个不带签名、可解码的 JPEG：
//   https://p3-reading.byteimg.com/img/<路径去掉 ~tplv-…>~tplv-obj.image
// 实测 200 image/jpeg。故统一改写为这个地址；已是 byteimg/其它可解码格式则原样保留。
const BYTEIMG_BASE = "https://p3-reading.byteimg.com";
const PASSPORT_AVATAR_BASE = "https://p3-passport.byteimg.com/img/user-avatar";

export function normalizeAvatar(...values) {
  for (const value of values) {
    const text = value === null || value === undefined ? "" : String(value).trim();
    if (!text) continue;
    const out = rewrite(text);
    if (out) return out;
  }
  return "";
}

// passport 的 avatar_uri 只有路径，需要拼 byteimg 的 100x100 模板
export function avatarFromUri(uri) {
  const text = String(uri || "").trim().replace(/^\/+/, "");
  if (!text) return "";
  return `${PASSPORT_AVATAR_BASE}/${text}~100x100.image`;
}

function rewrite(text) {
  let url;
  try {
    url = new URL(text);
  } catch {
    return "";
  }
  url.protocol = "https:";
  const heic = /\.heic(?:\?|$)/i.test(url.pathname) || /fqnovelpic\.com$/i.test(url.hostname);
  if (heic) {
    // 去掉 ~tplv-… 模板段，保留资源路径；签名参数全部丢弃
    const path = url.pathname.replace(/~tplv-[^/]+$/i, "");
    if (/\.(heic|jpeg|jpg|png|webp)$/i.test(path)) return ""; // 路径本身就是图片文件，无从改写
    return `${BYTEIMG_BASE}/img${path}~tplv-obj.image`;
  }
  return url.href;
}
