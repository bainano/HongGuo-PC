import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { setAuthState, onLoginModal, clearLoginIntent, openLoginModal, broadcastAuthChanged } from '../auth.js';
import {
  checkLoginQrcode,
  fetchAuthState,
  fetchLoginQrcode,
  importAuthCookies,
  loginWithCode,
  sendLoginCode
} from '../authApi.js';
import '../styles/login.css';

// ===== 登录弹窗（复刻官方 hongguoduanju.com 登录弹窗）=====
// 尺寸/颜色/间距全部取自官方真实渲染（headless Edge 量取）：
//   卡片 800×486、圆角 20、底色 rgb(34,36,36)；
//   左栏 400 宽（padding 146 40 0）：验证码登录 → 手机号/验证码输入 → 协议 → 登录/注册；
//   右栏 400 宽（padding-top 80）：扫码登录 → 两个 App Tab（活动项 156×2 橙色下划线）
//   → 132×132 白色二维码块 → 三行扫码说明。
// 登录真实走官方 passport 端点（后端 /api/auth/* 代理）：扫码可完整轮询到登录成功；
// 短信发码/登录受官方滑块风控约束（返回 1105），此时给出明确原因与「改用扫码」引导。

const AREA_CODE = '+86';
const POLL_INTERVAL_MS = 2000;

function CloseIcon() {
  // 图标 path 原样取自官网关闭按钮（20×20，白 0.3 描边；hover 时由 CSS 换 0.8 白底色块）
  return (
    <svg width="20" height="20" viewBox="0 0 20 20" fill="none" aria-hidden="true">
      <path
        d="M14.9621 3.71209C15.3282 3.34597 15.9221 3.34597 16.2883 3.71209C16.6544 4.0782 16.6544 4.67214 16.2883 5.03826L11.3263 10.0002L16.2883 14.9621C16.6544 15.3282 16.6544 15.9221 16.2883 16.2883C15.9221 16.6544 15.3282 16.6544 14.9621 16.2883L10.0002 11.3263L5.03826 16.2883C4.67214 16.6544 4.0782 16.6544 3.71209 16.2883C3.34597 15.9221 3.34597 15.3282 3.71209 14.9621L8.674 10.0002L3.71209 5.03826C3.34597 4.67214 3.34597 4.0782 3.71209 3.71209C4.0782 3.34597 4.67214 3.34597 5.03826 3.71209L10.0002 8.674L14.9621 3.71209Z"
        fill="currentColor"
        fillOpacity="0.3"
      />
    </svg>
  );
}

function ArrowDown() {
  return (
    <svg width="12" height="12" viewBox="0 0 12 12" fill="none" aria-hidden="true">
      <path d="M3 4.5 6 7.5 9 4.5" stroke="currentColor" strokeWidth="1.2" strokeLinecap="round" strokeLinejoin="round" />
    </svg>
  );
}

// 抖音 logo（官方弹窗里 Tab 的图标，path 原样取自官网）
function DouyinIcon() {
  return (
    <svg width="12.989" height="14.805" viewBox="0 0 12.989 14.805" fill="none" aria-hidden="true">
      <path
        fill="currentColor"
        d="M12.97 6.128a6.1 6.1 0 0 1-3.544-1.126v5.095a4.71 4.71 0 0 1-4.713 4.708A4.71 4.71 0 0 1 0 10.097 4.71 4.71 0 0 1 5.472 5.45v2.7a2.102 2.102 0 1 0 1.363 1.967V0h2.63a3.523 3.523 0 0 0 3.524 3.521v2.607z"
      />
    </svg>
  );
}

// 官方「我的」界面右上角菜单图标（☰），官网用 svg 背景图实现，这里内联同形图标
function MenuIcon() {
  return (
    <span className="lg-qr-menu" aria-hidden="true">
      <svg width="16" height="16" viewBox="0 0 16 16" fill="none">
        <path d="M2 4h12M2 8h12M2 12h12" stroke="currentColor" strokeWidth="1.3" strokeLinecap="round" />
      </svg>
    </span>
  );
}

export default function LoginHost() {
  const [open, setOpen] = useState(false);
  const [intent, setIntent] = useState(null);

  // 启动时拉一次登录态（后端落盘的会话），并订阅弹窗开关
  useEffect(() => {
    let alive = true;
    fetchAuthState()
      .then((s) => {
        if (!alive || !s) return;
        setAuthState({ loggedIn: Boolean(s.loggedIn), user: s.user || null });
      })
      .catch(() => {});
    return () => {
      alive = false;
    };
  }, []);

  useEffect(
    () =>
      onLoginModal(({ open: next, intent: why }) => {
        setIntent(why || null);
        setOpen(Boolean(next));
      }),
    []
  );

  const close = useCallback(() => {
    setOpen(false);
    clearLoginIntent();
  }, []);

  if (!open) return null;
  return <LoginModal intent={intent} onClose={close} onLoggedIn={() => setOpen(false)} />;
}

function LoginModal({ intent, onClose, onLoggedIn }) {
  // 左栏：短信验证码
  const [phone, setPhone] = useState('');
  const [code, setCode] = useState('');
  const [error, setError] = useState('');
  const [sending, setSending] = useState(false);
  const [countdown, setCountdown] = useState(0);
  const [submitting, setSubmitting] = useState(false);
  const [riskBlocked, setRiskBlocked] = useState(false);
  const [officialPending, setOfficialPending] = useState(false);
  const [douyinPending, setDouyinPending] = useState(false);

  // 右栏：扫码
  const [qrTab, setQrTab] = useState('hongguo'); // 'hongguo' | 'douyin'
  const [qr, setQr] = useState(null); // { qrcode, token, expireAt }
  const [qrState, setQrState] = useState('loading'); // loading | ready | expired | scanned | error
  const [qrError, setQrError] = useState('');
  const pollRef = useRef(null);

  // 倒计时（获取验证码后 60s）
  useEffect(() => {
    if (countdown <= 0) return undefined;
    const t = setTimeout(() => setCountdown((n) => n - 1), 1000);
    return () => clearTimeout(t);
  }, [countdown]);

  // 关闭时清理轮询
  useEffect(() => () => clearInterval(pollRef.current), []);

  const phoneValid = /^1\d{10}$/.test(phone);
  const codeValid = /^\d{4,6}$/.test(code);

  // ---------- 扫码：取码 + 轮询 ----------
  // 官方弹窗的两个 Tab 用的是同一个红果 aid=513755 二维码（抖音 Tab 只是换说明文案），
  // 所以「抖音App」Tab 不再复用后端二维码，而是走官方 OAuth 授权页（见 onDouyinLogin）。
  const loadQr = useCallback(async () => {
    clearInterval(pollRef.current);
    if (qrTab === 'douyin') {
      setQr(null);
      setQrState('douyin');
      return;
    }
    setQrState('loading');
    setQrError('');
    try {
      const res = await fetchLoginQrcode();
      if (!res || !res.ok) {
        setQrState('error');
        setQrError(res?.message || '二维码获取失败');
        return;
      }
      setQr({ qrcode: res.qrcode, token: res.token, expireAt: res.expireAt || 0 });
      setQrState('ready');
      const token = res.token;
      pollRef.current = setInterval(async () => {
        try {
          const r = await checkLoginQrcode(token);
          if (!r) return;
          if (r.status === 'success' && r.user) {
            clearInterval(pollRef.current);
            setAuthState({ loggedIn: true, user: r.user });
            broadcastAuthChanged();
            onLoggedIn && onLoggedIn();
            return;
          }
          if (r.status === 'canceled' || r.status === 'expired') {
            clearInterval(pollRef.current);
            setQrState('expired');
            setQrError(r.message || (r.status === 'expired' ? '二维码已过期，请刷新' : '已在手机上取消登录'));
            return;
          }
          if (r.status === 'scanned' || r.status === 'confirmed') setQrState('scanned');
        } catch (_) {
          // 单次轮询失败忽略，继续等下一轮
        }
      }, POLL_INTERVAL_MS);
    } catch (e) {
      setQrState('error');
      setQrError('登录服务未连接');
    }
  }, [onLoggedIn, qrTab]);

  useEffect(() => {
    loadQr();
    return () => clearInterval(pollRef.current);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [qrTab]);

  // ---------- 短信 ----------
  const onSendCode = async () => {
    if (!phoneValid || sending || countdown > 0) return;
    setSending(true);
    setError('');
    setRiskBlocked(false);
    try {
      const r = await sendLoginCode(phone);
      if (r?.ok) {
        setCountdown(60);
      } else {
        // 官方风控：1105「滑动滑块进行验证」——服务端无法通过滑块，引导改用扫码
        setRiskBlocked(Boolean(r?.verifyRequired) || r?.code === 1105);
        setError(r?.message || '验证码发送失败');
        // 平台限频（错误码 7）：按平台给的等待秒数直接上倒计时，避免用户继续点
        if (r?.retryAfter > 0) setCountdown(Number(r.retryAfter));
      }
    } catch (e) {
      setError('登录服务未连接');
    } finally {
      setSending(false);
    }
  };

  const onSubmit = async () => {
    if (!phoneValid || !codeValid || submitting) return;
    setSubmitting(true);
    setError('');
    try {
      const r = await loginWithCode(phone, code);
      if (r?.ok && r.user) {
        setAuthState({ loggedIn: true, user: r.user });
        broadcastAuthChanged();
        onLoggedIn && onLoggedIn();
      } else {
        setRiskBlocked(Boolean(r?.verifyRequired) || r?.code === 1105);
        setError(r?.message || '登录失败');
      }
    } catch (e) {
      setError('登录服务未连接');
    } finally {
      setSubmitting(false);
    }
  };

  // ---------- 官方页面兜底 ----------
  // 官方 web 发码请求由站点安全 SDK 签名（a_bogus），自建请求拿不到签名 → 服务端一律要求滑块
  // （error_code 1105）。这里打开内嵌官方页面，让用户在官方页里真滑一次滑块完成登录，
  // 再把该页面写下的 cookie 交给后端建立会话（POST /api/auth/cookies）。
  const onOfficialLogin = useCallback(() => {
    const api = typeof window !== 'undefined' ? window.hgWin : null;
    if (!api || !api.openOfficialLogin) {
      setError('当前环境不支持官方页面登录');
      return;
    }
    setOfficialPending(true);
    api.openOfficialLogin(phone);
  }, [phone]);

  // ---------- 抖音账号登录 ----------
  // 官方 web 的抖音登录是 OAuth 授权码流程，授权页在
  // open.douyin.com/platform/oauth/pc/auth（旧 connect 端点会静默复用浏览器已有的抖音登录态，
  // 于是每次都登回同一个老账号）。pc/auth 是「每次都要手机扫码」的授权页，
  // 二维码由抖音页自己出；用户在抖音App里扫哪个账号就登哪个，换号不需要清任何残留。
  // 扫码确认后自动回跳红果站点并换出会话 cookie，再由主进程回传。
  const onDouyinLogin = useCallback(() => {
    const api = typeof window !== 'undefined' ? window.hgWin : null;
    if (!api || !api.openDouyinLogin) {
      setError('当前环境不支持抖音授权登录');
      return;
    }
    setDouyinPending(true);
    api.openDouyinLogin();
  }, []);

  useEffect(() => {
    const api = typeof window !== 'undefined' ? window.hgWin : null;
    if (!api || !api.onOfficialLoginCookies) return undefined;
    const offOk = api.onOfficialLoginCookies(async (payload) => {
      setOfficialPending(false);
      setDouyinPending(false);
      try {
        const r = await importAuthCookies(payload.cookies || []);
        if (r?.ok && r.user) {
          setAuthState({ loggedIn: true, user: r.user });
          broadcastAuthChanged();
          onLoggedIn && onLoggedIn();
        } else {
          setError(r?.message || '官方登录会话导入失败');
        }
      } catch (_) {
        setError('登录服务未连接');
      }
    });
    const offClose = api.onOfficialLoginClosed
      ? api.onOfficialLoginClosed(() => {
          setOfficialPending(false);
          setDouyinPending(false);
        })
      : null;
    return () => {
      if (offOk) offOk();
      if (offClose) offClose();
    };
  }, [onLoggedIn]);

  // 回车提交
  const onKeyDown = (e) => {
    if (e.key === 'Enter') onSubmit();
    if (e.key === 'Escape') onClose && onClose();
  };

  // 二维码文案（官方 copywriting 的 title/desc，取不到时用默认三行说明）
  const qrHint = useMemo(() => {
    const app = qrTab === 'hongguo' ? '红果短剧App' : '抖音App';
    return (
      <>
        <div className="lg-hint-line">
          使用 <span className="lg-hint-app">{app}</span>
        </div>
        <div className="lg-hint-line">
          在“我的”界面右上角，找到 <MenuIcon />
          入口
        </div>
        <div className="lg-hint-line">可在功能列表中找到扫一扫</div>
      </>
    );
  }, [qrTab]);

  const expired = qr && qr.expireAt && Date.now() > qr.expireAt;

  return (
    <div className="lg-mask" role="presentation" onMouseDown={(e) => e.target === e.currentTarget && onClose && onClose()}>
      <div
        className="lg-card"
        role="dialog"
        aria-modal="true"
        aria-label="登录红果短剧"
        onKeyDown={onKeyDown}
      >
        <div className="lg-glow" aria-hidden="true" />
        <h2 className="lg-title">登录发现更多精彩内容</h2>
        <button type="button" className="lg-close" aria-label="关闭登录弹窗" onClick={onClose}>
          <CloseIcon />
        </button>

        <div className="lg-body">
          {/* ---------- 左栏：验证码登录 ---------- */}
          <div className="lg-left">
            <p className="lg-left-title">验证码登录</p>
            <div className="lg-field">
              <div className="lg-area">
                <span className="lg-area-code">{AREA_CODE}</span>
                <ArrowDown />
              </div>
              <input
                className="lg-input"
                type="tel"
                inputMode="numeric"
                maxLength={11}
                placeholder="请输入手机号"
                aria-label="请输入手机号"
                value={phone}
                onChange={(e) => setPhone(e.target.value.replace(/\D/g, ''))}
              />
            </div>
            <div className="lg-field">
              <input
                className="lg-input"
                type="tel"
                inputMode="numeric"
                maxLength={6}
                placeholder="请输入验证码"
                aria-label="请输入验证码"
                value={code}
                onChange={(e) => setCode(e.target.value.replace(/\D/g, ''))}
              />
              <button
                type="button"
                className="lg-send"
                disabled={!phoneValid || sending || countdown > 0}
                onClick={onSendCode}
              >
                {countdown > 0 ? `${countdown}s 后重发` : sending ? '发送中…' : '获取验证码'}
              </button>
            </div>
            <div className="lg-error" role="alert">
              {error}
              {error
                ? (
                    <>
                      {riskBlocked && (
                        <button type="button" className="lg-error-action" onClick={() => setQrTab('hongguo')}>
                          请改用扫码登录
                        </button>
                      )}
                      <button
                        type="button"
                        className="lg-error-action lg-error-action-official"
                        onClick={onOfficialLogin}
                        disabled={officialPending}
                      >
                        {officialPending ? '请在官方窗口中完成…' : '在官方页面完成验证'}
                      </button>
                    </>
                  )
                : null}
            </div>
            <p className="lg-agreement">
              登录即代表{' '}
              <a href="https://web.qznovel.com/wap-hongguo/dr-agreement-v2-ad.html" target="_blank" rel="noreferrer">
                用户协议
              </a>{' '}
              和{' '}
              <a href="https://web.qznovel.com/wap-hongguo/dr-privacy-v3-ad.html" target="_blank" rel="noreferrer">
                隐私政策
              </a>
            </p>
            <button
              type="button"
              className={'lg-submit' + (phoneValid && codeValid ? '' : ' lg-submit-disabled')}
              disabled={!phoneValid || !codeValid || submitting}
              onClick={onSubmit}
            >
              {submitting ? '登录中…' : '登录/注册'}
            </button>
          </div>

          <div className="lg-divider" aria-hidden="true" />

          {/* ---------- 右栏：扫码登录 ---------- */}
          <div className="lg-right">
            <p className="lg-qr-title">扫码登录</p>
            <div className="lg-tabs" role="tablist" aria-label="扫码登录方式">
              <button
                type="button"
                role="tab"
                aria-selected={qrTab === 'hongguo'}
                className={'lg-tab' + (qrTab === 'hongguo' ? ' lg-tab-active' : '')}
                onClick={() => setQrTab('hongguo')}
              >
                <img
                  className="lg-tab-icon"
                  src="https://lf-fe.fqnovelstatic.com/obj/novel-fanqie-fe/growth/incentive-h5-monorepo/apps/hongguo/static/image/hongguo-app.7b1d2a429f.png"
                  alt=""
                  aria-hidden="true"
                />
                <span className="lg-tab-text">红果短剧App</span>
              </button>
              <button
                type="button"
                role="tab"
                aria-selected={qrTab === 'douyin'}
                className={'lg-tab' + (qrTab === 'douyin' ? ' lg-tab-active' : '')}
                aria-label="抖音登录"
                onClick={() => setQrTab('douyin')}
              >
                <DouyinIcon />
                <span className="lg-tab-text">抖音App</span>
              </button>
            </div>
            {qrTab === 'douyin' ? (
              <>
                {/* 抖音登录走官方 PC 授权页 pc/auth：二维码由抖音页自己出，这里只放一枚抖音图标占位 */}
                <div className="lg-douyin-hero" aria-hidden="true">
                  <span className="lg-douyin-icon">
                    <DouyinIcon />
                  </span>
                </div>
                <div className="lg-hint lg-hint-douyin">
                  <div className="lg-hint-line">
                    用 <span className="lg-hint-app">抖音App</span> 扫码授权
                  </div>
                </div>
                <button
                  type="button"
                  className="lg-douyin-btn"
                  onClick={onDouyinLogin}
                  disabled={douyinPending}
                >
                  {douyinPending ? '请在授权窗口中完成…' : '打开抖音授权登录'}
                </button>
              </>
            ) : (
              <>
                <div className="lg-qr-wrap">
                  {qrState === 'ready' && qr && !expired && (
                    <img className="lg-qr-img" src={qr.qrcode} alt="登录二维码" />
                  )}
                  {qrState === 'loading' && <div className="lg-qr-skeleton" />}
                  {(qrState === 'expired' || expired) && (
                    <button type="button" className="lg-qr-refresh" onClick={loadQr}>
                      <span>二维码已失效</span>
                      <span className="lg-qr-refresh-tip">点击刷新</span>
                    </button>
                  )}
                  {qrState === 'scanned' && (
                    <div className="lg-qr-mask">
                      <span>已扫码</span>
                      <span className="lg-qr-refresh-tip">请在手机上确认</span>
                    </div>
                  )}
                  {qrState === 'error' && (
                    <button type="button" className="lg-qr-refresh" onClick={loadQr}>
                      <span>{qrError || '二维码获取失败'}</span>
                      <span className="lg-qr-refresh-tip">点击重试</span>
                    </button>
                  )}
                </div>
                <div className="lg-hint">{qrHint}</div>
              </>
            )}
          </div>
        </div>
        {intent && <p className="lg-intent">登录后即可{intent}</p>}
      </div>
    </div>
  );
}

// 供其它模块在非 React 环境（如事件回调）直接唤起弹窗
export { openLoginModal };
