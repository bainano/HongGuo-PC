// 本地内容服务地址（后端：backend/custom-server）
// 端口不固定：官方原版可能占用 8788（且不含新详情字段），本地后端会自动递增（8789/8790…）。
// 启动时按候选列表探测 /health，命中后固化 API_BASE 并写入 localStorage；8788 放最后兜底。
const CANDIDATE_BASES = [
  'http://127.0.0.1:8789',
  'http://127.0.0.1:8790',
  'http://127.0.0.1:8791',
  'http://127.0.0.1:8799',
  'http://127.0.0.1:8788',
  'http://localhost:8789',
  'http://localhost:8788'
];
const STORE_KEY = 'hg_api_base';

export let API_BASE =
  (typeof localStorage !== 'undefined' && localStorage.getItem(STORE_KEY)) ||
  (typeof window !== 'undefined' && window.__HG_API_BASE__) ||
  CANDIDATE_BASES[0];

let readyPromise = null;

async function probe(base) {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), 1500);
  try {
    const res = await fetch(base + '/health', { signal: ctrl.signal });
    if (!res.ok) return false;
    // 旧版打包后端（如 D:\hongguotv-web-win-x64）/health 与本后端完全一致，
    // 但详情接口缺 related/hot/celebrities/social.reviews 字段；
    // 官方原版（8788）缺演员页排序字段 createTime；
    // 必须校验能力标记，否则误连旧后端会导致详情页/播放页板块消失、演员页排序错乱
    const data = await res.json().catch(() => null);
    return Boolean(
      data &&
        data.ok &&
        data.capabilities &&
        data.capabilities.detailExtras &&
        data.capabilities.characterSortFields &&
        // 详情页分块加载需要 /core /episodes /reviews /related-list 四个端点，
        // 旧后端没有 → 探测时跳过，避免分块请求 404
        data.capabilities.detailBlocks &&
        // 播放页互动/弹幕需要 /danmaku /comments /social 三个端点（playerExtras），
        // 旧后端没有 → 同样跳过
        data.capabilities.playerExtras &&
        // 评论二级回复需要 /api/episodes/:vid/comments/:id/replies，
        // 旧后端没有 → 探测时跳过，免得「查看 N 条回复」404
        data.capabilities.commentReplies
    );
  } catch {
    return false;
  } finally {
    clearTimeout(timer);
  }
}

// 探测一次本地服务，返回可用的 API_BASE（失败则保持默认值，由调用方抛错）
// 候选端口并发探测（避免死端口顺序等待拖慢首屏）
export function resolveApiBase() {
  if (!readyPromise) {
    readyPromise = (async () => {
      const saved = typeof localStorage !== 'undefined' ? localStorage.getItem(STORE_KEY) : null;
      const candidates = [...new Set([saved, window.__HG_API_BASE__, ...CANDIDATE_BASES].filter(Boolean))];
      const results = await Promise.all(
        candidates.map(async (base) => ({ base, ok: await probe(base) }))
      );
      const hit = results.find((r) => r.ok);
      if (!hit) throw new Error('本地服务未连接');
      API_BASE = hit.base;
      if (typeof localStorage !== 'undefined') localStorage.setItem(STORE_KEY, hit.base);
      return hit.base;
    })().catch((e) => {
      // 探测失败【不】缓存拒绝态，下一次调用可重新探测；
      // 否则首探失败时 readyPromise 永久为 rejected，导致后续所有请求
      // 都必须“刷新一次页面”才能恢复（表现为部分页码加载失败）。
      readyPromise = null;
      throw e;
    });
  }
  return readyPromise;
}

// 带兜底重试的请求：瞬时网络抖动 / 后端偶发未就绪时自动重试，
// 每次重试都会重新探测可用服务地址，最大程度提升加载成功率。
// 例外：429（上游限流，重试只会延长冷却）与其它 4xx（确定性失败）立即上抛，
// 并把后端结构化信息（code/retryAfterMs）挂到 Error 上供页面做倒计时重试。
async function getJSON(path, { retries = 2, baseDelay = 350 } = {}) {
  let lastErr;
  for (let attempt = 0; attempt <= retries; attempt++) {
    try {
      await resolveApiBase();
      const res = await fetch(API_BASE + path);
      if (!res.ok) {
        let body = null;
        try { body = await res.json(); } catch {}
        const err = new Error(body?.error || `HTTP ${res.status} ${path}`);
        err.status = res.status;
        err.path = path;
        err.code = body?.code || null;
        err.retryAfterMs = Number(body?.retryAfterMs) || 0;
        if (res.status === 429 || (res.status >= 400 && res.status < 500)) err.fatal = true;
        // 上游返回了结构化错误（body.code，如 101144 设备被风控、ACCOUNT_ERROR）：确定性失败，
        // 重试只会把一次 200ms 的失败放大成 3 次（约 +1s）。只有无结构的 5xx/网络错误才重试。
        if (body?.code) err.fatal = true;
        throw err;
      }
      return await res.json();
    } catch (e) {
      lastErr = e;
      if (!e.fatal && attempt < retries) {
        // 退避重试：350ms → 700ms，给后端/接口恢复时间
        await new Promise((r) => setTimeout(r, baseDelay * (attempt + 1)));
        continue;
      }
      if (e.fatal) throw e;
    }
  }
  throw lastErr;
}

// 通用 JSON 请求（支持 GET/POST + JSON 体 + 一次重试）
// 登录相关接口需要 POST，与 getJSON 共用同一套服务地址探测/重试逻辑
export async function requestJSON(path, { method = 'GET', body = null, retries = 1 } = {}) {
  let lastErr;
  for (let attempt = 0; attempt <= retries; attempt++) {
    try {
      await resolveApiBase();
      const res = await fetch(API_BASE + path, {
        method,
        headers: body ? { 'Content-Type': 'application/json' } : undefined,
        body: body ? JSON.stringify(body) : undefined
      });
      const data = await res.json().catch(() => null);
      if (!res.ok) {
        const err = new Error(data?.error || `HTTP ${res.status} ${path}`);
        err.status = res.status;
        err.data = data;
        throw err;
      }
      return data;
    } catch (e) {
      lastErr = e;
      if (attempt < retries) {
        await new Promise((r) => setTimeout(r, 300));
        continue;
      }
      throw e;
    }
  }
  throw lastErr;
}

// 首页四栏：官方首页推荐四大专区（与官网首页内容一致）
// /api/sections 返回 { sections: [{ type, name, 热播短剧/热播真人剧/热播漫剧/热播AI剧, items[] }] }
export async function fetchHome() {
  const data = await getJSON('/api/sections');
  return data.sections || [];
}

// 榜单页：官方榜单目录
// /api/rank/types 返回 { categories:[{id,name}], boards:[{id,name}],
//   types:[{ id, slug, name, board, category, metric, engagement, gold }] }
// 剧型（全部/漫剧/真人剧/AI剧）× 榜单类型（热播/臻果/预约/新剧/热搜/必看/收藏）只登记官方真实可用的组合
export async function fetchRankTypes() {
  const data = await getJSON('/api/rank/types');
  return {
    categories: data.categories || [],
    boards: data.boards || [],
    types: data.types || [],
  };
}

// 指定榜单分页列表：/api/rank/list?type=hot-drama&page=1
// 返回 { slug, title, board, category, metric, engagement, gold, page, totalPages, total, updatedText,
//   items[{id,rank,title,cover,badge,heatText,primaryMetricText,scoreText,scoreCountText,favoriteText,
//   likeText,shareText,subscribeText,expectedPublishText,reservationOnly,statusTags,episodeCount,tags,description}] }
export async function fetchRankList(type, page = 1) {
  const data = await getJSON(`/api/rank/list?type=${encodeURIComponent(type)}&page=${page}`);
  return data;
}

// 搜索结果页：/api/search?q=...&page=...
// 返回 { items[{id,title,cover,description,badge,tags,categories[],heatText,episodeCount}],
//        page, totalPages, total, hasMore }
export async function fetchSearch(q, page = 1) {
  const data = await getJSON(`/api/search?q=${encodeURIComponent(q)}&page=${page}`);
  return data;
}

// 搜索框建议下拉：/api/search/suggestion?q=...
// 返回 { items[{type:'drama'|'keyword', id, title, cover, subtitle, episodeCount}] }
// drama：带封面的剧集建议（点击进详情）；keyword：纯关键词建议（点击发起搜索）
export async function fetchSuggestions(q) {
  const data = await getJSON(`/api/search/suggestion?q=${encodeURIComponent(q)}`);
  return data.items || [];
}

// 推荐流（推荐窗口）：/api/recommend?session=...&page=...
// 后端 RecommendationService：同一 session 私有排序，必须按 1→2→3 顺序翻页，
// 每页 24 条 { id, title, cover, description, badge, tags, contentType, source }
export async function fetchRecommendations(session, page = 1) {
  return getJSON(
    `/api/recommend?session=${encodeURIComponent(session)}&page=${page}`,
    { retries: 1 }
  );
}

// 详情页：/api/series/:id
// 返回 { id, title, cover, description, badge, tags,
//        episodes[{id,title,number}],
//        social{ rating, ratingCount, likeCount, favoriteCount, hotScore{score,text},
//                reviews{ total, items[{id,createdAt,diggCount,rating,userName,userAvatar,content}] } },
//        related[{id,title,cover,description,badge,tags}],  // 官方「相关短剧」
//        hot[...],                                          // 官方「热门短剧」
//        celebrities[{id,name,avatar,role}], episodeRightText, payType,
//        episodeCount, accessibleEpisodeCount, seriesStatus }
export async function fetchSeries(id) {
  return getJSON(`/api/series/${encodeURIComponent(id)}`);
}

// ---------- 详情页分块端点（各区块独立请求、独立渲染，互不等待） ----------

// 前端会话级缓存：core/episodes/related 命中即同步返回，
// 返回/前进/再次进入同一详情页时零骨架、零网络往返（后端缓存之外的第二层）。
const DETAIL_CACHE_TTL = 5 * 60 * 1000;
const detailCache = new Map(); // `${kind}:${id}` -> { time, value }
function detailCacheGet(kind, id) {
  const hit = detailCache.get(`${kind}:${id}`);
  if (!hit) return null;
  if (Date.now() - hit.time > DETAIL_CACHE_TTL) { detailCache.delete(`${kind}:${id}`); return null; }
  return hit.value;
}
function detailCacheSet(kind, id, value) {
  // 简单容量守护：超过 60 条时清理过期项（会话内浏览量级很小）
  if (detailCache.size > 60) {
    for (const [k, v] of detailCache) if (Date.now() - v.time > DETAIL_CACHE_TTL) detailCache.delete(k);
  }
  detailCache.set(`${kind}:${id}`, { time: Date.now(), value });
}
export const peekSeriesCore = (id) => detailCacheGet('core', String(id));
export const peekSeriesEpisodes = (id) => detailCacheGet('episodes', String(id));
export const peekSeriesRelated = (id) => detailCacheGet('related', String(id));
export function bustDetailCache(id) {
  for (const kind of ['core', 'episodes', 'related']) detailCache.delete(`${kind}:${id}`);
}

// hover 意图预取：卡片 mouseenter 120ms 防抖后静默预热 core/episodes/related，
// 点击时后端缓存已暖 → hero 即时渲染。全局并发上限 2，尽力而为不打扰主流程。
// 分集回来后再顺手预热「第 1 集清晰度」：播放窗口打开时 /qualities 已在途/已缓存。
const prefetchTimers = new Map();
const prefetchActive = new Set();
export function prefetchDetail(id) {
  id = String(id || '');
  if (!/^\d+$/.test(id)) return;
  if (detailCacheGet('core', id) && detailCacheGet('episodes', id)) return;
  if (prefetchTimers.has(id) || prefetchActive.has(id)) return;
  prefetchTimers.set(id, setTimeout(() => {
    prefetchTimers.delete(id);
    if (detailCacheGet('core', id) && detailCacheGet('episodes', id)) return;
    if (prefetchActive.size >= 2) return;
    prefetchActive.add(id);
    Promise.allSettled([
      fetchSeriesCore(id),
      fetchSeriesEpisodes(id).then((d) => {
        const first = Array.isArray(d?.episodes) && d.episodes[0] && d.episodes[0].id;
        if (first) prefetchQualities(first);
      }),
      fetchSeriesRelated(id),
    ]).finally(() => prefetchActive.delete(id));
  }, 120));
}
export function cancelPrefetch(id) {
  id = String(id || '');
  const timer = prefetchTimers.get(id);
  if (timer) { clearTimeout(timer); prefetchTimers.delete(id); }
}

// hero 核心：仅 SSR 数据（封面/标题/热度/评分/标签/荣誉/演员/简介/集数文案），
// 不含分集与推荐，后端页面缓存命中时≈即时返回
export async function fetchSeriesCore(id) {
  const hit = detailCacheGet('core', String(id));
  if (hit) return hit;
  const data = await getJSON(`/api/series/${encodeURIComponent(id)}/core`);
  detailCacheSet('core', String(id), data);
  return data;
}

// 全量分集：openhongguo 签名接口（SSR 兜底），后端 10min 结果缓存
// 返回 { episodes[{id,title,number}], episodeCount, source }
export async function fetchSeriesEpisodes(id) {
  const hit = detailCacheGet('episodes', String(id));
  if (hit) return hit;
  const data = await getJSON(`/api/series/${encodeURIComponent(id)}/episodes`);
  detailCacheSet('episodes', String(id), data);
  return data;
}

// 热评分页：官网评论接口代理（scope=series），count 上限 30
// 返回 { total, items[{id,createdAt,diggCount,replyCount,rating,userName,userAvatar,content}],
//        nextOffset, hasMore }
// fresh=true 绕过后端页缓存：上游热评流每次请求重排，补扫轮需新鲜样本
export async function fetchSeriesReviews(id, offset = 0, count = 30, fresh = false) {
  return getJSON(
    `/api/series/${encodeURIComponent(id)}/reviews?offset=${offset}&count=${count}${fresh ? '&fresh=1' : ''}`
  );
}

// 相关短剧：SSR mergeLoaderData（后端负缓存守护，无推荐剧不再每次重抓）
// 返回 { related[], hot[] }
export async function fetchSeriesRelated(id) {
  const hit = detailCacheGet('related', String(id));
  if (hit) return hit;
  const data = await getJSON(`/api/series/${encodeURIComponent(id)}/related-list`);
  detailCacheSet('related', String(id), data);
  return data;
}

// 演员详情：/api/characters/:id
// 返回 { id, name, avatar, role, description, gender, isBlueVip, hasRegistered,
//        followCount, fansCount, diggedCount, items[{id,title,cover,description,badge,tags,heatText,heatScore}] }
export async function fetchCharacter(id) {
  return getJSON(`/api/characters/${encodeURIComponent(id)}`);
}

// 单集清晰度列表：/api/episodes/:id/qualities
// 返回 { episodeId, defaultQuality, qualities:[{key,label,qualityNum,codec,rawKey,isDefault}] }
// 会话级缓存 + 在途去重：详情页/播放页 hover、点击时先 prefetchQualities，进播放页直接命中。
const QUALITIES_TTL = 10 * 60 * 1000;
const qualitiesCache = new Map(); // episodeId -> { time, value }
const qualitiesInflight = new Map();
function qualitiesCacheSet(id, value) {
  if (qualitiesCache.size > 64) {
    for (const [k, v] of qualitiesCache) if (Date.now() - v.time > QUALITIES_TTL) qualitiesCache.delete(k);
    if (qualitiesCache.size > 64) qualitiesCache.delete(qualitiesCache.keys().next().value);
  }
  qualitiesCache.set(id, { time: Date.now(), value });
}
export async function fetchQualities(episodeId) {
  const k = String(episodeId);
  const hit = qualitiesCache.get(k);
  if (hit && Date.now() - hit.time < QUALITIES_TTL) return hit.value;
  if (qualitiesInflight.has(k)) return qualitiesInflight.get(k);
  const p = getJSON(`/api/episodes/${encodeURIComponent(k)}/qualities`)
    .then((data) => {
      qualitiesCacheSet(k, data);
      return data;
    })
    .finally(() => {
      qualitiesInflight.delete(k);
    });
  qualitiesInflight.set(k, p);
  return p;
}
// 静默预热单集清晰度（hover / 点击播放、切集 hover 时调用；失败忽略）
export function prefetchQualities(episodeId) {
  if (!episodeId) return;
  fetchQualities(episodeId).catch(() => {});
}

// 单集流媒体地址（直接返回可塞入 <video src> 的相对/绝对路径）
// 后端 /api/episodes/:id/play 返回 { path, contentType }；stream 接口支持 Range。
export function streamUrl(episodeId, quality = '1080P', seriesId) {
  const q = encodeURIComponent(quality);
  const s = seriesId ? `&seriesId=${encodeURIComponent(seriesId)}` : '';
  return `${API_BASE}/api/episodes/${encodeURIComponent(episodeId)}/stream?quality=${q}${s}`;
}

// ---------- 播放页互动/弹幕端点（官网公开 API 代理，匿名可用） ----------

// 弹幕时间窗：/api/episodes/:vid/danmaku?seriesId=&start=&end=&duration=&cursor=
// 返回 { items[{id,content,offsetMs}], hasMore, nextCursor, nextQueryTimeMs }
// 实时内容不做会话缓存（后端 30s 短缓存吸收重复窗口）。
export async function fetchEpisodeDanmaku(seriesId, episodeId, { start = 0, end = 60, duration = 0, cursor = '' } = {}) {
  const p = new URLSearchParams({
    seriesId: String(seriesId),
    start: String(Math.floor(start)),
    end: String(Math.floor(end)),
    duration: String(Math.floor(duration)),
  });
  if (cursor) p.set('cursor', cursor);
  return getJSON(`/api/episodes/${encodeURIComponent(episodeId)}/danmaku?${p}`, { retries: 1 });
}

// 本集评论分页：/api/episodes/:vid/comments?seriesId=&offset=&count=
// 返回 { total, items[{id,createdAt,diggCount,replyCount,rating,userName,userAvatar,content}],
//        nextOffset, hasMore }（后端 5min 页缓存）
export async function fetchEpisodeComments(seriesId, episodeId, offset = 0, count = 20) {
  return getJSON(
    `/api/episodes/${encodeURIComponent(episodeId)}/comments?seriesId=${encodeURIComponent(seriesId)}&offset=${offset}&count=${count}`
  );
}

// 评论回复分页：/api/episodes/:vid/comments/:commentId/replies?seriesId=&offset=&count=
// 返回 { total, items[{id,createdAt,diggCount,replyCount,userName,userAvatar,content}],
//        nextOffset, hasMore }（后端 5min 页缓存 + 在途去重）
export async function fetchCommentReplies(seriesId, episodeId, commentId, offset = 0, count = 20) {
  return getJSON(
    `/api/episodes/${encodeURIComponent(episodeId)}/comments/${encodeURIComponent(commentId)}/replies?seriesId=${encodeURIComponent(seriesId)}&offset=${offset}&count=${count}`
  );
}

// 单集社交计数：/api/episodes/:vid/social?seriesId=
// 返回 { favoriteCount, rating, ratingCount, likeCount, reviewCount }
// 会话级缓存 5min（切集来回不重复请求；后端另有 10min SSR 缓存）。
export async function fetchEpisodeSocial(seriesId, episodeId) {
  const key = `epsocial:${episodeId}`;
  const hit = detailCacheGet(key, String(seriesId));
  if (hit) return hit;
  const data = await getJSON(
    `/api/episodes/${encodeURIComponent(episodeId)}/social?seriesId=${encodeURIComponent(seriesId)}`
  );
  detailCacheSet(key, String(seriesId), data);
  return data;
}

// ---------- 互动写操作（走官方 App 接口，真写账号） ----------
// 未登录统一返回 { ok:false, code:'NOT_LOGIN' }，由调用方经 auth.requireLogin 触发登录提示。
// 写操作不做自动重试：点赞/收藏是幂等的状态写入，重试会放大风控概率。
import { isLoggedIn } from './auth.js';

export async function toggleSeriesFavorite(seriesId, add) {
  if (!isLoggedIn()) return { ok: false, code: 'NOT_LOGIN' };
  return requestJSON('/api/account/favorite', {
    method: 'POST',
    body: { seriesId: String(seriesId), add: Boolean(add) },
    retries: 0,
  });
}

export async function toggleEpisodeLike(vid, add) {
  if (!isLoggedIn()) return { ok: false, code: 'NOT_LOGIN' };
  return requestJSON('/api/account/like', {
    method: 'POST',
    body: { vid: String(vid), add: Boolean(add) },
    retries: 0,
  });
}

export async function submitEpisodeComment(seriesId, vid, content) {
  if (!isLoggedIn()) return { ok: false, code: 'NOT_LOGIN' };
  return requestJSON('/api/account/comment', {
    method: 'POST',
    body: { seriesId: String(seriesId), vid: String(vid), content: String(content) },
    retries: 0,
  });
}

// 回复某条评论：官方 App 回复端点对本账号不可用（103008），走主评论通道并带 reply_to_comment_id；
// 回复会作为本集评论发布，前端把它挂到被回复的评论下并标注「审核中」。
export async function submitEpisodeCommentReply(seriesId, vid, content, commentId) {
  if (!isLoggedIn()) return { ok: false, code: 'NOT_LOGIN' };
  return requestJSON('/api/account/comment', {
    method: 'POST',
    body: {
      seriesId: String(seriesId),
      vid: String(vid),
      content: String(content),
      replyTo: String(commentId),
    },
    retries: 0,
  });
}

// 发弹幕：与评论同一官方端点，字段换成弹幕通道（data_type=20 / commit_source=1500）。
// offsetMs 为当前播放位置的毫秒值；正文上限 50 字。写操作同样不自动重试。
export async function submitDanmaku(seriesId, vid, content, offsetMs, durationMs) {
  if (!isLoggedIn()) return { ok: false, code: 'NOT_LOGIN' };
  return requestJSON('/api/account/danmaku', {
    method: 'POST',
    body: {
      seriesId: String(seriesId),
      vid: String(vid),
      content: String(content),
      offsetMs: Math.max(0, Math.round(Number(offsetMs) || 0)),
      durationMs: Math.max(0, Math.round(Number(durationMs) || 0)),
    },
    retries: 0,
  });
}

// ---------- 登录后账号数据（收藏 / 点赞 / 观看历史 / 概览） ----------
// 后端对三个列表有 60s 结果缓存 + 在途去重，所以切页签/来回进退都近乎免费。
// fresh=true：手动刷新时绕过这层缓存（后端连同红果号一起重拉），拿手机端刚改过的数据。
const withFresh = (path, fresh) => path + (fresh ? '?fresh=1' : '');

export async function fetchAccountOverview({ fresh = false } = {}) {
  if (!isLoggedIn()) return { loggedIn: false };
  return getJSON(withFresh('/api/account/overview', fresh));
}

// 官方「我关注的用户」（红果 App 账号接口，走 /reading/user/follow/more_users）
export async function fetchAccountFollowedActors({ fresh = false } = {}) {
  if (!isLoggedIn()) return { items: [], total: 0 };
  return getJSON(withFresh('/api/account/actors/followed', fresh));
}

export async function fetchAccountFavorites({ fresh = false } = {}) {
  if (!isLoggedIn()) return { items: [], total: 0 };
  return getJSON(withFresh('/api/account/favorites', fresh));
}

export async function fetchAccountLikes({ fresh = false } = {}) {
  if (!isLoggedIn()) return { items: [], total: 0 };
  return getJSON(withFresh('/api/account/likes', fresh));
}

export async function fetchAccountHistory({ fresh = false } = {}) {
  if (!isLoggedIn()) return { items: [], total: 0 };
  return getJSON(withFresh('/api/account/history', fresh));
}

// 播放进度同步到官方账号（write_mode=1，同时进「观看历史」）。
// 单位毫秒在 service 里换算；episodeIndex 从 1 起。失败静默，不影响播放。
export function reportAccountProgress({ seriesId, vid, episodeIndex, positionSec, durationSec, episodeCount }) {
  if (!isLoggedIn()) return Promise.resolve(null);
  return requestJSON('/api/account/progress', {
    method: 'POST',
    body: {
      seriesId: String(seriesId),
      vid: String(vid),
      episodeIndex: Number(episodeIndex) || 0,
      positionSec: Number(positionSec) || 0,
      durationSec: Number(durationSec) || 0,
      episodeCount: Number(episodeCount) || 0,
    },
    retries: 0,
  }).catch(() => null);
}
