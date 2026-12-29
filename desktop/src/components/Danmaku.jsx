import React, { useEffect, useRef } from 'react';
import { fetchEpisodeDanmaku } from '../api.js';
import { reconcile, PENDING_EVENT } from '../pendingUgc.js';

// ===== 弹幕层（对照原站 xgplayer danmu 的行为，用项目自研播放器同款 DOM 方案实现） =====
// - 数据：后端 /api/episodes/:vid/danmaku 代理官网 /api/pc/danmaku（匿名可用），
//   按时间窗（60s）预取 + cursor 续拉，播放到 offsetMs 时上屏。
// - 轨道：按显示区域（1/4/1/2/3/4/全屏）计算可用轨道数，逐条分配不重叠轨道；
//   所有弹幕同一像素速度（慢/中/快），天然不会追尾重叠。
// - 暂停：视频暂停时整层 animation-play-state:paused；seek 跳变清空重排。
// - 设置：不透明度（整层 opacity）、显示区域、速度，实时生效（新弹幕按新速度）。
// 不引入第三方弹幕库：原站 xgplayer 会整体替换现有自研播放器，违背复用原则。

const TRACK_H = 34; // 单轨道高度（字号 22 + 行距，够容纳带边框的「我」弹幕）
const LANE_GAP_PX = 28; // 同轨道前后两条弹幕的最小水平间距（防贴字/追尾，参考 danmaku.js 的 space 判据）
const WINDOW_SEC = 60; // 每次预取的时间窗
const AHEAD_SEC = 20; // 播放位置距已取窗口末尾不足该值时预取下一窗
const PX_PER_SEC = { slow: 90, normal: 150, fast: 220 };
const SEEK_JUMP_SEC = 1.5; // timeupdate 跳变超过该值视为 seek，清空重排

// 原站表情码 → Unicode 近似（原站为图片表情，桌面端用系统 emoji 呈现；未知码剔除）
const EMOJI_MAP = {
  微笑: '🙂', 偷笑: '🤭', 笑: '😄', 什么: '😳', 害羞: '😊', 爱慕: '😍', 飞吻: '😘',
  奸笑: '😏', 尬笑: '😅', 思考: '🤔', 撇嘴: '😒', 做鬼脸: '😜', 酷: '😎', 翻白眼: '🙄',
  惊呆: '😲', 震惊: '😱', 送心: '💗', 委屈: '🥺', 快哭了: '😢', 笑哭: '😂', 哭: '😭',
  大笑: '😆', 舔屏: '😋', 怒: '😡', 捂脸: '🤦', 吐: '🤮', 恐惧: '😨', 抓狂: '😫',
  敬礼: '🫡', 石化: '🗿', OK: '👌', 赞: '👍', 爱心: '❤️', 伤心: '💔', KISS: '💋',
  懂了: '👌', 探究: '🧐', 重拳出击: '👊', 吃瓜: '🍉', 盯: '👀', 你细品: '🤔',
  赶稿中: '✍️', 注意: '⚠️', 饱了: '😌', 码住: '📌', 学会了: '🎓', 顶帖: '🔝',
  求爆更: '🙏', 求关注: '🙏', 爽: '😆', 鼓掌: '👏', 没看够: '🥹', 送花: '💐',
};

export function renderDanmakuText(content) {
  return String(content || '').replace(/\[([^\[\]]{1,8})\]/g, (m, name) =>
    Object.prototype.hasOwnProperty.call(EMOJI_MAP, name) ? EMOJI_MAP[name] : ''
  );
}

export default function Danmaku({ videoRef, seriesId, episodeId, enabled, settings, pendingItems }) {
  const layerRef = useRef(null);
  // 引擎状态全部走 ref：timeupdate 高频回调里不触发 React 重渲染
  const eng = useRef(null);
  const settingsRef = useRef(settings);
  settingsRef.current = settings;
  // 本地「我发出的待审核弹幕」（由 PlayerPage 从 pendingUgc 台账传下来）：
  // 官方审核期不返回，只有本层能让用户立刻看到自己发的内容。
  const pendingRef = useRef(pendingItems || []);
  pendingRef.current = pendingItems || [];
  // 引擎把「待审核弹幕有变化」的入口挂到这里：台账刚建立（登录态后到）或新发送成功时，
  // React 侧的 pendingItems 会变，需要在引擎里补种队列并立刻上屏，而不是只等 storage 事件。
  const pendingPush = useRef(null);

  useEffect(() => {
    const layer = layerRef.current;
    const video = videoRef.current;
    if (!layer || !video || !seriesId || !episodeId) return undefined;

    const st = {
      queue: [], // 已取未上屏（按 offsetMs 升序）
      fetchedUntil: 0, // 已覆盖到的秒数
      fetching: false,
      lastTime: video.currentTime || 0,
      lanes: [], // 每条轨道在屏的弹幕：[{ el, w, pxs }]（判空按实测矩形，不按时钟推算）
      deferred: [], // 「我」的弹幕在满轨时排队等空轨（绝不丢、也绝不压字）
      layerW: layer.clientWidth || 800,
      layerH: layer.clientHeight || 400,
      shown: new Set(), // 已上屏过的 id（同一条弹幕在官方数据里可能被重复窗口带回，去重）
      dead: false,
    };
    eng.current = st;

    const ro = new ResizeObserver(() => {
      st.layerW = layer.clientWidth || st.layerW;
      st.layerH = layer.clientHeight || st.layerH;
    });
    ro.observe(layer);

    const clearItems = () => {
      while (layer.firstChild) layer.removeChild(layer.firstChild);
      st.lanes = [];
      st.deferred = [];
      st.shown.clear();
    };

    // 本地待审核弹幕：seedQueue 把它们当作普通队列项（mine=true），
    // 这样按 offsetMs 正常上屏；已过时的（早于当前播放位置 2s 以上）不再补放。
    const seedPending = () => {
      const list = (pendingRef.current || []).filter((it) => it && it.content);
      if (!list.length) return;
      const nowMs = (video.currentTime || 0) * 1000;
      for (const it of list) {
        const key = it.id || `local:${it.offsetMs}:${it.content}`;
        if (st.shown.has(key)) continue;
        // 已过时的（早于当前播放位置 10s 以上）不再补放；10s 的宽限是为了覆盖
        // 「重新进入本集时，台账/登录态比播放起播晚到」的竞态，让刚发过的自己弹幕仍能看到
        if (Number(it.offsetMs) < nowMs - 10000) continue;
        if (st.queue.some((q) => q.key === key)) continue;
        st.queue.push({ key, content: it.content, offsetMs: Number(it.offsetMs) || 0, mine: true });
      }
      st.queue.sort((a, b) => a.offsetMs - b.offsetMs);
    };

    // 拉取一个时间窗（cursor 续拉至覆盖窗口或无更多，最多 4 页防失控）
    const fetchWindow = async (startSec) => {
      if (st.fetching || st.dead) return;
      st.fetching = true;
      const endSec = startSec + WINDOW_SEC;
      try {
        let cursor = '';
        const publicIds = [];
        for (let page = 0; page < 4; page += 1) {
          const resp = await fetchEpisodeDanmaku(seriesId, episodeId, {
            start: startSec,
            end: endSec,
            duration: video.duration || 0,
            cursor,
          });
          if (st.dead) return;
          const items = Array.isArray(resp?.items) ? resp.items : [];
          for (const it of items) {
            if (!it || !it.content) continue;
            if (it.id) publicIds.push(String(it.id));
            const key = it.id ? String(it.id) : `srv:${it.offsetMs}:${it.content}`;
            // 已上屏过 / 已在队列里：不重复入队（官方相邻窗口会带回同一条）
            if (st.shown.has(key) || st.queue.some((q) => q.key === key)) continue;
            st.queue.push({ key, content: it.content, offsetMs: Number(it.offsetMs) || 0 });
          }
          if (!resp?.hasMore || !resp?.nextCursor) break;
          if ((Number(resp.nextQueryTimeMs) || 0) >= endSec * 1000) break;
          cursor = resp.nextCursor;
        }
        // 公开列表里出现了自己发过的 id → 审核已通过并公开，本地台账移除（避免重复展示）
        try {
          reconcile('danmaku', episodeId, publicIds);
        } catch (_) {}
        st.queue.sort((a, b) => a.offsetMs - b.offsetMs);
        st.fetchedUntil = endSec;
      } catch (_) {
        // 弹幕失败不影响播放：稍后随播放推进重试
        st.fetchedUntil = Math.max(st.fetchedUntil, startSec);
      } finally {
        st.fetching = false;
      }
    };

    // ===== 轨道分配（对照 danmaku.js / bilibili player 的 space 判据，但用实测位置落地）=====
    // 每条轨道记录在屏弹幕元素；判定「能否进入」时不按时钟推算，而是直接量元素真实矩形：
    //   · 该轨道内**每一条**在屏弹幕的右边缘都要已经越过起跑线（layerW - LANE_GAP_PX），
    //     只比「上一条」会因宽窄差异叠字，逐条量才可靠；
    //   · 实测不受暂停、掉帧、隐藏窗口动画节流影响（按时钟算会和真实位置漂移，进而叠字）。
    const laneCount = () => {
      const { area = 0.5 } = settingsRef.current || {};
      const usable = Math.max(TRACK_H, st.layerH * area);
      return Math.max(1, Math.floor(usable / TRACK_H));
    };
    const pruneLanes = (layerLeft) => {
      for (const lane of st.lanes) {
        if (!lane) continue;
        lane.items = lane.items.filter((it) => {
          if (!it.el.isConnected) return false;
          return it.el.getBoundingClientRect().right - layerLeft > -40; // 完全滚出左缘后不再参与碰撞
        });
      }
    };
    const laneFree = (lane, layerLeft, pxs) => {
      for (const it of lane.items) {
        if (!it.el.isConnected) continue;
        const rightEdge = it.el.getBoundingClientRect().right - layerLeft;
        if (rightEdge > st.layerW - LANE_GAP_PX) return false; // 前一条还没完全进屏 → 会叠字
        if (pxs > it.pxs) return false; // 新弹幕更快会在中途追上（变速场景）
      }
      return true;
    };

    // 上屏一条：挑一条真正空闲的轨道，恒定像素速度滚过整层；返回是否成功上屏
    const spawn = (item, requeue = true) => {
      const { speed = 'normal' } = settingsRef.current || {};
      const pxs = PX_PER_SEC[speed] || PX_PER_SEC.normal;
      const el = document.createElement('span');
      el.className = 'pl-danmaku-item' + (item.mine ? ' pl-danmaku-mine' : '');
      if (item.mine) el.dataset.mine = '1';
      el.textContent = renderDanmakuText(item.content);
      el.style.top = '0px';
      el.style.visibility = 'hidden'; // 先量宽度再定位，避免在左上角闪一下
      layer.appendChild(el);
      const w = el.offsetWidth || 120;
      const layerLeft = layer.getBoundingClientRect().left;
      pruneLanes(layerLeft);
      const count = laneCount();
      let laneIdx = -1;
      for (let i = 0; i < count; i += 1) {
        if (!st.lanes[i]) st.lanes[i] = { items: [] };
        if (laneFree(st.lanes[i], layerLeft, pxs)) { laneIdx = i; break; }
      }
      if (laneIdx < 0) {
        el.remove();
        // 官方弹幕过密按原站语义丢弃（自然限流）；「我」的弹幕不丢 → 排队等空轨
        if (item.mine && requeue && !st.deferred.some((d) => d.key === item.key)) st.deferred.push(item);
        return false;
      }
      const lane = st.lanes[laneIdx];
      el.style.top = `${laneIdx * TRACK_H + 2}px`;
      el.style.visibility = '';
      const dist = st.layerW + w;
      el.style.setProperty('--dm-from', `${st.layerW}px`);
      el.style.setProperty('--dm-to', `${-w}px`);
      el.style.animationDuration = `${dist / pxs}s`;
      lane.items.push({ el, w, pxs });
      el.addEventListener(
        'animationend',
        () => {
          el.remove();
          lane.items = lane.items.filter((x) => x.el !== el);
        },
        { once: true }
      );
      return true;
    };

    // 「我」的排队弹幕：每次播放推进时再试一次，有空轨就上（时间稍晚但保证不叠字）
    const flushDeferred = () => {
      if (!st.deferred.length) return;
      const list = st.deferred;
      st.deferred = [];
      for (const it of list) spawn(it, true);
    };

    const onTime = () => {
      const t = video.currentTime || 0;
      // seek 跳变：清空在屏与队列，按新位置重取
      if (Math.abs(t - st.lastTime) > SEEK_JUMP_SEC) {
        clearItems();
        st.queue = [];
        st.fetchedUntil = Math.floor(t);
        st.lastTime = t;
        seedPending();
        fetchWindow(Math.floor(t));
        return;
      }
      const nowMs = t * 1000;
      const prevMs = st.lastTime * 1000;
      st.lastTime = t;
      // 上屏到期弹幕（跳过落后太多的，避免 seek 微抖后爆屏）
      while (st.queue.length && st.queue[0].offsetMs <= nowMs) {
        const it = st.queue.shift();
        if (it.key) st.shown.add(it.key);
        if (it.offsetMs > prevMs - 500) spawn(it);
      }
      flushDeferred();
      if (t + AHEAD_SEC > st.fetchedUntil) fetchWindow(Math.floor(st.fetchedUntil));
    };
    const onPause = () => layer.classList.add('pl-danmaku-paused');
    const onPlay = () => layer.classList.remove('pl-danmaku-paused');

    // 本地待审核弹幕变化（刚发送成功）：立刻补进队列；已到播放位置的直接上屏
    const onPending = () => {
      if (st.dead) return;
      seedPending();
      const nowMs = (video.currentTime || 0) * 1000;
      while (st.queue.length && st.queue[0].offsetMs <= nowMs + 200) {
        const it = st.queue.shift();
        if (it.key) st.shown.add(it.key);
        spawn(it);
      }
      flushDeferred();
      st.queue.sort((a, b) => a.offsetMs - b.offsetMs);
    };

    video.addEventListener('timeupdate', onTime);
    video.addEventListener('pause', onPause);
    video.addEventListener('play', onPlay);
    video.addEventListener('playing', onPlay);
    window.addEventListener(PENDING_EVENT, onPending);
    pendingPush.current = onPending;
    if (video.paused) layer.classList.add('pl-danmaku-paused');
    seedPending();
    fetchWindow(Math.floor(video.currentTime || 0));

    return () => {
      st.dead = true;
      ro.disconnect();
      video.removeEventListener('timeupdate', onTime);
      video.removeEventListener('pause', onPause);
      video.removeEventListener('play', onPlay);
      video.removeEventListener('playing', onPlay);
      window.removeEventListener(PENDING_EVENT, onPending);
      pendingPush.current = null;
      clearItems();
      eng.current = null;
    };
  }, [videoRef, seriesId, episodeId]);

  // 台账变化（登录态后到 / 刚发送成功 / 审核通过移除）→ 让引擎补种并上屏，无需等 storage 事件
  useEffect(() => {
    if (pendingPush.current) pendingPush.current();
  }, [pendingItems]);

  // 关闭弹幕 = 只隐藏这一层（引擎继续跑、弹幕继续上屏），
  // 这样重新打开时立刻能看见当前时刻的弹幕，而不是等下一批过来。
  return (
    <div
      className={'pl-danmaku' + (enabled ? '' : ' pl-danmaku-off')}
      ref={layerRef}
      style={{ opacity: Math.max(0, Math.min(100, settings?.opacity ?? 100)) / 100 }}
      aria-hidden="true"
    />
  );
}