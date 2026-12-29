// SPDX-License-Identifier: GPL-3.0-only
'use strict';

const os = require('node:os');
const path = require('node:path');
const axios = require('axios');
const { boundedSignal, throwIfAborted, withAbort } = require('./request-signal');
const { normalizeDownloadQuality } = require('./download-quality');
const { isPublicMediaUrl } = require('./web-media-guard');
const { normalizeCoverUrl } = require('./cover-url');

// 60s 全局限流过粗——一旦 search 被限，list/resolve 也被封 60s。
// 改为：按调用类型分别计时（search 服务端限流通常 15-30s，list/resolve 更快），
// 且在触发 ANONYMOUS_LIMITED 时先自动 resetDevice() 重试一次，仍失败才进入冷却。
const ANONYMOUS_LIMIT_COOLDOWN_MS = 5_000;
const ANONYMOUS_LIMIT_SEARCH_COOLDOWN_MS = 18_000;
const DEFAULT_SEARCH_TIMEOUT_MS = 15_000;

function isSafeHttpsMediaUrl(value) {
  if (!isPublicMediaUrl(value)) return false;
  try { return new URL(String(value)).protocol === 'https:'; } catch { return false; }
}

function profilePath() {
  try {
    const { app } = require('electron');
    return path.join(app.getPath('userData'), 'openhongguo', 'anonymous.json');
  } catch {
    const home = os.homedir() || '';
    const base = process.platform === 'win32'
      ? process.env.LOCALAPPDATA || path.join(home, 'AppData', 'Local')
      : process.platform === 'darwin'
      ? path.join(home, 'Library', 'Application Support')
      : process.env.XDG_CONFIG_HOME || path.join(home, '.config');
    return path.join(base, 'openhongguo', 'anonymous.json');
  }
}

function createLazyClient({
  loadSdk = () => import('openhongguo'),
  createTransport = axiosTransport,
  getProfilePath = profilePath,
} = {}) {
  let pending = null;
  return async () => {
    if (!pending) {
      pending = Promise.resolve()
        .then(loadSdk)
        .then(({ createClient, fileProfileStore }) => createClient({
          profile: fileProfileStore(getProfilePath()),
          transport: createTransport(),
          retryAttempts: 2,
          // 全新后端进程的首台匿名设备在 resolve/search 端点易被限流；允许自动换设备可稳定拿到播放地址
          deviceResets: 3,
          timeoutMs: 15000,
        }))
        .catch(error => {
          pending = null;
          throw error;
        });
    }
    return pending;
  };
}

const defaultClient = createLazyClient();

function axiosTransport({ request = axios, timeout = 15000 } = {}) {
  return async req => {
    const requestHeaders = { ...(req.headers || {}) };
    for (const name of Object.keys(requestHeaders)) {
      if (name.toLowerCase() === 'accept-encoding') delete requestHeaders[name];
    }
    requestHeaders['Accept-Encoding'] = 'gzip';
    const response = await request({
      method: req.method || 'GET',
      url: req.url,
      headers: requestHeaders,
      ...(req.body?.length ? { data: Buffer.from(req.body) } : {}),
      ...(req.signal ? { signal: req.signal } : {}),
      responseType: 'arraybuffer',
      responseEncoding: null,
      transformResponse: [data => data],
      decompress: false,
      maxContentLength: 8 * 1024 * 1024,
      maxRedirects: 5,
      beforeRedirect: (options, response, request) => {
        const target = response?.headers?.location
          ? new URL(response.headers.location, request?.url || req.url).href
          : `${options.protocol || ''}//${options.hostname || ''}${options.port ? `:${options.port}` : ''}${options.path || '/'}`;
        if (!isPublicMediaUrl(target)) throw Object.assign(new Error('openhongguo 重定向地址不安全'), { code: 'SECURITY_BLOCKED' });
      },
      timeout,
      validateStatus: () => true,
    });
    const headers = {};
    const cookies = {};
    for (const [name, raw] of Object.entries(response.headers || {})) {
      if (name === 'set-cookie') {
        for (const line of Array.isArray(raw) ? raw : [raw]) {
          const pair = String(line || '').split(';', 1)[0];
          const index = pair.indexOf('=');
          if (index > 0) cookies[pair.slice(0, index).trim()] = pair.slice(index + 1).trim();
        }
      } else if (name !== 'cookie' && raw !== undefined) {
        headers[name] = Array.isArray(raw) ? String(raw[0]) : String(raw);
      }
    }
    return {
      status: Number(response.status) || 0,
      headers,
      cookies,
      body: new Uint8Array(Buffer.from(response.data || [])),
    };
  };
}

function streamPixels(stream) {
  const pair = [stream?.width, stream?.height].map(Number);
  return pair.every(value => Number.isFinite(value) && value > 0) ? Math.min(...pair) : 0;
}

function integerInRange(value, min, max, fallback = null) {
  const number = Number(value);
  return Number.isSafeInteger(number) && number >= min && number <= max ? number : fallback;
}

function parseSearchPage(page, pageNumber) {
  if (!page || typeof page !== 'object' || Array.isArray(page) || !Array.isArray(page.items)
      || typeof page.has_more !== 'boolean') {
    throw Object.assign(new Error('openhongguo 搜索返回数据结构异常'), { code: 'INVALID_RESPONSE' });
  }
  if (page.cursor != null && typeof page.cursor !== 'string') {
    throw Object.assign(new Error('openhongguo 搜索分页游标无效'), { code: 'INVALID_RESPONSE' });
  }
  const cursorValue = page.cursor == null ? '' : page.cursor;
  if (cursorValue.length > 8192 || page.has_more && !cursorValue) {
    throw Object.assign(new Error('openhongguo 搜索分页游标无效'), { code: 'INVALID_RESPONSE' });
  }
  const seen = new Set(), results = [];
  for (const item of page.items) {
    if (!item || typeof item.id !== 'string' || !/^\d{1,30}$/.test(item.id)
        || typeof item.title !== 'string' || !item.title.trim()) {
      throw Object.assign(new Error('openhongguo 搜索结果字段无效'), { code: 'INVALID_RESPONSE' });
    }
    if (seen.has(item.id)) continue;
    const episodeCount = item.episode_count == null ? 0 : integerInRange(item.episode_count, 0, Number.MAX_SAFE_INTEGER);
    if (episodeCount === null) {
      throw Object.assign(new Error('openhongguo 搜索结果集数无效'), { code: 'INVALID_RESPONSE' });
    }
    seen.add(item.id);
    results.push({
      series_id: item.id,
      series_title: item.title.trim(),
      cover: safeCoverUrl(item.cover_url),
      episode_count: episodeCount,
    });
  }
  const hasMore = page.has_more && pageNumber < 50;
  return {
    success: true,
    results,
    page: pageNumber,
    total: 0,
    totalPages: 0,
    hasMore,
    nextPage: hasMore ? pageNumber + 1 : null,
    channel: 'openhongguo',
    cursor: { value: cursorValue || null },
  };
}

function selectStreams(playback, quality, allowLowerQuality, preferH264 = false, preferCodec = '') {
  const requested = normalizeDownloadQuality(quality);
  const preferHevc = !preferH264 && preferCodec === 'hevc';
  const target = requested === 'auto' ? 0 : Number(String(requested).replace(/\D/g, '')) || 0;
  const rows = (Array.isArray(playback?.streams) ? playback.streams : [])
    .filter(stream => stream && (stream.url || stream.backup_url) && !stream.dash)
    .map(stream => {
      const codec = String(stream.codec || '').toLowerCase();
      const isH264 = ['h264', 'avc', 'avc1'].includes(codec);
      const isHevc = ['bytevc1', 'hvc1', 'hev1', 'hevc', 'h265'].includes(codec);
      return {
        stream,
        pixels: streamPixels(stream),
        codec,
        safeUrls: [stream.url, stream.backup_url].filter(url => isSafeHttpsMediaUrl(url)),
        codecRank: isH264 ? (preferHevc ? 1 : 0)
          : isHevc ? (preferHevc ? 0 : 1) : 9,
      };
    })
    .filter(row => row.codecRank < 9 && row.safeUrls.length > 0)
    .filter(row => requested === 'auto' || allowLowerQuality || !target || row.pixels >= target)
    .sort((a, b) => {
      if (requested === 'auto') {
        return (preferH264
          ? a.codecRank - b.codecRank || b.pixels - a.pixels
          : b.pixels - a.pixels || a.codecRank - b.codecRank)
          || (a.stream.hls ? 1 : 0) - (b.stream.hls ? 1 : 0);
      }
      const aMeets = !target || a.pixels >= target;
      const bMeets = !target || b.pixels >= target;
      if (aMeets !== bMeets) return Number(bMeets) - Number(aMeets);
      return (aMeets ? a.pixels - b.pixels : b.pixels - a.pixels)
        || a.codecRank - b.codecRank
        || (a.stream.hls ? 1 : 0) - (b.stream.hls ? 1 : 0);
    });
  if (!rows.length && requested !== 'auto' && !allowLowerQuality) {
    throw Object.assign(new Error(`本集暂无满足 ${requested} 的 openhongguo 片源，未降级`), {
      code: 'QUALITY_UNAVAILABLE', quality: requested,
    });
  }
  if (requested === 'auto' && !allowLowerQuality) {
    const best = rows[0]?.pixels || 0;
    return rows.filter(row => row.pixels === best);
  }
  return rows;
}

function candidateFrom(stream, playback, contentKey, vid) {
  const urls = [stream.url, stream.backup_url].filter(url => isSafeHttpsMediaUrl(url));
  const codec = String(stream.codec || '').toLowerCase();
  return urls.map(url => ({
    url,
    source: 'openhongguo',
    sourceProvider: 'openhongguo',
    vid: String(playback.episode_id || vid),
    codec: ['bytevc1', 'hvc1', 'hev1', 'hevc', 'h265'].includes(codec) ? 'hevc' : codec || '',
    format: stream.hls ? 'hls' : 'mp4',
    quality: stream.definition || stream.quality || '',
    width: Number(stream.width) || undefined,
    height: Number(stream.height) || undefined,
    duration: Number(playback.duration_seconds) || 0,
    contentKey,
    userAgent: 'okhttp/4.12.0',
  }));
}

function episodeContentType(value, fallback = '1004') {
  const normalized = String(value ?? '');
  return ['1001', '1004'].includes(normalized) ? normalized : fallback;
}

function safeCoverUrl(value) {
  return normalizeCoverUrl(value);
}

function createOpenhongguoSource({
  getClient = defaultClient,
  now = Date.now,
  anonymousLimitCooldownMs = ANONYMOUS_LIMIT_COOLDOWN_MS,
  searchLimitCooldownMs = ANONYMOUS_LIMIT_SEARCH_COOLDOWN_MS,
} = {}) {
  // 按调用类型分别计冷却：search 被限不应连累 list/resolve
  const limitedUntil = { resolve: 0, list: 0, search: 0 };
  let resettingDevice = null;
  const noteFailure = (error, kind) => {
    if (error?.code === 'ANONYMOUS_LIMITED' && kind) {
      const ms = kind === 'search' ? searchLimitCooldownMs : anonymousLimitCooldownMs;
      limitedUntil[kind] = now() + ms;
    }
    return error;
  };
  const checkCooldown = (kind) => {
    const until = limitedUntil[kind];
    if (until && now() < until) {
      throw Object.assign(new Error('openhongguo 匿名设备暂时受限，已跳过本次请求'), {
        code: 'ANONYMOUS_LIMITED',
        cooldown: true,
        retryAfter: until,
      });
    }
  };
  const resetDeviceOnce = client => {
    if (!resettingDevice) {
      resettingDevice = Promise.resolve().then(() => client.resetDevice()).finally(() => {
        resettingDevice = null;
      });
    }
    return resettingDevice;
  };
  // ANONYMOUS_LIMITED 时自动换设备重试一次；仍失败才进入冷却
  async function runWithLimitRetry(kind, client, invoke, signal) {
    try { return await withAbort(invoke(), signal); }
    catch (error) {
      throwIfAborted(signal);
      if (error?.code === 'ANONYMOUS_LIMITED' && typeof client.resetDevice === 'function') {
        await withAbort(resetDeviceOnce(client), signal).catch(() => {});
        throwIfAborted(signal);
        try { return await withAbort(invoke(), signal); }
        catch (retryError) { throw noteFailure(retryError, kind); }
      }
      if (error?.code === 'DEVICE_REJECTED' && typeof client.resetDevice === 'function') {
        await withAbort(resetDeviceOnce(client), signal).catch(() => {});
        throwIfAborted(signal);
        try { return await withAbort(invoke(), signal); }
        catch (retryError) { throw noteFailure(retryError, kind); }
      }
      throw noteFailure(error, kind);
    }
  }
  async function resolve(vid, options = {}) {
    throwIfAborted(options.signal);
    checkCooldown('resolve');
    const client = await withAbort(getClient(), options.signal);
    const result = await runWithLimitRetry('resolve', client,
      () => client.resolvePlayback(String(vid)), options.signal);
    const playback = result?.playback;
    if (!playback || !Array.isArray(playback.streams) || !playback.streams.length) {
      throw Object.assign(new Error('openhongguo 未返回可播放片源'), { code: 'MISSING_MODEL' });
    }
    const contentKey = result.contentKey?.key || '';
    if (playback.protected && !/^[a-f0-9]{32}$/i.test(contentKey)) {
      throw Object.assign(new Error('openhongguo 未返回有效内容密钥'), { code: 'INVALID_RESPONSE' });
    }
    const rows = selectStreams(playback, options.quality, options.allowLowerQuality === true, options.preferH264 === true, options.preferCodec || '');
    const candidates = rows.flatMap(row => candidateFrom(row.stream, playback, contentKey || null, vid));
    if (!candidates.length) throw Object.assign(new Error('openhongguo 未返回有效视频地址'), { code: 'MISSING_MODEL' });
    return { ...candidates[0], candidates };
  }

  async function list(seriesId, options = {}) {
    throwIfAborted(options.signal);
    const sid = String(seriesId);
    if (!/^\d{1,30}$/.test(sid)) throw Object.assign(new Error('红果剧集编号无效'), { code: 'INVALID_OPTIONS' });
    checkCooldown('list');
    const client = await withAbort(getClient(), options.signal);
    const details = await runWithLimitRetry('list', client,
      () => client.getSeriesBatch([sid]), options.signal);
    const detail = Array.isArray(details) ? details[0] : null;
    const series = detail?.series;
    const rows = Array.isArray(detail?.episodes) ? detail.episodes : [];
    if (String(series?.id || '') !== sid || !rows.length) {
      throw Object.assign(new Error('openhongguo 未返回完整分集'), { code: 'INVALID_RESPONSE' });
    }
    const requestedContentType = episodeContentType(options.content_type || options.contentType, '');
    const seriesContentType = episodeContentType(series?.content_type, '');
    const seriesCover = safeCoverUrl(series.cover_url);
    const episodes = rows.map((item, index) => {
      const vid = String(item?.id || '');
      if (!/^\d{1,30}$/.test(vid) || String(item?.series_id || '') !== sid) {
        throw Object.assign(new Error('openhongguo 分集数据异常'), { code: 'INVALID_RESPONSE' });
      }
      const contentType = requestedContentType || episodeContentType(item?.content_type, seriesContentType || '1004');
      const number = Number(item?.number);
      return {
        vid,
        vid_index: Number.isSafeInteger(number) && number > 0 ? number : index + 1,
        title: item.title || '',
        series_id: sid,
        series_title: series.title || '未命名短剧',
        cover: safeCoverUrl(item.cover_url) || seriesCover,
        content_type: contentType,
        web_available: null,
        locked: item.playable === false,
      };
    }).sort((a, b) => a.vid_index - b.vid_index);
    if (new Set(episodes.map(item => item.vid)).size !== episodes.length
        || new Set(episodes.map(item => item.vid_index)).size !== episodes.length
        || Number(series.episode_count) > episodes.length) {
      throw Object.assign(new Error('openhongguo 分集列表不完整'), { code: 'INVALID_RESPONSE' });
    }
    const topContentType = requestedContentType || seriesContentType || episodes[0]?.content_type || '1004';
    return {
      series_id: sid,
      series_title: series.title || '未命名短剧',
      cover: seriesCover || (episodes[0] && episodes[0].cover) || '',
      description: series.description || '',
      content_type: topContentType,
      total: episodes.length,
      web_accessible_episodes: null,
      episodes,
      source: 'openhongguo',
    };
  }

  async function search(keyword, options = {}) {
    throwIfAborted(options.signal);
    checkCooldown('search');
    const query = String(keyword ?? '').trim();
    if (!query || query.length > 200) {
      throw Object.assign(new Error('openhongguo 搜索词无效'), { code: 'INVALID_OPTIONS' });
    }
    const page = integerInRange(options.page ?? 1, 1, 50);
    if (page === null) {
      throw Object.assign(new Error('openhongguo 搜索页码需为 1 至 50 的整数'), { code: 'INVALID_OPTIONS' });
    }
    const cursorValue = options.cursor && typeof options.cursor === 'object'
      ? options.cursor.value
      : options.cursor;
    if (cursorValue != null && cursorValue !== '' && typeof cursorValue !== 'string') {
      throw Object.assign(new Error('openhongguo 搜索分页游标无效'), { code: 'INVALID_OPTIONS' });
    }
    const cursor = cursorValue == null || cursorValue === '' ? '' : cursorValue;
    if (cursor.length > 8192 || page > 1 && !cursor) {
      throw Object.assign(new Error('openhongguo 搜索分页游标无效'), { code: 'INVALID_OPTIONS' });
    }
    const pageSize = options.pageSize == null ? null : integerInRange(options.pageSize, 1, 100);
    if (options.pageSize != null && pageSize === null) {
      throw Object.assign(new Error('openhongguo 搜索页大小无效'), { code: 'INVALID_OPTIONS' });
    }
    const filters = options.filters == null ? undefined : options.filters;
    if (filters !== undefined && (!Array.isArray(filters) || filters.length > 16
        || filters.some(value => typeof value !== 'string' || !value.trim()))) {
      throw Object.assign(new Error('openhongguo 搜索筛选条件无效'), { code: 'INVALID_OPTIONS' });
    }
    const requestedTimeout = Number(options.timeoutMs) > 0 ? Number(options.timeoutMs) : DEFAULT_SEARCH_TIMEOUT_MS;
    const deadline = Number(options.deadline) > 0 ? Number(options.deadline) : 0;
    const remaining = deadline ? deadline - Date.now() : requestedTimeout;
    const timeout = Math.max(1, Math.min(requestedTimeout, remaining));
    const budget = boundedSignal(options.signal, timeout);
    try {
      throwIfAborted(budget.signal);
      const client = await withAbort(getClient(), budget.signal);
      throwIfAborted(budget.signal);
      const request = () => withAbort(client.search(query, {
          ...(cursor ? { cursor } : {}),
          ...(pageSize ? { pageSize } : {}),
          ...(filters ? { filters: [...filters] } : {}),
        }), budget.signal);
      let result;
      try {
        result = await request();
      } catch (error) {
        throwIfAborted(budget.signal);
        noteFailure(error, 'search');
        if (
          (error?.code === 'DEVICE_REJECTED' || error?.code === 'ANONYMOUS_LIMITED')
          && typeof client.resetDevice === 'function'
        ) {
          await withAbort(resetDeviceOnce(client), budget.signal).catch(() => {});
          throwIfAborted(budget.signal);
          try {
            result = await request();
          } catch (retryError) {
            throw noteFailure(retryError, 'search');
          }
        } else throw error;
      }
      throwIfAborted(budget.signal);
      return parseSearchPage(result, page);
    } catch (error) {
      throwIfAborted(budget.signal);
      throw noteFailure(error, 'search');
    } finally {
      budget.dispose();
    }
  }

  // 批量封面：search 原生返回不含封面 URL，这里用 getSeriesBatch 一次性补齐
  async function covers(ids, options = {}) {
    const clean = [...new Set((Array.isArray(ids) ? ids : []).map(v => String(v).trim()).filter(id => /^\d{1,30}$/.test(id)))];
    const out = {};
    if (!clean.length) return out;
    checkCooldown('list');
    const client = await withAbort(getClient(), options.signal);
    // 分批，避免单次过多
    const size = Math.max(1, Number(options.batchSize) || 20);
    for (let i = 0; i < clean.length; i += size) {
      const chunk = clean.slice(i, i + size);
      try {
        const details = await runWithLimitRetry('list', client, () => client.getSeriesBatch(chunk), options.signal);
        for (const d of (Array.isArray(details) ? details : [])) {
          const sid = String(d?.series?.id ?? '');
          const cover = safeCoverUrl(d?.series?.cover_url);
          if (sid && cover) out[sid] = cover;
        }
      } catch (e) {
        // 封面补齐失败不应阻断搜索，仅记录
        console.warn('[openhongguo] covers 批量补齐失败:', e?.code || e?.message);
        break;
      }
    }
    return out;
  }

  return { resolve, list, search, covers };
}

const provider = createOpenhongguoSource();
module.exports = {
  profilePath,
  axiosTransport,
  createLazyClient,
  selectStreams,
  candidateFrom,
  createOpenhongguoSource,
  parseSearchPage,
  fetchEpisodeList: (...args) => provider.list(...args),
  fetchPlayUrlSingle: (...args) => provider.resolve(...args),
  search: (...args) => provider.search(...args),
  covers: (...args) => provider.covers(...args),
};
