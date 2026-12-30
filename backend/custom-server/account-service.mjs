// 登录后账号互动：收藏 / 点赞 / 评论（官方 App 接口真写），以及收藏、点赞、观看历史列表。
// 协议来源：
//   - 收藏：/reading/bookapi/bookshelf/video/update/v1/（N3urda/hongguoTV CloudAccount.kt）
//   - 点赞：/reading/ugc/action/set/v1/（action_type 3 赞 / 4 取消，object_type 6 = 短剧视频）
//   - 评论：/novel/commentapi/comment/add/v1/（api5-normal-sinfonlineb，评论签名族）
//   - 写操作必须使用「服务端注册过的设备身份」；公共设备号会被风控拒绝（101144 / 101042）。
import { createRequire } from "node:module";
import { signedAccountRequest } from "./vendor/hgapp/passport-sign.mjs";
import { getDeviceIdentity } from "./device-identity.mjs";
import { provider as webProvider } from "../server/provider.mjs";

const require = createRequire(import.meta.url);
const commentSign = require("./vendor/hgapp/comment-sign.cjs");

const COMMENT_HOST = "api5-normal-sinfonlineb.fqnovel.com";
const COMMENT_UA =
  "com.phoenix.read/73532 (Linux; U; Android 12; zh_CN_#Hans; PGT-AN10; Build/V417IR;tt-ok/3.12.13.20)";

class AccountError extends Error {
  constructor(message, { code = "ACCOUNT_ERROR", status = 502, upstreamCode = 0 } = {}) {
    super(message);
    this.code = code;
    this.status = status;
    this.upstreamCode = upstreamCode;
  }
}

function normalizeId(value) {
  const text = String(value == null ? "" : value);
  return /^\d{1,30}$/.test(text) ? text : "";
}

// 收藏（video_shelf_info）与点赞（mixed_data_list）的字段层级不同：
//   收藏：row.video_data 只给 vid/series_id，标题与封面在 row.series_title / row.series_cover_url；
//   点赞：row.video_data.title 实际是剧集简介，真标题在 row.video_data.video_detail.series_title，
//         封面在 video_detail.series_cover。
function pickVideo(row) {
  const video = row?.video_data && typeof row.video_data === "object" ? row.video_data : row || {};
  const detail = video.video_detail && typeof video.video_detail === "object" ? video.video_detail : {};
  return {
    seriesId: String(video.series_id || detail.series_id || row?.book_id || ""),
    vid: String(video.vid || row?.object_id || ""),
    // thumb_uri：App 下发的封面原图路径（novel-pic/xxx），可免签名拼 CDN 缩略图，
    // 是绕开「HEIC 封面只能靠官网详情页 SSR 换算」的关键字段。没有时才退回 SSR。
    thumbUri: String(detail.thumb_uri || video.thumb_uri || row?.thumb_uri || ""),
    title: String(
      detail.series_title || video.series_title || row?.series_title || row?.book_name ||
        video.title || row?.title || "",
    ),
    cover: String(
      detail.series_cover || row?.series_cover_url || video.series_cover || video.cover || "",
    ),
    episodeCount: Number(detail.episode_cnt || video.episode_cnt) || 0,
    episodeIndex: Number(video.vid_index) || 0,
    lastOperateTime: Number(row?.last_operate_time || row?.modify_time || video.user_digg_timestamp_ms) || 0,
  };
}

export function createAccountService({ authService, dataDir, log = console.log }) {
  // ---------- 封面 ----------
  // App 接口下发的封面基本都是 HEIC（~tplv-*.heic），Chromium 解不了。旧实现只能逐条抓
  // 一次官网详情页 SSR 换封面：单条 ~1.4s、4 条一批串行，46 条历史 ≈ 16s，缓存只有 10min，
  // 一过期就重来 —— 这就是「我的」页第一次加载特别慢的真正原因（接口本身只 200-300ms）。
  // 改用条目自带的 thumb_uri 直接拼 CDN 缩略图：免签名、免 SSR、360 宽 JPEG（≈43KB）。
  //   实测 46/46 命中、平均 43KB（原签名 HEIC 90–150KB 且渲染不出来）。
  // 只有连 thumb_uri 都没有的条目才退回 SSR，并保留 10min 内存缓存。
  const COVER_WIDTH = 360; // 卡片封面 150px 宽 3:4，2x DPR ≈ 336px
  const coverFromUri = (uri, width = COVER_WIDTH) => {
    const u = String(uri || "").trim();
    if (/^https?:/i.test(u) || !/^novel-pic\/[0-9a-z._-]+/i.test(u)) return "";
    return `https://p3-novel.byteimg.com/img/${u}~tplv-shrink:${width}:0.image`;
  };
  // 原图兜底：缩略图模板偶发 403/缺图时，前端 onError 换这一张（体积大但一定能渲染）
  const originFromUri = (uri) => {
    const u = String(uri || "").trim();
    if (/^https?:/i.test(u) || !/^novel-pic\/[0-9a-z._-]+/i.test(u)) return "";
    return `https://p3-novel.byteimg.com/origin/${u}`;
  };
  const renderable = (url) => {
    const u = String(url || "");
    return Boolean(u) && !/\.heic(\?|$)/i.test(u);
  };

  // SSR 兜底：仅剩真正拿不到 thumb_uri 的条目（实测极少），10min 缓存 + 并发 6
  const coverCache = new Map();
  const COVER_TTL = 10 * 60 * 1000;
  const ssrCover = async (seriesId, original) => {
    const raw = String(original || "");
    if (renderable(raw)) return raw;
    const key = String(seriesId || "");
    if (!/^\d{6,30}$/.test(key)) return "";
    const hit = coverCache.get(key);
    if (hit && Date.now() - hit.at < COVER_TTL) return hit.cover || "";
    try {
      const detail = await webProvider.detailCore(key, {});
      const cover = String(detail?.cover || "");
      coverCache.set(key, { cover, at: Date.now() });
      if (coverCache.size > 200) coverCache.delete(coverCache.keys().next().value);
      return cover || "";
    } catch (error) {
      log(`[account] 封面 SSR 兜底失败 ${key}: ${error.message}`);
      coverCache.set(key, { cover: "", at: Date.now() });
      return "";
    }
  };

  // 批量拿 thumb_uri（一次 multi-detail，约 100–250ms，替代 N 次 SSR）
  const fetchThumbUris = async (ids) => {
    const out = new Map();
    const list = [...new Set((ids || []).map(String).filter((id) => /^\d{6,30}$/.test(id)))].slice(0, 50);
    if (!list.length) return out;
    try {
      const detail = await appJson("/reading/bookapi/multi-detail/v1/", {
        values: { book_id: list.join(","), book_type: "2" },
      });
      const rows = Array.isArray(detail) ? detail : Array.isArray(detail?.data) ? detail.data : [];
      for (const row of rows) {
        const id = String(row.book_id || row.series_id || "");
        const uri = String(row.thumb_uri || "");
        if (id && /^novel-pic\//i.test(uri)) out.set(id, uri);
      }
    } catch (error) {
      log(`[account] 封面 uri 批量补全失败: ${error.message}`);
    }
    return out;
  };

  // 统一封面出口：可渲染的签名封面 → thumb_uri 缩略图 → 批量补 uri → SSR 兜底
  const resolveCovers = async (items) => {
    const missing = items.filter((row) => !renderable(row.cover) && !coverFromUri(row.thumbUri));
    const thumbs = missing.length ? await fetchThumbUris(missing.map((row) => row.seriesId)) : new Map();
    const out = [];
    for (const row of items) {
      let cover = renderable(row.cover) ? String(row.cover) : "";
      const uri = String(row.thumbUri || "") || thumbs.get(String(row.seriesId)) || "";
      if (!cover) cover = coverFromUri(uri);
      if (!cover) cover = await ssrCover(row.seriesId, row.cover);
      const fallback = cover && uri ? originFromUri(uri) : "";
      out.push({ ...row, cover, ...(fallback ? { coverFallback: fallback } : {}) });
    }
    return out;
  };

  const requireState = () => {
    const state = authService.state();
    if (!state?.loggedIn || !authService.cookies?.sessionid) {
      throw new AccountError("请先登录", { code: "NOT_LOGIN", status: 401 });
    }
    return state;
  };

  const identityOf = async () => {
    const device = await getDeviceIdentity({ dataDir });
    return { device_id: device.deviceId, iid: device.iid, cdid: device.cdid, device };
  };

  const cookieHeader = async () => {
    const { device } = await identityOf();
    const session = authService.cookieHeader ? authService.cookieHeader() : "";
    return `install_id=${device.iid}; store-region=cn-bj; store-region-src=did${session ? `; ${session}` : ""}`;
  };

  async function appJson(path, { values = {}, payload = null, host = undefined, raw = false } = {}) {
    const identity = await identityOf();
    const signed = signedAccountRequest(path, values, identity, { payload: payload ? JSON.stringify(payload) : null, host });
    const cookie = await cookieHeader();
    const res = await fetch(signed.url, {
      method: payload ? "POST" : "GET",
      headers: { ...signed.headers, Cookie: cookie },
      body: payload ? signed.body : undefined,
      signal: AbortSignal.timeout(15000),
    });
    const text = await res.text();
    let json = null;
    try {
      json = JSON.parse(text);
    } catch (_) {
      throw new AccountError(`账号接口返回异常（HTTP ${res.status}）`, { code: "ACCOUNT_BAD_RESPONSE" });
    }
    if (Number(json?.code) !== 0) {
      const code = Number(json?.code) || 0;
      throw new AccountError(json?.message || `账号接口错误（${code}）`, {
        code: code === 101144 || code === 101042 || code === 101046 ? "UPSTREAM_REJECTED" : "ACCOUNT_ERROR",
        status: 502,
        upstreamCode: code,
      });
    }
    // 注意：部分接口把结果放在顶层（如 read_progress 的 video_data），且 data 为空数组，
    // 因此需要原样返回 JSON 的场景用 raw 选项。
    return raw ? json : (json?.data ?? json);
  }

  // 评论接口族（api5-normal-sinfonlineb）：独立签名，body 参与 X-Gorgon/X-Argus
  async function commentCall(path, payload, { extraHeaders = null } = {}) {
    const identity = await identityOf();
    const body = Buffer.from(JSON.stringify(payload));
    const stampMs = Date.now();
    const query = commentSign.buildQuery({ stampMs, deviceId: identity.device_id, installId: identity.iid });
    const headers = {
      ...commentSign.signCommentHeaders({
        rawQuery: query,
        stamp: Math.floor(stampMs / 1000),
        nonce: require("node:crypto").randomBytes(11),
        body,
      }),
      "User-Agent": COMMENT_UA,
      Accept: "application/json",
      "Content-Type": "application/json; charset=utf-8",
      "comment-source": "4",
      "server-channel": "18",
      "X-SS-DP": "8662",
      "X-SS-STUB": commentSign.md5(body).toString("hex").toUpperCase(),
      ...(extraHeaders || {}),
      Cookie: await cookieHeader(),
    };
    const res = await fetch(`https://${COMMENT_HOST}${path}?${query}`, {
      method: "POST",
      headers,
      body,
      signal: AbortSignal.timeout(15000),
    });
    const text = await res.text();
    let json = null;
    try {
      json = JSON.parse(text);
    } catch (_) {
      throw new AccountError(`评论接口返回异常（HTTP ${res.status}）`, { code: "ACCOUNT_BAD_RESPONSE" });
    }
    if (Number(json?.code) !== 0) {
      const code = Number(json?.code) || 0;
      throw new AccountError(json?.BaseResp?.StatusMessage || json?.message || `评论操作失败（${code}）`, {
        code: code === 103001 ? "BAD_INPUT" : "UPSTREAM_REJECTED",
        status: code === 103001 ? 400 : 502,
        upstreamCode: code,
      });
    }
    return json?.data || {};
  }

  // 列表结果缓存 60s + 在途去重：进「我的」时概览（收藏+点赞+红果号）与页签列表同时发，
  // 旧实现会把同一份收藏请求两遍、封面换算也跑两遍。写操作后按 key 失效。
  const LIST_TTL = 60 * 1000;
  const listCache = new Map();
  const listInflight = new Map();
  let selfRelationCache = null; // 本人粉丝/获赞，60s 缓存
  const memoList = (key, fresh, produce) => {
    if (!fresh) {
      const hit = listCache.get(key);
      if (hit && Date.now() - hit.at < LIST_TTL) return Promise.resolve(hit.value);
      const pending = listInflight.get(key);
      if (pending) return pending;
    }
    const task = produce()
      .then((value) => {
        listCache.set(key, { at: Date.now(), value });
        return value;
      })
      .finally(() => {
        if (listInflight.get(key) === task) listInflight.delete(key);
      });
    if (!fresh) listInflight.set(key, task);
    return task;
  };
  const invalidateList = (key) => {
    listCache.delete(key);
  };
  // 换账号 / 退出登录后必须整清：列表、在途请求、本人粉丝获赞都是「按当前 cookie」算出来的，
  // 不清就会拿上一个账号的数据继续展示（退出后页面不变、重新登录要手动刷新，就是这个原因）。
  const invalidateAll = () => {
    listCache.clear();
    listInflight.clear();
    selfRelationCache = null;
  };

  async function listFavorites({ fresh = false } = {}) {
    return memoList("favorites", fresh, async () => {
      const data = await appJson("/reading/bookapi/bookshelf/video/info/v1/");
      const rows = Array.isArray(data?.video_shelf_info) ? data.video_shelf_info : [];
      const items = rows.map(pickVideo).filter((row) => row.seriesId);
      return {
        items: await resolveCovers(items),
        total: rows.length,
        maxCount: Number(data?.max_bookshelf_cnt) || 0,
      };
    });
  }

  async function favoriteState(seriesId) {
    // 写后回读必须绕缓存，否则会把失效前的旧列表当成结果
    const list = await listFavorites({ fresh: true });
    return list.items.some((row) => row.seriesId === String(seriesId));
  }

  async function setFavorite(seriesId, add) {
    requireState();
    const id = normalizeId(seriesId);
    if (!id) throw new AccountError("剧集编号无效", { code: "BAD_INPUT", status: 400 });
    const entry = {
      book_id: id,
      book_type: 2,
      modify_time: Date.now(),
      video_shelf_operate_type: add ? 0 : 1,
    };
    if (!add) entry.group_name = "";
    const payload = { is_cancelled: false, update_bookshelf_video_list: [entry] };
    if (add) {
      payload.shark_extra = {
        enter_from: "MainFragmentActivity",
        previous_page: "",
        page_list: "MainFragmentActivity",
        is_active_behavior: "true",
        inactive_type: "0",
      };
    }
    await appJson("/reading/bookapi/bookshelf/video/update/v1/", { payload });
    invalidateList("favorites");
    // 上游 code=0 只代表「收到」，必须回读确认（取消收藏幂等返回 0，不能据此判断）
    const favorited = await favoriteState(id);
    return { favorited, seriesId: id };
  }

  async function listLikes({ fresh = false } = {}) {
    return memoList("likes", fresh, async () => {
      const data = await appJson("/reading/ugc/action/mget/v1/", {
        values: { action_type: "3", object_type_list: "6,15,10", count: "50", offset: "0" },
      });
      const rows = Array.isArray(data?.mixed_data_list) ? data.mixed_data_list : [];
      const items = rows.map(pickVideo).filter((row) => row.vid);
      return { items: await resolveCovers(items), total: Number(data?.count) || rows.length };
    });
  }

  async function likeState(vid) {
    const list = await listLikes({ fresh: true });
    return list.items.some((row) => row.vid === String(vid));
  }

  async function setLike(vid, add) {
    requireState();
    const id = normalizeId(vid);
    if (!id) throw new AccountError("视频编号无效（该集缺少官方数字 vid，请先刷新分集）", { code: "BAD_INPUT", status: 400 });
    await appJson("/reading/ugc/action/set/v1/", {
      payload: { action_type: add ? 3 : 4, object_type: 6, object_id: id },
    });
    invalidateList("likes");
    const liked = await likeState(id);
    return { liked, vid: id };
  }

  async function listHistory({ fresh = false } = {}) {
    return memoList("history", fresh, async () => {
      const json = await appJson("/reading/bookapi/read_progress/list/v1/", {
        values: { book_types: "2", limit: "50" },
        raw: true,
      });
      const rows = Array.isArray(json?.video_data)
        ? json.video_data
        : Array.isArray(json?.data)
          ? json.data
          : [];
      const progress = rows
        .map((row) => {
          const video = row?.video_data && typeof row.video_data === "object" ? row.video_data : row || {};
          return {
            seriesId: String(video.series_id || row?.book_id || ""),
            vid: String(video.vid || row?.item_id || ""),
            episodeIndex: Number(video.vid_index || row?.vid_index) || 0,
            episodeCount: Number(video.episode_count || video.episode_cnt) || 0,
            progress: Number(row?.current_play_time || row?.progress || row?.read_progress || 0) || 0,
            duration: Number(row?.current_total_time || row?.duration) || 0,
            updatedAt: Number(row?.last_watch_time || row?.update_time || row?.read_timestamp_ms) || 0,
          };
        })
        .filter((row) => row.seriesId);
      if (!progress.length) return { items: [], total: 0 };
      // 用官方批次详情补标题/封面/thumb_uri（失败不影响主列表；封面靠 thumb_uri 拼 CDN，不再走 SSR）
      const ids = [...new Set(progress.map((row) => row.seriesId))].slice(0, 50);
      const meta = new Map();
      try {
        const detail = await appJson("/reading/bookapi/multi-detail/v1/", {
          values: { book_id: ids.join(","), book_type: "2" },
        });
        const list = Array.isArray(detail) ? detail : Array.isArray(detail?.data) ? detail.data : [];
        for (const row of list) {
          meta.set(String(row.book_id || row.series_id), {
            title: String(row.book_name || row.title || ""),
            cover: String(row.thumb_url || row.cover || ""),
            thumbUri: String(row.thumb_uri || ""),
            episodeCount: Number(row.episode_cnt) || 0,
          });
        }
      } catch (error) {
        log(`[account] 历史剧集资料补全失败: ${error.message}`);
      }
      const items = await resolveCovers(
        progress.map((row) => {
          const metaRow = meta.get(row.seriesId) || {};
          return {
            ...row,
            ...metaRow,
            // 详情补全没给集数时保留进度里的真实集数
            episodeCount: metaRow.episodeCount || row.episodeCount,
          };
        }),
      );
      return { items, total: progress.length };
    });
  }

  // 播放进度上报：read_progress/upload/v1/，write_mode=1 同时写进度与「观看历史」（官方 App 可见）。
  // 字段名与单位必须精确：毫秒、vid_index 从 1 起、book_id/item_id 用字符串防 19 位精度丢失；
  // 用 series_id/vid 等错误键名会假成功 code=0 但实际不写。
  async function reportProgress({ seriesId, vid, episodeIndex, positionSec, durationSec, episodeCount }) {
    requireState();
    const bookId = normalizeId(seriesId);
    const itemId = normalizeId(vid);
    const index = Number(episodeIndex);
    if (!bookId || !itemId || !Number.isInteger(index) || index < 1) {
      throw new AccountError("播放上报参数无效", { code: "BAD_INPUT", status: 400 });
    }
    const posMs = Math.max(0, Math.round((Number(positionSec) || 0) * 1000));
    const totalMs = Math.max(0, Math.round((Number(durationSec) || 0) * 1000));
    const rate = totalMs > 0 ? Math.min(1, posMs / totalMs).toFixed(4) : "0";
    const book = {
      book_id: bookId,
      item_id: itemId,
      vid_index: index,
      current_play_time: posMs,
      current_total_time: totalMs,
      read_timestamp_ms: Date.now(),
      book_type: 2,
      progress_rate: rate,
      player_cumulative_total_duration: posMs,
    };
    const count = Number(episodeCount);
    if (Number.isInteger(count) && count > 0) book.episode_count = count;
    await appJson("/reading/bookapi/read_progress/upload/v1/", {
      payload: { books: [book], write_mode: 1 },
    });
    // 进度上报同时写「观看历史」：失效历史列表缓存，回「我的」立即可见刚看的那一集
    invalidateList("history");
    return { synced: true, seriesId: bookId, vid: itemId, progress: posMs, duration: totalMs };
  }

  async function postComment(seriesId, vid, text, { replyTo = null } = {}) {
    requireState();
    const content = String(text || "").trim();
    if (!content) throw new AccountError("评论内容不能为空", { code: "BAD_INPUT", status: 400 });
    if (content.length > 500) throw new AccountError("评论最多 500 字", { code: "BAD_INPUT", status: 400 });
    const gid = normalizeId(vid);
    const sid = normalizeId(seriesId);
    const replyToId = replyTo ? normalizeId(replyTo) : "";
    if (!gid || !sid) throw new AccountError("缺少有效的剧集/视频编号", { code: "BAD_INPUT", status: 400 });

    const data = await commentCall("/novel/commentapi/comment/add/v1/", {
      aid: 8662,
      group_id: gid,
      group_type: 30,
      data_type: 4,
      commit_source: 3,
      text: content,
      // 回复：官方 App 的回复走独立的 reply/add，但该端点对本账号返回 103008「无社区功能」，
      // 只能把回复挂到主评论通道。这里带上 reply_to_comment_id：服务端当前会忽略未知字段，
      // 回复会作为本集评论发布；前端据 replyTo 在本地挂到被回复的评论下并标注「审核中」。
      ...(replyToId ? { reply_to_comment_id: replyToId } : {}),
      business_param: {
        book_id: sid,
        ignore_urge_rule: false,
        offset: 0,
        text_feature: {},
        has_aigc_content: false,
        preset_text_id: "",
        log_extra: {},
      },
    });
    const info = data.comment_info && typeof data.comment_info === "object" ? data.comment_info : data;
    const id = String(info.comment_id || info.comment_id_str || info.cid || data.comment_id || "");
    const status = Number(info?.common?.status);
    return {
      id,
      content,
      createdAt: Math.floor(Date.now() / 1000),
      replyTo: replyToId || null,
      // status=1 已公开可见；其余（如 2）进入审核，官方列表暂不展示
      status: Number.isFinite(status) ? status : null,
    };
  }

  // 发弹幕：与评论同一个 comment/add 端点，只换业务字段（协议见 hgplus 的
  // phone_account_social.py make_body）：
  //   data_type=20 / commit_source=1500（评论是 4/3）、group_type=30、group_id=vid、
  //   business_param = { book_id: seriesId, ignore_urge_rule:false, offset: 毫秒 }
  // 弹幕正文上限 50 字；播放位置必须落在本集时长内（上游不校验，这里按前端传来校验）。
  // 实测：code=0、service_id=20、status=2（审核中），审核通过前不进公开弹幕流。
  async function postDanmaku(seriesId, vid, text, offsetMs, durationMs) {
    requireState();
    const content = String(text || "").trim();
    if (!content) throw new AccountError("弹幕内容不能为空", { code: "BAD_INPUT", status: 400 });
    if (content.length > 50) throw new AccountError("弹幕最多 50 字", { code: "BAD_INPUT", status: 400 });
    const gid = normalizeId(vid);
    const sid = normalizeId(seriesId);
    if (!gid || !sid) throw new AccountError("缺少有效的剧集/视频编号", { code: "BAD_INPUT", status: 400 });
    const offset = Math.round(Number(offsetMs) || 0);
    const duration = Math.round(Number(durationMs) || 0);
    if (!Number.isFinite(offset) || offset < 0 || offset > 86400000) {
      throw new AccountError("弹幕播放位置无效", { code: "BAD_INPUT", status: 400 });
    }
    if (duration > 0 && offset >= duration) {
      throw new AccountError("弹幕播放位置超出本集范围", { code: "BAD_INPUT", status: 400 });
    }
    const data = await commentCall("/novel/commentapi/comment/add/v1/", {
      aid: 8662,
      group_id: gid,
      group_type: 30,
      data_type: 20,
      commit_source: 1500,
      text: content,
      business_param: { book_id: sid, ignore_urge_rule: false, offset },
    });
    const info = data.comment_info && typeof data.comment_info === "object" ? data.comment_info : data;
    const id = String(info.comment_id || info.comment_id_str || info.cid || data.comment_id || "");
    const status = Number(info?.common?.status);
    return {
      id,
      content,
      offsetMs: offset,
      createdAt: Math.floor(Date.now() / 1000),
      // status=1 已公开；2（实测值）= 审核中
      status: Number.isFinite(status) ? status : null,
    };
  }

  async function deleteComment(commentId) {
    requireState();
    const id = normalizeId(commentId);
    if (!id) throw new AccountError("评论编号无效", { code: "BAD_INPUT", status: 400 });
    const json = await commentCall("/novel/commentapi/comment/del/v1/", {
      comment_id: id,
      service_id: 4,
      data_type: 4,
    });
    return { deleted: true, commentId: id, raw: json };
  }

  // ===== 演员（UGC 作者）关系 =====
  // 关系读：账号接口 /reading/user/profile/get/v1/ 返回的 ugc_user.user_relation 带
  //   relation_type（1 无关系 / 2 已关注 / 3 对方关注我 / 4 互相关注）、fans_num（TA 的粉丝）、
  //   recv_digged_count（TA 的获赞）；只有带登录 Cookie 读才准（游客一律 1 / 0）。
  // 关注写：红果 App 演员页走 comment 域的 do_action（object_type=User(1)、action_type=Subscribe(25)/CancelSubscribe(26)），
  //   见 81199000/GuoDuo core/account-feed.cjs 的反编译实证；本机实测当前账号被风控挡回
  //   103012「hit shark rule」，而 https://…/reading/ugc/general/follow 对短剧账号固定 101003。
  //   因此写入失败时直接抛错，由前端退回本机台账——不静默假装写成功。
  const FOLLOWED_RELATION_TYPES = [2, 4];

  const actorIdOf = (value) => normalizeId(value);

  function pickActorRelation(json) {
    const user = json?.ugc_user || {};
    const base = user.base_info || {};
    const rel = user.user_relation || {};
    const relationType = Number(rel.relation_type) || 0;
    return {
      redId: String(base.user_id || ""),
      name: String(base.user_name || ""),
      avatar: String(base.expand_user_avatar || base.user_avatar || ""),
      intro: String(base.description || ""),
      fans: Math.max(0, Number(rel.fans_num) || 0),
      digged: Math.max(0, Number(rel.recv_digged_count) || 0),
      followedByMe: FOLLOWED_RELATION_TYPES.includes(relationType),
      canFollow: rel.can_follow !== false,
      relationType,
    };
  }

  async function actorRelation(redId) {
    requireState();
    const id = actorIdOf(redId);
    if (!id) {
      throw new AccountError("演员红果号无效", { code: "ACCOUNT_INPUT", status: 400 });
    }
    const json = await appJson("/reading/user/profile/get/v1/", { values: { user_id: id } });
    return pickActorRelation(json);
  }

  async function listFollowedActors({ fresh = false } = {}) {
    return memoList("followed-actors", fresh, async () => {
      const data = await appJson("/reading/user/follow/more_users/v1/", {
        values: { offset: "0", count: "50" },
      });
      const rows = Array.isArray(data?.user_list) ? data.user_list : [];
      const items = rows
        .map((row) => {
          const base = row?.base_info || {};
          const rel = row?.user_relation || {};
          const titles = Array.isArray(row?.user_tag?.user_title_info)
            ? row.user_tag.user_title_info.map((t) => String(t?.zh_title || "").trim()).filter(Boolean)
            : [];
          return {
            id: String(base.actor_id || base.user_id || ""),
            redId: String(base.user_id || ""),
            name: String(base.user_name || ""),
            avatar: String(base.expand_user_avatar || base.user_avatar || ""),
            intro: String(base.description || ""),
            fans: Math.max(0, Number(rel.fans_num) || 0),
            role: titles.join(" / "),
          };
        })
        .filter((row) => row.name);
      return { items, total: items.length };
    });
  }

  async function setActorFollow(redId, follow) {
    requireState();
    const id = actorIdOf(redId);
    if (!id) {
      throw new AccountError("演员红果号无效", { code: "ACCOUNT_INPUT", status: 400 });
    }
    // 参数形态照 81199000/GuoDuo 与 jackotom/hongguo-drama
    // （scripts/sdk-playback/vendor/phone_account/phone_author_follow.py）的实证实现：
    // business_param.shark_param 是风控侧要求的页面上下文，缺了必被挡；X-Reading-Request 是 App 侧每请求必带的读请求号
    await commentCall(
      "/novel/commentapi/comment/do_action/v1/",
      {
        object_id: id,
        object_type: 1,
        action_type: follow ? 25 : 26,
        aid: 8662,
        business_param: {
          shark_param: {
            enter_from: "ShortSeriesDetailActivity",
            previous_page: "MainFragmentActivity",
            page_list: "MainFragmentActivity,ShortSeriesDetailActivity",
          },
        },
      },
      {
        extraHeaders: {
          "X-Reading-Request": `${Date.now()}-${100000000 + Math.floor(Math.random() * 900000000)}`,
        },
      },
    );
    invalidateList("followed-actors");
    // 写接口对「被风控拦下但仍回 0」的情况不可信，一律回读关系确认
    try {
      const rel = await actorRelation(id);
      if (rel.followedByMe === Boolean(follow)) {
        return { followed: Boolean(follow), confirmed: true, relation: rel };
      }
    } catch (_) {
      /* 回读失败不算写失败，下面按未确认返回 */
    }
    return { followed: Boolean(follow), confirmed: false };
  }

  // 本人（读者账号）的粉丝 / 获赞。
  // 关键口径（2026-12-30 实测）：profile/get 的 user_id 必须是「短剧 UGC user_id」——
  //   本人这个号就是登录态里的 user.id（1070249615048889，也是 info.req_id）；
  //   既不是 biz_user_id（红果号 225966398968，拿它查只会得到空壳「用户22596639」），
  //   也不是 info 里那个 encode user_id。查对之后 base_info.user_name 就是本人昵称。
  async function selfRelation({ fresh = false } = {}) {
    if (!fresh) {
      const hit = selfRelationCache;
      if (hit && Date.now() - hit.at < LIST_TTL) return hit.value;
    }
    const state = requireState();
    const uid = String(state.user?.id || "").trim();
    if (!/^\d{6,30}$/.test(uid)) throw new AccountError("读不到本人 UGC 号", { code: "ACCOUNT_BAD_RESPONSE" });
    const data = await appJson("/reading/user/profile/get/v1/", { values: { user_id: uid } });
    const relation = data?.ugc_user?.user_relation || {};
    const value = {
      uid,
      name: String(data?.ugc_user?.base_info?.user_name || ""),
      // 官方对本账号这三项都返回 0（读者号未参与 UGC 统计），照实返回、不编数字
      fansCount: Number(relation.fans_num) || 0,
      diggedCount: Number(relation.recv_digged_count) || 0,
    };
    selfRelationCache = { value, at: Date.now() };
    return value;
  }

  async function overview({ fresh = false } = {}) {
    const state = requireState();
    // 粉丝/获赞先单独串行拉：和收藏/点赞/关注列表并发时上游会回 100107「network err」，
    // 先单独请求再拉列表就稳定（实测）。失败重试一次。
    let self = { status: "rejected" };
    for (let i = 0; i < 2; i += 1) {
      try {
        self = { status: "fulfilled", value: await selfRelation({ fresh: fresh || i > 0 }) };
        break;
      } catch (error) {
        self = { status: "rejected", reason: error };
        if (i === 0) await new Promise((r) => setTimeout(r, 400));
      }
    }
    if (self.status === "rejected") log(`[account] 本人粉丝/获赞读取失败: ${self.reason?.message || self.reason}`);
    const [favorites, likes, followed] = await Promise.allSettled([
      listFavorites({ fresh }),
      listLikes({ fresh }),
      listFollowedActors({ fresh }),
    ]);
    // 红果号来自 App 资料接口（biz_user_id），不是 this.user.id（那是抖音 passport uid）
    let redId = "";
    try {
      redId = authService.redId ? await authService.redId({ fresh }) : "";
    } catch (_) {
      redId = "";
    }
    return {
      loggedIn: true,
      user: state.user,
      mobile: state.mobile || "",
      redId: redId || "",
      favoriteCount: favorites.status === "fulfilled" ? favorites.value.total : null,
      likeCount: likes.status === "fulfilled" ? likes.value.total : null,
      // 关注数取官方「我关注的用户」列表实际条数（App 侧真实数据）
      followCount: followed.status === "fulfilled" ? followed.value.total : null,
      // 粉丝 / 获赞：官方 profile/get 按本人短剧 UGC 号（登录态 user.id）读出的 user_relation。
      // 本账号（网页 OAuth 读者号）官方给的是 0，照实显示 0；读不到才退 null（前端显示 —）。
      fansCount: self.status === "fulfilled" ? self.value.fansCount : null,
      diggedCount: self.status === "fulfilled" ? self.value.diggedCount : null,
      ugcUserId: self.status === "fulfilled" ? self.value.uid : "",
    };
  }

  return {
    AccountError,
    overview,
    listFavorites,
    listLikes,
    listHistory,
    favoriteState,
    likeState,
    setFavorite,
    setLike,
    reportProgress,
    postComment,
    postDanmaku,
    deleteComment,
    actorRelation,
    listFollowedActors,
    setActorFollow,
    invalidateAll,
  };
}
