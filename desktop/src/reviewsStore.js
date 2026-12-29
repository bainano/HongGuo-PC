// 热评共享数据仓库：详情页与「全部热评」页共用同一份缓存。
// - 详情页核心内容（hero）加载完成后调用 ensureReviewsLoaded() 后台静默预加载；
// - 预加载不阻塞任何渲染：数据分批到达，订阅方按需取用；
// - 用户进入全部热评页时直接命中已有缓存，秒开；
// - 上游热评流每次请求都会重排（同 offset 两次结果不同，已实测），
//   单轮扫描必有遗漏 → 首轮之后做 fresh 补扫取并集，直到零新增或达轮数上限。
import { fetchSeriesReviews } from './api.js';

const PAGE_SIZE = 30; // 官网评论接口 count 上限（50 实测 400）
const FIRST_BATCH = 2; // 首轮续页并发（温和抓取）
const SWEEP_BATCH = 3; // 补扫轮并发
const BATCH_GAP = 100; // 批次间隔 ms
const MAX_SWEEPS = 4; // 首轮 + 最多 3 轮补扫
const MAX_STORES = 8; // 最多缓存 8 部剧的热评（防内存膨胀）

const stores = new Map(); // seriesId -> store
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// 单页取数（带一次重试）：单页失败不终止整轮，返回空占位并标记 _failed，
// 由调用方收集失败 offset 在轮末集中补取 —— 上游偶发抖动不再截断全量扫描
async function fetchPage(id, offset, fresh) {
  try {
    return await fetchSeriesReviews(id, offset, PAGE_SIZE, fresh);
  } catch (_) {
    await sleep(400);
    try {
      return await fetchSeriesReviews(id, offset, PAGE_SIZE, fresh);
    } catch (e) {
      return { items: [], total: 0, nextOffset: offset, hasMore: false, _failed: true };
    }
  }
}

function getStore(id) {
  let st = stores.get(id);
  if (!st) {
    st = {
      items: [],
      seen: new Set(),
      total: 0,
      done: false,
      error: null,
      listeners: new Set(),
      snap: { items: [], total: 0, done: false, error: null },
      loading: null,
    };
    stores.set(id, st);
    // 淘汰最旧的无订阅、非加载中的仓库
    if (stores.size > MAX_STORES) {
      for (const [k, v] of stores) {
        if (k !== id && !v.listeners.size && !v.loading) {
          stores.delete(k);
          break;
        }
      }
    }
  }
  return st;
}

function publish(st) {
  st.snap = { items: st.items, total: st.total, done: st.done, error: st.error };
  st.listeners.forEach((fn) => {
    try {
      fn();
    } catch (_) {}
  });
}

// 追加未见过的新条目（按 id 去重），返回新增数
function append(st, rows, total) {
  const fresh = (rows || []).filter((r) => r && r.id && !st.seen.has(r.id));
  fresh.forEach((r) => st.seen.add(r.id));
  if (fresh.length) st.items = st.items.concat(fresh);
  if (Number(total) > st.total) st.total = Number(total);
  return fresh.length;
}

// React useSyncExternalStore 订阅接口
export function subscribeReviews(id, fn) {
  const st = getStore(id);
  st.listeners.add(fn);
  return () => st.listeners.delete(fn);
}
export function getReviewsSnapshot(id) {
  return getStore(id).snap;
}

// 启动（或复用）后台加载：首页 → 顺序续页 → 多轮 fresh 补扫取并集。
// 幂等：同一部剧并发调用只跑一份；失败后可 retryReviews 重启。
export function ensureReviewsLoaded(id) {
  const st = getStore(id);
  if (st.loading) return st.loading;
  // 已完成且无错误：直接复用缓存（重复进入页面不重复抓取）
  if (st.done && !st.error) return Promise.resolve();
  st.error = null;
  st.loading = (async () => {
    const failedOffsets = new Set();
    try {
      const first = await fetchSeriesReviews(id, 0, PAGE_SIZE);
      append(st, first.items, first.total);
      publish(st);
      let bound = st.total || first.total;
      // 首轮：顺序小并发续页。
      // 终止判据只看「offset 是否覆盖 total」：上游 has_more 不可靠
      // （尾部仍可能 true，中途偶发空页/ false），单页异常不终止整轮；
      // 连续 3 个空页才视为到达真实末尾。
      if (first.items.length && first.nextOffset < bound) {
        let offset = first.nextOffset;
        let consecutiveEmpty = 0;
        while (offset < bound) {
          const offsets = [];
          for (let i = 0; i < FIRST_BATCH && offset + i * PAGE_SIZE < bound; i++) {
            offsets.push(offset + i * PAGE_SIZE);
          }
          const pages = await Promise.all(offsets.map((o) => fetchPage(id, o, false)));
          for (let i = 0; i < pages.length; i++) {
            const p = pages[i];
            if (p._failed) failedOffsets.add(offsets[i]);
            append(st, p.items, p.total);
            bound = Math.max(bound, p.total);
            consecutiveEmpty = p.items.length ? 0 : consecutiveEmpty + 1;
          }
          publish(st);
          if (consecutiveEmpty >= 3) break;
          offset += offsets.length * PAGE_SIZE;
          if (offset < bound) await sleep(BATCH_GAP);
        }
      }
      // 补扫轮：fresh 绕过页缓存重取全部页，只补入新条目，直到收敛
      for (let sweep = 2; sweep <= MAX_SWEEPS; sweep++) {
        let added = 0;
        for (let off = 0; off < bound; off += PAGE_SIZE * SWEEP_BATCH) {
          const offsets = [];
          for (let i = 0; i < SWEEP_BATCH && off + i * PAGE_SIZE < bound; i++) {
            offsets.push(off + i * PAGE_SIZE);
          }
          const pages = await Promise.all(offsets.map((o) => fetchPage(id, o, true)));
          for (let i = 0; i < pages.length; i++) {
            const p = pages[i];
            if (p._failed) failedOffsets.add(offsets[i]);
            else failedOffsets.delete(offsets[i]);
            added += append(st, p.items, p.total);
            bound = Math.max(bound, p.total);
          }
          publish(st);
          await sleep(BATCH_GAP);
        }
        if (!added && !failedOffsets.size) break;
      }
      // 轮末集中补取失败页（一次），仍失败才上报错误态（保留已加载部分）
      if (failedOffsets.size) {
        const retry = [...failedOffsets];
        const pages = await Promise.all(retry.map((o) => fetchPage(id, o, true)));
        pages.forEach((p, i) => {
          if (p._failed) return;
          failedOffsets.delete(retry[i]);
          append(st, p.items, p.total);
        });
        publish(st);
      }
      st.done = true;
      if (failedOffsets.size) st.error = '部分热评加载失败，可重试补全';
      publish(st);
    } catch (e) {
      st.error = (e && e.message) || String(e);
      publish(st);
    } finally {
      st.loading = null;
    }
  })();
  return st.loading;
}

// 重试（保留已加载部分，从头续抓；后端页缓存兜底，代价低）
export function retryReviews(id) {
  const st = getStore(id);
  st.error = null;
  publish(st);
  return ensureReviewsLoaded(id);
}

// 「展开更多」用：确保缓存中至少有 count 条（后台加载已在推进，这里只等待）
export async function ensureReviewsCount(id, count) {
  ensureReviewsLoaded(id);
  const st = getStore(id);
  const deadline = Date.now() + 15000;
  while (st.items.length < count && !st.done && !st.error && Date.now() < deadline) {
    await sleep(100);
  }
  return st.items.length;
}