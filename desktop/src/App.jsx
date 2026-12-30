import React, { Suspense, lazy, useEffect, useRef, useState } from 'react';
import Navbar from './components/Navbar.jsx';
import NavTools from './components/NavTools.jsx';
import ShareLinkModal from './components/ShareLinkModal.jsx';
import TitleBar from './components/TitleBar.jsx';
import WindowControls from './components/WindowControls.jsx';
import SectionRail from './components/SectionRail.jsx';
import CategoryPage from './components/CategoryPage.jsx';
import RankPage from './components/RankPage.jsx';
import DetailPage from './components/DetailPage.jsx';
// 全部热评页：路由级懒加载（首次进入才拉取该页代码块）
const ReviewsPage = lazy(() => import('./components/ReviewsPage.jsx'));
import PlayerPage from './components/PlayerPage.jsx';
import RecommendPage from './components/RecommendPage.jsx';
import LoginHost from './components/LoginModal.jsx';
import { openLoginModalLocal, syncAuthFromServer } from './auth.js';
import CharacterPage from './components/CharacterPage.jsx';
import SearchPage from './components/SearchPage.jsx';
import MinePage from './components/MinePage.jsx';
import SettingsWindow from './components/SettingsWindow.jsx';
import { SkeletonRails } from './components/Skeletons.jsx';
import { fetchHome } from './api.js';
import { parseHash, normalizeEntry, entryToHash } from './router.js';
import { useSettings } from './appSettings.js';

// 从 URL 查询参数解析「独立窗口」参数：
//   播放窗口 ?player=1&seriesId=X&episodeId=Y
//   推荐窗口 ?recommend=1
//   设置窗口 ?settings=1
function parseWindowQuery() {
  try {
    const sp = new URLSearchParams(window.location.search);
    if (sp.get('player') === '1') {
      return {
        mode: 'player',
        seriesId: sp.get('seriesId') || null,
        episodeId: sp.get('episodeId') || null,
        // 起播秒数：开关切换接力进度时由主进程带上，普通打开为 0
        startTime: Number(sp.get('startTime')) || 0
      };
    }
    if (sp.get('recommend') === '1') {
      return {
        mode: 'recommend',
        seriesId: null,
        episodeId: null,
        // 关掉「在主窗口内播放」时把主窗口正在看的那一部交接过来，避免推荐窗从第一条重来
        startSeriesId: sp.get('startSeriesId') || null
      };
    }
    if (sp.get('settings') === '1') {
      return { mode: 'settings', seriesId: null, episodeId: null };
    }
  } catch (_) {}
  return { mode: null, seriesId: null, episodeId: null };
}

export default function App() {
  const query = parseWindowQuery();

  // 全窗口统一的账号态同步：登录/退出只在主窗口发生，完成后主进程广播 auth:changed，
  // 其余窗口（设置窗、播放窗、推荐窗）据此重新拉一次后端登录态（回拉不再广播，避免回环）。
  useEffect(() => {
    const c = window.hgWin;
    if (!c || !c.onAuthChanged) return undefined;
    return c.onAuthChanged(() => {
      syncAuthFromServer();
    });
  }, []);

  // 独立播放窗口模式：仅渲染标题栏 + PlayerPage，不带导航栏
  if (query.mode === 'player') {
    return (
      <PlayerWindowApp
        seriesId={query.seriesId}
        episodeId={query.episodeId}
        startTime={query.startTime || 0}
      />
    );
  }

  // 独立推荐窗口模式：同一套窗口外壳 + 推荐页
  if (query.mode === 'recommend') {
    return <RecommendWindowApp startSeriesId={query.startSeriesId} />;
  }

  // 设置窗口模式：侧边栏 + 内容区（自绘标题栏与三键，不带导航栏）
  if (query.mode === 'settings') {
    return <SettingsWindow />;
  }

  return <MainApp />;
}

// 独立播放窗口外壳：共享标题栏（logo 回主窗口 + 前进/后退/刷新 + 窗口控制）+ 播放器页面。
// 播放历史栈：推荐区换剧、主窗口在已有播放窗口中打开新剧，均压栈；标题栏箭头快速切换。
function PlayerWindowApp({ seriesId, episodeId, startTime = 0 }) {
  // 历史栈（可变对象，配合 histState 驱动渲染）
  const histRef = useRef(null);
  if (histRef.current === null) {
    histRef.current = {
      stack: [{ seriesId, episodeId, startTime }],
      idx: 0
    };
  }
  const [cur, setCur] = useState({ seriesId, episodeId, startTime });
  const [histState, setHistState] = useState({ canBack: false, canForward: false });
  const [refreshKey, setRefreshKey] = useState(0);
  // 当前播放内容名称：标题栏绝对居中显示「播放XXX」
  const [seriesTitle, setSeriesTitle] = useState('');

  const syncHist = () => {
    const h = histRef.current;
    setHistState({
      canBack: h.idx > 0,
      canForward: h.idx < h.stack.length - 1
    });
  };

  const pushEntry = (entry) => {
    const h = histRef.current;
    h.stack = h.stack.slice(0, h.idx + 1);
    h.stack.push(entry);
    h.idx = h.stack.length - 1;
    setCur(entry);
    setSeriesTitle('');
    syncHist();
  };

  // 推荐区点击换剧：压入播放历史
  const onOpen = (id) => {
    if (!id) return;
    const sid = String(id);
    if (sid === cur.seriesId) return;
    pushEntry({ seriesId: sid, episodeId: null });
  };

  // 主窗口在已有播放窗口中打开新剧：主进程转发 player:navigate，压入播放历史
  useEffect(() => {
    const c = window.hgWin;
    if (!c || !c.onPlayerNavigate) return;
    return c.onPlayerNavigate((payload) => {
      const sid = payload.seriesId ? String(payload.seriesId) : null;
      if (!sid) return;
      const eid = payload.episodeId ? String(payload.episodeId) : null;
      const st = Number(payload.startTime) > 0 ? Number(payload.startTime) : 0;
      const h = histRef.current;
      const top = h.stack[h.idx];
      if (top && top.seriesId === sid && top.episodeId === eid && st === 0) return;
      pushEntry({ seriesId: sid, episodeId: eid, startTime: st });
    });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const goBack = () => {
    const h = histRef.current;
    if (h.idx <= 0) return;
    h.idx--;
    setCur(h.stack[h.idx]);
    syncHist();
  };
  const goForward = () => {
    const h = histRef.current;
    if (h.idx >= h.stack.length - 1) return;
    h.idx++;
    setCur(h.stack[h.idx]);
    syncHist();
  };

  // logo：最小化播放窗口并聚焦主窗口
  // （tooltip 的前置同步关闭由 Tip 宿主的 onClickCapture 统一处理，见 Tooltip.jsx）
  const onLogoClick = () => {
    const c = window.hgWin;
    if (c && c.minimizeAndFocusMain) c.minimizeAndFocusMain();
  };

  // 刷新：重挂当前播放页（重新拉取详情/清晰度/流）
  const onRefresh = () => setRefreshKey((k) => k + 1);

  // 演员入口：聚焦主窗口并在主窗口中打开演员详情页
  const onOpenCharacter = (id) => {
    const c = window.hgWin;
    if (c && c.openCharacterInMain) c.openCharacterInMain(id);
  };

  return (
    <div className="pl-win-root">
      <TitleBar
        title={seriesTitle}
        onLogoClick={onLogoClick}
        canGoBack={histState.canBack}
        canGoForward={histState.canForward}
        onBack={goBack}
        onForward={goForward}
        onRefresh={onRefresh}
      />
      <PlayerPage
        key={`${cur.seriesId}-${cur.episodeId || 'ep1'}-r${refreshKey}`}
        seriesId={cur.seriesId}
        episodeId={cur.episodeId}
        startTime={cur.startTime || 0}
        onOpen={onOpen}
        onOpenCharacter={onOpenCharacter}
        onTitle={setSeriesTitle}
      />
      {/* 登录弹窗：播放页互动（收藏/点赞/评论）未登录时唤起 */}
      <LoginHost />
    </div>
  );
}

// 独立推荐窗口外壳：与播放窗口完全同一套标题栏 + 窗口控制，
// 标题固定「推荐」；标题栏后退/前进映射为「上一个 / 下一个」推荐。
function RecommendWindowApp({ startSeriesId = null }) {
  const feedRef = useRef(null);
  const [navState, setNavState] = useState({ canBack: false, canForward: true });
  const [refreshKey, setRefreshKey] = useState(0);

  // logo：最小化推荐窗口并聚焦主窗口（与播放窗口同款行为）
  const onLogoClick = () => {
    const c = window.hgWin;
    if (c && c.minimizeAndFocusMain) c.minimizeAndFocusMain();
  };
  // 演员入口：聚焦主窗口并在主窗口中打开演员详情页
  const onOpenCharacter = (id) => {
    const c = window.hgWin;
    if (c && c.openCharacterInMain) c.openCharacterInMain(id);
  };

  return (
    <div className="pl-win-root">
      <TitleBar
        title="推荐"
        onLogoClick={onLogoClick}
        canGoBack={navState.canBack}
        canGoForward={navState.canForward}
        onBack={() => feedRef.current && feedRef.current.prev()}
        onForward={() => feedRef.current && feedRef.current.next()}
        onRefresh={() => setRefreshKey((k) => k + 1)}
      />
      <RecommendPage
        key={`recommend-r${refreshKey}`}
        ref={feedRef}
        startSeriesId={startSeriesId}
        onNavState={setNavState}
        onOpenCharacter={onOpenCharacter}
        // 上报当前在看的那一部：主窗口把开关切到「开」时据此接回同一部
        onCurrentChange={(id) => {
          const c = window.hgWin;
          if (c && c.reportRecommendCurrent) c.reportRecommendCurrent(id);
        }}
      />
      <LoginHost />
    </div>
  );
}

function MainApp() {
  // ===== URL 路由：初始视图由地址决定（网页版可通过地址直接打开对应页面） =====
  const initRef = useRef(null);
  if (initRef.current === null) {
    initRef.current = normalizeEntry(parseHash());
  }
  const [route, setRoute] = useState(initRef.current);
  const routeRef = useRef(route);
  routeRef.current = route;
  const {
    view, activeNav, catType, catTag, catPage, rankType, rankPage,
    detailId, reviewsId, characterId, playerSeriesId, playerEpisodeId, playerStartTime,
    recommendStartId, searchKeyword, searchPage, mineTab
  } = route;

  const [sections, setSections] = useState(null);
  const [error, setError] = useState(null);
  // 导航不透明度：随页面滚动 0 → 1（0~240px 线性渐变）
  const [navOpacity, setNavOpacity] = useState(0);
  // 分类/榜单页标题滚出可视区后，导航对应二字替换为完整名称
  const [catTitle, setCatTitle] = useState(null);
  const [catTitleHidden, setCatTitleHidden] = useState(false);
  const [rankTitle, setRankTitle] = useState(null);
  const [rankTitleHidden, setRankTitleHidden] = useState(false);
  // 刷新计数：标题栏刷新按钮按下时 +1，各页面 key 带上该值实现重挂载刷新
  const [refreshKey, setRefreshKey] = useState(0);
  // 设置：持久化在主进程，「在主窗口内播放」决定播放/推荐的落地方式（开=主窗口内路由页）
  const settings = useSettings();
  const playInMain = Boolean(settings.playback.inMainWindow);

  // ===== 浏览器历史（标题栏后退/前进箭头 + 网页版浏览器前进/后退）=====
  // history.state = { hgId, maxId, entry, scrollY }；
  // hgId 单调递增：canBack = idx > 0，canForward = idx < max（页面刷新后从 state 恢复）
  const histRef = useRef(null);
  if (histRef.current === null) {
    const st = window.history.state;
    const idx = st && Number.isInteger(st.hgId) ? st.hgId : 0;
    const max = st && Number.isInteger(st.maxId) && st.maxId >= idx ? st.maxId : idx;
    histRef.current = { idx, max };
  }
  const [histState, setHistState] = useState({
    canBack: histRef.current.idx > 0,
    canForward: histRef.current.idx < histRef.current.max
  });
  const syncHist = () => {
    const h = histRef.current;
    setHistState({ canBack: h.idx > 0, canForward: h.idx < h.max });
  };

  // 程序化滚动期间（跳转回顶/恢复滚动位置）暂停滚动位置写回，避免污染 history.state
  const suppressScrollSaveUntilRef = useRef(0);
  const suppressScrollSave = () => {
    suppressScrollSaveUntilRef.current = Date.now() + 400;
  };
  const saveScrollNow = () => {
    const st = window.history.state;
    if (st && Number.isInteger(st.hgId)) {
      window.history.replaceState({ ...st, scrollY: window.scrollY }, '');
    }
  };

  // 挂载：接管浏览器滚动恢复；将初始条目写入 history.state（刷新/地址直达后状态完整）
  useEffect(() => {
    try {
      window.history.scrollRestoration = 'manual';
    } catch (_) {}
    const h = histRef.current;
    window.history.replaceState(
      { hgId: h.idx, maxId: h.max, entry: initRef.current, scrollY: 0 },
      '',
      entryToHash(initRef.current)
    );
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // 新页面导航：压入浏览器历史并回顶；与当前地址一致时仅回顶不重复压栈
  const pushEntry = (entry) => {
    if (entryToHash(entry) === entryToHash(routeRef.current)) {
      window.scrollTo(0, 0);
      return;
    }
    saveScrollNow();
    const h = histRef.current;
    const id = h.max + 1;
    h.idx = id;
    h.max = id;
    window.history.pushState(
      { hgId: id, maxId: id, entry, scrollY: 0 },
      '',
      entryToHash(entry)
    );
    suppressScrollSave();
    setRoute(entry);
    window.scrollTo(0, 0);
    syncHist();
  };

  // 页内参数变化（分类/榜单/搜索翻页与 tab、播放页换集）：仅替换当前地址，不压栈
  const replaceEntry = (partial) => {
    const entry = normalizeEntry({ ...routeRef.current, ...partial });
    // 换集/换剧时丢弃上一次接力的起播秒数，避免把旧进度套到新一集上
    if ('playerEpisodeId' in partial || 'playerSeriesId' in partial) entry.playerStartTime = 0;
    if (entryToHash(entry) === entryToHash(routeRef.current)) return;
    const h = histRef.current;
    window.history.replaceState(
      { hgId: h.idx, maxId: h.max, entry, scrollY: window.scrollY },
      '',
      entryToHash(entry)
    );
    setRoute(entry);
  };

  useEffect(() => {
    fetchHome()
      .then(setSections)
      .catch((e) => setError(e.message));
  }, [refreshKey]);

  // 标题隐藏阈值（判断式，完全滑入固定导航 64px 下方即不可见）：
  // 榜单 hero 标题底 194px（顶 155 + 高 39）→ scrollY > 130
  // 分类类型 tab 底 166px（margin-top 134 + 高 32）→ scrollY > 102
  useEffect(() => {
    const RANK_TITLE_HIDE_SCROLL_Y = 194 - 64;
    const CAT_TITLE_HIDE_SCROLL_Y = 166 - 64;
    let saveTimer = null;
    const onScroll = () => {
      setNavOpacity(Math.min(window.scrollY / 240, 1));
      setRankTitleHidden(window.scrollY > RANK_TITLE_HIDE_SCROLL_Y);
      setCatTitleHidden(window.scrollY > CAT_TITLE_HIDE_SCROLL_Y);
      // 滚动位置防抖写回 history.state，供后退/前进恢复
      if (Date.now() < suppressScrollSaveUntilRef.current) return;
      if (saveTimer) return;
      saveTimer = setTimeout(() => {
        saveTimer = null;
        saveScrollNow();
      }, 150);
    };
    window.addEventListener('scroll', onScroll, { passive: true });
    onScroll();
    return () => {
      window.removeEventListener('scroll', onScroll);
      if (saveTimer) clearTimeout(saveTimer);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // 浏览器前进/后退（含标题栏箭头触发的 history.back/forward）：恢复视图与滚动位置
  useEffect(() => {
    const onPop = (ev) => {
      const st = ev.state;
      if (st && Number.isInteger(st.hgId) && st.entry) {
        histRef.current.idx = st.hgId;
        histRef.current.max = Math.max(histRef.current.max, st.maxId || 0, st.hgId);
        suppressScrollSave();
        setRoute(normalizeEntry(st.entry));
        requestAnimationFrame(() => window.scrollTo(0, st.scrollY || 0));
        syncHist();
      } else {
        // 外部 hash 变更（手动编辑地址等无 state 场景）：解析后按新导航处理
        pushEntry(normalizeEntry(parseHash()));
      }
    };
    window.addEventListener('popstate', onPop);
    return () => window.removeEventListener('popstate', onPop);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // 导航统一入口：onNavigate('home') / onNavigate('category', type?, tag?)
  //             / onNavigate('rank', slug?) / onNavigate('detail', seriesId)
  //             / onNavigate('player', seriesId, episodeId) / onNavigate('character', id)
  //             / onNavigate('search', keyword)；
  // 详情/播放/演员/搜索为“点开的页面”，不属于任何导航项，一律清除导航高亮（由 normalizeEntry 处理）。
  const onNavigate = (next, type, arg3) => {
    let partial = null;
    if (next === 'detail') {
      if (!type) return;
      partial = { view: 'detail', detailId: String(type) };
    } else if (next === 'reviews') {
      if (!type) return;
      partial = { view: 'reviews', reviewsId: String(type) };
    } else if (next === 'player') {
      if (!type) return;
      partial = {
        view: 'player',
        playerSeriesId: String(type),
        playerEpisodeId: arg3 ? String(arg3) : null
      };
    } else if (next === 'character') {
      if (!type) return;
      partial = { view: 'character', characterId: String(type) };
    } else if (next === 'recommend') {
      // 推荐页：默认在独立窗口打开（与播放窗口同族外壳）；
      // 开启「在主窗口内播放」后改为应用内路由页；纯网页版无窗口能力同样回退到应用内
      const bridge = window.hgWin;
      if (bridge && bridge.openRecommend && !playInMain) {
        bridge.openRecommend();
        return;
      }
      partial = { view: 'recommend' };
    } else if (next === 'search') {
      const kw = type ? String(type) : '';
      if (!kw) return;
      partial = { view: 'search', searchKeyword: kw, searchPage: 1 };
    } else if (next === 'category') {
      partial = {
        view: 'category',
        catType: type || catType,
        catTag: arg3 || '',
        catPage: 1
      };
    } else if (next === 'rank') {
      partial = { view: 'rank', rankType: type || rankType, rankPage: 1 };
    } else if (next === 'home') {
      partial = { view: 'home' };
    } else if (next === 'mine') {
      partial = {
        view: 'mine',
        mineTab: ['likes', 'history'].includes(String(type)) ? String(type) : 'favorites'
      };
    } else {
      return;
    }
    pushEntry(normalizeEntry(partial));
  };

  const goBack = () => {
    if (histRef.current.idx <= 0) return;
    saveScrollNow();
    window.history.back();
  };
  const goForward = () => {
    if (histRef.current.idx >= histRef.current.max) return;
    saveScrollNow();
    window.history.forward();
  };

  const onRefresh = () => setRefreshKey((k) => k + 1);

  // 播放窗口内点击演员：主进程转发 app:open-character → 主窗口打开演员详情页
  const navigateRef = useRef(onNavigate);
  navigateRef.current = onNavigate;
  useEffect(() => {
    const c = window.hgWin;
    if (!c || !c.onOpenCharacter) return;
    return c.onOpenCharacter((id) => {
      if (id) navigateRef.current('character', id);
    });
  }, []);

  // 「在主窗口内播放」：主进程把已开的独立播放窗/推荐窗收回主窗口时投递接管指令
  useEffect(() => {
    const c = window.hgWin;
    if (!c) return undefined;
    const offPlay = c.onPlayInMain
      ? c.onPlayInMain((payload) => {
          const sid = payload && payload.seriesId ? String(payload.seriesId) : '';
          if (!sid) return;
          // 直接落路由并带上起播秒数（navigateRef 那条出口不带进度），从播放窗原来的位置续播
          pushEntry(
            normalizeEntry({
              view: 'player',
              playerSeriesId: sid,
              playerEpisodeId: payload.episodeId ? String(payload.episodeId) : null,
              playerStartTime: Number(payload.startTime) > 0 ? Number(payload.startTime) : 0
            })
          );
        })
      : null;
    const offRec = c.onOpenRecommendInMain
      // 接管推荐窗时必须直接落到路由，不能再走 onNavigate('recommend')：
      // 那条分支按当时的 playInMain 决定是否新开窗口，而该指令与 settings:changed 几乎同时到达，
      // 渲染层此刻可能还没切到新设置值，会误判成"仍要开独立窗"→ 收回的窗口被重新创建一遍。
      // seriesId = 推荐窗当时正在看的那一部，接过来落到同一部而不是从第一条重来。
      ? c.onOpenRecommendInMain((payload) =>
          pushEntry(
            normalizeEntry({
              view: 'recommend',
              recommendStartId: payload && payload.seriesId ? String(payload.seriesId) : null
            })
          )
        )
      : null;
    // 关闭「在主窗口内播放」且主窗口正在播放：主进程已把内容交回独立播放窗，
    // 这里退出播放路由回到该剧详情页（history.replace，不留一个「重复播放」的历史条目）
    const offExit = c.onExitPlayer
      ? c.onExitPlayer((payload) => {
          const sid =
            payload && payload.seriesId ? String(payload.seriesId) : routeRef.current.playerSeriesId;
          if (sid) navigateRef.current('detail', sid);
          else navigateRef.current('home');
        })
      : null;
    return () => {
      if (offPlay) offPlay();
      if (offRec) offRec();
      if (offExit) offExit();
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // 关掉「在主窗口内播放」时，主窗口若正停在推荐页，就把当前这一部交接给独立推荐窗，
  // 主窗口退回首页（与播放页的移交对称：内容跟着开关走，而不是留在原地不动）。
  // 放在渲染层做是因为「主窗口现在显示的是哪一页」只有这里知道（主进程只跟踪播放态）。
  const prevPlayInMainRef = useRef(playInMain);
  const recommendCurrentRef = useRef(null);
  useEffect(() => {
    const prev = prevPlayInMainRef.current;
    prevPlayInMainRef.current = playInMain;
    if (!prev || playInMain) return;
    if (routeRef.current.view !== 'recommend') return;
    const c = window.hgWin;
    if (!c || !c.openRecommend) return;
    c.openRecommend(recommendCurrentRef.current || '');
    navigateRef.current('home');
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [playInMain]);

  // 登录弹窗统一在主窗口：独立窗口（设置窗/播放窗/推荐窗）点登录后，主进程把主窗口提到前台
  // 并投递 app:open-login，由这里在本地弹出唯一的登录框（不广播，避免再次转发回主进程）
  useEffect(() => {
    const c = window.hgWin;
    if (!c || !c.onOpenLogin) return undefined;
    return c.onOpenLogin((payload) => {
      openLoginModalLocal(payload && payload.intent ? String(payload.intent) : null);
    });
  }, []);

  // 主窗口内播放中标记：主进程据此在关窗时弹「当前有内容正在播放」确认
  const playingInMain = view === 'player' && Boolean(playerSeriesId);
  useEffect(() => {
    const c = window.hgWin;
    if (!c || !c.reportPlaying) return undefined;
    c.reportPlaying(playingInMain);
    return () => {
      try {
        c.reportPlaying(false);
      } catch (_) {}
    };
  }, [playingInMain]);

  // 主窗口关闭确认：存在活跃播放窗口时，主进程拦截 close 并转发到此弹窗
  const [closeConfirmOpen, setCloseConfirmOpen] = useState(false);
  // 「打开分享链接」弹窗：粘贴手机红果 APP 分享链接 → 解析 → 直达剧集/选集
  const [shareOpen, setShareOpen] = useState(false);
  useEffect(() => {
    const c = window.hgWin;
    if (!c || !c.onConfirmClose) return;
    return c.onConfirmClose(() => setCloseConfirmOpen(true));
  }, []);

  // 播放入口：默认打开独立播放窗口；
  // 开启「在主窗口内播放」后（或纯网页版无窗口能力）走应用内播放页路由
  const onPlay = (seriesId, episodeId) => {
    const c = window.hgWin;
    if (c && c.openPlayer && !playInMain) {
      c.openPlayer(seriesId, episodeId || null);
    } else {
      onNavigate('player', seriesId, episodeId);
    }
  };

  const pageClass = 'pc-page';
  const catNavLabel =
    view === 'category' && catTitleHidden && catTitle ? catTitle : null;
  const rankNavLabel =
    view === 'rank' && rankTitleHidden && rankTitle ? rankTitle : null;

  return (
    <div className="pc-container">
      <div
        className={pageClass}
        style={{ '--pc-nav-surface-opacity': navOpacity }}
      >
        <Navbar
          activeNav={activeNav}
          onNavigate={onNavigate}
          catLabel={catNavLabel}
          rankLabel={rankNavLabel}
          keyword={searchKeyword}
          navTools={
            <NavTools
              canGoBack={histState.canBack}
              canGoForward={histState.canForward}
              onBack={goBack}
              onForward={goForward}
              onRefresh={onRefresh}
              onOpenShare={() => setShareOpen(true)}
            />
          }
        />
        <WindowControls />
      </div>
      {view === 'player' ? (
        // 主窗口内播放：顶部导航（标题栏）永远独占 64px 一条带，播放页从带下起铺，
        // 与独立播放窗口「标题栏 + 播放区」的两段式一致，绝不与标题栏重叠
        <div className="pc-player-embed">
          <PlayerPage
            key={`${playerSeriesId}-r${refreshKey}`}
            seriesId={playerSeriesId}
            episodeId={playerEpisodeId}
            startTime={playerStartTime || 0}
            onOpen={(id) => onNavigate('detail', id)}
            onOpenCharacter={(id) => onNavigate('character', id)}
            onEpisodeChange={(epId) => replaceEntry({ playerEpisodeId: epId })}
          />
        </div>
      ) : view === 'detail' ? (
        <DetailPage
          key={`${detailId}-r${refreshKey}`}
          seriesId={detailId}
          onOpen={(id) => onNavigate('detail', id)}
          onOpenCharacter={(id) => onNavigate('character', id)}
          onPlay={onPlay}
          onNavigate={onNavigate}
        />
      ) : view === 'reviews' ? (
        <Suspense fallback={<main className="dt-page"><div className="dt-container" /></main>}>
          <ReviewsPage
            key={`${reviewsId}-r${refreshKey}`}
            seriesId={reviewsId}
            onOpen={(id) => onNavigate('detail', id)}
          />
        </Suspense>
      ) : view === 'character' ? (
        <CharacterPage
          key={`${characterId}-r${refreshKey}`}
          characterId={characterId}
          onOpen={(id) => onNavigate('detail', id)}
        />
      ) : view === 'recommend' ? (
        <div className="pc-recommend-embed">
          <RecommendPage
            key={`recommend-r${refreshKey}`}
            startSeriesId={recommendStartId}
            onOpenCharacter={(id) => onNavigate('character', id)}
            onCurrentChange={(id) => {
              recommendCurrentRef.current = id;
            }}
          />
        </div>
      ) : view === 'mine' ? (
        <MinePage
          // key 不带 mineTab：切页签只换列表，不整页重挂载（否则头部红果号/收藏点赞会被重新请求、闪一下）
          key={`mine-r${refreshKey}`}
          tab={mineTab}
          onTabChange={(t) => replaceEntry({ view: 'mine', mineTab: t })}
          onOpen={(id) => onNavigate('detail', id)}
          onOpenActor={(id) => onNavigate('character', id)}
        />
      ) : view === 'home' ? (
        <main className="content">
          {error && (
            <div className="load-error">
              内容服务未连接（{error}）。请先启动后端。
            </div>
          )}
          {!sections && !error && <SkeletonRails />}
          {sections &&
            sections.map((s) => (
              <SectionRail
                key={s.type}
                section={s}
                onNavigate={onNavigate}
                onOpen={(id) => onNavigate('detail', id)}
              />
            ))}
        </main>
      ) : view === 'rank' ? (
        <RankPage
          key={`rank-r${refreshKey}`}
          initialType={rankType}
          initialPage={rankPage}
          onParamsChange={(t, p) => replaceEntry({ rankType: t, rankPage: p })}
          onNavigate={onNavigate}
          onTitleChange={setRankTitle}
          onOpen={(id) => onNavigate('detail', id)}
          onPlay={onPlay}
        />
      ) : view === 'search' ? (
        <SearchPage
          key={`search-r${refreshKey}`}
          keyword={searchKeyword}
          initialPage={searchPage}
          onParamsChange={(p) => replaceEntry({ searchPage: p })}
          onOpen={(id) => onNavigate('detail', id)}
          onPlay={onPlay}
          onNavigate={onNavigate}
        />
      ) : (
        <CategoryPage
          key={`cat-r${refreshKey}`}
          initialType={catType}
          initialTag={catTag}
          initialPage={catPage}
          onParamsChange={(t, g, p) => replaceEntry({ catType: t, catTag: g, catPage: p })}
          onNavigate={onNavigate}
          onTitleChange={setCatTitle}
          onOpen={(id) => onNavigate('detail', id)}
        />
      )}
      {/* 关闭确认弹窗：有正在播放的内容时，确认是否联动关闭主窗口与播放窗口 */}
      {closeConfirmOpen && (
        <div
          className="hg-modal-mask"
          role="dialog"
          aria-modal="true"
          aria-labelledby="hg-close-confirm-title"
          onClick={() => {
            // 点遮罩关闭 = 取消：必须同步通知主进程复位（含撤销主窗口临时置顶），
            // 否则主窗口会一直处于置顶状态、抢走其他应用窗口的焦点
            setCloseConfirmOpen(false);
            const c = window.hgWin;
            if (c && c.cancelClose) c.cancelClose();
          }}
        >
          <div className="hg-modal" onClick={(e) => e.stopPropagation()}>
            <h2 className="hg-modal-title" id="hg-close-confirm-title">确认关闭？</h2>
            <p className="hg-modal-desc">当前有内容正在播放。</p>
            <div className="hg-modal-actions">
              <button
                type="button"
                className="hg-modal-btn"
                onClick={() => {
                  setCloseConfirmOpen(false);
                  const c = window.hgWin;
                  if (c && c.cancelClose) c.cancelClose();
                }}
              >
                取消
              </button>
              <button
                type="button"
                className="hg-modal-btn hg-modal-btn-primary"
                onClick={() => {
                  setCloseConfirmOpen(false);
                  const c = window.hgWin;
                  if (c && c.confirmClose) c.confirmClose();
                }}
              >
                确认关闭
              </button>
            </div>
          </div>
        </div>
      )}
      {shareOpen && (
        <ShareLinkModal
          onClose={() => setShareOpen(false)}
          onOpen={(seriesId, episodeId) => {
            setShareOpen(false);
            // 与其它播放入口一致：桌面端拉起独立播放窗口，网页版回退应用内播放页
            if (episodeId) onPlay(seriesId, episodeId);
            else onNavigate('detail', seriesId);
          }}
        />
      )}
      {/* 登录弹窗：导航栏个人信息入口、互动动作拦截共用同一实例 */}
      <LoginHost />
    </div>
  );
}
