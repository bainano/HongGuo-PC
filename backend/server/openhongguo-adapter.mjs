// openhongguo 适配层：把 openhongguo 返回的 {url, contentKey, quality, ...}
// 转成 provider 现有 stream 管线可直接消费的 {url, backupUrl, quality, key: Buffer}
// —— 保留 content-core/hongguo.js 的纯 JS CENC 解密管线，不引入 ffmpeg / native。
//
// 说明：hongguo-drama 的 openhongguo 签名 SDK（npm 包 openhongguo, Apache-2.0）
// 是本项目"取流/搜索"的替代实现；分类/首页仍沿用原引擎。
import { createRequire } from "node:module";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const require = createRequire(import.meta.url);
const openhongguoSource = require(path.join(
  __dirname,
  "../shared/content-core/openhongguo/openhongguo-source.js"
));

const source = openhongguoSource.createOpenhongguoSource();

function normalizeQuality(raw) {
  const digits = String(raw || "").replace(/\D/g, "");
  if (!digits) return "auto";
  const n = Number(digits);
  if (n <= 0 || Number.isNaN(n)) return "auto";
  // HongGuo 常见档：480 / 540 / 720 / 1080 / 2K(1440) / 4K(2160)
  return `${n >= 1000 ? n : n}P`;
}

// openhongguo-source.selectStreams 只接受 "auto" 或小写 "1080p/720p/540p/360p"。
// 上游 provider/路由传下来的可能是 "1080P"、"720"、"auto" 等，这里统一成合法入参。
function toOhgQuality(raw) {
  const s = String(raw || "").trim().toLowerCase();
  if (!s || s === "auto") return "auto";
  const digits = s.replace(/\D/g, "");
  if (!digits) return "auto";
  const n = Number(digits);
  // openhongguo 仅支持 1080/720/540/360，其余就近取一档
  if (n >= 1080) return "1080p";
  if (n >= 720) return "720p";
  if (n >= 540) return "540p";
  return "360p";
}

// 现有 hongguo.js 的 resolveStream 返回：
//   { url, backupUrl, quality, key: Buffer|null }
// openhongguo 的 resolve 返回：
//   { url, candidates: [{url, format, codec, quality, ...}], contentKey: "hex32" }
export async function resolveStream(vid, quality = "auto", options = {}) {
  const r = await source.resolve(vid, {
    quality: toOhgQuality(quality),
    allowLowerQuality: true,
    // 现有 decryptPartial 只处理 CENC 加密 MP4，跳过 hls 候选
    preferCodec: "",
    ...options,
  });
  const mp4Candidates = (Array.isArray(r?.candidates) ? r.candidates : []).filter(
    (c) => c && c.format === "mp4" && c.url
  );
  const primary = mp4Candidates[0] || r;
  const backup = mp4Candidates
    .slice(1)
    .map((c) => c.url)
    .find((u) => u && u !== primary.url);
  const keyHex = r?.contentKey || "";
  const key = typeof keyHex === "string" && /^[a-f0-9]{32}$/i.test(keyHex)
    ? Buffer.from(keyHex, "hex")
    : null;
  if (!primary.url) throw Object.assign(new Error("openhongguo 未返回有效播放地址"), { code: "MISSING_MODEL" });
  return {
    url: primary.url,
    backupUrl: backup && backup !== primary.url ? backup : "",
    quality: normalizeQuality(primary.quality || r.quality || quality),
    key,
    // 附加元数据（现有 stream 管线不使用，但便于以后调试/切换 hls）
    source: "openhongguo",
    codec: primary.codec || "",
    duration: primary.duration || 0,
  };
}

// 剧集列表：现有 detail() 的 vid_list 是纯数字数组，返回同形态
export async function fetchEpisodeVidList(seriesId, options = {}) {
  const r = await source.list(seriesId, options);
  return {
    vid_list: (r.episodes || []).map((e) => String(e.vid)),
    episode_titles: (r.episodes || []).map((e) => e.title || ""),
    total: r.total || (r.episodes || []).length,
    source: r.source,
    raw: r,
  };
}

// 搜索结果：映射为现有 provider 使用的 cards 结构 {id,title,cover,description,badge,tags}
// openhongguo 的 search 分页需要上一次响应的 cursor（不是数字 page），这里维护查询级游标缓存
const cursorCache = new Map(); // query -> { page -> cursorValue }
const MAX_AUTO_STEP = 20;

function cachedCursor(query, page) {
  const m = cursorCache.get(query);
  return m ? m.get(page) : undefined;
}
function setCursor(query, page, value) {
  let m = cursorCache.get(query);
  if (!m) { m = new Map(); cursorCache.set(query, m); }
  m.set(page, value || null);
}

export async function search(keyword, page = 1, options = {}) {
  const q = String(keyword ?? '').trim();
  if (!q) return { items: [], hasMore: false, totalPages: 0, total: 0 };

  // 首页或显式提供 cursor：直接请求；否则若目标页游标未缓存，自动向前补齐到目标页。
  let cur = options.cursor;
  let target = page;
  if (target > 1 && cur == null) {
    cur = cachedCursor(q, target);
    if (cur == null) {
      // 顺序补齐：从最后一个已缓存的下一页或首页开始
      let from = 1;
      for (let p = target - 1; p >= 1; p--) {
        if (cachedCursor(q, p) !== undefined) { from = p; break; }
      }
      for (let p = from; p < target && p <= MAX_AUTO_STEP; p++) {
        const step = await search(q, p, { cursor: p === 1 ? '' : cachedCursor(q, p), ...options });
        if (!step.hasMore) {
          // 前序已到头，目标页无结果
          return { items: [], hasMore: false, totalPages: p, total: 0 };
        }
      }
      cur = cachedCursor(q, target) ?? '';
    }
  }

  const r = await source.search(q, { page: target, cursor: cur, ...options, ...(cur != null ? { cursor: cur } : {}) });
  // 缓存下一页游标
  if (r?.cursor && r.cursor.value) setCursor(q, target + 1, r.cursor.value);
  if (target === 1) setCursor(q, 1, '');

  const results = r.results || [];
  // 批量补齐封面（search 原生不含 cover URL）
  let coverMap = {};
  const needIds = results.map((row) => String(row.series_id)).filter(Boolean);
  if (needIds.length) {
    try { coverMap = await source.covers(needIds); }
    catch (e) { console.warn('[adapter] 搜索封面批量补齐失败:', e?.code || e?.message); }
  }

  return {
    items: results.map((row) => ({
      id: String(row.series_id),
      title: row.series_title || "",
      cover: row.cover || coverMap[String(row.series_id)] || "",
      description: "",
      badge: row.episode_count ? `${row.episode_count}集` : "",
      tags: "",
    })),
    hasMore: Boolean(r.hasMore),
    totalPages: Number(r.totalPages) || (r.hasMore ? target + 1 : target),
    total: Number(r.total) || 0,
    cursor: r.cursor,
    source: r.channel,
  };
}

// 清晰度列表：用 openhongguo resolve 的候选流映射为 {key,label,qualityNum,codec,rawKey}
export async function qualities(vid, options = {}) {
  const r = await source.resolve(vid, { quality: "auto", allowLowerQuality: true, ...options });
  const cands = Array.isArray(r?.candidates) ? r.candidates : [];
  const seen = new Set();
  const out = [];
  for (const c of cands) {
    if (!c || c.format !== "mp4" || !c.url) continue;
    const digits = String(c.quality || "").replace(/\D/g, "");
    const qNum = digits ? Number(digits) : 0;
    const key = qNum ? `${qNum}P` : String(c.quality || "").toUpperCase();
    if (!key || seen.has(key)) continue;
    seen.add(key);
    out.push({
      key,
      qualityNum: qNum,
      quality: c.quality || key,
      codec: /265|hevc/i.test(c.codec || "") ? "HEVC" : "H.264",
      rawKey: key,
    });
  }
  return out;
}

// 供上游探测/健康检查使用：重置设备（如被持续限流时可主动换设备）
export function resetDevice() {
  return source.resetDevice?.();
}

export default { resolveStream, fetchEpisodeVidList, search, qualities, resetDevice };
