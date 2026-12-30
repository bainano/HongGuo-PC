import React, { useCallback, useEffect, useRef, useState } from 'react';
import { fetchCharacter, prefetchDetail, cancelPrefetch } from '../api.js';
import { SkeletonCharacter } from './Skeletons.jsx';
import Tip from './Tooltip.jsx';
import { formatCount, parseTags } from '../seriesMeta.js';
import { isActorFollowed, toggleActorFollow, onActorFollowChange, pushActorFollow, syncActorFollowFromServer } from '../actorFollow.js';
import { copyText, CopyIcon, CheckIcon } from '../clipboard.jsx';
import officialVPng from '../assets/official-v.png';
import registeredPng from '../assets/registered.png';

// 演员详情页（对照原站 character 页结构）：
//   顶部 hero：圆形头像（右下角蓝V认证标识）+ 姓名（旁“已入驻”标识）+ 头衔胶囊 + 红果号
//             + 简介 + 关注/粉丝/获赞；关注按钮贴信息区右上角，竖向覆盖姓名行 + 头衔行
//   下方：最新短剧 / 最热短剧 tabs + 短剧网格（5 列）
// onOpen(seriesId)：点击短剧卡片 → 切换到该剧详情。

export default function CharacterPage({ characterId, onOpen }) {
  const [data, setData] = useState(null);
  const [error, setError] = useState(null);
  const [sortBy, setSortBy] = useState('new'); // 'new' 最新短剧 | 'hot' 最热短剧
  const [followed, setFollowed] = useState(false);
  // 官方关系读数：真实粉丝数 / 获赞数（拿不到就是 null，页面显示 —）
  const [relation, setRelation] = useState(null);
  const [copied, setCopied] = useState(false);
  const copyTimer = useRef(null);

  useEffect(() => {
    let alive = true;
    setData(null);
    setError(null);
    setSortBy('new');
    fetchCharacter(characterId)
      .then((d) => {
        if (alive) setData(d);
      })
      .catch((e) => {
        if (alive) setError(e.message);
      });
    return () => {
      alive = false;
    };
  }, [characterId]);

  // 本机关注态：进入页面按演员 id 读一次，并跟随其他窗口/页面的切换实时同步
  useEffect(() => {
    setFollowed(isActorFollowed(characterId));
    return onActorFollowChange(() => setFollowed(isActorFollowed(characterId)));
  }, [characterId]);

  // 官方关系校正：拿到红果号后向账号接口确认一次「我到底关注没关注 TA」
  // （手机 App 里关注/取关过的，回来这里要能对上），顺带取 TA 的真实粉丝数、获赞数
  useEffect(() => {
    if (!data?.redId) return;
    let alive = true;
    syncActorFollowFromServer({
      id: data.id,
      redId: data.redId,
      name: data.name,
      avatar: data.avatar,
      role: data.role,
    }).then((rel) => {
      if (alive && rel) setRelation(rel);
    });
    return () => {
      alive = false;
    };
  }, [data]);

  useEffect(() => () => clearTimeout(copyTimer.current), []);

  // 复制演员红果号：与个人页的复制按钮同一套写入与「已复制」反馈
  const redId = String(data?.redId || '');
  const copyRedId = useCallback(async () => {
    if (!redId) return;
    const ok = await copyText(redId);
    if (!ok) return;
    setCopied(true);
    clearTimeout(copyTimer.current);
    copyTimer.current = setTimeout(() => setCopied(false), 1600);
  }, [redId]);

  if (error) {
    return (
      <main className="ch-page">
        <div className="dt-container">
          <div className="load-error">演员页加载失败（{error}）</div>
        </div>
      </main>
    );
  }

  if (!data) {
    return (
      <main className="ch-page">
        <SkeletonCharacter />
      </main>
    );
  }

  const items = Array.isArray(data.items) ? data.items : [];
  // 最新短剧：按上架时间倒序；最热短剧：按热度分倒序
  const sortedItems =
    sortBy === 'hot'
      ? [...items].sort((a, b) => (b.heatScore || 0) - (a.heatScore || 0))
      : [...items].sort((a, b) => (b.createTime || 0) - (a.createTime || 0));
  // 第二行头衔胶囊：优先用后端拆好的 tags（女演员 / 男演员 / 虚拟人物…），
  // 老数据只有空格拼接的 role 时按空格再拆一次，保证每个头衔都单独成胶囊。
  const tags = Array.isArray(data.tags) && data.tags.length
    ? data.tags
    : String(data.role || '').split(/\s+/).filter(Boolean);

  return (
    <main className="ch-page">
      <div className="dt-container">
        {/* hero：头像 + 信息 */}
        <section className="ch-hero">
          <div className="ch-avatar-box">
            {data.avatar ? (
              <img className="ch-avatar" src={data.avatar} alt={data.name} />
            ) : (
              <span className="ch-avatar ch-avatar-empty" aria-hidden="true" />
            )}
            {data.isBlueVip && (
              <Tip label="蓝V认证">
                <img
                  className="ch-avatar-v"
                  src={officialVPng}
                  alt="蓝V认证"
                  draggable="false"
                />
              </Tip>
            )}
          </div>
          <div className="ch-info">
            {/* 姓名行 + 头衔行包成一块：关注按钮绝对定位到这块的右上角，
                高度恰好等于这两行合并的高度（见 detail.css .ch-follow-btn） */}
            <div className="ch-head-wrap">
              <Tip label={followed ? '已关注' : '关注该演员'}>
                <button
                  type="button"
                  className={'ch-follow-btn' + (followed ? ' ch-follow-btn-on' : '')}
                  aria-pressed={followed}
                  onClick={() => {
                    const actor = {
                      id: data.id,
                      name: data.name,
                      avatar: data.avatar,
                      role: data.role,
                      redId: data.redId,
                    };
                    // 先按本机台账即时切换（按钮不等网络），再打官方关注接口；
                    // 接口被风控挡回时保留本机状态，界面不回跳
                    setFollowed(toggleActorFollow(actor));
                    pushActorFollow(actor).catch(() => {});
                  }}
                >
                  {followed ? '已关注' : '＋ 关注'}
                </button>
              </Tip>

              <div className="ch-name-row">
                <h1 className="ch-name">{data.name}</h1>
                {data.hasRegistered && (
                  <Tip label="已入驻">
                    <img
                      className="ch-registered"
                      src={registeredPng}
                      alt="已入驻"
                      draggable="false"
                    />
                  </Tip>
                )}
              </div>

              {/* 第二行：头衔胶囊 + 红果号（可复制） */}
              <div className="ch-meta-row">
                {tags.map((t, i) => (
                  <span className="hg-tag hg-tag--card ch-tag" key={`${t}-${i}`}>{t}</span>
                ))}
                {redId && (
                  <span className="ch-redid">
                    <span className="ch-redid-label">红果号</span>
                    <span className="ch-redid-value">{redId}</span>
                    <Tip label={copied ? '已复制' : '复制红果号'}>
                      <button
                        type="button"
                        className={'ch-redid-copy' + (copied ? ' ch-redid-copy-done' : '')}
                        onClick={copyRedId}
                        aria-label="复制红果号"
                      >
                        {copied ? <CheckIcon /> : <CopyIcon />}
                      </button>
                    </Tip>
                  </span>
                )}
              </div>
            </div>

            {data.description && <p className="ch-desc">{data.description}</p>}
            <div className="ch-stats">
              <div className="ch-stat">
                <span className="ch-stat-value">{formatCount(data.followCount)}</span>
                <span className="ch-stat-label">关注</span>
              </div>
              <div className="ch-stat">
                <span className="ch-stat-value">{formatCount(relation?.fans ?? data.fansCount)}</span>
                <span className="ch-stat-label">粉丝</span>
              </div>
              <div className="ch-stat">
                <span className="ch-stat-value">{formatCount(relation?.digged ?? data.diggedCount)}</span>
                <span className="ch-stat-label">获赞</span>
              </div>
            </div>
          </div>
        </section>

        {/* 短剧列表：最新 / 最热 tabs */}
        {items.length > 0 && (
          <section className="ch-section">
            <div className="ch-tabs" role="tablist" aria-label="短剧列表">
              <button
                type="button"
                role="tab"
                aria-pressed={sortBy === 'new'}
                className={'ch-tab' + (sortBy === 'new' ? ' ch-tab-active' : '')}
                onClick={() => setSortBy('new')}
              >
                最新短剧
              </button>
              <button
                type="button"
                role="tab"
                aria-pressed={sortBy === 'hot'}
                className={'ch-tab' + (sortBy === 'hot' ? ' ch-tab-active' : '')}
                onClick={() => setSortBy('hot')}
              >
                最热短剧
              </button>
            </div>
            <div className="ch-card-list">
              {sortedItems.map((it) => (
                <CharacterCard key={it.id} item={it} onOpen={onOpen} />
              ))}
            </div>
          </section>
        )}
      </div>
    </main>
  );
}

function CharacterCard({ item, onOpen }) {
  const tags = parseTags(item.tags).slice(0, 3);
  return (
    <a className="ch-card" href="#" onClick={(e) => { e.preventDefault(); onOpen && onOpen(item.id); }}
      onMouseEnter={() => prefetchDetail(item.id)} onMouseLeave={() => cancelPrefetch(item.id)}>
      <div className="ch-card-cover-box">
        <img className="ch-card-cover" src={item.cover} alt={item.title} loading="lazy" />
        {item.heatText && <span className="ch-card-heat">{item.heatText}</span>}
      </div>
      <p className="ch-card-title">{item.title}</p>
      {tags.length > 0 && (
        <div className="ch-card-tags">
          {tags.map((t, i) => (
            <span className="hg-tag hg-tag--mini ch-card-tag" key={i}>{t}</span>
          ))}
        </div>
      )}
    </a>
  );
}
