import http from "node:http";
import { traceRequest } from "./request-timing.mjs";
import { createPrefetchMetrics } from "./prefetch-metrics.mjs";
import fs from "node:fs";
import vm from "node:vm";
import crypto from "node:crypto";
import path from "node:path";
import { URL, fileURLToPath } from "node:url";
import axios from "axios";
import { listenWithFallback, serviceListenOptions } from "../shared/listen-port.mjs";
import { HistoryStore } from "./history-store.mjs";
import { createHistoryHandler } from "./history-routes.mjs";
import { provider as coreProvider, createPrefetchQueue, sharedResource, upstreamRequestSignal, mediaLookup, contentTransport, searchDiagnostics } from "../server/provider.mjs";
import { webSigner } from "../server/web-signer.mjs";
import { readJson } from "../shared/http-json.mjs";
import { createEngineCrypto } from "../shared/engine-crypto.mjs";
import { LibraryStore } from "../shared/library-store.mjs";
import { LibrarySync } from "./library-sync.mjs";
import { createLibraryHandler } from "./library-routes.mjs";
import { RecommendationService, RecommendationError } from "./recommendation-service.mjs";
import { AuthService } from "./auth-service.mjs";
import { createAuthHandler } from "./auth-routes.mjs";
import { createAccountService } from "./account-service.mjs";
import { VideoCache } from './video-cache.mjs';

// openhongguo 播放服务替代层（github.com/jackotom/hongguo-drama）：修旧 App 端
// video_model 签名被封导致的取流 502/空响应。加载失败时自动退回 hgEngine。
let openhongguo = null;
try {
  openhongguo = await import("../server/openhongguo-adapter.mjs");
} catch (err) {
  console.warn("⚠️ openhongguo 适配层加载失败，取流退回原引擎:", err?.message || err);
}

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const DIST_DIR = process.env.HG_WEB_DIR || path.resolve(__dirname, "../apps/web-pc/dist");

const MIME_TYPES = {
  ".html": "text/html; charset=utf-8",
  ".js": "application/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".gif": "image/gif",
  ".svg": "image/svg+xml",
  ".ico": "image/x-icon",
  ".webp": "image/webp",
  ".woff": "font/woff",
  ".woff2": "font/woff2",
  ".ttf": "font/ttf",
};

function serveStatic(res, pathname) {
  if (!fs.existsSync(DIST_DIR)) return false;
  let targetFile = pathname === "/" ? "index.html" : pathname.replace(/^\/+/, "");
  let filePath = path.join(DIST_DIR, targetFile);

  if (!filePath.startsWith(DIST_DIR)) return false;

  // SPA 回退
  if (!fs.existsSync(filePath) || fs.statSync(filePath).isDirectory()) {
    filePath = path.join(DIST_DIR, "index.html");
  }
  if (!fs.existsSync(filePath)) return false;

  const ext = path.extname(filePath).toLowerCase();
  const contentType = MIME_TYPES[ext] || "application/octet-stream";
  const stat = fs.statSync(filePath);

  res.writeHead(200, {
    "Content-Type": contentType,
    "Content-Length": stat.size,
    "Access-Control-Allow-Origin": "*",
    "Cache-Control": ext === ".html" ? "no-cache" : "public, max-age=31536000, immutable",
  });
  fs.createReadStream(filePath).pipe(res);
  return true;
}

const listenOptions = serviceListenOptions(8788);
const PORT = listenOptions.port;
const DATA_DIR = process.env.HG_DATA_DIR || path.join(__dirname, "data");
const historyStore = new HistoryStore(process.env.HISTORY_DB_PATH || path.join(DATA_DIR, "history.sqlite"));
const libraryStore = new LibraryStore(path.join(DATA_DIR, "library.sqlite"));
const librarySync = new LibrarySync(libraryStore);
const handleLibrary = createLibraryHandler(libraryStore, librarySync);
if (!libraryStore.getMeta("legacyBackendMigrated")) {
  for (const item of historyStore.list()) libraryStore.write({kind:"history", key:item.seriesId, op:"set", at:item.updatedAt, value:item});
  libraryStore.setMeta("legacyBackendMigrated", true);
}
const legacyHistory = {
 registerSession: value => historyStore.registerSession(value),
 saveProgress: value => { const result=historyStore.saveProgress(value); if(result.accepted) libraryStore.write({id:`legacy:${value.sessionId}:${value.sequence}`,kind:"history",key:result.item.seriesId,op:"set",at:result.item.updatedAt,value:result.item}); return result; },
 list: () => libraryStore.snapshot().history,
 get: id => libraryStore.snapshot().history.find(item=>item.seriesId===id)||null,
 remove: id => { historyStore.remove(id); libraryStore.write({kind:"history",key:id,op:"delete"}); return {ok:true}; },
 clear: () => { historyStore.clear(); libraryStore.write({kind:"history",key:"*",op:"clear"}); return {ok:true}; },
 importLegacy: value => { const result=historyStore.importLegacy(value); const bridged=new Set(libraryStore.snapshot().history.map(row=>row.seriesId)); for(const item of historyStore.list()) if(!bridged.has(item.seriesId)) { libraryStore.write({id:`legacy-import:${value.clientId}:${item.seriesId}`,kind:"history",key:item.seriesId,op:"set",at:item.updatedAt,value:item}); bridged.add(item.seriesId); } return result; }
};
const handleHistory = createHistoryHandler(legacyHistory);
// 登录服务：官方 passport 扫码/短信登录代理，登录态（cookie jar + 用户信息）落盘到 data/auth.json
const authService = new AuthService({ dataFile: path.join(DATA_DIR, "auth.json") });
// 登录后账号互动（收藏/点赞/评论真写 + 收藏/点赞/观看历史列表），走官方 App 接口
const accountService = createAccountService({ authService, dataDir: DATA_DIR });
// 登录 / 换号 / 退出后清账号级缓存，避免新会话沿用上一个账号的数据
const handleAuth = createAuthHandler(authService, {
  onSessionChange: () => accountService.invalidateAll(),
});
librarySync.start();

// 初始化官方视频解密与画质引擎
let hgEngine = null;
// Electron 内置 Node（BoringSSL）不支持 sm3，用包装器回退到纯 JS 实现，
// 否则打包版里官方接口签名直接抛错，播放页清晰度接口返回 502。
const engineCrypto = createEngineCrypto();
try {
  const sharedEngine = new URL("../shared/content-core/hongguo.js", import.meta.url);
  const cjsPath = fs.existsSync(sharedEngine) ? sharedEngine : new URL("./vendor/hongguo.cjs", import.meta.url);
  if (fs.existsSync(cjsPath)) {
    const source = fs.readFileSync(cjsPath, "utf8");
    const context = vm.createContext({
      require: (name) => {
        if (name === "node:crypto") return engineCrypto;
        throw new Error("Unsupported module: " + name);
      },
      Buffer,
      URL,
      URLSearchParams,
      AbortController,
      mediaLookup,
      axios: (() => {
        const client = axios.create({ ...contentTransport, maxContentLength: 16 * 1024 * 1024, maxBodyLength: 1024 * 1024 });
        client.interceptors.request.use(config => {
          const signal = upstreamRequestSignal();
          if (signal) config.signal = config.signal ? AbortSignal.any([config.signal, signal]) : signal;
          return config;
        });
        return client;
      })(),
    });
    vm.runInContext(
      source + "\nthis.api = {fetchVideoInfo, resolveStream, qualityLabel, qualityNumber, prepareHeader, remoteRange, decryptPartial, rankData, upstreamStats};",
      context,
      { timeout: 5000 }
    );
    hgEngine = context.api;
    console.log("✅ 官方视频模型与解密引擎 (vendor/hongguo.cjs) 加载成功!");
  }
} catch (e) {
  console.error("⚠️ 加载 hongguo.cjs 失败:", e.message);
}

const videoCache = new VideoCache({
  enabled: process.env.HG_PREFETCH_ENABLED !== '0',
  maxBytes: Math.round(Math.max(4, Math.min(512, Number(process.env.HG_VIDEO_CACHE_MB) || 128)) * 1024 * 1024),
  fullMaxBytes: Math.round(Math.max(1, Math.min(128, Number(process.env.HG_VIDEO_CACHE_FULL_MB) || 30)) * 1024 * 1024),
  load: (stream, start, end, signal) => hgEngine.remoteRange(stream, start, end, signal),
});

// 取流：优先 openhongguo（修 App video_model 签名被封导致的 502/空响应），失败回退旧引擎。
// 返回 {url, backupUrl, key(Buffer), quality}，与下方 prepareHeader/remoteRange/decryptPartial 管线兼容。
async function resolveStreamAny(episodeId, quality = "auto") {
  if (openhongguo) {
    try { return await openhongguo.resolveStream(episodeId, quality); }
    catch (e) { console.warn('[stream] openhongguo 取流失败，回退旧引擎:', e?.code || e?.message); }
  }
  return hgEngine.resolveStream(episodeId, quality);
}

function byteRange(value, total) {
  if (!value) return [0, total - 1];
  const m = /^bytes=(\d*)-(\d*)$/.exec(value);
  if (!m || (!m[1] && !m[2])) return null;
  const start = m[1] ? Number(m[1]) : Math.max(0, total - Number(m[2]));
  const end = m[1]
    ? m[2]
      ? Math.min(Number(m[2]), total - 1)
      : total - 1
    : total - 1;
  return Number.isSafeInteger(start) &&
    Number.isSafeInteger(end) &&
    start >= 0 &&
    start <= end &&
    start < total
    ? [start, end]
    : null;
}

// 官方 24 个题材标签映射池
const OFFICIAL_TAGS = [
  { id: "romance", name: "爱情", categoryId: "5000" },
  { id: "period", name: "年代", categoryId: "5021" },
  { id: "comeback", name: "逆袭", categoryId: "5031" },
  { id: "legend", name: "传奇", categoryId: "5011" },
  { id: "growth", name: "成长", categoryId: "5010" },
  { id: "family", name: "家庭", categoryId: "5001" },
  { id: "clan", name: "家族", categoryId: "5002" },
  { id: "cute-kids", name: "萌宝", categoryId: "5003" },
  { id: "suspense", name: "悬疑", categoryId: "5004" },
  { id: "thriller", name: "惊悚", categoryId: "5132" },
  { id: "horror", name: "恐怖", categoryId: "5133" },
  { id: "supernatural", name: "志怪", categoryId: "5006" },
  { id: "costume", name: "古装", categoryId: "5007" },
  { id: "fantasy", name: "玄幻", categoryId: "5008" },
  { id: "wonder", name: "奇幻", categoryId: "5009" },
  { id: "urban", name: "都市", categoryId: "5022" },
  { id: "youth", name: "青春", categoryId: "5023" },
  { id: "comedy", name: "喜剧", categoryId: "5024" },
  { id: "sci-fi", name: "科幻", categoryId: "5025" },
  { id: "disaster", name: "灾难", categoryId: "5026" },
  { id: "action-adventure", name: "动作冒险", categoryId: "5027" },
  { id: "war", name: "战争", categoryId: "5028" },
  { id: "variety", name: "综艺", categoryId: "5029" },
  { id: "drama", name: "剧情", categoryId: "5030" }
];

const OFFICIAL_TYPES = [
  { id: "real-drama", name: "真人剧" },
  { id: "comic-drama", name: "漫剧" },
  { id: "ai-drama", name: "AI剧" }
];

const recommendations = new RecommendationService({
  fetchPool: async ({type,tag,page}) => {
    if(tag){const metadata=await coreProvider.categoryMetadata(type);if(!metadata.tags.some(row=>row.id===tag))return [];}
    return coreProvider.category(type,tag,page);
  },
  readProfile: () => libraryStore.snapshot(),
  now: () => Math.round(Date.now()+(libraryStore.getMeta('clockOffset')||0)),
  topics: OFFICIAL_TAGS,
});
let recommendationWarmTimer;

// 官方榜单目录：第一排剧型（全部/漫剧/真人剧/AI剧）× 第二排榜单类型
// （热播/臻果/预约/新剧/热搜/必看/收藏）。官网只对部分组合提供页面，
// 未登记 routes 的组合由前端回落到该剧型的热播榜。
const RANK_CATEGORIES = [
  { id: "all", name: "全部", prefix: "红果" },
  { id: "comic", name: "漫剧", prefix: "漫剧" },
  { id: "real", name: "真人剧", prefix: "真人剧" },
  { id: "ai", name: "AI剧", prefix: "AI剧" },
];

const RANK_BOARD_DEFS = [
  {
    id: "hot", name: "热播榜", metric: "heat", engagement: ["score", "favorite", "like"],
    routes: { all: "hot-drama", comic: "hot-comic-drama", real: "hot-real-drama", ai: "hot-ai-drama" },
  },
  {
    id: "prestige", name: "臻果榜", metric: "score", engagement: ["score", "scoreCount", "favorite"], gold: true,
    routes: { all: "prestige-drama" },
  },
  {
    id: "subscribe", name: "预约榜", metric: "expect", engagement: [],
    routes: { all: "subscribe-drama" },
  },
  {
    id: "new", name: "新剧榜", metric: "heat", engagement: ["score", "favorite", "like"],
    routes: { all: "new-drama", comic: "new-comic-drama", real: "new-real-drama", ai: "new-ai-drama" },
  },
  {
    id: "hot_search", name: "热搜榜", metric: "search", engagement: ["score", "heat", "like"],
    routes: {
      all: "hot-search-drama", comic: "hot-search-comic-drama",
      real: "hot-search-real-drama", ai: "hot-search-ai-drama",
    },
  },
  {
    id: "must_watch", name: "必看榜", metric: "peak", engagement: ["score", "favorite", "like"],
    routes: { all: "must-watch-drama", real: "must-watch-real-drama", ai: "must-watch-ai-drama" },
  },
  {
    id: "followed", name: "收藏榜", metric: "follow", engagement: ["score", "share", "like"],
    routes: { all: "followed-drama", real: "followed-real-drama", ai: "followed-ai-drama" },
  },
];

function rankBoardName(board, categoryId) {
  if (board.id === "prestige") return "高分臻果榜";
  const category = RANK_CATEGORIES.find((c) => c.id === categoryId);
  return `${category?.prefix || "红果"}${board.name}`;
}

const OFFICIAL_RANK_TYPES = RANK_BOARD_DEFS.flatMap((board) =>
  Object.entries(board.routes).map(([category, slug]) => ({
    id: slug,
    slug,
    board: board.id,
    category,
    name: rankBoardName(board, category),
    metric: board.metric,
    engagement: board.engagement,
    gold: !!board.gold,
  }))
);

const RANK_TYPE_BY_SLUG = new Map(OFFICIAL_RANK_TYPES.map((t) => [t.slug, t]));
const LEGACY_RANK_ALIASES = {
  all: "hot-drama",
  real: "hot-real-drama",
  ai: "hot-ai-drama",
  comic: "hot-comic-drama",
};
const RANK_SUBTITLES = {
  hot: "今日已更新 · 基于红果内观看/互动等综合热度排序",
  new: "今日已更新 · 红果上架3天内的剧集热度排名",
  hot_search: "今日已更新 · 基于红果内观看/互动以及个人兴趣排序",
  must_watch: "今日已更新 · 2025年后的剧集回溯新版最高热度值排序",
  prestige: "根据红果已开分真人剧评分排序",
  subscribe: "基于红果预约/播放等综合期待值排序",
  followed: "基于红果累计收藏人数进行排序",
};

// 榜单页头部「更新时间 + 排序说明」以官方 SSR 文案为准，抓取失败时按榜单类型兜底
function rankUpdatedText(html, boardId) {
  const match = /"updatedText"\s*:\s*"((?:[^"\\]|\\.)*)"/.exec(String(html || ""));
  if (match) {
    try {
      const text = JSON.parse(`"${match[1]}"`);
      if (text) return text;
    } catch { /* 忽略解析失败，走兜底文案 */ }
  }
  return RANK_SUBTITLES[boardId] || "今日已更新";
}

let cacheHome = { timestamp: 0, banners: [], sections: [] };
let categoryCache = new Map();
let rankPageCache = new Map();
const vidToSeriesMap = new Map();


// 1. 获取官方首页数据 (含 Banner + 四大排行榜基础池)
// 同刷新周期内的并发请求合并为一次抓取；单次失败自动重试一次。
// 抓不到时返回上一次快照（哪怕已过期），绝不把空结果当作成功数据返回，
// 否则接口层一旦缓存空列表，首页 Banner 与四大专区会整块消失。
let homeInflight = null;
async function fetchOfficialHome() {
  const now = Date.now();
  if (cacheHome.timestamp && now - cacheHome.timestamp < 10 * 60 * 1000) {
    return cacheHome;
  }
  if (homeInflight) return homeInflight;

  homeInflight = (async () => {
    for (let attempt = 1; attempt <= 2; attempt++) {
      try {
        const res = await axios.get("https://hongguoduanju.com", {
          timeout: 10000,
          headers: { "User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) Chrome/120.0.0.0" }
        });

        const match = res.data.match(/_ROUTER_DATA\s*=\s*(\{.*?\});/s);
        if (match) {
          const data = JSON.parse(match[1]);
          const page = data?.loaderData?.page || {};
          cacheHome = {
            timestamp: now,
            banners: (page.bannerList || []).map((b) => ({
              id: String(b.series_id),
              title: b.series_name,
              cover: b.series_cover,
              backgroundCover: b.background_cover_pc,
              titleImage: b.title_link_pc,
              description: b.series_intro,
              tags: (b.tags || []).join("/"),
            })),
            sections: (page.homeSections || []).map((s) => ({
              type: s.tab_type,
              name: s.tab_name,
              items: (s.video_list || []).map((v) => ({
                id: String(v.series_id),
                title: v.series_title,
                cover: v.series_cover,
                badge: v.episode_right_text || `全${v.episode_cnt}集`,
                description: v.series_intro || "",
                // 首页卡片与分类页一致：显示题材标签（官方 category_list），不再显示“栏目名 · 排名第x名”
                tags: (v.category_list || []).map((c) => c.name).join("/"),
                rank: v.rank || 1,
              })),
            })),
          };
          return cacheHome;
        }
      } catch (err) {
        console.error(`[Official Home Error] attempt ${attempt}:`, err.message);
      }
      // 第一次失败稍等再试：多数是冷启动瞬时的 DNS / TLS 抖动
      if (attempt === 1) await new Promise((r) => setTimeout(r, 600));
    }
    console.warn(
      "[Official Home] 抓取失败，沿用上一次快照：",
      cacheHome.timestamp ? new Date(cacheHome.timestamp).toISOString() : "(无快照)"
    );
    return cacheHome;
  })().finally(() => {
    homeInflight = null;
  });
  return homeInflight;
}

// 2. 抓取官方分类短剧列表 (带题材路由与分页)
async function fetchOfficialCategory(type = "real-drama", tag = "", page = 1) {
  const cacheKey = `${type}_${tag}_${page}`;
  const cached = categoryCache.get(cacheKey);
  if (cached && Date.now() - cached.time < 10 * 60 * 1000) {
    return cached.data;
  }

  let url = `https://hongguoduanju.com/category/${type}`;
  if (tag) {
    url += `/${tag}`;
  }
  if (page > 1) {
    url += `?page=${page}`;
  }

  try {
    const res = await axios.get(url, {
      timeout: 8000,
      headers: { "User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) Chrome/120.0.0.0" }
    });

    const match = res.data.match(/_ROUTER_DATA\s*=\s*(\{[\s\S]*?\});/);
    if (match) {
      const data = JSON.parse(match[1]);
      const catData = data?.loaderData?.["category_$"] || {};
      const items = (catData.recommendList || []).map((item) => ({
        id: String(item.series_id),
        title: item.series_name,
        cover: item.series_cover,
        badge: item.episode_right_text || `全${item.episode_cnt}集`,
        description: item.series_intro || "",
        tags: (item.tags || []).join("/"),
      }));

      const result = { type, tag, page, items };
      categoryCache.set(cacheKey, { time: Date.now(), data: result });
      return result;
    }
  } catch (err) {
    console.error("[Official Category Error]:", err.message);
  }
  return { type, tag, page, items: [] };
}

// 3. 官方排行榜 HTML 数据流提取器 (前 100 名分页解析)
function extractRankFromHtml(html) {
  // Share the same streamed-page contract as the standalone TV engine.
  try { return hgEngine?.rankData(html) || null; }
  catch { return null; }
}

// 4. 抓取官方排行榜单页 (20 个榜单组合，1~5 页，每页 20 部)
async function fetchOfficialRankPage(slug = "hot-drama", page = 1) {
  const pageNum = Math.max(1, Math.min(5, parseInt(page, 10) || 1));
  const requestedSlug = String(slug || "");
  const typeConfig = RANK_TYPE_BY_SLUG.get(requestedSlug)
    || RANK_TYPE_BY_SLUG.get(LEGACY_RANK_ALIASES[requestedSlug])
    || OFFICIAL_RANK_TYPES[0];
  const targetSlug = typeConfig.slug;
  const boardDef = RANK_BOARD_DEFS.find((b) => b.id === typeConfig.board) || RANK_BOARD_DEFS[0];
  const cacheKey = `${targetSlug}_${pageNum}`;

  const cached = rankPageCache.get(cacheKey);
  if (cached && Date.now() - cached.time < 30 * 60 * 1000) {
    return cached.data;
  }

  const url = `https://hongguoduanju.com/rank/${targetSlug}${pageNum > 1 ? `?page=${pageNum}` : ""}`;
  
  // 增加重试机制与长超时 (15000ms)，避免因官方接口偶尔慢响应导致降级
  let html = null;
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      const res = await axios.get(url, {
        headers: {
          "User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36",
          "Accept": "text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8",
        },
        timeout: 15000,
      });
      html = res.data;
      break;
    } catch (err) {
      console.warn(`[Rank Fetch Attempt ${attempt + 1} Failed for ${targetSlug}]:`, err.message);
      if (attempt === 0) await new Promise((r) => setTimeout(r, 600));
    }
  }

  if (html) {
    const parsed = extractRankFromHtml(html);
    if (parsed && Array.isArray(parsed.rankList) && parsed.rankList.length > 0) {
      const totalPages = parsed.pagination?.totalPages || 5;
      const items = parsed.rankList.map((item) => {
        const episodeCount = item.episodeCount || item.episodeVids?.length || 0;
        return {
          id: String(item.seriesId || item.id),
          rank: item.rank,
          title: item.title,
          cover: item.cover,
          badge: episodeCount > 0 ? `全${episodeCount}集` : "",
          heatText: item.heatText || "",
          primaryMetricText: item.primaryMetricText || item.heatText || "",
          scoreText: item.scoreText || "",
          scoreCountText: item.scoreCountText || "",
          favoriteText: item.favoriteText || "",
          likeText: item.likeText || "",
          shareText: item.shareText || "",
          subscribeText: item.subscribeText || "",
          expectedPublishText: item.expectedPublishText || "",
          reservationOnly: !!item.reservationOnly,
          statusTags: Array.isArray(item.statusTags) ? item.statusTags : [],
          episodeCount: item.episodeCount || episodeCount || 0,
          tags: Array.isArray(item.tags) ? item.tags.join(" · ") : (item.tags || ""),
          description: item.description || "",
        };
      });

      const result = {
        slug: targetSlug,
        title: typeConfig.name,
        board: typeConfig.board,
        category: typeConfig.category,
        metric: typeConfig.metric,
        engagement: typeConfig.engagement,
        gold: typeConfig.gold,
        page: pageNum,
        totalPages,
        total: totalPages * 20,
        updatedText: rankUpdatedText(html, boardDef.id),
        items,
      };

      rankPageCache.set(cacheKey, { time: Date.now(), data: result });
      return result;
    }
  }

  // 非热播榜不做首页数据兜底：首页分区与这些榜单的口径不同，宁可返回空列表也不伪造排名
  if (boardDef.id !== "hot") {
    const emptyResult = {
      slug: targetSlug,
      title: typeConfig.name,
      board: typeConfig.board,
      category: typeConfig.category,
      metric: typeConfig.metric,
      engagement: typeConfig.engagement,
      gold: typeConfig.gold,
      page: pageNum,
      totalPages: 5,
      total: 0,
      updatedText: rankUpdatedText(html, boardDef.id),
      items: [],
    };
    return emptyResult;
  }

  // 兜底回退：若遇官方网站异常，优先使用首页对应分区，并自动从官方分类池补充至完整的 20 部！
  let fallbackItems = [];
  const home = await fetchOfficialHome();
  const sec = home.sections.find(
    (s) => s.type === typeConfig.category || s.type === targetSlug || (typeConfig.category === "real" && s.type === "human")
  ) || home.sections[0];

  if (sec && Array.isArray(sec.items)) {
    fallbackItems = sec.items.map((it, idx) => ({
      ...it,
      rank: (pageNum - 1) * 20 + idx + 1,
      heatText: it.heatText || "",
      primaryMetricText: it.primaryMetricText || it.heatText || "",
      scoreText: it.scoreText || "",
      scoreCountText: it.scoreCountText || "",
      favoriteText: it.favoriteText || "",
      likeText: it.likeText || "",
      shareText: it.shareText || "",
      subscribeText: it.subscribeText || "",
      expectedPublishText: it.expectedPublishText || "",
      reservationOnly: !!it.reservationOnly,
      statusTags: Array.isArray(it.statusTags) ? it.statusTags : [],
      episodeCount: it.episodeCount || 0,
    }));
  }

  // 如果依然不足 20 部，从对应类型的分类池充实补满至 20 部！
  if (fallbackItems.length < 20) {
    try {
      const catMap = {
        "hot-drama": "real-drama",
        "hot-real-drama": "real-drama",
        "hot-ai-drama": "ai-drama",
        "hot-comic-drama": "comic-drama",
      };
      const catType = catMap[targetSlug] || "real-drama";
      const cat = await fetchOfficialCategory(catType, "", pageNum);
      const seen = new Set(fallbackItems.map((i) => String(i.id)));
      for (const item of (cat.items || [])) {
        if (!seen.has(String(item.id))) {
          seen.add(String(item.id));
          fallbackItems.push({
            ...item,
            rank: fallbackItems.length + 1,
            heatText: item.heatText || "",
            primaryMetricText: item.primaryMetricText || item.heatText || "",
            scoreText: item.scoreText || "",
            scoreCountText: item.scoreCountText || "",
            favoriteText: item.favoriteText || "",
            likeText: item.likeText || "",
            shareText: item.shareText || "",
            subscribeText: item.subscribeText || "",
            expectedPublishText: item.expectedPublishText || "",
            reservationOnly: !!item.reservationOnly,
            statusTags: Array.isArray(item.statusTags) ? item.statusTags : [],
            episodeCount: item.episodeCount || 0,
          });
        }
        if (fallbackItems.length >= 20) break;
      }
    } catch (_) {}
  }

  const fallbackResult = {
    slug: targetSlug,
    title: typeConfig.name,
    board: typeConfig.board,
    category: typeConfig.category,
    metric: typeConfig.metric,
    engagement: typeConfig.engagement,
    gold: typeConfig.gold,
    page: pageNum,
    totalPages: 5,
    total: 100,
    updatedText: rankUpdatedText(html, boardDef.id),
    items: fallbackItems.slice(0, 20),
  };

  return fallbackResult;
}

function json(res, data, status = 200, headers = {}, reqStart = null) {
  if (res.headersSent) return;
  const elapsed = reqStart !== null ? Date.now() - reqStart : null;
  res.writeHead(status, {
    "Content-Type": "application/json; charset=utf-8",
    "Access-Control-Allow-Origin": "*",
    "Access-Control-Allow-Headers": "Content-Type, Authorization, Range",
    "Access-Control-Allow-Methods": "GET, POST, DELETE, OPTIONS",
    "Access-Control-Expose-Headers": "X-Cache, X-Response-Time",
    ...(elapsed !== null ? { "X-Response-Time": `${elapsed}ms` } : {}),
    ...headers,
  });
  res.end(JSON.stringify(data));
}

// B6: 内存层 50MB 本地 LRU Cache，热点接口 TTL 300s
class LocalLRUCache {
  constructor(maxBytes = 50 * 1024 * 1024, defaultTtlMs = 300000) {
    this.maxBytes = maxBytes;
    this.defaultTtlMs = defaultTtlMs;
    this.currentBytes = 0;
    this.cache = new Map();
  }

  estimateSize(val) {
    if (typeof val === "string") return val.length * 2;
    try {
      return Buffer.byteLength(JSON.stringify(val), "utf8");
    } catch {
      return 1024;
    }
  }

  get(key) {
    const entry = this.cache.get(key);
    if (!entry) return null;
    if (Date.now() > entry.expiresAt) {
      this.delete(key);
      return null;
    }
    this.cache.delete(key);
    this.cache.set(key, entry);
    return entry.value;
  }

  set(key, value, ttlMs = this.defaultTtlMs) {
    this.delete(key);
    const size = this.estimateSize(value) + (key.length * 2);
    while (this.currentBytes + size > this.maxBytes && this.cache.size > 0) {
      const oldestKey = this.cache.keys().next().value;
      this.delete(oldestKey);
    }
    this.cache.set(key, {
      value,
      expiresAt: Date.now() + ttlMs,
      size,
    });
    this.currentBytes += size;
  }

  delete(key) {
    const entry = this.cache.get(key);
    if (entry) {
      this.currentBytes -= entry.size;
      this.cache.delete(key);
    }
  }

  clear() {
    this.cache.clear();
    this.currentBytes = 0;
  }
}

const hotLruCache = new LocalLRUCache(50 * 1024 * 1024, 300000);
// 搜索「长尾旧结果」缓存：上游限流/故障时兜底回吐，保证内容持续可见（30min，容量 100）
const staleSearchCache = new Map();
const STALE_SEARCH_TTL = 30 * 60 * 1000;
function staleSearchSet(key, value) {
  if (staleSearchCache.size >= 100) {
    const oldest = staleSearchCache.keys().next().value;
    staleSearchCache.delete(oldest);
  }
  staleSearchCache.set(key, { at: Date.now(), value });
}
function staleSearchGet(key) {
  const e = staleSearchCache.get(key);
  if (!e) return null;
  if (Date.now() - e.at > STALE_SEARCH_TTL) {
    staleSearchCache.delete(key);
    return null;
  }
  return e.value;
}

const prefetchMetrics = createPrefetchMetrics();
const prefetchQueue = createPrefetchQueue(async (target, signal) => prefetchMetrics.run(async () => {
  if (target.kind === 'detail') {
    const detail = await coreProvider.detail(target.id, { signal });
    // A detail target also warms its first episode's existing video-info cache.
    const episode = detail.episodes[0];
    if (episode && hgEngine) {
      await sharedResource(`qualities:${episode.id}`, () => hgEngine.fetchVideoInfo(episode.id), { signal });
    }
  } else if (target.kind === 'stream') {
    if (!hgEngine) throw new Error('播放引擎不可用');
    const info = await sharedResource(`qualities:${target.id}`, () => hgEngine.fetchVideoInfo(target.id), { signal });
    const stream = await resolveStreamAny(target.id, target.quality || '1080P');
    const prepared = await sharedResource(`stream-header:${target.id}:${stream.quality || target.quality || '1080P'}`, () => hgEngine.prepareHeader(stream, upstreamRequestSignal()), { signal });
    const selected = info.rows?.find(row => hgEngine.qualityNumber(row.quality || row.key) === hgEngine.qualityNumber(stream.quality));
    return videoCache.warm(stream, prepared, { level: target.level || 'l1', bitrate: Number(selected?.item?.bitrate) || 0, signal });
  } else {
    if (!hgEngine) throw new Error('播放引擎不可用');
    await sharedResource(`qualities:${target.id}`, () => hgEngine.fetchVideoInfo(target.id), { signal });
  }
}), { enabled: process.env.HG_PREFETCH_ENABLED !== '0', concurrency: 2 });

const server = http.createServer(async (req, res) => {
  const reqStart = Date.now();
  // Keep B6's reqStart/X-Response-Time chain; monotonic tracing is opt-in.
  if (process.env.HG_TIMING === '1') traceRequest(req, res);
  const u = new URL(req.url, `http://${req.headers.host || "localhost"}`);
  const pathname = u.pathname;
  res.on("finish", () => {
    if (typeof console?.log === "function") {
      console.log(`[timing] ${pathname} cost=${Date.now() - reqStart}ms`);
    }
  });

  if (req.method === "OPTIONS") {
    res.writeHead(204, {
      "Access-Control-Allow-Origin": "*",
      "Access-Control-Allow-Headers": "Content-Type, Authorization, Range, If-Range, If-None-Match",
      "Access-Control-Allow-Methods": "GET, POST, DELETE, OPTIONS",
    });
    return res.end();
  }

  // 1. 健康检查
  // 说明：ok:true 只表示「进程活着」，不代表「能播」。
  // 2026-10-15 事故中上游返回空体，进程完全健康但三端全不可播，
  // 因此这里额外暴露 playback 段，让调用方能区分「活着」与「能用」。
  if (pathname === "/health") {
    const stats = hgEngine?.upstreamStats ?? null;
    const engineLoaded = Boolean(hgEngine);
    // 有历史样本时，最近一批是否全为空体（上游静默降级）
    const upstreamDegraded = Boolean(
      stats && stats.empty > 0 && stats.ok === 0
    );
    return json(res, {
      service: "hongguotv-custom-bridge",
      version: "2.3.0",
      ok: true,
      // 能力标记：详情接口含 related/hot/celebrities/social.reviews 等扩展字段。
      // 旧版打包后端与本服务 /health 字段完全一致但详情缺字段，
      // 桌面端探测端口时以此区分，避免误连旧后端导致板块缺失。
      capabilities: {
        detailExtras: true,
        characterSortFields: true,
        // 本版本提供 /api/banners（首页大轮播）。旧版打包后端没有该接口，
        // 桌面端按能力探测端口时据此跳过，避免连到缺少 Banner 的旧服务
        homeBanner: true,
        // 本版本提供详情页分块端点（/core /episodes /reviews /related-list），
        // 桌面端详情页分块加载据此跳过不支持的旧后端
        detailBlocks: true,
        // 搜索走官网同源签名会话（字段/排序/分页与官网一致）+ detail 增强回退
        signedSearch: true,
        // 本版本提供播放页互动/弹幕端点（/danmaku /comments /social），
        // 桌面端播放页据此跳过不支持的旧后端
        playerExtras: true,
        // 本版本提供评论二级回复端点（/api/episodes/:vid/comments/:id/replies），
        // 桌面端据此跳过没有该路由的旧后端（否则「查看 N 条回复」会 404）
        commentReplies: true,
      },
      search: {
        signer: webSigner.info(),
        lastSignedError: searchDiagnostics.lastSignedError,
      },
      playback: {
        engineLoaded,
        // 只有确认近期成功过，才敢说可播
        upstreamHealthy: engineLoaded && !upstreamDegraded && (stats ? stats.ok > 0 : false),
        upstreamDegraded,
        stats: stats
          ? { total: stats.total, ok: stats.ok, empty: stats.empty, error: stats.error }
          : null,
      },
    });
  }

  // 1.1 静态托管 Web/PC 产物 (部署后端即自带 Web 前端页面)
  if (!pathname.startsWith("/api/")) {
    if (serveStatic(res, pathname)) {
      return;
    }
  }

  try {
    if (pathname === '/api/video-cache/status' && req.method === 'GET') return json(res, videoCache.snapshot(), 200, { 'Cache-Control': 'no-store' });
    if (pathname === '/api/prefetch' && req.method === 'POST') {
      const input = await readJson(req);
      const result = prefetchQueue.submit(input.targets);
      return json(res, result, result.enabled ? 202 : 200, { 'Cache-Control': 'no-store' });
    }
    const prefetchMatch = /^\/api\/prefetch\/([a-f0-9-]{36})$/.exec(pathname);
    if (prefetchMatch && ['GET', 'DELETE'].includes(req.method)) {
      const result = req.method === 'DELETE' ? prefetchQueue.cancel(prefetchMatch[1]) : prefetchQueue.status(prefetchMatch[1]);
      return json(res, result || { error: '预取任务不存在或已过期' }, result ? 200 : 404, { 'Cache-Control': 'no-store' });
    }
    if (await handleLibrary(req, res, u)) return;
  if (await handleHistory(req, res, u)) return;
    if (await handleAuth(req, res, u)) return;

    // 1.1 登录后账号互动：官方 App 接口真写（收藏/点赞/评论）与我的列表
    const accountReads = {
      '/api/account/overview': () =>
        accountService.overview({ fresh: u.searchParams.get('fresh') === '1' }),
      // fresh=1：手动刷新按钮专用，绕过 60s 列表缓存（手机端改过的数据要能拉回来）
      '/api/account/favorites': () =>
        accountService.listFavorites({ fresh: u.searchParams.get('fresh') === '1' }),
      '/api/account/likes': () =>
        accountService.listLikes({ fresh: u.searchParams.get('fresh') === '1' }),
      '/api/account/history': () =>
        accountService.listHistory({ fresh: u.searchParams.get('fresh') === '1' }),
      // 演员关注：官方「我关注的用户」列表（App 侧真实数据）
      '/api/account/actors/followed': () =>
        accountService.listFollowedActors({ fresh: u.searchParams.get('fresh') === '1' }),
    };
    if (req.method === 'GET' && accountReads[pathname]) {
      try {
        return json(res, await accountReads[pathname](), 200, { 'Cache-Control': 'no-store' });
      } catch (error) {
        return json(res, { error: error.message, code: error.code }, error.status || 502);
      }
    }
    // 演员与我的关注关系：关注态 / TA 的粉丝数、获赞数（只有带登录态读才准）
    const actorRelationMatch = pathname.match(/^\/api\/account\/actor\/([^/]+)\/relation$/);
    if (req.method === 'GET' && actorRelationMatch) {
      try {
        const relation = await accountService.actorRelation(decodeURIComponent(actorRelationMatch[1]));
        return json(res, relation, 200, { 'Cache-Control': 'no-store' });
      } catch (error) {
        return json(res, { error: error.message, code: error.code }, error.status || 502);
      }
    }
    if (
      req.method === 'POST' &&
      ['/api/account/favorite', '/api/account/like', '/api/account/comment', '/api/account/danmaku', '/api/account/progress', '/api/account/actor/follow'].includes(pathname)
    ) {
      try {
        const body = await readJson(req);
        let result;
        if (pathname === '/api/account/actor/follow') result = await accountService.setActorFollow(body.redId || body.actorId, Boolean(body.follow));
        else if (pathname === '/api/account/favorite') result = await accountService.setFavorite(body.seriesId, Boolean(body.add));
        else if (pathname === '/api/account/like') result = await accountService.setLike(body.vid, Boolean(body.add));
        else if (pathname === '/api/account/progress') result = await accountService.reportProgress(body || {});
        else if (pathname === '/api/account/danmaku') {
          result = await accountService.postDanmaku(body.seriesId, body.vid, body.content, body.offsetMs, body.durationMs);
        }
        else result = await accountService.postComment(body.seriesId, body.vid, body.content, {
          replyTo: body.replyTo || body.commentId || null,
        });
        return json(res, { ok: true, ...result }, 200, { 'Cache-Control': 'no-store' });
      } catch (error) {
        return json(
          res,
          { ok: false, error: error.message, code: error.code, upstreamCode: error.upstreamCode || 0 },
          error.status || 502,
        );
      }
    }
    // 2. 官方大轮播 Banner API
    if (pathname === "/api/banners") {
      const cached = hotLruCache.get("hot:banners");
      // 只认非空快照：抓取失败时的空列表若被缓存，会把结果钉死 300s
      if (cached && Array.isArray(cached.banners) && cached.banners.length > 0) {
        return json(res, cached, 200, { "X-Cache": "HIT" }, reqStart);
      }
      const data = await fetchOfficialHome();
      const payload = { banners: data.banners || [] };
      // 空结果不写缓存：否则一次网络抖动会让首页 Banner 整块消失，
      // 且必须等 TTL 过期才恢复（打包版冷启动时最容易踩到，开发模式不易复现）
      if (payload.banners.length > 0) hotLruCache.set("hot:banners", payload);
      return json(res, payload, 200, { "X-Cache": "MISS" }, reqStart);
    }

    // 2.1 官方首页专区列表 (GET /api/sections)
    if (pathname === "/api/sections") {
      const cached = hotLruCache.get("hot:sections");
      if (cached && Array.isArray(cached.sections) && cached.sections.length > 0) {
        return json(res, cached, 200, { "X-Cache": "HIT" }, reqStart);
      }
      const data = await fetchOfficialHome();
      const payload = { sections: data.sections || [] };
      // 同 /api/banners：空列表不入缓存，避免整个首页被空结果钉住
      if (payload.sections.length > 0) hotLruCache.set("hot:sections", payload);
      return json(res, payload, 200, { "X-Cache": "MISS" }, reqStart);
    }

    // 3. 官方分类标签池 (GET /api/category/tags)
    if (pathname === "/api/category/tags") {
      const type = u.searchParams.get("type") || "real-drama";
      const cacheKey = `hot:cat:tags:${type}`;
      const cached = hotLruCache.get(cacheKey);
      if (cached) return json(res, cached, 200, { "X-Cache": "HIT" }, reqStart);
      try {
        const payload = await coreProvider.categoryMetadata(type);
        hotLruCache.set(cacheKey, payload);
        return json(res, payload, 200, { "X-Cache": "MISS" }, reqStart);
      } catch(error) {
        return json(res, { error: error.message }, error.status || 502, {}, reqStart);
      }
    }

    // 4. 官方分类短剧列表 (GET /api/category/list?type=real-drama&tag=romance&page=1)
    if (pathname === "/api/category/list") {
      const type = u.searchParams.get("type") || "real-drama";
      const tag = u.searchParams.get("tag") || "";
      const page = Number(u.searchParams.get("page") || "1");
      const cacheKey = `hot:cat:list:${type}:${tag}:${page}`;
      const cached = hotLruCache.get(cacheKey);
      if (cached) return json(res, cached, 200, { "X-Cache": "HIT" }, reqStart);
      try {
        const payload = await coreProvider.categoryList(type, tag, page);
        hotLruCache.set(cacheKey, payload);
        return json(res, payload, 200, { "X-Cache": "MISS" }, reqStart);
      } catch(error) {
        return json(res, { error: error.message }, error.status || 502, {}, reqStart);
      }
    }

    // 5. 官方榜单目录 (GET /api/rank/types)：剧型（全部/漫剧/真人剧/AI剧）
    // 与榜单类型（热播/臻果/预约/新剧/热搜/必看/收藏）的可用组合
    if (pathname === "/api/rank/types") {
      return json(res, {
        categories: RANK_CATEGORIES.map((c) => ({ id: c.id, name: c.name })),
        boards: RANK_BOARD_DEFS.map((b) => ({ id: b.id, name: b.name })),
        types: OFFICIAL_RANK_TYPES,
      }, 200, {}, reqStart);
    }

    // 5.1 官方排行榜分页列表 (GET /api/rank/list?type=hot-drama&page=1)
    if (pathname === "/api/rank/list" || pathname === "/api/rank/page") {
      const slug = u.searchParams.get("type") || u.searchParams.get("slug") || "hot-drama";
      const page = parseInt(u.searchParams.get("page") || "1", 10);
      const cacheKey = `hot:rank:${slug}:${page}`;
      const cached = hotLruCache.get(cacheKey);
      if (cached) return json(res, cached, 200, { "X-Cache": "HIT" }, reqStart);
      const data = await fetchOfficialRankPage(slug, page);
      hotLruCache.set(cacheKey, data);
      // 换页预取：后台预取下一页进缓存（按榜单实际页数，官方各榜 4~5 页）
      if (page < (Number(data?.totalPages) || 5)) {
        const nextKey = `hot:rank:${slug}:${page + 1}`;
        if (!hotLruCache.get(nextKey)) {
          setImmediate(() => {
            fetchOfficialRankPage(slug, page + 1)
              .then((nd) => {
                if (nd) hotLruCache.set(nextKey, nd);
              })
              .catch(() => {});
          });
        }
      }
      return json(res, data, 200, { "X-Cache": "MISS" }, reqStart);
    }

    // 5.2 兼容旧版全量四大排行榜 (GET /api/ranks)
    if (pathname === "/api/ranks") {
      const cached = hotLruCache.get("hot:ranks:all");
      if (cached && Array.isArray(cached.ranks) && cached.ranks.length > 0) {
        return json(res, cached, 200, { "X-Cache": "HIT" }, reqStart);
      }
      const home = await fetchOfficialHome();
      const ranks = home.sections.map((sec) => ({
        key: sec.type,
        title: sec.name.includes("榜") ? sec.name : `${sec.name}榜`,
        items: sec.items,
      }));
      const payload = { ranks };
      // 空结果不入缓存（同 /api/banners）
      if (payload.ranks.length > 0) hotLruCache.set("hot:ranks:all", payload);
      return json(res, payload, 200, { "X-Cache": "MISS" }, reqStart);
    }

    // 6. 全库短剧综合推荐接口 (GET /api/recommend 或 GET /api/home)
    if (pathname === "/api/recommend") {
      try {
        const page = Number(u.searchParams.get("page") || 1);
        const session = u.searchParams.get("session") || "default";
        const cacheKey = `hot:recommend:${session}:${page}`;
        const cached = hotLruCache.get(cacheKey);
        if (cached) return json(res, cached, 200, { "X-Cache": "HIT" }, reqStart);
        const data = await recommendations.page(session, page);
        hotLruCache.set(cacheKey, data, 60000);
        // B6: 预取推荐前置短剧详情与首集清晰度，利用空闲连接加速切剧
        if (data && Array.isArray(data.items) && data.items.length > 0) {
          const targets = data.items.slice(0, 2)
            .filter((it) => it && it.id && /^\d+$/.test(String(it.id)))
            .map((it) => ({ kind: "detail", id: String(it.id) }));
          if (targets.length) {
            try { prefetchQueue.submit(targets); } catch (_) {}
          }
        }
        return json(res, data, 200, { "X-Cache": "MISS" }, reqStart);
      } catch(error) {
        return json(res, { error: error.message || '推荐读取失败' }, error instanceof RecommendationError ? error.status : 502, {}, reqStart);
      }
    }
    if (pathname === "/api/home") {
      const page = parseInt(u.searchParams.get("page") || "1", 10);
      const cacheKey = `hot:home:${page}`;
      const cached = hotLruCache.get(cacheKey);
      if (cached) return json(res, cached, 200, { "X-Cache": "HIT" }, reqStart);
      try {
        const upstreamRes = { data: await coreProvider.home(page) };
        if (upstreamRes.data && Array.isArray(upstreamRes.data.items) && upstreamRes.data.items.length > 0) {
          hotLruCache.set(cacheKey, upstreamRes.data);
          return json(res, upstreamRes.data, 200, { "X-Cache": "MISS" }, reqStart);
        }
      } catch (err) {
        // 上游不可用时自动降级到官方 Web 分类推荐池
      }
      const cat = await fetchOfficialCategory("real-drama", "", page);
      const payload = { items: cat.items, page };
      hotLruCache.set(cacheKey, payload);
      return json(res, payload, 200, { "X-Cache": "MISS" }, reqStart);
    }


    // 7. 搜索接口 (GET /api/search?q=...)
    if (pathname === "/api/search") {
      const q = u.searchParams.get("q") || "";
      const page = Number(u.searchParams.get("page") || 1);
      const cacheKey = `hot:search:${q}:${page}`;
      const cached = hotLruCache.get(cacheKey);
      if (cached) return json(res, cached, 200, { "X-Cache": "HIT" }, reqStart);
      try {
        const upstreamRes = { data: await coreProvider.search(q, page) };
        if (upstreamRes.data && Array.isArray(upstreamRes.data.items) && upstreamRes.data.items.length > 0) {
          hotLruCache.set(cacheKey, upstreamRes.data, 180000);
          staleSearchSet(cacheKey, upstreamRes.data);
          // 换页预取：后台预取下一页进缓存，翻页时直接命中（与榜单页换页体验对齐）
          const totalPages = Number(upstreamRes.data.totalPages) || 0;
          if (totalPages > page) {
            const nextKey = `hot:search:${q}:${page + 1}`;
            if (!hotLruCache.get(nextKey)) {
              setImmediate(() => {
                coreProvider
                  .search(q, page + 1)
                  .then((nd) => {
                    if (nd && Array.isArray(nd.items) && nd.items.length > 0) {
                      hotLruCache.set(nextKey, nd, 180000);
                      staleSearchSet(nextKey, nd);
                    }
                  })
                  .catch(() => {});
              });
            }
          }
        }
        return json(res, upstreamRes.data, 200, { "X-Cache": "MISS" }, reqStart);
      } catch (error) {
        // 上游故障/限流：优先回吐 30 分钟内的旧结果（内容可见好过报错页），
        // 无 stale 才抛结构化错误（429 附 retryAfterMs，供前端倒计时重试）
        const stale = staleSearchGet(cacheKey);
        if (stale) return json(res, { ...stale, degraded: true }, 200, { "X-Cache": "STALE" }, reqStart);
        return json(
          res,
          {
            error: error.message || "搜索失败",
            code: error.code || null,
            retryAfterMs: Math.max(0, Number(error.retryAfterMs) || 0),
          },
          error.status || 502,
          {},
          reqStart
        );
      }
    }

    // 7.1 搜索建议下拉 (GET /api/search/suggestion?q=...)
    // 代理官网 /api/search/suggestion：返回剧集建议（带封面/题材/热度）与关键词建议
    if (pathname === "/api/search/suggestion") {
      const q = (u.searchParams.get("q") || "").trim();
      if (!q) return json(res, { items: [] }, 200, {}, reqStart);
      const cacheKey = `hot:search:suggest:${q}`;
      const cached = hotLruCache.get(cacheKey);
      if (cached) return json(res, cached, 200, { "X-Cache": "HIT" }, reqStart);
      try {
        const payload = await coreProvider.suggest(q);
        hotLruCache.set(cacheKey, payload, 120000);
        return json(res, payload, 200, { "X-Cache": "MISS" }, reqStart);
      } catch (error) {
        return json(res, { error: error.message || "搜索建议获取失败" }, 502, {}, reqStart);
      }
    }

    // 7.2 红果分享短链解析 (GET /api/resolve-share?url=...)
    // 短链（novelquickapp.com/s/{code}）不含 video_id，跟随重定向到完整分享页后解析 video_id/vid
    // 另有两类分享页：
    //   · video-animation-share：video_id 就是剧集 id，直接可用；
    //   · video-pugc-share：分享的是「创作者单条视频」，video_id 是 pugc 视频 id，不是剧集 id
    //     （拿它请求详情接口会 500），此时回退到「分享页 title → 按剧名检索」找真正的剧集。
    if (pathname === "/api/resolve-share") {
      const target = (u.searchParams.get("url") || "").trim();
      if (!/^https?:\/\//i.test(target)) return json(res, { error: "invalid url" }, 400, {}, reqStart);
      const cacheKey = `hot:resolve:${target}`;
      const cached = hotLruCache.get(cacheKey);
      if (cached) return json(res, cached, 200, { "X-Cache": "HIT" }, reqStart);
      try {
        const resp = await axios.get(target, {
          maxRedirects: 5,
          timeout: 10000,
          headers: {
            "User-Agent":
              "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36",
          },
        });
        const finalUrl =
          (resp.request && resp.request.res && resp.request.res.responseUrl) ||
          (resp.config && resp.config.url) ||
          target;
        const rawBody = typeof resp.data === "string" ? resp.data : "";
        const body = decodeShareHtml(rawBody);
        const pick = (key) => {
          const m =
            finalUrl.match(new RegExp(`[?&]${key}=(\\d{6,30})`, "i")) ||
            body.match(new RegExp(`(?:${key})[=:](\\d{6,30})`, "i"));
          return m ? m[1] : null;
        };
        let seriesId = pick("video_id") || pick("series_id") || pick("album_id");
        const episodeId = pick("vid") || pick("share_toast_vid") || pick("episode_id");
        const title = pickShareTitle(body);
        const isPugc =
          /pugc-share/i.test(finalUrl) ||
          /"page_type"\s*:\s*"video-pugc-share"/i.test(body) ||
          /"page_data"\s*:\s*\{[^}]*"series_data"/i.test(body);
        let resolvedBy = "id";
        if (isPugc) seriesId = null; // pugc 视频 id 不是剧集 id，不能直接打开详情
        if (!seriesId && title) {
          const matched = await searchSeriesByTitle(title);
          if (matched) {
            seriesId = matched;
            resolvedBy = "title";
          }
        }
        if (!seriesId) {
          return json(
            res,
            {
              error: title
                ? `分享的是创作者单条视频《${title}》，未能匹配到对应剧集`
                : "无法从分享链接解析出剧集 ID",
              title: title || null,
            },
            422,
            {},
            reqStart
          );
        }
        const payload = { url: finalUrl, seriesId, episodeId, title, resolvedBy };
        hotLruCache.set(cacheKey, payload, resolvedBy === "title" ? 86400000 : 600000);
        return json(res, payload, 200, { "X-Cache": "MISS" }, reqStart);
      } catch (err) {
        return json(res, { error: err.message || "解析失败" }, 502, {}, reqStart);
      }
    }

    // 8. 单剧相关推荐 / 猜你喜欢 (GET /api/series/:id/related 或 GET /api/series/:id/recommend)
    const relMatch = /^\/api\/series\/(\d+)\/(?:related|recommend)$/.exec(pathname);
    if (relMatch) {
      const seriesId = relMatch[1];
      const limit = parseInt(u.searchParams.get("limit") || "16", 10);
      const page = Math.max(1, parseInt(u.searchParams.get("page") || "1", 10));
      try {
        const detailRes = {data: await coreProvider.detail(seriesId)};
        const seriesData = detailRes.data;
        const tags = (seriesData.tags || "").split(/[\/,，\s]+/).filter(Boolean);
        const firstTag = tags[0] || "";

        let relatedItems = [];
        const seenIds = new Set([String(seriesId)]);

        // 0. 官方详情页自带的「相关短剧」（recommendations.related_list），优先使用
        for (const item of Array.isArray(seriesData.related) ? seriesData.related : []) {
          const sid = String(item.id);
          if (!seenIds.has(sid)) { seenIds.add(sid); relatedItems.push(item); }
        }

        // 1. 优先按相关题材/标签搜索（支持按页抓取）
        for (const t of (tags.length ? tags.slice(0, 3) : ["热播"])) {
          try {
            const searchRes = {data: await coreProvider.search(t,page)};
            for (const item of searchRes.data?.items || []) {
              const sid = String(item.id);
              if (!seenIds.has(sid)) {
                seenIds.add(sid);
                relatedItems.push(item);
              }
            }
          } catch (_) {}
          if (relatedItems.length >= limit) break;
        }

        // 2. 如果数量不足，从主页推荐与算法流按页补充
        let recPage = page;
        while (relatedItems.length < limit && recPage <= page + 2) {
          try {
            const recRes = {data: await coreProvider.home(recPage)};
            for (const item of recRes.data?.items || []) {
              const sid = String(item.id);
              if (!seenIds.has(sid)) {
                seenIds.add(sid);
                relatedItems.push(item);
              }
            }
          } catch (_) {}
          recPage++;
        }

        // 3. 兜底保障：官方网页分类列表
        if (relatedItems.length < limit) {
          try {
            const cat = await fetchOfficialCategory("real-drama", "", page);
            for (const item of cat.items || []) {
              const sid = String(item.id);
              if (!seenIds.has(sid)) {
                seenIds.add(sid);
                relatedItems.push(item);
              }
            }
          } catch (_) {}
        }

        return json(res, {
          seriesId,
          keyword: firstTag,
          page,
          items: relatedItems.slice(0, limit),
        });
      } catch (err) {
        const home = await fetchOfficialHome();
        const fallbackItems = (home.banners || [])
          .concat(home.sections?.[0]?.items || [])
          .filter((item) => String(item.id) !== String(seriesId));
        return json(res, { seriesId, keyword: "", page, items: fallbackItems.slice(0, limit) });
      }
    }

    // 8.0 详情页分块端点（各自独立请求/独立渲染，互不等待）：
    //   /core         hero 核心（仅 SSR，缓存命中≈即时）
    //   /episodes     全量分集（openhongguo，10min 结果缓存）
    //   /reviews      热评分页（官网 /api/pc/comments，scope=series，count≤30）
    //   /related-list 相关短剧（SSR mergeLoaderData，负缓存守护）
    // 必须放在 8.1 的 startsWith("/api/series/") 之前，否则会被整段详情路由吞掉。
    const blockMatch = /^\/api\/series\/(\d+)\/(core|episodes|reviews|related-list)$/.exec(pathname);
    if (blockMatch && req.method === 'GET') {
      const [, blockId, blockKind] = blockMatch;
      if (blockKind === 'core') {
        const data = await prefetchQueue.foreground(() => coreProvider.detailCore(blockId));
        return json(res, data, 200, { 'Cache-Control': 'no-store' });
      }
      if (blockKind === 'episodes') {
        const data = await prefetchQueue.foreground(() => coreProvider.detailEpisodes(blockId));
        if (data && Array.isArray(data.episodes)) {
          for (const ep of data.episodes) vidToSeriesMap.set(String(ep.id), String(blockId));
        }
        return json(res, data, 200, { 'Cache-Control': 'no-store' });
      }
      if (blockKind === 'reviews') {
        const offset = u.searchParams.get('offset') || '0';
        const count = u.searchParams.get('count') || '30';
        const fresh = u.searchParams.get('fresh') === '1';
        const data = await prefetchQueue.foreground(() => coreProvider.seriesReviews(blockId, offset, count, { fresh }));
        return json(res, data, 200, { 'Cache-Control': 'no-store' });
      }
      const data = await prefetchQueue.foreground(() => coreProvider.detailRelated(blockId));
      return json(res, data, 200, { 'Cache-Control': 'no-store' });
    }

    // 8.1 剧集详情 (GET /api/series/:id)
    if (pathname.startsWith("/api/series/")) {
      const id = decodeURIComponent(pathname.slice("/api/series/".length));
      const fresh = u.searchParams.get('fresh') === '1' || u.searchParams.get('fresh') === 'true';
      const cacheStatus = fresh ? 'BYPASS' : coreProvider.detailCacheStatus(id);
      const upstreamRes = {data: await prefetchQueue.foreground(() => coreProvider.detail(id, { fresh }))};
      const seriesData = upstreamRes.data;
      if (seriesData && Array.isArray(seriesData.episodes)) {
        for (const ep of seriesData.episodes) {
          vidToSeriesMap.set(String(ep.id), String(seriesData.id));
        }
      }
      return json(res, seriesData, 200, { 'X-Cache': cacheStatus, 'Cache-Control': 'no-store' });
    }

    // 8.2 演员详情 (GET /api/characters/:id)
    if (pathname.startsWith("/api/characters/")) {
      const id = decodeURIComponent(pathname.slice("/api/characters/".length));
      const characterData = await prefetchQueue.foreground(() => coreProvider.character(id));
      return json(res, characterData, 200, { 'Cache-Control': 'no-store' });
    }


    // 8.3 播放页互动/弹幕端点（官网公开 API 代理，匿名可用）：
    //   /api/episodes/:vid/danmaku   弹幕时间窗（/api/pc/danmaku）
    //   /api/episodes/:vid/comments  本集评论分页（/api/pc/comments scope=episode）
    //   /api/episodes/:vid/social    单集社交计数（播放页 SSR：收藏/点赞/评论数）
    // 必须放在 9. qualities 之前；seriesId 缺省时用分集路由登记的 vid→series 映射兜底。
    const playerExtraMatch = /^\/api\/episodes\/(\d+)\/(danmaku|comments|social)$/.exec(pathname);
    if (playerExtraMatch && req.method === 'GET') {
      const [, vid, kind] = playerExtraMatch;
      const seriesId = u.searchParams.get('seriesId') || vidToSeriesMap.get(String(vid));
      if (!seriesId || !/^\d{1,30}$/.test(String(seriesId))) {
        return json(res, { error: '缺少 seriesId（请先请求分集列表或显式携带 seriesId）' }, 400);
      }
      if (kind === 'danmaku') {
        const data = await prefetchQueue.foreground(() => coreProvider.episodeDanmaku(seriesId, vid, {
          start: u.searchParams.get('start') || 0,
          end: u.searchParams.get('end') || 60,
          duration: u.searchParams.get('duration') || 0,
          cursor: u.searchParams.get('cursor') || '',
        }));
        return json(res, data, 200, { 'Cache-Control': 'no-store' });
      }
      if (kind === 'comments') {
        const data = await prefetchQueue.foreground(() => coreProvider.episodeComments(
          seriesId, vid,
          u.searchParams.get('offset') || '0',
          u.searchParams.get('count') || '20'
        ));
        return json(res, data, 200, { 'Cache-Control': 'no-store' });
      }
      const data = await prefetchQueue.foreground(() => coreProvider.episodeSocial(seriesId, vid));
      return json(res, data, 200, { 'Cache-Control': 'no-store' });
    }

    // 8.3.1 评论回复分页（/api/pc/comment-replies scope=episode）：二级「查看 N 条回复」用
    const repliesMatch = /^\/api\/episodes\/(\d+)\/comments\/(\d+)\/replies$/.exec(pathname);
    if (repliesMatch && req.method === 'GET') {
      const [, vid, commentId] = repliesMatch;
      const seriesId = u.searchParams.get('seriesId') || vidToSeriesMap.get(String(vid)) || vid;
      const data = await prefetchQueue.foreground(() => coreProvider.commentReplies(
        seriesId, vid, commentId,
        u.searchParams.get('offset') || '0',
        u.searchParams.get('count') || '20'
      ));
      return json(res, data, 200, { 'Cache-Control': 'no-store' });
    }

    // 9. 官方多画质清晰度列表 (GET /api/episodes/:id/qualities)
    // 动态从官方接口读取该视频实际拥有的全部可解码播放清晰度档位，严格过滤会导致解码器崩溃的 bytevc2 私有流
    const qMatch = /^\/api\/episodes\/(\d+)\/qualities$/.exec(pathname);
    if (qMatch) {
      const episodeId = qMatch[1];
      const list = [];
      const seenKeys = new Set();
      let qualityFailure = hgEngine ? "NO_PLAYABLE_QUALITY" : "ENGINE_UNAVAILABLE";

      const labelMap = {
        2160: "4K 超高清",
        1440: "2K 超清",
        1080: "1080P 超清",
        720: "720P 高清",
        540: "540P 高清",
        480: "480P 标清",
        360: "360P 流畅",
      };

      if (openhongguo) {
        // openhongguo 可用时优先用它取清晰度：旧引擎 fetchVideoInfo 已因 App 端签名被封，
        // 每次都 5 次空响应重试纯属拖慢首帧，这里直接跳过。
        try {
          const r = await openhongguo.qualities(episodeId);
          for (const row of (r || [])) {
            const key = row.key;
            if (seenKeys.has(key)) continue;
            seenKeys.add(key);
            list.push({
              key,
              label: labelMap[row.qualityNum] || `${key} ${row.quality || ""}`.trim(),
              qualityNum: row.qualityNum || 0,
              codec: row.codec || "H.264",
              rawKey: row.rawKey || key,
              isDefault: false,
            });
          }
          if (list.length) qualityFailure = "";
        } catch (e) {
          console.warn("[openhongguo Qualities Error]:", e?.code || e?.message);
        }
      }

      if (!list.length && hgEngine) {
        try {
          const info = await prefetchQueue.foreground(() => sharedResource(`qualities:${episodeId}`, () => hgEngine.fetchVideoInfo(episodeId)));
          if (info.rows && Array.isArray(info.rows)) {
            for (const row of info.rows) {
              const qNum = hgEngine.qualityNumber(row.quality || row.item?.vheight || row.key);
              const key = qNum ? `${qNum}P` : (row.item?.definition || row.key).toUpperCase();
              const codec = row.item?.codec_type;

              // 核心过滤：bytevc2 是字节跳动未开源私有编码，标准浏览器与电视机芯会直接触发 PIPELINE_ERROR_DECODE 崩溃
              // 仅保留官方真实支持解码的流（如 bytevc1/HEVC 或 H.264）
              if (codec === "bytevc2") {
                continue;
              }

              if (seenKeys.has(key)) continue;
              seenKeys.add(key);

              const label = labelMap[qNum] || `${key} ${row.quality || ""}`.trim();
              list.push({
                key,
                label,
                qualityNum: qNum || 0,
                codec: codec === "bytevc1" ? "HEVC" : (codec || "H.264"),
                rawKey: row.key,
                isDefault: false,
              });
            }
          }
        } catch (e) {
          qualityFailure = "UPSTREAM_UNAVAILABLE";
          console.warn("[Official Qualities Fetch Error]:", e.message);
        }
      }

      // 兜底保障
      if (list.length === 0) {
        return json(res, { episodeId, defaultQuality: null, qualities: [],
          code: qualityFailure, error: "无法获取可播放的清晰度，请重试" }, 502);
      } else {
        // 按分辨率从高到低排序，最高清晰度设为默认
        list.sort((a, b) => b.qualityNum - a.qualityNum);
        list[0].isDefault = true;
      }

      return json(res, {
        episodeId,
        defaultQuality: list[0]?.key || "1080P",
        qualities: list,
      });
    }

    // 10. 单集播放地址解析 (GET /api/episodes/:id/play)
    const pMatch = /^\/api\/episodes\/(\d+)\/play$/.exec(pathname);
    if (pMatch) {
      const episodeId = pMatch[1];
      const quality = u.searchParams.get("quality") || "1080P";
      const seriesId = u.searchParams.get("seriesId") || u.searchParams.get("series_id") || vidToSeriesMap.get(episodeId) || "";
      const sParam = seriesId ? `&seriesId=${encodeURIComponent(seriesId)}` : "";
      return json(res, {
        path: `/api/episodes/${episodeId}/stream?quality=${encodeURIComponent(quality)}${sParam}`,
        contentType: "video/mp4",
      });
    }

    // 11. MP4 视频媒体流代理 (支持官方全部实际拥有的 1080P/720P/540P/480P/360P 真实画质流，实时解密并支持 Range)
    const sMatch = /^\/api\/episodes\/(\d+)\/stream$/.exec(pathname);
    if (sMatch) {
      const episodeId = sMatch[1];
      const quality = u.searchParams.get("quality") || "1080P";

      // 走本地解密引擎调度官方 HEVC (bytevc1) 视频流
      if (hgEngine) {
        const controller = new AbortController();
        const cancel = () => controller.abort();
        res.once("close", cancel);
        try {
          // resolveStream shares videoInfoPending with qualities prefetch. Subscribe
          // before parsing so cancelling the background batch cannot abort playback.
          // openhongguo 可用时跳过旧引擎 fetchVideoInfo 预热（其签名已失效，只会拖慢首帧）。
          if (!openhongguo && typeof hgEngine.fetchVideoInfo === 'function') {
            await prefetchQueue.foreground(() => sharedResource(`qualities:${episodeId}`, () => hgEngine.fetchVideoInfo(episodeId), { signal: controller.signal }))
              .catch(e => console.warn('[stream] 旧引擎 qualities 预热失败，继续取流:', e?.code || e?.message));
          }
          const stream = await resolveStreamAny(episodeId, quality);
          const prepared = await prefetchQueue.foreground(() => sharedResource(`stream-header:${episodeId}:${stream.quality || quality}`, () => hgEngine.prepareHeader(stream, upstreamRequestSignal()), { signal: controller.signal }));
          if (res.destroyed || controller.signal.aborted) return;
          const etag = videoCache.etag(stream, prepared);
          const cacheControl = videoCache.enabled ? 'private, max-age=60' : 'no-store';
          if (['GET', 'HEAD'].includes(req.method) && String(req.headers['if-none-match'] || '').split(',').map(value => value.trim().replace(/^W\//, '')).some(value => value === etag || value === '*')) {
            res.writeHead(304, { ETag: etag, 'Cache-Control': cacheControl, 'Access-Control-Allow-Origin': '*' }); return res.end();
          }
          const rangeHeader = req.headers['if-range'] && req.headers['if-range'] !== etag ? undefined : req.headers.range;
          const range = byteRange(rangeHeader, prepared.total);
          if (!range) {
            res.writeHead(416, {
              "Content-Range": `bytes */${prepared.total}`,
              "Access-Control-Allow-Origin": "*",
            });
            return res.end();
          }
          const [start, end] = range;
          const headers = {
            "Content-Type": "video/mp4",
            "Accept-Ranges": "bytes",
            "Content-Length": end - start + 1,
            "Cache-Control": cacheControl,
            ETag: etag,
            "Access-Control-Allow-Origin": "*",
            "Access-Control-Expose-Headers": "Content-Range, Content-Length, Accept-Ranges, ETag",
          };
          if (rangeHeader) {
            headers["Content-Range"] = `bytes ${start}-${end}/${prepared.total}`;
          }
          const chunkSize = 1024 * 1024;
          // Validate media before advertising success; HEAD only needs the prepared metadata.
          let firstChunk = null;
          if (req.method !== "HEAD") {
            const raw = await videoCache.read(stream, prepared, start, Math.min(start + chunkSize - 1, end), controller.signal);
            firstChunk = hgEngine.decryptPartial(raw.data, start, stream.key, prepared);
          }
          if (res.destroyed || controller.signal.aborted) return;
          res.writeHead(rangeHeader ? 206 : 200, headers);
          if (req.method === "HEAD") return res.end();

          for (let offset = start; offset <= end && !res.destroyed; offset += chunkSize) {
            const chunkEnd = Math.min(offset + chunkSize - 1, end);
            let chunk = firstChunk;
            if (offset !== start) {
              const raw = await videoCache.read(stream, prepared, offset, chunkEnd, controller.signal);
              chunk = hgEngine.decryptPartial(raw.data, offset, stream.key, prepared);
            }
            if (res.destroyed) break;
            if (!res.write(chunk)) {
              await new Promise((resolve) => {
                const done = () => {
                  res.off("drain", done);
                  res.off("close", done);
                  resolve();
                };
                res.on("drain", done);
                res.on("close", done);
              });
            }
          }
          return res.end();
        } catch (err) {
          if (res.destroyed || controller.signal.aborted) return;
          if (res.headersSent) {
            res.destroy();
            return;
          }
          console.warn(`[Stream Engine Error for ${quality}]:`, err.message);
        } finally {
          res.off("close", cancel);
          controller.abort();
        }
      }

      return json(res, { error: "无法加载指定清晰度的视频媒体流" }, 502);
    }

    return json(res, { error: "404 Not Found" }, 404);
  } catch (err) {
    console.error("[API Gateway Error]:", err.message);
    return json(res, { error: err.message }, err.status || 500);
  }
});

listenWithFallback(server, PORT, process.env.HG_HOST || "0.0.0.0", listenOptions.attempts).then(actualPort => {
  try { fs.writeFileSync(path.join(DATA_DIR, "service-address.json"), JSON.stringify({pid:process.pid,port:actualPort})); }
  catch(error) { console.warn(`无法登记开发代理地址：${error.message}；可用 HG_BACKEND_URL 指定实际服务地址。`); }
  if (process.send) process.send({type:"ready",port:actualPort});
  console.log(`===============================================`);
  console.log(`🚀 红果全能 Bridge 服务端 (v2.3 官方全量 Top 100 榜单版) 已启动!`);
  console.log(`📡 监听地址: http://localhost:${actualPort}`);
  console.log(`🎬 包含板块: 官方首页Banner、24题材分类、官方四大热播榜(Top 100 分页)、MP4解密流代理`);
  console.log(`===============================================`);
  if (process.env.NODE_ENV !== "test") {
    fetchOfficialHome().catch(() => {});
  }
  if (process.env.HG_RECOMMEND_WARMUP !== '0') {
    const warm=()=>recommendations.warmup().then(result=>console.log(`[recommend-warmup] loaded=${result.loaded} failed=${result.failed} cost=${result.durationMs}ms`)).catch(error=>console.warn(`[recommend-warmup] ${error.message}`));
    // Fire after listen: network warmup never delays readiness or /health.
    warm();recommendationWarmTimer=setInterval(warm,240000);recommendationWarmTimer.unref();
  }
  // 签名会话预热：后台拉起隐藏无头浏览器加载官网（搜索首选源，热路径 ~150ms），
  // 不阻塞 listen 与 /health；失败自动退避，搜索时另有 openhongguo+detail 增强回退链。
  // HG_WEB_SIGNER=0 可关闭（如 CI / 无浏览器环境）。
  if (process.env.HG_WEB_SIGNER !== '0') {
    setImmediate(() => { webSigner.warm().then((ok) => console.log(`[web-signer] warmup ${ok ? 'ready' : 'unavailable（走回退链）'}`)).catch(() => {}); });
  }
}).catch(error => { console.error(error.message); librarySync.stop(); libraryStore.close(); historyStore.close(); process.exitCode=1; if(process.connected)process.disconnect(); });

let shuttingDown = false;
function shutdown() {
  if (shuttingDown) return; shuttingDown = true; librarySync.stop(); prefetchQueue.close();
  webSigner.stop();
  clearInterval(recommendationWarmTimer);
  videoCache.close();
  const addressFile=path.join(DATA_DIR,"service-address.json");
  try { if(JSON.parse(fs.readFileSync(addressFile,"utf8")).pid===process.pid)fs.unlinkSync(addressFile); } catch {}
  server.close(() => { libraryStore.close(); historyStore.close(); process.exit(0); });
  server.closeAllConnections();
}
for (const signal of ["SIGINT", "SIGTERM"]) process.on(signal, shutdown);
process.on("message", message => { if (message?.type === "shutdown") shutdown(); });
process.on("disconnect", () => { if (process.env.HG_MANAGED === "1") shutdown(); });

// ---- 分享页解析辅助（供 /api/resolve-share 使用） ----
// 分享页是 SSR 输出，JS 注入的 JSON 全部用 HTML 实体转义（&quot; &amp; &#x27; …），
// 必须先还原再按 JSON 形态取字段，否则 "title":"…" 这类模式永远匹配不到。
function decodeShareHtml(source) {
  return String(source || "")
    .replace(/&quot;/g, '"')
    .replace(/&#34;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/&#x27;/gi, "'")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&nbsp;/g, " ")
    .replace(/&amp;/g, "&");
}

// 取分享页里的剧名：pugc 分享页在 pageData.series_data.title（形如《剧名》😺），
// 其他分享页退回 recommend_series[].series_title / 首个 title 字段。
function pickShareTitle(html) {
  const m =
    String(html || "").match(/"series_data"\s*:\s*\{[^}]{0,400}?"title"\s*:\s*"([^"]{1,80})"/) ||
    String(html || "").match(/"series_title"\s*:\s*"([^"]{1,80})"/);
  if (!m) return null;
  const cleaned = m[1]
    .replace(/[《》]/g, "")
    .replace(/[\u{1F300}-\u{1FAFF}\u{2600}-\u{27BF}\u{FE0F}]/gu, "")
    .replace(/\s+/g, " ")
    .trim();
  return cleaned || null;
}

// 按剧名检索并挑出最匹配的剧集 id（用于「创作者单条视频」分享回落）。
// 只在完全相等或前缀互含时采纳，避免把无关的相似剧名错配。
async function searchSeriesByTitle(title) {
  const normalize = (value) =>
    String(value || "")
      .replace(/[《》\s·・:：,，。.!！?？~～\-—_()（）"“”'’]/g, "")
      .toLowerCase();
  const target = normalize(title);
  if (!target) return null;
  let items = [];
  try {
    const result = await coreProvider.search(title, 1);
    items = Array.isArray(result && result.items) ? result.items : [];
  } catch (_) {
    return null;
  }
  let best = null;
  for (const item of items) {
    if (!item || !item.id) continue;
    const name = normalize(item.title);
    let score = 0;
    if (name === target) score = 3;
    else if (name.startsWith(target) || target.startsWith(name)) score = 2;
    else if (name.includes(target) || target.includes(name)) score = 1;
    if (score >= 2 && (!best || score > best.score)) best = { id: String(item.id), score };
  }
  return best ? best.id : null;
}