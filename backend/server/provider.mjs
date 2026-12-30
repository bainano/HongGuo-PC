import fs from "node:fs";
import vm from "node:vm";
import crypto from "node:crypto";
import axios from "axios";
import { AsyncLocalStorage } from "node:async_hooks";
import { Resolver } from 'node:dns/promises';
import http from 'node:http';
import https from 'node:https';
import categoryContract from '../shared/category-contract.cjs';
import { createEngineCrypto } from '../shared/engine-crypto.mjs';
import { webSigner } from './web-signer.mjs';

// openhongguo 播放服务替代层（来源 github.com/jackotom/hongguo-drama）：
// 修搜索 444、分集 v1_ 新格式、App video_model 签名被封。加载失败时自动退回原引擎。
let openhongguo = null;
try {
  openhongguo = await import('./openhongguo-adapter.mjs');
} catch (err) {
  console.warn('[provider] openhongguo 适配层加载失败，退回原引擎:', err?.message || err);
}

// Electron 内置 Node（BoringSSL）不支持 sm3，用包装器回退到纯 JS 实现。
const engineCrypto = createEngineCrypto();

// c-ares queries do not occupy the OS getaddrinfo/libuv worker pool. On Windows,
// an unresolved CDN hostname can otherwise delay even a healthy backup lookup.
export function createMediaLookup(resolver = new Resolver({ timeout: 800, tries: 1 }), alternative = null) {
  const pending = new Map(), cache = new Map();
  return (hostname, options, callback) => {
    const family = Number(options?.family) === 6 ? 6 : 4;
    const key = `${hostname}:${family}`;
    const cached = cache.get(key);
    let work = cached && cached.until > Date.now() ? Promise.resolve(cached.addresses) : pending.get(key);
    if (!work) {
      const query = async source => {
        const rows = await (family === 6 ? source.resolve6(hostname, { ttl: true }) : source.resolve4(hostname, { ttl: true }));
        if (!rows.length) throw Object.assign(new Error('No CDN DNS addresses'), { code: 'ENODATA' });
        return rows;
      };
      // A single configured resolver can itself queue for several seconds.
      // Race independent DNS paths, accepting only successful nonempty answers.
      const queries = [query(resolver)];
      if (alternative) queries.push(query(alternative));
      work = Promise.any(queries).catch(error => { throw error.errors?.[0] || error; }).then(rows => {
        const addresses = rows.map(row => ({ address: row.address, family }));
        const ttl = Math.min(60, ...rows.map(row => Number(row.ttl) || 1));
        cache.set(key, { until: Date.now() + ttl * 1000, addresses });
        if (cache.size > 64) cache.delete(cache.keys().next().value);
        return addresses;
      });
      pending.set(key, work);
      const cleanup = () => { if (pending.get(key) === work) pending.delete(key); };
      work.then(cleanup, cleanup);
    }
    work.then(addresses => options?.all ? callback(null, addresses) : callback(null, addresses[0].address, family), error => callback(error));
  };
}
const mediaDnsServers = process.env.HG_MEDIA_DNS_SERVERS || '119.29.29.29,223.5.5.5';
const mediaDnsAlternative = mediaDnsServers === 'system' ? null : new Resolver({ timeout: 500, tries: 1 });
if (mediaDnsAlternative) mediaDnsAlternative.setServers(mediaDnsServers.split(',').map(value => value.trim()).filter(Boolean));
export const mediaLookup = createMediaLookup(undefined, mediaDnsAlternative);
// Node normally waits 250ms before each alternate address. A few unreachable
// addresses can consume most of the first-frame budget before TLS even starts.
export function createContentTransport() {
  const options = { keepAlive: true, maxSockets: 32, maxFreeSockets: 8,
    autoSelectFamily: true, autoSelectFamilyAttemptTimeout: 50 };
  return { httpAgent: new http.Agent(options), httpsAgent: new https.Agent(options) };
}
export const contentTransport = createContentTransport();
const requestContext = new AsyncLocalStorage();
export const upstreamRequestSignal = () => requestContext.getStore();
const resourcePending = new Map();
const detailRefreshes = new Map();

// A cancelled speculative subscriber must not abort a foreground subscriber.
export function sharedResource(key, load, { signal = upstreamRequestSignal() } = {}) {
  if (signal?.aborted) return Promise.reject(signal.reason);
  let entry = resourcePending.get(key);
  if (!entry) {
    const controller = new AbortController();
    entry = { controller, subscribers: 0 };
    resourcePending.set(key, entry);
    try { entry.promise = Promise.resolve(requestContext.run(controller.signal, load)); }
    catch (error) { entry.promise = Promise.reject(error); }
    const cleanup = () => { if (resourcePending.get(key) === entry) resourcePending.delete(key); };
    entry.promise.then(cleanup, cleanup);
  }
  entry.subscribers++;
  return new Promise((resolve, reject) => {
    let settled = false;
    const finish = (callback, value) => {
      if (settled) return;
      settled = true; signal?.removeEventListener('abort', abort);
      entry.subscribers--; callback(value);
    };
    const abort = () => {
      finish(reject, signal.reason);
      if (!entry.subscribers) {
        if (resourcePending.get(key) === entry) resourcePending.delete(key);
        entry.controller.abort();
      }
    };
    signal?.addEventListener('abort', abort, { once: true });
    entry.promise.then(value => finish(resolve, value), error => finish(reject, error));
  });
}

export function createPrefetchQueue(load, { enabled = true, concurrency = 1 } = {}) {
  const batches = new Map(), tasks = new Map();
  let running = 0, foreground = 0, scheduled = false, closed = false;
  const schedule = () => {
    if (scheduled || closed) return;
    scheduled = true;
    setImmediate(() => { scheduled = false; pump(); });
  };
  const pump = () => {
    if (closed || foreground) return;
    for (const task of tasks.values()) {
      if (running >= Math.max(1, Math.min(2, concurrency))) break;
      if (task.state !== 'queued') continue;
      task.state = 'running'; running++;
      Promise.resolve().then(() => requestContext.run(task.controller.signal, () => load(task.target, task.controller.signal)))
        .then(result => { if (task.state !== 'cancelled') { task.state = 'done'; task.result = result; } }, () => { if (task.state !== 'cancelled') task.state = 'failed'; })
        .finally(() => {
          running--; if (tasks.get(task.key) === task) tasks.delete(task.key);
          for (const batch of task.batches) if (batch.tasks.every(row => !['queued', 'running'].includes(row.state))) batch.finishedAt = Date.now();
          schedule();
        });
    }
  };
  const status = id => {
    const batch = batches.get(id);
    if (!batch) return null;
    return { id, enabled, state: batch.cancelled ? 'cancelled' : batch.tasks.some(row => ['queued', 'running'].includes(row.state)) ? 'pending' : 'complete',
      targets: batch.tasks.map(row => ({ ...row.target, state: row.state, ...(row.result === undefined ? {} : { result: row.result }) })) };
  };
  const cancel = id => {
    const batch = batches.get(id);
    if (!batch) return null;
    batch.cancelled = true; batch.finishedAt = Date.now();
    for (const task of batch.tasks) {
      task.batches.delete(batch);
      if (!task.batches.size && ['queued', 'running'].includes(task.state)) {
        task.state = 'cancelled'; task.controller.abort();
        if (tasks.get(task.key) === task) tasks.delete(task.key);
      }
    }
    schedule(); return status(id);
  };
  return {
    submit(targets) {
      if (closed) throw Object.assign(new Error('预取服务已关闭'), { status: 503 });
      if (!Array.isArray(targets) || !targets.length || targets.length > 8) throw Object.assign(new Error('每次预取需包含 1–8 个目标'), { status: 400 });
      const normalized = targets.map(target => {
        if (!target || !['detail', 'qualities', 'stream'].includes(target.kind)) throw Object.assign(new Error('不支持的预取类型'), { status: 400 });
        if (typeof target.id !== 'string' || !/^\d{1,30}$/.test(target.id) || (target.seriesId !== undefined && (typeof target.seriesId !== 'string' || !/^\d{1,30}$/.test(target.seriesId)))) throw Object.assign(new Error('ID 必须是数字字符串'), { status: 400 });
        if (target.kind === 'stream' && (target.level !== undefined && !['l1', 'l2'].includes(target.level) || target.quality !== undefined && (typeof target.quality !== 'string' || !/^(auto|\d{3,4}P)$/i.test(target.quality)))) throw Object.assign(new Error('不支持的预缓存级别或画质'), { status: 400 });
        return { kind: target.kind, id: target.id, ...(target.seriesId ? { seriesId: target.seriesId } : {}), ...(target.kind === 'stream' ? { level: target.level || 'l1', quality: target.quality?.toLowerCase() === 'auto' ? 'auto' : target.quality?.toUpperCase() || '1080P' } : {}) };
      });
      if (!enabled) return { enabled: false, id: null, state: 'disabled', targets: [] };
      for (const [id, batch] of batches) if (batch.finishedAt && Date.now() - batch.finishedAt > 60000) batches.delete(id);
      if (batches.size >= 64) for (const [id, batch] of batches) { if (batch.finishedAt) batches.delete(id); if (batches.size < 64) break; }
      const targetKey = target => `${target.kind}:${target.id}${target.kind === 'stream' ? `:${target.quality}:${target.level}` : ''}`;
      const additional = new Set(normalized.map(targetKey).filter(key => !tasks.has(key))).size;
      if (tasks.size + additional > 32 || batches.size >= 64) throw Object.assign(new Error('预取队列已满'), { status: 429 });
      const batch = { id: crypto.randomUUID(), tasks: [], cancelled: false };
      for (const target of normalized) {
        const key = targetKey(target);
        let task = tasks.get(key);
        if (!task) { task = { key, target, state: 'queued', batches: new Set(), controller: new AbortController() }; tasks.set(key, task); }
        task.batches.add(batch); if (!batch.tasks.includes(task)) batch.tasks.push(task);
      }
      batches.set(batch.id, batch); schedule(); return status(batch.id);
    },
    status, cancel,
    async foreground(work) { foreground++; try { return await work(); } finally { foreground--; schedule(); } },
    close() { closed = true; for (const id of batches.keys()) cancel(id); batches.clear(); },
  };
}

const upstreamClient = axios.create({ ...contentTransport, maxContentLength: 16 * 1024 * 1024, maxBodyLength: 1024 * 1024 });
upstreamClient.interceptors.request.use(config => {
  const signal = upstreamRequestSignal();
  if (signal) config.signal = config.signal ? AbortSignal.any([config.signal, signal]) : signal;
  return config;
});

// Trusted, pinned GPL source. This is a compatibility wrapper, not a sandbox for user scripts.
const source = fs.readFileSync(
  fs.existsSync(new URL("../shared/content-core/hongguo.js", import.meta.url)) ? new URL("../shared/content-core/hongguo.js", import.meta.url) : new URL("./vendor/hongguo.cjs", import.meta.url),
  "utf8"
);
const context = vm.createContext({
  require: (name) => {
    if (name === "node:crypto") return engineCrypto;
    throw new Error("Unsupported module");
  },
  Buffer,
  URL,
  URLSearchParams,
  AbortController,
  mediaLookup,
  axios: upstreamClient,
});
vm.runInContext(
  source +
    "\nthis.api = {categoryPage, categoryData, itemToCard, appSearchPage, routerData, resolveStream, prepareHeader, remoteRange, decryptPartial, streamCache, videoInfoCache, pageCache, appSearchCache};",
  context,
  { timeout: 5000 }
);
const api = context.api;
const SITE = "https://hongguoduanju.com";
// 官网 Web 搜索/建议接口（/api/search/result、/api/search/suggestion）用的桌面浏览器 UA
const SEARCH_WEB_UA =
  "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36";
const card = (row) => ({
  id: String(row.url),
  title: row.title,
  cover: row.img || "",
  description: row.content || "",
  badge: row.desc || "",
  tags: row.tname || "",
});
const cards = (rows) =>
  Array.from(rows)
    .filter((r) => /^\d+$/.test(String(r.url)) && r.title)
    .map(card);

// 官网 Web 搜索结果（/api/search/result）→ 应用卡片字段：
// 比 App 搜索多出题材分类 categories、热度 heatText、总集数 episodeCount，供搜索页展示
const SEARCH_PAGE_SIZE = 10; // 官网 Web 搜索接口每页 10 条
// genre 码 → 内容形态词（对照官网搜索卡题材行首位实测：205=漫剧、203=短剧，其余值官网同样不显示形态词）
const GENRE_FORM = { 203: "短剧", 205: "漫剧" };

function webResultCard(row) {
  const video = row?.video_data && typeof row.video_data === "object" ? row.video_data : {};
  const id = String(video.series_id || row?.keyword || "");
  const title = String(row?.name || video.series_title || "");
  if (!/^\d+$/.test(id) || !title) return null;
  const rawCats = Array.isArray(video.category_list)
    ? video.category_list.map((c) => c && c.name).filter(Boolean)
    : [];
  // 官网题材行：形态词 + 前 3 个 category（max_tag_num=3），共 4 项
  const form = GENRE_FORM[String(video.genre)] || "";
  const categories = form ? [form, ...rawCats].slice(0, 4) : rawCats.slice(0, 4);
  return {
    id,
    title,
    cover: video.series_cover ? String(video.series_cover) : "",
    description: video.series_intro ? String(video.series_intro) : "",
    badge: video.episode_right_text
      ? String(video.episode_right_text)
      : video.episode_cnt
        ? `全${video.episode_cnt}集`
        : "",
    tags: categories.join("·"),
    categories,
    heatText: video.hot_score_data && video.hot_score_data.text
      ? String(video.hot_score_data.text)
      : "",
    // 互动数据（对照原站搜索卡片 pc-engagement：收藏/点赞金底胶囊）
    favoriteText: video.favorite_text ? String(video.favorite_text) : "",
    likeText: video.like_text ? String(video.like_text) : "",
    episodeCount: Number(video.episode_cnt) || 0,
  };
}

// 诊断信息（供 /api/health 暴露，排查签名会话状态）
export const searchDiagnostics = { lastSignedError: null, lastSuggestError: null };

// ---------- openhongguo 回退结果的 detail 增强 ----------
// openhongguo 搜索行只有 id/标题/封面/集数 四个字段，卡片会缺热度/题材/简介/互动。
// 用 detailCore（SSR 页缓存命中时近乎零成本）补齐；对官网不存在的「死卡」
// （detail 明确 404/不存在，如旧 id 体系条目）做剔除，避免渲染破卡与 404 详情跳转。
function formatInteraction(raw, suffix) {
  const n = Number(raw);
  if (!Number.isFinite(n) || n <= 0) return "";
  const text =
    n >= 10000
      ? String(Math.round(n / 1000) / 10).replace(/\.0$/, "") + "万"
      : String(Math.round(n));
  return `${text}${suffix}`;
}

function isDeadCardError(e) {
  if (!e) return false;
  const status = Number(e.status || e.response?.status || 0);
  return status === 404 || /不存在/.test(String(e.message || ""));
}

async function enrichSearchItems(items, { budgetMs = 6000, concurrency = 5 } = {}) {
  const targets = items.filter(
    (it) => !it.heatText && !it.__dead && /^\d{6,25}$/.test(String(it.id))
  );
  if (!targets.length) return items;
  const deadline = Date.now() + budgetMs;
  let cursor = 0;
  const worker = async () => {
    while (cursor < targets.length && Date.now() < deadline) {
      const it = targets[cursor++];
      try {
        const d = await provider.detailCore(String(it.id), {});
        if (!it.description && d.description) it.description = String(d.description);
        if (!it.cover && d.cover) it.cover = String(d.cover);
        if (!it.badge && d.episodeRightText) it.badge = d.episodeRightText;
        if (!it.episodeCount && d.episodeCount) it.episodeCount = Number(d.episodeCount) || 0;
        if (!it.heatText && d.social && d.social.hotScore && d.social.hotScore.text) {
          it.heatText = String(d.social.hotScore.text);
        }
        if (!it.favoriteText && d.social) it.favoriteText = formatInteraction(d.social.favoriteCount, "收藏");
        if (!it.likeText && d.social) it.likeText = formatInteraction(d.social.likeCount, "点赞");
        if (!Array.isArray(it.categories) || !it.categories.length) {
          const cats = String(d.tags || "")
            .split(/[·/]/)
            .map((t) => t.trim())
            .filter(Boolean);
          if (cats.length) {
            it.categories = cats.slice(0, 4);
            if (!it.tags) it.tags = cats.slice(0, 4).join("·");
          }
        }
      } catch (e) {
        if (isDeadCardError(e)) it.__dead = true;
        // 超时/网络抖动 → 保留原条目（字段残缺好过整卡消失）
      }
    }
  };
  const workers = Promise.allSettled(
    Array.from({ length: Math.min(concurrency, targets.length) }, worker)
  );
  await Promise.race([
    workers,
    new Promise((resolve) => {
      const t = setTimeout(resolve, Math.max(0, deadline - Date.now()));
      if (t.unref) t.unref();
    }),
  ]);
  const kept = items.filter((it) => {
    const dead = Boolean(it.__dead);
    delete it.__dead;
    return !dead;
  });
  return kept.length ? kept : items.map((it) => (delete it.__dead, it));
}

// ---------- 详情页原始 HTML 解析（相关短剧 / 热评 / 社交数据）----------
// 官网详情页把大部分数据放在内联 `_ROUTER_DATA` 里，但「相关短剧 / 热门短剧」
// 是由后续的 mergeLoaderData 脚本注入的（data-fn-args 为 HTML 实体编码的 JSON）。
// 引擎的 routerData() 只返回解析后的 loaderData，拿不到这段，因此详情页自建一次原始 HTML 抓取。
const DETAIL_PAGE_TTL = 10 * 60 * 1000;
const DETAIL_PAGE_UA =
  "com.phoenix.read/71332 (Linux; U; Android 16; zh_CN; 25053RT47C; Build/BP2A.250605.031.A3; Cronet/TTNetVersion:04657795 2026-01-23 QuicVersion:c67e9834 2025-09-08)";
const detailPageCache = new Map();
// 分集列表结果缓存：openhongguo 签名接口每次现拉 ~1–2s，分集结构短期内稳定，
// 缓存后 detail / detailEpisodes / 预取共用同一份结果（修「暖缓存仍 2s+」瓶颈）。
const EPISODE_LIST_TTL = 10 * 60 * 1000;
const episodeListCache = new Map();
// 「确无推荐」负缓存：上游 mergeLoaderData 偶发漏注入 vs 该剧本来就没有推荐，
// 绕过页面缓存重试一次即可区分；重试后仍为空则记住 10min，
// 避免无推荐剧每次请求都强制二次 SSR 重抓（实测每次白耗 ~1.5s）。
const NO_RECS_TTL = 10 * 60 * 1000;
const noRecommendations = new Map();
// 热评页级缓存（官网 /api/pc/comments，scope=series，匿名可用无需签名）
const REVIEWS_PAGE_TTL = 5 * 60 * 1000;
const reviewsPageCache = new Map();
// 弹幕时间窗短缓存：实时内容不长缓存，仅吸收 seek 来回/重进的重复窗口请求
const DANMAKU_WINDOW_TTL = 30 * 1000;
const danmakuWindowCache = new Map();
// 单集社交计数缓存（播放页 SSR：整剧收藏 + 本集点赞/评论数），10min 与详情同档
const EPISODE_SOCIAL_TTL = 10 * 60 * 1000;
const episodeSocialCache = new Map();

function decodeHtmlEntities(value) {
  return String(value)
    .replace(/&quot;/g, '"')
    .replace(/&#x2F;|&#47;/gi, "/")
    .replace(/&#x27;|&#39;/gi, "'")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&nbsp;/g, " ")
    .replace(/&amp;/g, "&");
}

function extractAssignedJson(source, marker = "_ROUTER_DATA") {
  const start = source.indexOf(marker);
  if (start < 0) return null;
  const first = source.indexOf("{", start);
  if (first < 0) return null;
  let depth = 0, quote = false, escaped = false;
  for (let i = first; i < source.length; i += 1) {
    const ch = source[i];
    if (quote) {
      if (escaped) escaped = false;
      else if (ch === "\\") escaped = true;
      else if (ch === '"') quote = false;
      continue;
    }
    if (ch === '"') { quote = true; continue; }
    if (ch === "{") depth += 1;
    else if (ch === "}") {
      depth -= 1;
      if (depth === 0) {
        try { return JSON.parse(source.slice(first, i + 1)); } catch (_) { return null; }
      }
    }
  }
  return null;
}

// mergeLoaderData("detail_page", [{key, routerDataFnName, routerDataFnArgs:[<json string>]}])
// 官网用它把 recommendations 追加进 loaderData；此处按 routeKey/key 直接收集。
// 属性可能用双引号或单引号包裹（SSR 流式脚本存在两种写法）。
function extractMergeLoaderData(html) {
  const merged = {};
  for (const match of html.matchAll(/<script\b([^>]*data-fn-args[^>]*)>/g)) {
    const raw = /data-fn-args=(["'])([\s\S]*?)\1/.exec(match[1]);
    if (!raw) continue;
    let args;
    try { args = JSON.parse(decodeHtmlEntities(raw[2])); } catch (_) { continue; }
    if (!Array.isArray(args) || args.length < 2 || typeof args[0] !== "string") continue;
    for (const entry of args[1] || []) {
      if (!entry || typeof entry.key !== "string" || !Array.isArray(entry.routerDataFnArgs)) continue;
      let value;
      try { value = JSON.parse(entry.routerDataFnArgs[0]); } catch (_) { continue; }
      if (!merged[args[0]]) merged[args[0]] = {};
      merged[args[0]][entry.key] = value;
    }
  }
  return merged;
}

function mapCelebrities(list) {
  if (!Array.isArray(list)) return [];
  return list
    .map((row) => ({
      id: String(row?.celebrity_id || ""),
      name: String(row?.nickname || ""),
      avatar: String(row?.avatar || ""),
      role: String(row?.sub_title || ""),
    }))
    .filter((row) => row.id || row.name);
}

function mapSocial(social) {
  if (!social || typeof social !== "object") return null;
  const block = social.reviews && typeof social.reviews === "object" ? social.reviews : null;
  const items = Array.isArray(block?.reviews)
    ? block.reviews.map((row, index) => ({
        id: `${row?.create_time || 0}:${row?.user_name || index}`,
        createdAt: Number(row?.create_time) || 0,
        diggCount: String(row?.digg_count ?? "0"),
        rating: Number(row?.rating) || 0,
        userName: String(row?.user_name || ""),
        userAvatar: String(row?.user_avatar || ""),
        content: String(row?.content || ""),
      }))
    : [];
  const hotScore = social.hot_score_data && typeof social.hot_score_data === "object"
    ? { score: Number(social.hot_score_data.score) || 0, text: String(social.hot_score_data.text || "") }
    : null;
  return {
    rating: Number(social.rating) || 0,
    ratingCount: String(social.rating_count ?? "0"),
    likeCount: String(social.series_like_count ?? "0"),
    favoriteCount: String(social.series_favorite_count ?? "0"),
    hotScore,
    reviews: { total: String(block?.total_count ?? items.length), items },
  };
}

// 荣誉徽标（官方 detail_page.honors，SSR 内嵌，无需额外请求 /api/detail/honors）
// 原站按 big_type 上色：achievements=红果沉淀成就(153,195,228 淡蓝)
const HONOR_COLORS = {
  achievements: "153, 195, 228",
  hot: "250, 119, 5",
  quality: "215, 164, 97",
};
function mapHonors(list) {
  if (!Array.isArray(list)) return [];
  return list
    .map((h) => {
      const name = String(h?.name || "").trim();
      const icon = String(h?.small_img_url || h?.img_url || "").trim();
      if (!name || !icon) return null;
      const bigType = String(h?.big_type || "achievements");
      return {
        tagId: String(h?.tag_id || ""),
        name,
        intro: String(h?.intro || ""),
        icon,
        bigType,
        bigTypeZh: String(h?.big_type_zh || ""),
        color: HONOR_COLORS[bigType] || HONOR_COLORS.achievements,
      };
    })
    .filter(Boolean);
}

function mapRelatedRows(list, excludeId) {
  if (!Array.isArray(list)) return [];
  const seen = new Set(excludeId ? [String(excludeId)] : []);
  const rows = [];
  for (const item of list) {
    const mapped = card(api.itemToCard(item));
    if (!/^\d+$/.test(mapped.id) || !mapped.title || seen.has(mapped.id)) continue;
    seen.add(mapped.id);
    rows.push(mapped);
  }
  return rows;
}

// TTL 过期后的 stale-while-revalidate 窗口：过期但仍可用的页面先即时返回，
// 后台静默重抓刷新缓存 —— 消除「缓存到期后第一次访问必等 1.5s SSR」的尖峰。
const DETAIL_PAGE_STALE = 30 * 60 * 1000;
const detailPageRefreshInflight = new Set();

// 纯抓取+解析+写缓存（不含缓存读取），供正常请求与后台刷新共用
async function fetchDetailPageOnce(id, url, signal) {
  const resp = await upstreamClient.get(url, {
    headers: { "User-Agent": DETAIL_PAGE_UA, "Accept-Language": "zh-CN,zh;q=0.9" },
    timeout: 20000,
    responseType: "text",
    ...(signal ? { signal } : {}),
  });
  if (resp.status !== 200) throw new Error(`HTTP ${resp.status}: ${url}`);
  const html = typeof resp.data === "string" ? resp.data : String(resp.data);
  // 提取首标签对应的分类链接（原站首个题材标签为 <a href="/category/{type}/{tag}">）
  // 用于详情页首标签跳转到分类页对应题材
  const firstTagLink = (() => {
    const m = html.match(/href="\/category\/(real-drama|comic-drama|ai-drama)\/([-a-z]+)"/);
    if (!m) return null;
    return { type: m[1], tag: m[2] };
  })();
  const value = {
    routerData: extractAssignedJson(html) || {},
    merged: extractMergeLoaderData(html),
    firstTagLink,
  };
  // 只缓存解析成功的页面（至少要有 detail_page）。
  // 上游 SSR 偶发漏注入 mergeLoaderData 推荐脚本：此时缩短缓存 TTL，
  // 避免「相关短剧」为空的结果占满正常 TTL（热门首图剧最容易先被访问而中招）。
  // 但若已确认该剧「本来就没有推荐」（负缓存命中），页面本身是完整的，走正常 TTL。
  if (value.routerData?.loaderData?.detail_page) {
    const hasRecommendations = Boolean(
      value.merged?.detail_page?.recommendations?.recommendationGroups
    );
    const negativeAt = noRecommendations.get(id);
    const confirmedNoRecs = Boolean(negativeAt && Date.now() - negativeAt < NO_RECS_TTL);
    detailPageCache.set(url, {
      time: Date.now(),
      value,
      ttl: hasRecommendations || confirmedNoRecs ? DETAIL_PAGE_TTL : 15 * 1000,
    });
    if (detailPageCache.size > 64) detailPageCache.delete(detailPageCache.keys().next().value);
  }
  return value;
}

async function loadDetailPage(id, { fresh = false, signal = upstreamRequestSignal() } = {}) {
  const url = `${SITE}/detail?series_id=${id}`;
  if (fresh) return fetchDetailPageOnce(id, url, signal);
  const cached = detailPageCache.get(url);
  if (cached) {
    const age = Date.now() - cached.time;
    const ttl = cached.ttl || DETAIL_PAGE_TTL;
    if (age < ttl) return cached.value;
    if (age < ttl + DETAIL_PAGE_STALE) {
      // stale-while-revalidate：即时返回旧数据，后台刷新（与请求生命周期解耦）
      if (!detailPageRefreshInflight.has(id)) {
        detailPageRefreshInflight.add(id);
        sharedResource(`detail-page-refresh:${id}`, () => fetchDetailPageOnce(id, url))
          .catch(() => {})
          .finally(() => detailPageRefreshInflight.delete(id));
      }
      return cached.value;
    }
  }
  // 并发去重：core / related-list / episodes 兜底同时冷启动时只抓一次 SSR
  return sharedResource(`detail-page:${id}`, () => fetchDetailPageOnce(id, url, signal), { signal });
}

// 分集 vid 形状校验：允许旧式数字 vid 与 v1_ 前缀 token，去重拦截脏数据
const VID_TOKEN = /^(?:\d{1,30}|[A-Za-z][A-Za-z0-9_-]{5,64})$/;
function mapEpisodesFromVids(vids, titles) {
  const episodes = Array.from(vids, (vid, index) => ({
    id: String(vid),
    title: titles?.[index] || `第 ${index + 1} 集`,
    number: index + 1,
  }));
  if (
    episodes.some((e) => !VID_TOKEN.test(e.id)) ||
    new Set(episodes.map((e) => e.id)).size !== episodes.length
  )
    throw new Error("分集数据异常");
  return episodes;
}

// 分集加载（detail / detailEpisodes 共用）：openhongguo 优先（旧式数字 vid 可直接
// 喂给现有解密管线），SSR vid_list 兜底；结果缓存 10min + sharedResource 去重。
// TTL 过期后同样走 stale-while-revalidate：旧分集列表即时返回，后台刷新。
const EPISODE_LIST_STALE = 30 * 60 * 1000;
async function loadEpisodes(id, { fresh = false, signal = upstreamRequestSignal() } = {}) {
  if (!fresh) {
    const cached = episodeListCache.get(id);
    if (cached) {
      const age = Date.now() - cached.time;
      if (age < EPISODE_LIST_TTL) return cached.value;
      if (age < EPISODE_LIST_TTL + EPISODE_LIST_STALE) {
        sharedResource(`detail-episodes-refresh:${id}`, () => loadEpisodes(id, { fresh: true }))
          .catch(() => {});
        return cached.value;
      }
    }
  }
  return sharedResource(`detail-episodes-load:${id}${fresh ? ':fresh' : ''}`, async () => {
    if (!fresh) {
      const hit = episodeListCache.get(id);
      if (hit && Date.now() - hit.time < EPISODE_LIST_TTL) return hit.value;
    }
    let episodes = null;
    let source = "openhongguo";
    if (openhongguo) {
      try {
        const list = await openhongguo.fetchEpisodeVidList(id);
        const raw = list?.vid_list;
        if (Array.isArray(raw) && raw.length) {
          episodes = mapEpisodesFromVids(raw, list.episode_titles);
        }
      } catch (e) {
        console.warn('[provider] openhongguo 分集失败，回退 SSR vid_list:', e?.code || e?.message);
      }
    }
    if (!episodes) {
      const page = await loadDetailPage(id, { signal });
      const series = page.routerData?.loaderData?.detail_page?.seriesDetail;
      if (!Array.isArray(series?.vid_list) || !series.vid_list.length)
        throw new Error("剧集不存在或分集暂不可用");
      episodes = mapEpisodesFromVids(series.vid_list);
      source = "ssr";
    }
    const value = { episodes, episodeCount: episodes.length, source };
    episodeListCache.set(id, { time: Date.now(), value });
    if (episodeListCache.size > 64) episodeListCache.delete(episodeListCache.keys().next().value);
    return value;
  }, { signal });
}

// 相关/热门推荐加载（detail / detailRelated 共用）：
// 为空时绕过页面缓存重试一次（区分上游漏注入）；重试后仍为空 → 写负缓存。
async function loadRecommendations(id, { fresh = false, signal = upstreamRequestSignal() } = {}) {
  const map = (page) => {
    const merged = page.merged?.detail_page || {};
    const recommendations = merged.recommendations && typeof merged.recommendations === "object"
      ? merged.recommendations
      : {};
    const groups = recommendations.recommendationGroups && typeof recommendations.recommendationGroups === "object"
      ? recommendations.recommendationGroups
      : {};
    // 相关短剧 = 官方 related_list；热门短剧 = hot_list；videoList 为两者并集（缺失时退化用它）
    const related = mapRelatedRows(groups.related_list, id);
    const hot = mapRelatedRows(groups.hot_list, id);
    const fallbackRelated = related.length ? related : mapRelatedRows(recommendations.videoList, id);
    return {
      related: fallbackRelated,
      hot: hot.length ? hot : fallbackRelated.slice(0, 8),
      has: Boolean(groups.related_list?.length || recommendations.videoList?.length),
    };
  };
  return sharedResource(`detail-recs:${id}${fresh ? ':fresh' : ''}`, async () => {
    let recs = map(await loadDetailPage(id, { fresh, signal }));
    const negativeAt = noRecommendations.get(id);
    const negativeFresh = !fresh && Boolean(negativeAt && Date.now() - negativeAt < NO_RECS_TTL);
    if (!recs.has && !negativeFresh) {
      recs = map(await loadDetailPage(id, { fresh: true, signal }));
      if (!recs.has) {
        noRecommendations.set(id, Date.now());
        if (noRecommendations.size > 256) noRecommendations.delete(noRecommendations.keys().next().value);
      }
    }
    return recs;
  }, { signal });
}

export const provider = {
  async categoryMetadata(type='real-drama') {
    if(!categoryContract.types.some(row=>row.id===type)){const error=new Error('不支持的分类类型');error.status=400;throw error;}
    const data=await api.routerData(`${SITE}/category/${type}`);
    const {types,tags,sourceUrl}=categoryContract.officialCategory(data,type);
    return {types,type,tags,sourceUrl};
  },
  async category(type, tag = '', page = 1) {
    if(!['real-drama','comic-drama','ai-drama'].includes(type)||!/^[-a-z]*$/.test(tag))throw new Error('Unsupported category');
    const data=await api.routerData(`${SITE}/category/${type}${tag?`/${tag}`:''}${page>1?`?page=${page}`:''}`);
    const result=categoryContract.officialCategory(data,type,tag,page);
    return cards(result.rows.map(api.itemToCard)).map(row=>({...row,contentType:type}));
  },
  async categoryList(type,tag='',page=1) {
    const metadata=await this.categoryMetadata(type);
    if(tag&&!metadata.tags.some(row=>row.id===tag)){const error=new Error('当前类型不支持该题材');error.status=400;throw error;}
    const data=await api.routerData(`${SITE}/category/${type}${tag?`/${tag}`:''}${page>1?`?page=${page}`:''}`);
    const {rows,...result}=categoryContract.officialCategory(data,type,tag,page);
    return {...result,items:cards(rows.map(api.itemToCard)).map(row=>({...row,contentType:type}))};
  },
  async home(page = 1) {
    const data = await api.categoryPage("tab=1&sort_type=1", page);
    const pageData =
      data?.loaderData?.category_page || data?.loaderData?.["category_$"];
    if (!Array.isArray(pageData?.recommendList))
      throw new Error("首页数据结构已变化");
    return { items: cards(pageData.recommendList.map(api.itemToCard)), page };
  },
  async search(keyword, page = 1) {
    const word = String(keyword || "").trim();
    const race = (promise, ms) => Promise.race([
      promise,
      new Promise((_, reject) => {
        const t = setTimeout(() => reject(new Error("搜索请求超时")), ms);
        if (t.unref) t.unref();
      }),
    ]);

    // —— 首选源：隐藏浏览器签名会话（web-signer）——
    // 官网搜索结果页同源接口（/api/search/result），字段 / 排序 / 总页数 / 模糊兜底
    // 与官网完全一致；会话热路径 ~150ms。会话不可用（无浏览器 / 启动退避）时
    // 快速抛 SIGNER_UNAVAILABLE，走下方回退链。
    try {
      const json = await race(webSigner.searchResult(word, page), 10000);
      const items = (json.searchList || []).map(webResultCard).filter(Boolean);
      return {
        items,
        page,
        totalPages: Number(json.totalPages) || 0,
        total: Number(json.totalCount) || 0,
        hasMore: Boolean(json.hasMore),
        source: "web-signed",
      };
    } catch (signedError) {
      // 记录后继续回退链
      searchDiagnostics.lastSignedError = `${signedError.message} @ ${new Date().toISOString()}`;
    }

    // 官网 Web 接口直连（Node 侧）：历史上曾无需签名可用，现被上游风控（444），
    // 保留为低成本探测——若上游策略再次放开可立即受益。
    const fetchWebApiOnce = async () => {
      const resp = await upstreamClient.get(
        `${SITE}/api/search/result/?query=${encodeURIComponent(word)}&page=${page}`,
        {
          headers: { "User-Agent": SEARCH_WEB_UA, "Accept-Language": "zh-CN,zh;q=0.9" },
          timeout: 8000,
          responseType: "json",
        }
      );
      const data = resp?.data || {};
      const list = Array.isArray(data.searchList)
        ? data.searchList.map(webResultCard).filter(Boolean)
        : [];
      const totalPages = Number(data.totalPages) || 0;
      return {
        items: list,
        totalPages,
        total: Number(data.totalCount) || 0,
        hasMore: Boolean(data.hasMore) || (totalPages > 0 ? page < totalPages : list.length >= SEARCH_PAGE_SIZE),
      };
    };
    const fetchWebApi = async () => {
      const backoff = [0, 400, 1200];
      let lastError;
      for (let attempt = 0; attempt < backoff.length; attempt++) {
        if (backoff[attempt]) await new Promise((resolve) => setTimeout(resolve, backoff[attempt]));
        try {
          return await fetchWebApiOnce();
        } catch (error) {
          const status = Number(error?.response?.status || 0);
          if (status < 500 && status !== 429) throw error;
          lastError = error;
        }
      }
      throw lastError;
    };

    const fetchApp = async () => {
      const result = await api.appSearchPage(word, 11, page, 20);
      return {
        items: Array.isArray(result.list) ? cards(result.list) : [],
        hasMore: Boolean(result.hasMore),
      };
    };
    const fetchWeb = async () => {
      const data = await api.routerData(
        `${SITE}/search/${encodeURIComponent(word)}?page=${page}`
      );
      const pageData =
        data?.loaderData?.["search_(keyword)/page"] ||
        data?.loaderData?.search_page;
      if (!Array.isArray(pageData?.searchList)) throw new Error("搜索数据不可用");
      return cards(pageData.searchList.map(api.itemToCard));
    };

    // openhongguo 签名接口（github.com/jackotom/hongguo-drama 替换层）：
    // 修 /api/search/result 返回 444、旧 App 签名被封。首次约 3s 注册匿名设备，之后 <1s。
    const fetchOhg = async () => {
      if (!openhongguo) throw new Error("openhongguo 未启用");
      const r = await openhongguo.search(word, page);
      if (!r || !Array.isArray(r.items)) throw new Error("openhongguo 搜索数据不可用");
      return {
        items: r.items,
        hasMore: r.hasMore,
        totalPages: r.totalPages || 0,
        total: r.total || 0,
      };
    };

    const [ohgRes, webApiRes, appRes, webRes] = await Promise.allSettled([
      race(fetchOhg(), 8000),
      race(fetchWebApi(), 6000),
      race(fetchApp(), 2000),
      race(fetchWeb(), 2000),
    ]);

    const items = [];
    const seen = new Set();
    const addItem = (item) => {
      if (item && item.id && !seen.has(String(item.id))) {
        seen.add(String(item.id));
        items.push(item);
      }
    };

    // 回退链优先级：openhongguo 签名接口（稀疏字段，下方 detail 增强补齐）→ 官网 Web 直连 → App → SSR
    if (ohgRes.status === "fulfilled") ohgRes.value.items.forEach(addItem);
    if (!items.length && webApiRes.status === "fulfilled") webApiRes.value.items.forEach(addItem);
    if (!items.length && appRes.status === "fulfilled") appRes.value.items.forEach(addItem);
    if (!items.length && webRes.status === "fulfilled") webRes.value.forEach(addItem);

    if (!items.length) {
      // 任一上游源失败（超时/502/444 等）而其余源返回空：属于瞬态故障而非“真无结果”，
      // 必须抛错让前端显示错误态，避免翻页时闪现“没有找到相关内容”空态
      const anyRejected =
        ohgRes.status === "rejected" ||
        webApiRes.status === "rejected" ||
        appRes.status === "rejected" ||
        webRes.status === "rejected";
      if (anyRejected) {
        // 优先级：openhongguo 的限流错误（含剩余冷却时间） > 官网 444/超时 > App/SSR 兜底原因
        const ohgReason = ohgRes.status === "rejected" ? ohgRes.reason : null;
        const ohgLimited = ohgReason?.code === "ANONYMOUS_LIMITED";
        const retryAfterMs = (() => {
          const t = ohgReason?.retryAfter;
          if (typeof t === "number") return t;
          if (t instanceof Date) return Math.max(0, t.getTime() - Date.now());
          return 0;
        })();
        if (ohgLimited) {
          throw Object.assign(new Error("搜索暂时限流，请稍后重试"), {
            code: "SEARCH_RATE_LIMITED",
            status: 429,
            retryAfterMs,
            cause: ohgReason,
          });
        }
        throw (webApiRes.reason?.message !== "搜索请求超时" ? webApiRes.reason : null) ||
          webApiRes.reason || appRes.reason || webRes.reason || ohgReason ||
          new Error("搜索暂时失败");
      }
    }

    // 回退源字段增强：detailCore 补齐热度/题材/简介/互动，剔除官网不存在的死卡
    let finalItems = items;
    if (finalItems.length && finalItems.some((it) => !it.heatText && !it.description)) {
      finalItems = await enrichSearchItems(finalItems);
    }

    const meta =
      ohgRes.status === "fulfilled" ? ohgRes.value :
      webApiRes.status === "fulfilled" ? webApiRes.value :
      null;
    return {
      items: finalItems,
      page,
      totalPages: meta ? meta.totalPages : 0,
      total: meta ? meta.total : 0,
      hasMore: meta
        ? meta.hasMore
        : appRes.status === "fulfilled"
          ? appRes.value.hasMore
          : items.length >= 20,
      source: "fallback",
    };
  },
  async suggest(keyword) {
    const word = String(keyword || "").trim();
    if (!word) return { items: [] };
    // 首选官网签名建议（与官网下拉同源）：真实建议词——剧集项带封面/热度/题材，
    // 另有 common_query/title/category 关键词项；热路径 ~150ms，且不与搜索回退抢 openhongguo 配额。
    try {
      const json = await webSigner.suggest(word);
      const items = (json.suggestionList || [])
        .map((row) => {
          const title = String(row?.name || "").trim();
          if (!title) return null;
          const video = row?.video_data && typeof row.video_data === "object" ? row.video_data : {};
          const id = String(video.series_id || (/^\d{6,25}$/.test(String(row.keyword || "")) ? String(row.keyword) : ""));
          if (!id) return { type: "keyword", id: null, title, cover: "", subtitle: row.word_type === "category" ? "分类" : "", episodeCount: 0 };
          const cats = Array.isArray(video.category_list)
            ? video.category_list.map((c) => c && c.name).filter(Boolean).slice(0, 3)
            : [];
          const heat = video.hot_score_data && video.hot_score_data.text ? String(video.hot_score_data.text) : "";
          return {
            type: "drama",
            id,
            title,
            cover: video.series_cover ? String(video.series_cover) : "",
            subtitle: [...cats, heat].filter(Boolean).join(" · "),
            episodeCount: Number(video.episode_cnt) || 0,
          };
        })
        .filter(Boolean);
      if (items.length) return { items };
    } catch (e) {
      searchDiagnostics.lastSuggestError = `${e.message} @ ${new Date().toISOString()}`;
      // 签名不可用（预热/退避中）→ 走 openhongguo 搜索结果近似（旧逻辑兜底）
    }
    if (openhongguo) {
      try {
        const r = await openhongguo.search(word, 1);
        const items = (r?.items || [])
          .slice(0, 10)
          .filter((row) => row && row.id && row.title)
          .map((row) => ({
            type: "drama",
            id: String(row.id),
            title: String(row.title),
            cover: String(row.cover || ""),
            subtitle: row.badge || "",
            episodeCount: Number(String(row.badge || "").replace(/\D/g, "")) || 0,
          }));
        if (items.length) return { items };
      } catch (e) {
        console.warn("[provider] openhongguo suggest 失败，回退官方端点:", e?.code || e?.message);
      }
    }
    const resp = await upstreamClient.get(
      `${SITE}/api/search/suggestion/?query=${encodeURIComponent(word)}`,
      {
        headers: { "User-Agent": SEARCH_WEB_UA, "Accept-Language": "zh-CN,zh;q=0.9" },
        timeout: 6000,
        responseType: "json",
      }
    );
    const list = Array.isArray(resp?.data?.suggestionList) ? resp.data.suggestionList : [];
    const items = list
      .map((row) => {
        const video = row?.video_data && typeof row.video_data === "object" ? row.video_data : {};
        const isDrama = Boolean(video.series_id);
        const cats = Array.isArray(video.category_list)
          ? video.category_list.map((c) => c && c.name).filter(Boolean)
          : [];
        const heat = video.hot_score_data && video.hot_score_data.text
          ? String(video.hot_score_data.text)
          : "";
        return {
          // drama：带封面的剧集建议（点击进详情）；keyword：纯关键词建议（点击发起搜索）
          type: isDrama ? "drama" : "keyword",
          id: isDrama ? String(video.series_id) : null,
          title: String(row?.name || video.series_title || ""),
          cover: video.series_cover ? String(video.series_cover) : "",
          subtitle: isDrama ? [...cats, heat].filter(Boolean).join(" · ") : "",
          episodeCount: Number(video.episode_cnt) || 0,
        };
      })
      .filter((item) => item.title);
    return { items };
  },
  detailCacheStatus(id) {
    if (detailRefreshes.has(id)) return 'MISS';
    return detailPageCache.get(`${SITE}/detail?series_id=${id}`) ? 'HIT' : 'MISS';
  },
  async detail(id, { fresh = false, signal = upstreamRequestSignal() } = {}) {
    if (typeof id !== 'string' || !/^\d{1,30}$/.test(id)) throw Object.assign(new Error('剧集 ID 必须是数字字符串'), { status: 400 });
    if (signal?.aborted) throw signal.reason;
    let refreshKey = detailRefreshes.get(id);
    if (fresh && !refreshKey) {
      refreshKey = `detail:${id}:fresh:${crypto.randomUUID()}`;
      detailRefreshes.set(id, refreshKey);
    }
    const key = refreshKey || `detail:${id}`;
    const loadOnce = async (bypassPageCache) => {
    if (bypassPageCache) {
      // fresh 路径（key 不同）需先等掉同 id 的普通在途请求；同 key 重试不能 await 自己，否则死锁
      const old = resourcePending.get(`detail:${id}`);
      if (old && key !== `detail:${id}`) await old.promise.catch(() => {});
      upstreamRequestSignal()?.throwIfAborted();
      detailPageCache.delete(`${SITE}/detail?series_id=${id}`);
      api.pageCache.delete(`${SITE}/detail?series_id=${id}`);
    }
    const page = await loadDetailPage(id, { fresh: Boolean(bypassPageCache), signal });
    const detailPage = page.routerData?.loaderData?.detail_page || {};
    const series = detailPage.seriesDetail;
    if (!series) throw new Error("剧集不存在或分集暂不可用");
    // 分集与推荐并行加载：分集走 10min 结果缓存（openhongguo 优先、SSR 兜底），
    // 推荐走「负缓存」守护的重试（确无推荐的剧不再每次二次 SSR）。
    const [epi, recs] = await Promise.all([
      loadEpisodes(id, { fresh: Boolean(bypassPageCache), signal }),
      loadRecommendations(id, { fresh: Boolean(bypassPageCache), signal }),
    ]);
    const episodeInfo = series.series_episode_info && typeof series.series_episode_info === "object"
      ? series.series_episode_info
      : {};
    return {
      ...card(api.itemToCard(series)),
      id,
      episodes: epi.episodes,
      social: mapSocial(detailPage.seriesSocialInfo),
      honors: mapHonors(detailPage.honors),
      related: recs.related,
      hot: recs.hot,
      celebrities: mapCelebrities(series.celebrities),
      episodeRightText: String(series.episode_right_text || ""),
      payType: Number(series.pay_type) || 0,
      episodeCount: Number(series.episode_cnt) || epi.episodes.length,
      accessibleEpisodeCount: Number(series.accessible_episode_cnt) || 0,
      seriesStatus: Number(episodeInfo.series_status) || 0,
      firstTagLink: page.firstTagLink || null,
    };
    };
    const result = await sharedResource(key, () => loadOnce(Boolean(refreshKey)), { signal });
    if (refreshKey) {
      const clear = () => { if (detailRefreshes.get(id) === refreshKey) detailRefreshes.delete(id); };
      resourcePending.get(key)?.promise.then(clear, clear);
    }
    return result;
  },
  // ---------- 详情页分块端点（hero / 分集 / 热评 / 相关推荐各自独立请求） ----------
  // hero 核心：仅 SSR（页面缓存命中时≈0 上游开销），不等分集签名接口与推荐重试
  async detailCore(id, { signal = upstreamRequestSignal() } = {}) {
    if (typeof id !== 'string' || !/^\d{1,30}$/.test(id)) throw Object.assign(new Error('剧集 ID 必须是数字字符串'), { status: 400 });
    return sharedResource(`detail-core:${id}`, async () => {
      const page = await loadDetailPage(id, { signal });
      const detailPage = page.routerData?.loaderData?.detail_page || {};
      const series = detailPage.seriesDetail;
      if (!series) throw new Error("剧集不存在或分集暂不可用");
      const episodeInfo = series.series_episode_info && typeof series.series_episode_info === "object"
        ? series.series_episode_info
        : {};
      return {
        ...card(api.itemToCard(series)),
        id,
        social: mapSocial(detailPage.seriesSocialInfo),
        honors: mapHonors(detailPage.honors),
        celebrities: mapCelebrities(series.celebrities),
        episodeRightText: String(series.episode_right_text || ""),
        payType: Number(series.pay_type) || 0,
        episodeCount: Number(series.episode_cnt) || 0,
        accessibleEpisodeCount: Number(series.accessible_episode_cnt) || 0,
        seriesStatus: Number(episodeInfo.series_status) || 0,
        firstTagLink: page.firstTagLink || null,
      };
    }, { signal });
  },
  // 分集区块：openhongguo 全量分集（SSR 兜底），10min 结果缓存
  async detailEpisodes(id, { signal = upstreamRequestSignal() } = {}) {
    if (typeof id !== 'string' || !/^\d{1,30}$/.test(id)) throw Object.assign(new Error('剧集 ID 必须是数字字符串'), { status: 400 });
    return loadEpisodes(id, { signal });
  },
  // 相关短剧区块：SSR mergeLoaderData（负缓存守护，无推荐剧不再每次重抓）
  async detailRelated(id, { signal = upstreamRequestSignal() } = {}) {
    if (typeof id !== 'string' || !/^\d{1,30}$/.test(id)) throw Object.assign(new Error('剧集 ID 必须是数字字符串'), { status: 400 });
    const recs = await loadRecommendations(id, { signal });
    return { related: recs.related, hot: recs.hot };
  },
  // 热评区块：官网 /api/pc/comments（scope=series，group_id=series_id，匿名可用）。
  // count 上限 30（50 实测 400）；尾部 has_more 可能仍为 true，需同时看 items/next_offset。
  async seriesReviews(id, offset = 0, count = 30, { fresh = false, signal = upstreamRequestSignal() } = {}) {
    if (typeof id !== 'string' || !/^\d{1,30}$/.test(id)) throw Object.assign(new Error('剧集 ID 必须是数字字符串'), { status: 400 });
    const off = Math.max(0, Math.floor(Number(offset) || 0));
    const cnt = Math.min(30, Math.max(1, Math.floor(Number(count) || 30)));
    const key = `reviews:${id}:${off}:${cnt}`;
    if (!fresh) {
      const cached = reviewsPageCache.get(key);
      if (cached && Date.now() - cached.time < REVIEWS_PAGE_TTL) return cached.value;
    }
    // 上游热评流每次请求都会重排（同 offset 两次结果不同，已实测），
    // 补扫轮必须绕过页缓存取新鲜样本，才能把上一轮漏掉的条目补进来。
    return sharedResource(`${key}${fresh ? ':fresh' : ''}`, async () => {
      if (!fresh) {
        const hit = reviewsPageCache.get(key);
        if (hit && Date.now() - hit.time < REVIEWS_PAGE_TTL) return hit.value;
      }
      const resp = await upstreamClient.get(`${SITE}/api/pc/comments`, {
        params: { series_id: id, group_id: id, scope: "series", offset: String(off), count: String(cnt) },
        headers: {
          "User-Agent": SEARCH_WEB_UA,
          Accept: "application/json",
          Referer: `${SITE}/detail?series_id=${id}`,
        },
        timeout: 10000,
        responseType: "json",
        ...(signal ? { signal } : {}),
      });
      const body = resp?.data;
      if (!body?.isSuccess || !body?.data) throw new Error("热评数据不可用");
      const data = body.data;
      const items = (Array.isArray(data.items) ? data.items : []).map((row, index) => ({
        id: String(row?.id || `${row?.create_time || 0}:${index}`),
        createdAt: Number(row?.create_time) || 0,
        diggCount: String(row?.digg_count ?? "0"),
        replyCount: Number(row?.reply_count) || 0,
        rating: Number(row?.rating) || 0,
        userName: String(row?.user_name || ""),
        userAvatar: String(row?.user_avatar || ""),
        content: String(row?.content || ""),
      }));
      const total = Number(data.total_count) || items.length;
      const nextOffset = Number(data.next_offset) || off + items.length;
      const value = {
        total,
        items,
        nextOffset,
        hasMore: Boolean(data.has_more) && items.length > 0 && nextOffset < total,
      };
      // 空页不缓存：上游偶发空响应若被缓存 5min，会"投毒"后续补扫轮
      if (items.length > 0) {
        reviewsPageCache.set(key, { time: Date.now(), value });
        if (reviewsPageCache.size > 512) reviewsPageCache.delete(reviewsPageCache.keys().next().value);
      }
      return value;
    }, { signal });
  },
  // ===== 播放页互动/弹幕区块（官网公开 API，匿名可用，均已实测） =====
  // 弹幕：/api/pc/danmaku 按时间窗分页（start_time/end_time 秒，cursor 续拉）。
  // 实时性内容不做长缓存；30s 短缓存只为吸收同一窗口的重复请求（seek 来回/重进）。
  async episodeDanmaku(seriesId, vid, { start = 0, end = 60, duration = 0, cursor = '' } = {}, { signal = upstreamRequestSignal() } = {}) {
    if (!/^\d{1,30}$/.test(String(seriesId)) || !/^\d{1,30}$/.test(String(vid))) {
      throw Object.assign(new Error('剧集/分集 ID 必须是数字字符串'), { status: 400 });
    }
    const s = Math.max(0, Math.floor(Number(start) || 0));
    const e = Math.max(s + 1, Math.floor(Number(end) || s + 60));
    // 上游要求 video_duration >= end_time（实测 0/小于 end 均返回 invalid_request）。
    // 视频未就绪时前端传 0，这里兜底为不小于窗口末尾，保证首窗弹幕可拉取。
    const d = Math.max(e, Math.floor(Number(duration) || 0));
    const key = `danmaku:${seriesId}:${vid}:${s}:${e}:${cursor}`;
    const hit = danmakuWindowCache.get(key);
    if (hit && Date.now() - hit.time < DANMAKU_WINDOW_TTL) return hit.value;
    return sharedResource(key, async () => {
      const params = {
        series_id: String(seriesId),
        item_id: String(vid),
        start_time: String(s),
        end_time: String(e),
        video_duration: String(d),
        count: '50',
        offset: '0',
      };
      if (cursor) params.cursor = String(cursor);
      const resp = await upstreamClient.get(`${SITE}/api/pc/danmaku`, {
        params,
        headers: {
          'User-Agent': SEARCH_WEB_UA,
          Accept: 'application/json',
          Referer: `${SITE}/player/${seriesId}/${vid}`,
        },
        timeout: 10000,
        responseType: 'json',
        ...(signal ? { signal } : {}),
      });
      const body = resp?.data;
      if (!body?.isSuccess || !body?.data || !Array.isArray(body.data.items)) {
        throw new Error('弹幕数据不可用');
      }
      const data = body.data;
      const value = {
        items: data.items.map((row) => ({
          id: String(row?.id || ''),
          content: String(row?.content || ''),
          offsetMs: Number(row?.offset_time_ms) || (Number(row?.offset_time) || 0) * 1000,
        })),
        hasMore: Boolean(data.has_more),
        nextCursor: String(data.next_cursor || ''),
        nextQueryTimeMs: Number(data.next_query_time_ms) || e * 1000,
      };
      danmakuWindowCache.set(key, { time: Date.now(), value });
      if (danmakuWindowCache.size > 256) danmakuWindowCache.delete(danmakuWindowCache.keys().next().value);
      return value;
    }, { signal });
  },
  // 本集评论：/api/pc/comments scope=episode group_id=vid（与整剧热评同一接口族，
  // 复用 reviewsPageCache 的 5min 页缓存与字段映射；count 上限 30 同整剧）。
  async episodeComments(seriesId, vid, offset = 0, count = 20, { signal = upstreamRequestSignal() } = {}) {
    if (!/^\d{1,30}$/.test(String(seriesId)) || !/^\d{1,30}$/.test(String(vid))) {
      throw Object.assign(new Error('剧集/分集 ID 必须是数字字符串'), { status: 400 });
    }
    const off = Math.max(0, Math.floor(Number(offset) || 0));
    const cnt = Math.min(30, Math.max(1, Math.floor(Number(count) || 20)));
    const key = `epreviews:${vid}:${off}:${cnt}`;
    const cached = reviewsPageCache.get(key);
    if (cached && Date.now() - cached.time < REVIEWS_PAGE_TTL) return cached.value;
    return sharedResource(key, async () => {
      const hit = reviewsPageCache.get(key);
      if (hit && Date.now() - hit.time < REVIEWS_PAGE_TTL) return hit.value;
      const resp = await upstreamClient.get(`${SITE}/api/pc/comments`, {
        params: { series_id: String(seriesId), group_id: String(vid), scope: 'episode', offset: String(off), count: String(cnt) },
        headers: {
          'User-Agent': SEARCH_WEB_UA,
          Accept: 'application/json',
          Referer: `${SITE}/player/${seriesId}/${vid}`,
        },
        timeout: 10000,
        responseType: 'json',
        ...(signal ? { signal } : {}),
      });
      const body = resp?.data;
      if (!body?.isSuccess || !body?.data) throw new Error('本集评论数据不可用');
      const data = body.data;
      const items = (Array.isArray(data.items) ? data.items : []).map((row, index) => ({
        id: String(row?.id || `${row?.create_time || 0}:${index}`),
        createdAt: Number(row?.create_time) || 0,
        diggCount: String(row?.digg_count ?? '0'),
        replyCount: Number(row?.reply_count) || 0,
        rating: Number(row?.rating) || 0,
        userName: String(row?.user_name || ''),
        userAvatar: String(row?.user_avatar || ''),
        content: String(row?.content || ''),
      }));
      const total = Number(data.total_count) || items.length;
      const nextOffset = Number(data.next_offset) || off + items.length;
      const value = {
        total,
        items,
        nextOffset,
        hasMore: Boolean(data.has_more) && items.length > 0 && nextOffset < total,
      };
      if (items.length > 0) {
        reviewsPageCache.set(key, { time: Date.now(), value });
        if (reviewsPageCache.size > 512) reviewsPageCache.delete(reviewsPageCache.keys().next().value);
      }
      return value;
    }, { signal });
  },
  // 评论回复分页：/api/pc/comment-replies（官网同族接口，scope=episode + comment_id，
  // 匿名可用、无需 msToken/a_bogus —— 已用 Web UA + player Referer 实测 200）。
  // 字段与主评论一致（无 rating），复用 reviewsPageCache 结构做 5min 页缓存。
  async commentReplies(seriesId, vid, commentId, offset = 0, count = 20, { signal = upstreamRequestSignal() } = {}) {
    if (!/^\d{1,30}$/.test(String(commentId))) {
      throw Object.assign(new Error('评论 ID 必须是数字字符串'), { status: 400 });
    }
    const off = Math.max(0, Math.floor(Number(offset) || 0));
    const cnt = Math.min(30, Math.max(1, Math.floor(Number(count) || 20)));
    const key = `epreplies:${commentId}:${off}:${cnt}`;
    const cached = reviewsPageCache.get(key);
    if (cached && Date.now() - cached.time < REVIEWS_PAGE_TTL) return cached.value;
    return sharedResource(key, async () => {
      const hit = reviewsPageCache.get(key);
      if (hit && Date.now() - hit.time < REVIEWS_PAGE_TTL) return hit.value;
      const resp = await upstreamClient.get(`${SITE}/api/pc/comment-replies`, {
        params: {
          comment_id: String(commentId),
          scope: 'episode',
          offset: String(off),
          count: String(cnt),
        },
        headers: {
          'User-Agent': SEARCH_WEB_UA,
          Accept: 'application/json',
          Referer: `${SITE}/player/${seriesId}/${vid}`,
        },
        timeout: 10000,
        responseType: 'json',
        ...(signal ? { signal } : {}),
      });
      const body = resp?.data;
      if (!body?.isSuccess || !body?.data) throw new Error('评论回复数据不可用');
      const data = body.data;
      const items = (Array.isArray(data.items) ? data.items : []).map((row, index) => ({
        id: String(row?.id || `${row?.create_time || 0}:${index}`),
        createdAt: Number(row?.create_time) || 0,
        diggCount: String(row?.digg_count ?? '0'),
        replyCount: Number(row?.reply_count) || 0,
        userName: String(row?.user_name || ''),
        userAvatar: String(row?.user_avatar || ''),
        content: String(row?.content || ''),
      }));
      const total = Number(data.total_count) || items.length;
      const nextOffset = Number(data.next_offset) || off + items.length;
      const value = {
        total,
        items,
        nextOffset,
        hasMore: Boolean(data.has_more) && items.length > 0 && nextOffset < total,
      };
      if (items.length > 0) {
        reviewsPageCache.set(key, { time: Date.now(), value });
        if (reviewsPageCache.size > 512) reviewsPageCache.delete(reviewsPageCache.keys().next().value);
      }
      return value;
    }, { signal });
  },
  // 单集社交计数：播放页 SSR 内嵌 seriesSocialInfo（整剧收藏/评分）与
  // episodeSocialInfo（本集点赞/评论数）。loader 键名随路由形态变化
  // （player_(series_id)/page 或 player_(series_id)/(vid)/page），按键前缀扫描取值。
  async episodeSocial(seriesId, vid, { signal = upstreamRequestSignal() } = {}) {
    if (!/^\d{1,30}$/.test(String(seriesId))) throw Object.assign(new Error('剧集 ID 必须是数字字符串'), { status: 400 });
    const v = /^\d{1,30}$/.test(String(vid || '')) ? String(vid) : '';
    const key = `epsocial:${seriesId}:${v}`;
    const hit = episodeSocialCache.get(key);
    if (hit && Date.now() - hit.time < EPISODE_SOCIAL_TTL) return hit.value;
    return sharedResource(key, async () => {
      const url = `${SITE}/player/${seriesId}${v ? `/${v}` : ''}`;
      // 直接抓播放页 SSR（Web UA，与匿名实测一致），不走引擎 routerData（其 UA 为 App 端）
      const resp = await upstreamClient.get(url, {
        headers: { 'User-Agent': SEARCH_WEB_UA, 'Accept-Language': 'zh-CN,zh;q=0.9', Referer: `${SITE}/` },
        timeout: 20000,
        responseType: 'text',
        ...(signal ? { signal } : {}),
      });
      if (resp.status !== 200) throw new Error(`HTTP ${resp.status}: ${url}`);
      const html = typeof resp.data === 'string' ? resp.data : String(resp.data);
      const router = extractAssignedJson(html) || {};
      const loader = router?.loaderData || {};
      let seriesSocial = null;
      let episodeSocial = null;
      for (const [k, page] of Object.entries(loader)) {
        if (!k.startsWith('player_') || !page || typeof page !== 'object') continue;
        if (!seriesSocial && page.seriesSocialInfo) seriesSocial = page.seriesSocialInfo;
        if (!episodeSocial && page.episodeSocialInfo) episodeSocial = page.episodeSocialInfo;
      }
      if (!seriesSocial && !episodeSocial) throw new Error('播放页社交数据不可用');
      const value = {
        favoriteCount: String(seriesSocial?.series_favorite_count ?? '0'),
        rating: Number(seriesSocial?.rating) || 0,
        ratingCount: String(seriesSocial?.rating_count ?? '0'),
        likeCount: String(episodeSocial?.episode_like_count ?? '0'),
        reviewCount: String(episodeSocial?.reviews?.total_count ?? '0'),
      };
      episodeSocialCache.set(key, { time: Date.now(), value });
      if (episodeSocialCache.size > 256) episodeSocialCache.delete(episodeSocialCache.keys().next().value);
      return value;
    }, { signal });
  },
  async character(id, { signal = upstreamRequestSignal() } = {}) {
    if (typeof id !== 'string' || !/^\d{1,30}$/.test(id)) throw Object.assign(new Error('演员 ID 必须是数字字符串'), { status: 400 });
    if (signal?.aborted) throw signal.reason;
    const data = await api.routerData(`${SITE}/character/${encodeURIComponent(id)}`);
    const page = data?.loaderData?.["character_(id)/page"] || data?.loaderData?.character_page || {};
    const userInfo = page.userInfo || {};
    const relation = userInfo.user_relation_info || {};
    const videoList = Array.isArray(page.videoList) ? page.videoList : [];
    const items = videoList
      .map((item) => {
        const categoryList = Array.isArray(item.category_list)
          ? item.category_list.map((c) => c?.name || '').filter(Boolean)
          : [];
        const hot = item.hot_score_data || {};
        return {
          id: String(item.series_id || ''),
          title: String(item.series_title || ''),
          cover: String(item.series_cover || ''),
          description: String(item.series_intro || ''),
          badge: String(item.episode_right_text || (item.episode_cnt ? `全${item.episode_cnt}集` : '')),
          tags: categoryList.slice(0, 5).join('/'),
          heatText: String(hot.text || ''),
          heatScore: Number(hot.score) || 0,
          createTime: Number(item.create_time) || 0,
        };
      })
      .filter((r) => /^\d+$/.test(r.id) && r.title);
    const subtitle = Array.isArray(userInfo.subtitle_list)
      ? userInfo.subtitle_list.map((t) => String(t || '').trim()).filter(Boolean)
      : [];
    return {
      id: String(page.person_id || userInfo.person_id || userInfo.actor_id || id),
      name: String(userInfo.user_name || ''),
      avatar: String(userInfo.user_avatar || ''),
      // tags 是主页头衔（女演员 / 男演员 / 虚拟人物…），前端按胶囊逐个展示；
      // role 保留空格拼接的字符串，兼容旧调用方
      tags: subtitle,
      role: subtitle.join(' '),
      // 红果号：演员主页的「红果号」= person 的 user_id（12 位，与读者侧的 biz_user_id 同体系），
      // 不是 person_id（那是 /character/{id} 的页面 id）。
      redId: String(userInfo.user_id || ''),
      description: String(userInfo.description || ''),
      gender: Number(userInfo.gender) || 0,
      isBlueVip: Boolean(userInfo.is_blue_vip),
      hasRegistered: Boolean(userInfo.has_registered),
      followCount: Number(relation.follow_user_num) || 0,
      fansCount: Number(relation.fans_num) || 0,
      diggedCount: String(relation.digged_count ?? '0'),
      items,
    };
  },
  async stream(id, fresh = false) {
    if (fresh) {
      api.streamCache.delete(`${id}|auto`);
      api.videoInfoCache.delete(id);
    }
    // 优先 openhongguo 取流（修复 App video_model 签名被封），解密仍走原引擎纯 JS CENC 管线
    let stream = null, using = null;
    if (openhongguo) {
      try { stream = await openhongguo.resolveStream(id, "auto"); using = "openhongguo"; }
      catch (e) { console.warn('[provider] openhongguo 取流失败，回退原引擎:', e?.code || e?.message); }
    }
    if (!stream) { stream = await api.resolveStream(id, "auto"); using = "legacy"; }
    const prepared = await api.prepareHeader(stream);
    return {
      total: prepared.total,
      source: using,
      chunk: async (start, end) =>
        api.decryptPartial(
          (await api.remoteRange(stream, start, end)).data,
          start,
          stream.key,
          prepared
        ),
    };
  },
};

// Limit the pinned upstream's otherwise unbounded caches during long-lived home use.
setInterval(() => {
  for (const cache of [
    api.streamCache,
    api.videoInfoCache,
    api.pageCache,
    api.appSearchCache,
  ]) {
    for (const [key, value] of cache)
      if (Date.now() - value.time > 300000) cache.delete(key);
    while (cache.size > 100) cache.delete(cache.keys().next().value);
  }
}, 60000).unref();
