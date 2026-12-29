import React, { useCallback, useEffect, useRef, useState } from 'react';
import EmojiText from './EmojiText.jsx';
import EmojiPicker from './EmojiPicker.jsx';
import { fetchCommentReplies, submitEpisodeCommentReply } from '../api.js';
import { requireLogin } from '../auth.js';
import { addPending, listPendingReplies, onPendingChange } from '../pendingUgc.js';

// 播放页评论项：完全照原站播放页评论区结构（实测 DOM + 计算样式）
//   article.pc-AUpIJu  position:relative / display:flex / column
//   ① 作者行 .pc-qvMVv9  padding-left:32 / height:16 / flex gap8 / 12px
//      头像 absolute left:0 top:0 24×24 圆，名字 rgba(255,255,255,.5)
//   ② 正文 p.pc-F9tZfe    padding-left:32 / margin-top:8 / 14px lh22 / .95 / pre-wrap
//   ③ 操作行 .pc-player-actions-*  margin-left:32 / margin-top:8 / h24 / flex gap12 / 12px
//      time .5、回复按钮 .7、点赞（心形 12 + 数字）右对齐
//   ④ 回复区 .pc-HwCU5p  margin:12px 0 0 44px，行 flex gap8（头像 24 圆、名字 12/.5、
//      正文 14/22、底部 time+回复+赞 12/.4）
//   列表容器 .pc-Pu9js6 gap:24
//   列表尾部按钮 .pc-Zqlsvz margin-top:28 / 14px / .4 / 左对齐（「前往 App 查看更多评论」）
const LIKE_SVG =
  'https://lf-fe.fqnovelstatic.com/obj/novel-fanqie-fe/growth/incentive-h5-monorepo/apps/hongguo/static/svg/reply-like.3ee2c9d557.svg';

function fmtTime(ts) {
  const n = Number(ts) || 0;
  if (!n) return '';
  const d = new Date(n * 1000);
  if (Number.isNaN(d.getTime())) return '';
  const p = (x) => String(x).padStart(2, '0');
  return `${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}`;
}

const PAGE = 10;

// 点赞：原站是 <small><img reply-like.svg/>349</small>，右对齐
function LikeCount({ count }) {
  const n = Number(count) || 0;
  if (n <= 0) return null;
  return (
    <span className="pl-comment-like" aria-label={`${n} 个赞`}>
      <img src={LIKE_SVG} alt="" aria-hidden="true" draggable="false" />
      <span>{n}</span>
    </span>
  );
}

export function CommentSkeleton({ lines = 2 }) {
  return (
    <article className="pl-comment" aria-hidden="true">
      <div className="pl-comment-author">
        <span className="pl-comment-avatar pl-comment-avatar-empty" />
        <span className="pl-comment-name sk sk-text" style={{ width: 84 }}>
          &nbsp;
        </span>
      </div>
      <p className="pl-comment-text sk sk-text">
        {Array.from({ length: lines }, (_, i) => (
          <span key={i}>
            &nbsp;
            <br />
          </span>
        ))}
      </p>
    </article>
  );
}

// 回复输入区：表情按钮 + textarea + 发送/取消（表情以 [名称] token 插入，渲染复用 EmojiText）
function ReplyComposer({ value, onChange, onSend, onCancel, sending, placeholder }) {
  const taRef = useRef(null);
  const insertEmoji = (name) => {
    const token = `[${name}]`;
    const el = taRef.current;
    const start = el ? el.selectionStart : value.length;
    const end = el ? el.selectionEnd : value.length;
    const next = value.slice(0, start) + token + value.slice(end);
    onChange(next.slice(0, 500));
    requestAnimationFrame(() => {
      if (!el) return;
      el.focus();
      const pos = Math.min(start + token.length, next.length);
      el.setSelectionRange(pos, pos);
    });
  };
  return (
    <div className="pl-reply-composer">
      <textarea
        ref={taRef}
        className="pl-composer-input pl-reply-input"
        value={value}
        maxLength={500}
        rows={2}
        autoFocus
        placeholder={placeholder || '回复…'}
        onChange={(e) => onChange(e.target.value)}
        onKeyDown={(e) => {
          if (e.key === 'Enter' && (e.metaKey || e.ctrlKey)) {
            e.preventDefault();
            onSend();
          }
          if (e.key === 'Escape') onCancel();
        }}
      />
      <div className="pl-composer-actions">
        <EmojiPicker onPick={insertEmoji} />
        <span className="pl-composer-count">{value.length}/500</span>
        <button type="button" className="pl-composer-cancel" onClick={onCancel} disabled={sending}>
          取消
        </button>
        <button
          type="button"
          className="pl-composer-send"
          onClick={onSend}
          disabled={sending || !value.trim()}
        >
          {sending ? '发送中…' : '回复'}
        </button>
      </div>
    </div>
  );
}

export default function PlayerCommentItem({ review, seriesId, episodeId, onToast }) {
  const replyCount = Number(review?.replyCount) || 0;
  const [open, setOpen] = useState(false);
  const [items, setItems] = useState([]);
  const [total, setTotal] = useState(0);
  const [nextOffset, setNextOffset] = useState(0);
  const [hasMore, setHasMore] = useState(false);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState(null);
  const [replyOpen, setReplyOpen] = useState(false);
  const [replyText, setReplyText] = useState('');
  const [replySending, setReplySending] = useState(false);
  // 我在这条评论下发出的回复（审核期官方列表不可见）：读本地台账，跨刷新/重启保留；
  // 公开评论区出现同 id（回复走主评论通道发布）时台账自动清理。
  const [pending, setPending] = useState(() => listPendingReplies(episodeId, review.id));
  const inflight = useRef(false);

  useEffect(() => {
    const sync = () => setPending(listPendingReplies(episodeId, review.id));
    sync();
    return onPendingChange(sync);
  }, [episodeId, review.id]);

  const load = useCallback(
    async (offset) => {
      if (inflight.current) return;
      inflight.current = true;
      setLoading(true);
      setError(null);
      try {
        const data = await fetchCommentReplies(seriesId, episodeId, review.id, offset, PAGE);
        setItems((prev) => (offset === 0 ? data.items : prev.concat(data.items)));
        setTotal(Number(data.total) || 0);
        setNextOffset(Number(data.nextOffset) || 0);
        setHasMore(Boolean(data.hasMore));
      } catch (e) {
        setError(e?.message || '加载失败');
      } finally {
        inflight.current = false;
        setLoading(false);
      }
    },
    [seriesId, episodeId, review.id]
  );

  const toggle = useCallback(() => {
    const next = !open;
    setOpen(next);
    if (next && items.length === 0 && !error) load(0);
  }, [open, items.length, error, load]);

  const sendReply = useCallback(async () => {
    const text = replyText.trim();
    if (!text || replySending) return;
    if (!requireLogin('回复评论')) return;
    setReplySending(true);
    try {
      const r = await submitEpisodeCommentReply(seriesId, episodeId, text, review.id);
      if (!r?.ok) {
        onToast?.(r?.error || '回复失败');
        return;
      }
      const pendingStatus = r.status === 1 ? 1 : 2;
      addPending({
        id: r.id || '',
        kind: 'reply',
        vid: episodeId,
        seriesId,
        parentId: review.id,
        content: text,
        createdAt: r.createdAt || Math.floor(Date.now() / 1000),
        status: pendingStatus,
      });
      setReplyText('');
      setReplyOpen(false);
      // 官方可见的回复金额不变；本地立刻可见，所以直接把回复区展开
      setOpen(true);
      onToast?.(pendingStatus === 1 ? '回复已发布' : '回复已提交，审核通过后展示');
    } catch (e) {
      onToast?.(e?.data?.error || e?.message || '回复失败');
    } finally {
      setReplySending(false);
    }
  }, [replyText, replySending, seriesId, episodeId, review.id, onToast]);

  const hasReplies = replyCount > 0 || pending.length > 0;

  return (
    <article className="pl-comment">
      <div className="pl-comment-author">
        {review.userAvatar ? (
          <img
            className="pl-comment-avatar"
            src={review.userAvatar}
            alt=""
            loading="lazy"
            decoding="async"
          />
        ) : (
          <span className="pl-comment-avatar pl-comment-avatar-empty" aria-hidden="true" />
        )}
        <span className="pl-comment-name">{review.userName}</span>
      </div>
      <p className="pl-comment-text">
        <EmojiText text={review.content} />
      </p>
      <div className="pl-comment-actions">
        <time className="pl-comment-time" dateTime={fmtTime(review.createdAt)}>
          {fmtTime(review.createdAt)}
        </time>
        <button
          type="button"
          className={'pl-comment-reply' + (replyOpen ? ' pl-comment-reply-on' : '')}
          aria-expanded={replyOpen}
          onClick={() => {
            if (!requireLogin('回复评论')) return;
            setReplyOpen((v) => !v);
          }}
        >
          回复
        </button>
        <LikeCount count={review.diggCount} />
      </div>

      {replyOpen && (
        <div className="pl-replies">
          <ReplyComposer
            value={replyText}
            onChange={setReplyText}
            onSend={sendReply}
            onCancel={() => setReplyOpen(false)}
            sending={replySending}
            placeholder={`回复 @${review.userName || '这条评论'}`}
          />
        </div>
      )}

      {hasReplies && (
        <div className="pl-replies">
          {replyCount > 0 && (
            <button
              type="button"
              className="pl-replies-toggle"
              aria-expanded={open}
              onClick={toggle}
            >
              {open ? '收起' : `查看 ${replyCount} 条回复`}
            </button>
          )}
          {(pending.length > 0 || open) && (
            <div className="pl-replies-list">
              {pending.map((it) => (
                <div className="pl-reply pl-reply-pending" key={it.id || `${it.createdAt}-${it.content}`}>
                  <span className="pl-reply-avatar pl-reply-avatar-empty" aria-hidden="true" />
                  <div className="pl-reply-main">
                    <span className="pl-reply-name">我</span>
                    <p className="pl-reply-text">
                      <EmojiText text={it.content} />
                    </p>
                    <div className="pl-reply-meta">
                      <time>{fmtTime(it.createdAt)}</time>
                      <span className="pl-reply-badge">
                        {Number(it.upstreamStatus) === 1 ? '已发布' : '审核中'}
                      </span>
                    </div>
                  </div>
                </div>
              ))}
              {open && items.map((it) => (
                <div className="pl-reply" key={it.id}>
                  {it.userAvatar ? (
                    <img
                      className="pl-reply-avatar"
                      src={it.userAvatar}
                      alt=""
                      loading="lazy"
                      decoding="async"
                    />
                  ) : (
                    <span className="pl-reply-avatar pl-reply-avatar-empty" aria-hidden="true" />
                  )}
                  <div className="pl-reply-main">
                    <span className="pl-reply-name">{it.userName}</span>
                    <p className="pl-reply-text">
                      <EmojiText text={it.content} />
                    </p>
                    <div className="pl-reply-meta">
                      <time>{fmtTime(it.createdAt)}</time>
                      <button type="button" className="pl-reply-btn">
                        回复
                      </button>
                      <LikeCount count={it.diggCount} />
                    </div>
                  </div>
                </div>
              ))}
              {open && loading && (
                <div className="pl-replies-status" role="status">
                  加载中…
                </div>
              )}
              {open && error && !loading && (
                <button
                  type="button"
                  className="pl-replies-more"
                  onClick={() => load(items.length ? nextOffset : 0)}
                >
                  加载失败，点击重试
                </button>
              )}
              {open && !loading && !error && hasMore && (
                <button type="button" className="pl-replies-more" onClick={() => load(nextOffset)}>
                  更多回复（{Math.max(total - items.length, 0)}）
                </button>
              )}
            </div>
          )}
        </div>
      )}
    </article>
  );
}
