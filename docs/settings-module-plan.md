# 系统设置模块 · 实施方案（2026-12-29）

> 状态：**待实施**（方案已与用户逐条确认）。实施前请先读本文件，改动范围之外不要顺手改。
> 关联：`AGENTS.md` 四条硬坑；`docs/player-feature-analysis.md`（播放页结构）。

---

## 0. 已确认的决策（含被否决方案）

| # | 决策 | 结论 |
|---|---|---|
| 1 | 设置入口位置 | **A 方案**：游客态右侧「登录｜设置」并列；登录态账号面板内、「退出登录」之前加「设置」 |
| 2 | 单窗口模式的定义 | 设置项名为 **「在主窗口内播放」**：开 = 播放页作为主窗口的一个路由页面（`view:'player'`）打开，顶部沿用导航栏；关 = 现状（独立播放窗口） |
| 3 | 「隐藏主窗口」方案 | **否决**。`win.hide()` 后无系统级入口召回主窗，收益不抵风险，不做 |
| 4 | 推荐项 | 与播放同源：开着「在主窗口内播放」时，推荐也作为主窗口路由页（`view:'recommend'`），不弹独立推荐窗 |
| 5 | 播放中关闭主窗口 | 仍弹确认，文案改为 **「确认关闭？当前有内容正在播放。」**（不再区分"将同时关闭播放窗口"） |
| 6 | 开关切换时机 | **即时生效**：切到"主窗口内播放"时，若已有独立播放窗，取回其正在播放的剧、关掉该窗、在主窗口内接管；切回多窗口模式则下次点击播放才开独立窗 |
| 7 | 抖音登录的三个动作 | 抖音渠道：**退出登录 / 清除登录状态 / 登录**；其他渠道：**退出登录 / 登录**（本方案进一步收敛，见 §3.4） |
| 8 | 「清除登录状态」的判定条件 | 不看"当前渠道"，看 **是否存在抖音授权残留**（探测分区 cookie） |
| 9 | 清除范围 | 分区 `persist:hongguo-login` 内 **douyin.com / open.douyin.com / hongguoduanju.com** 的 cookie + localStorage / sessionStorage / IndexedDB |

---

## 1. 数据与通道

### 1.1 `settings.json`

位置：`app.getPath('userData')/settings.json`（打包态在 `%APPDATA%/hongguotv-desktop/`，与 `backend-data/` 同级）。
零依赖（主进程已有 `fs`），原子写：先写 `settings.json.tmp` 再 `rename`。

```json
{
  "version": 1,
  "playback": { "inMainWindow": false }
}
```

- `inMainWindow` 默认 **false**（不改现状，风险最小；用户想默认开只需改这一处默认值）。
- 读取时做"默认值合并 + 类型校验"：文件缺失、字段非法、JSON 损坏一律回落默认，不抛错。

### 1.2 IPC 表（新增）

| 通道 | 类型 | 方向 | 说明 |
|---|---|---|---|
| `settings:get` | invoke | 渲染→主 | 返回全量设置（已合并默认值） |
| `settings:set` | invoke | 渲染→主 | 传入部分 patch，写盘后返回全量设置；副作用见 §4.4 |
| `settings:changed` | send | 主→所有窗口 | 设置变更广播（payload 为全量设置） |
| `settings:open` | send | 渲染→主 | 打开/前置设置窗口（单实例） |
| `auth:storage-residue` | invoke | 渲染→主 | 探测登录分区残留：`{ total, douyin, web, hasDouyin }` |
| `auth:clear-storage` | invoke | 渲染→主 | 清除登录分区（§3.3），返回清除条数 |
| `auth:changed` | send | 主→所有窗口 | 账号态变更广播（登录/退出/清除后），各窗口重新拉 `/api/auth/state` |
| `main:playing` | send | 渲染→主 | 主窗口上报"当前是否在播放页且有内容"，用于关闭确认拦截 |
| `player:report-current` | send | 播放窗→主 | 播放窗上报当前 `{seriesId, episodeId}`，供开关切换时接管 |
| `app:play-in-main` | send | 主→主窗口 | 接管指令：主窗口收到后 `onNavigate('player', seriesId, episodeId)` |

### 1.3 `preload.js` 新增（挂在现有 `window.hgWin` 上，不新开全局对象）

```js
getSettings: () => ipcRenderer.invoke('settings:get'),
setSettings: (patch) => ipcRenderer.invoke('settings:set', patch),
onSettingsChange: (cb) => { /* 注册 + 返回取消函数，同现有风格 */ },
openSettings: () => ipcRenderer.send('settings:open'),
getLoginResidue: () => ipcRenderer.invoke('auth:storage-residue'),
clearLoginStorage: () => ipcRenderer.invoke('auth:clear-storage'),
onAuthChanged: (cb) => { /* ... */ },
reportPlaying: (playing) => ipcRenderer.send('main:playing', Boolean(playing)),
reportPlayerCurrent: (payload) => ipcRenderer.send('player:report-current', payload),
onPlayInMain: (cb) => { /* ... */ }
```

---

## 2. 设置窗口本体

### 2.1 窗口参数（`main.js` → `createSettingsWindow()`）

| 项 | 值 | 理由 |
|---|---|---|
| 初始尺寸 | `760 × 560`（contentSize） | 侧栏 180 + 内容 560 刚好够，紧凑 |
| 最小尺寸 | `680 × 480` | 再小侧栏会挤 |
| `resizable` | true | 要求支持最大化 |
| `maximizable` | true | 同上 |
| `frame` | false（Windows/Linux）+ 自绘三键 | 与主窗口一致，见 `baseWindowOptions` |
| macOS | `titleBarStyle:'hidden'` + 红绿灯，自绘三键隐藏 | 同主窗口 |
| `parent` | **不设置** | 避免被主窗口的显示/隐藏/最小化带走；设置窗是独立窗口 |
| 单实例 | 已存在则 `bringToFront` | 与 `createPlayerWindow` 同款策略 |

内容自适应：窗口可拉伸，内容区 `overflow:auto`，不靠 JS 换算尺寸；`showWhenReady()` 复用现有 helper。

### 2.2 页面外壳

- `App.jsx` 的 `parseWindowQuery()` 增加分支：`?settings=1` → `mode:'settings'` → `<SettingsWindowApp />`。
- **不复用 `TitleBar`**：它的 logo 语义是"最小化窗口并回主界面"（`minimizeAndFocusMain`），对设置窗不成立。
  设置窗自绘一条轻标题栏：高 44px、`-webkit-app-region: drag`、标题「设置」、右侧 `<WindowControls/>`。
- 侧边栏（180px，`flex` 纵向）：

```
账号管理
播放与窗口
——————（分隔）
关于
```

侧栏项单选高亮，切换只换右侧面板（单一 state，不引入路由，设置窗无历史栈需求）。

---

## 3. 账号管理模块（优先级最高）

### 3.1 先厘清：登录态到底有几层

| 层 | 存在哪 | 谁负责清 |
|---|---|---|
| L1 红果业务会话 | 后端 `data/auth.json`（cookie jar + user） | 「退出登录」→ `POST /api/auth/logout` |
| L2 内嵌页授权残留 | Electron 分区 `persist:hongguo-login`（`userData/Partitions/hongguo-login`），含 douyin.com 系 SSO cookie 与 hongguoduanju.com 会话 | 「清除登录状态」（主进程） |
| L3 内存态 | 前端 `getAuthState()` | 跟随 L1 变更后重新拉取 |

**"抖音登录自动复用历史账号"的根在 L2**：`open.douyin.com` 的 SSO cookie 还在，所以授权页直接选中上次的抖音号。
**"手机号换号被顶回原账号"的根也在 L2**：官方短信登录页（`auth:open-official`）与抖音授权窗共用同一分区，`sniffAuthWindow` 一旦看到 hongguoduanju.com 的 `sessionid` 就直接判定登录成功。

### 3.2 探测残留（决定按钮是否出现）

主进程 `auth:storage-residue`：

```
const ses = session.fromPartition('persist:hongguo-login');
const list = await ses.cookies.get({});           // 不传 domain，拿全部再过滤
// 过滤：douyin.com / open.douyin.com / iesdouyin.com / hongguoduanju.com
// 返回 { total, douyin, web, hasDouyin }
```

`hasDouyin` = 上面任一个 `*.douyin.com` 域存在 cookie。探测在设置窗打开时执行一次，清除后再执行一次刷新。

### 3.3 清除实现（`auth:clear-storage`）

顺序很重要：

1. 若 `officialLoginWin` / `douyinLoginWin` 开着 → 先 `close()` 并等 `closed`，避免边清边写。
2. 精确删 cookie（不用 `clearStorageData` 一把梭，避免误伤同分区其它站点）：
   ```
   for (const c of await ses.cookies.get({})) {
     if (/^(\.)?(douyin\.com|iesdouyin\.com|hongguoduanju\.com)$/.test(stripDot(c.domain))) {
       await ses.cookies.remove(urlOf(c), c.name);   // url 用 https://<domain><c.path>
     }
   }
   ```
3. 清存储：`ses.clearStorageData({ storages: ['localstorage','indexeddb','websql','cachestorage','serviceworkers'] })`
   （这两个站点在本分区里只被登录窗使用，清空安全。）
4. `await ses.cookies.flushStore()` 后再探测一次，返回 `{ ok, cleared, residue }`。

### 3.4 按钮矩阵（在用户"三分法"上收敛）

> 用户的原始模型是对的，但"三个平铺按钮"会让用户自己去理解两层登录态。收敛原则：**给一个意图明确的主动作，再给诊断用的次级动作。**

| 状态 | 主动作 | 次级动作 |
|---|---|---|
| 未登录 · 无残留 | **登录** | — |
| 未登录 · 有抖音残留 | **切换抖音账号**（= 清除 → 打开抖音授权页） | 清除登录状态 |
| 已登录 · 抖音渠道 | **切换抖音账号**（= 退出 → 清除 → 打开授权页） | 退出登录 / 清除登录状态 |
| 已登录 · 手机号渠道 | 退出登录 | （有残留时）清除登录状态 |

规则：
- **「切换抖音账号」** 是一次性串联动作，按需跳过已完成步骤（未登录就跳过"退出"）。
- **「清除登录状态」** 独立可用，文案必须写明：**只清网页授权，不影响当前账号**（L1 不动）。
- **「退出登录」** 语义保持现状（只清 L1），抖音渠道下额外提示一句："退出后立即重新登录抖音，仍会是同一个账号，需要换号请用「切换抖音账号」"。

### 3.5 账号卡片（不能只有按钮）

```
[头像]  昵称
        ID 1070249615048889 · 抖音授权 / 手机号 / 官网网页
        抖音授权残留：有（3 个域）· 无
```

- 渠道字段需要后端补（**当前 `auth.json` 不存 channel**，只在返回值里带）。
- 残留行来自 `auth:storage-residue`。

### 3.6 后端改动（最小侵入）

`backend/custom-server/auth-service.mjs`：

1. 构造函数加 `this.channel = ""`；`load()` 读 `raw.channel`；`save()` 写入 `channel`。
2. 各登录路径落渠道：
   - `adoptAppSession`（短信/密码）→ `"app"`
   - `loginWeb` / 扫码 web 会话 → `"web"`
   - 抖音 `exchange` 成功的 `adopt*` 路径 → `"douyin"`
3. `state()` 返回 `{ loggedIn, user, mobile, channel }`。
4. `logout()` 里 `this.channel = ""`。

前端 `authApi.js` / `auth.js` 把 `channel` 带进 `setAuthState`，`UserEntry` 与设置页共用。

### 3.7 操作后的联动

- 任何账号动作完成 → 主进程 `broadcast('auth:changed')` → 所有窗口重新拉 `/api/auth/state` → `setAuthState`。
  （设置窗与主窗是两个渲染进程，单靠设置窗内 `setAuthState` 主窗口不会变。）
- 清除成功后 toast：「已清除，下次登录需重新授权」。

---

## 4. 「在主窗口内播放」

### 4.1 入口分流（只有 2 处）

已核实：全项目只有 `App.jsx` 两处调用桥：

| 位置 | 现状 | 改法 |
|---|---|---|
| `App.jsx:473-480` `onPlay(seriesId, episodeId)` | `c.openPlayer(...)` | 读设置：`inMainWindow` 或 无 `hgWin` → `onNavigate('player', seriesId, episodeId)`；否则原逻辑 |
| `App.jsx:403-411` `onNavigate('recommend')` | `bridge.openRecommend()` | 同上：`inMainWindow` → `replaceEntry/pushEntry({view:'recommend'})` |

详情页 / 榜单 / 搜索 / 分享弹窗全部经由这两个入口，自动跟随，**无需逐个改页面**。

### 4.2 主窗口内播放页的形态（已存在，不需新建）

- `MainApp` 已有 `view === 'player'` → `<PlayerPage seriesId episodeId onOpen onOpenCharacter onEpisodeChange>`（App.jsx:513-521），原本是网页版回退。
- 顶部沿用 `Navbar`（用户已确认：**顶部自然不变**，不补"播放XXX"标题）。
- 返回上一页：`pushEntry` 已压历史栈，导航栏后退箭头/滚轮返回均可用。
- 换集：`onEpisodeChange` → `replaceEntry({playerEpisodeId})`，地址同步，不压栈。
- 推荐：`view === 'recommend'` 的 `pc-recommend-embed` 分支（App.jsx:545-551），原为网页版回退，直接复用。

### 4.3 关闭确认语义

现在只有"存在播放窗口"时才拦截（`main.js:253-264`）。改为：

```
拦截条件 = playerWin 存活  ||  mainPlaying
mainPlaying = 主窗口通过 'main:playing' 上报的布尔值（进入/离开 view:'player' 且有内容时切换）
```

弹窗文案统一为：

> **确认关闭？**
> 当前有内容正在播放。

（两个按钮「取消 / 确认关闭」不变；`raiseMainForConfirm`、`clearMainOnTop`、30s 看门狗逻辑全部保留。）

补充约束：
- 主窗口 `closed` 时把 `mainPlaying` 复位 false，避免下一次启动误拦。
- 单窗口模式下不存在 `playerWin`，原"一键关闭全部窗口"的协调分支自然不触发，`win:close-confirmed` 里对 `playerWin` 的空判断已存在，无需改。

### 4.4 开关切换即时生效（`settings:set` 的副作用）

主进程在 `settings:set` 写盘后执行：

**切到 true（主窗口内播放）**
1. 若 `playerWin` 存活：取 `lastPlayerCurrent`（由 `player:report-current` 上报；窗口刚建还没来得及上报时回落到它的 `?seriesId&episodeId` 查询参数），置 `allowMainClose` 局部放行后 `playerWin.close()`。
2. `win.webContents.send('app:play-in-main', { seriesId, episodeId })` → 主窗口 `onNavigate('player', ...)`。
3. 若 `recommendWin` 存活：直接 `close()`，主窗口导航到 `recommend`。
4. 广播 `settings:changed` → 设置窗把开关置为已开。

**切到 false（恢复独立窗口）**
- 不做窗口迁移（主窗口内已播的内容继续播），只广播；用户下次点播放才走独立窗。

**为什么不像"隐藏主窗"那样担心丢失内容**：内容只在主窗口内，主窗口没被隐藏，不存在"看不见还在播"的幽灵状态。

### 4.5 播放窗上报当前剧（新增，很小）

`PlayerWindowApp` 里 `cur` 变化时：

```js
useEffect(() => { window.hgWin?.reportPlayerCurrent?.({ seriesId: cur.seriesId, episodeId: cur.episodeId }); }, [cur]);
```

主进程存 `lastPlayerCurrent`，`playerWin.on('closed')` 里不清（接管用完再清）。

---

## 5. 文件改动清单

**新增**
- `desktop/settings-store.js`：读写 + 默认合并 + 原子写
- `desktop/src/components/SettingsPanel.jsx`：设置窗外壳 + 侧栏
- `desktop/src/components/settings/AccountSection.jsx`（账号卡片 + 动作按钮）
- `desktop/src/components/settings/PlaybackSection.jsx`（"在主窗口内播放"开关）
- `desktop/src/components/settings/AboutSection.jsx`（版本号、渠道说明）
- `desktop/src/styles/settings.css`

**修改**
- `desktop/main.js`：`createSettingsWindow`、settings/账号/接管相关 IPC、close 拦截条件、`settings:set` 副作用
- `desktop/preload.js`：§1.3 的 API
- `desktop/src/App.jsx`：`parseWindowQuery` 加 `settings`、`SettingsWindowApp`、`onPlay`/推荐入口分流、`main:playing` 上报、`onPlayInMain` 接收、关闭弹窗文案、设置窗入口
- `desktop/src/components/Navbar.jsx`：游客「注册」→「设置」；登录面板加「设置」项
- `desktop/src/auth.js` / `authApi.js`：携带 `channel`
- `backend/custom-server/auth-service.mjs`：channel 持久化
- `desktop/src/styles/nav.css`：账号面板新增项、游客「设置」样式复用 `.pc-user-login`

**明确不动**
- `PlayerPage.jsx`（95KB）不动一行——主窗口内播放完全复用现有 props 契约
- `RecommendPage.jsx` 不动
- `backend/custom-server/auth-routes.mjs` 不动（`/api/auth/state` 已透传 `state()`）

---

## 6. 生效时机一览

| 设置项 | 生效时机 | 需要重启？ |
|---|---|---|
| 在主窗口内播放 | **立即**：已开独立窗被收回，后续点击播放走主窗口 | 否 |
| 账号动作（退出/清除/切换） | **立即**：广播 `auth:changed`，所有窗口刷新登录态 | 否 |
| 所有设置项落盘 | 每次 `settings:set` 后立即写 `settings.json` | 否 |

---

## 7. 验证清单（必须走真实桌面模式，见 experience `electron-e2e-real-desktop-mode`）

1. **设置入口**：未登录 → 「登录｜设置」并排；点设置开窗；登录后 → 账号面板出现「设置」，位置在「退出登录」之上。
2. **设置窗口**：760×560 首开；三键（最小化/最大化/关闭）生效；关掉重开是单实例前置；重启应用不自动弹。
3. **持久化**：开关置 true → 退出应用 → 重启 → 仍为 true（读 `settings.json` 断言）。
4. **主窗口内播放**：开切换后点任意剧集 → `BrowserWindow.getAllWindows().length` 保持 1，主窗口 hash 变成 `#/player?...`，导航栏仍在；关切换 → 恢复弹独立窗。
5. **即时接管**：多窗口模式下先开一个播放窗并切到第 2 集 → 在设置里打开开关 → 播放窗被关、主窗口内继续播第 2 集（校验 `lastPlayerCurrent` 生效，而非回落到 query 里的第 1 集）。
6. **推荐跟随**：开着开关点「推荐」→ 主窗口内 `view:'recommend'`，不弹窗。
7. **关闭确认**：主窗口内播放中点关闭 → 弹出「当前有内容正在播放」；取消后能继续播；不在播放页时点关闭 → 直接退出。
8. **窄窗口布局**：主窗口压到 `minWidth 960` 时，`PlayerPage` 右侧信息栏不塌、不横向滚动（实测截图）。
9. **账号探测**：`auth:storage-residue` 在有抖音授权时 `hasDouyin:true`；清除后 `total:0`。
10. **切换抖音账号（端到端，需真机）**：已用抖音登录 → 点「切换抖音账号」→ 关键点：抖音授权页应**不再自动选中旧账号**；换另一个号登录成功后主窗口头像昵称随之刷新。
11. **清除不清账号**：已用手机号登录 → 点「清除登录状态」→ 当前账号仍在（`/api/auth/state` 仍 `loggedIn:true`），提示文案正确。

---

## 8. 风险与坑（来自本项目历史）

1. **打包后播放 502**：不要碰 SM3 回退链（`backend/shared/sm3.mjs`），本方案不涉及签名。
2. **打包黑屏**：任何交付前必须 `vite build`；改 `App.jsx` 后跑一次 `npm run desktop` 实机确认。
3. **macOS**：设置窗与主窗口共用 `baseWindowOptions` 分支，`titleBarStyle` 逻辑要双平台核对，自绘三键在 mac 下必须隐藏（`WindowControls` 已内置）。
4. **`clearStorageData` 千万别不带 storages 参数**：会清掉同分区全部站点（含缓存），可能拖慢下次登录页加载；本方案限定 storages 列表 + 精确删 cookie。
5. **`auth.json` 缺 channel 的旧数据**：读到 `channel` 为空时卡片显示"未知渠道"，不要崩；`channel` 缺失不影响登录态。
6. **`mainPlaying` 复位**：主窗口 `closed` 未复位会导致下次启动"空弹确认"。
7. **设置窗与主窗的登录态一致性**：只靠设置窗内部 `setAuthState` 不够，必须走主进程广播。
8. **自动化验证窗口不得用原生边框**（AGENTS.md 硬坑 #4）：E2E 脚本里的 `new BrowserWindow` 一律 `frame:false` + `Menu.setApplicationMenu(null)` + `skipTaskbar:true`。

---

## 9. 实施顺序

1. `settings-store.js` + settings IPC + preload（地基，可独立验证持久化）
2. 设置窗口壳 + 侧栏 + 入口（Navbar 两处）
3. 账号管理（后端 channel → 探测/清除 IPC → 卡片与按钮矩阵 → `auth:changed` 广播）
4. 「在主窗口内播放」（入口分流 → 关闭确认 → 即时接管）
5. 关于页（版本号取 `package.json`）
6. `vite build` + 实机目视 + 上表 11 项验证

每步完成后追加 `collab-kit/memory/sessions/` 留痕，不攒到最后。

---

## 10. 实施与验证记录（2026-12-29）

代码已全部落盘，ite build 通过，用 CDP 驱动真实桌面模式（主进程 + preload）跑了 4 轮自动验证，全部通过：

| 验证项 | 结果 |
| --- | --- |
| 设置窗可打开 / 侧栏三页可切 / 三键齐全 | 通过 |
| 内容自适应高度（账号 348px、关于 322px、播放与窗口 322px，宽度固定 760，最小 320） | 通过 |
| 多窗口模式点播放 → 弹独立播放窗口（`?player=1`） | 通过 |
| 开启「在主窗口内播放」→ 不新建窗口、主窗 hash 变 `#/player/{series}/{episode}`、导航栏仍在、播放窗外壳不在 | 通过 |
| 开关从关到开时接管：播放窗被关闭，主窗接管到 `player:report-current` 上报的剧集（优先于地址参数） | 通过 |
| 开关从关到开时接管：推荐窗被关闭，主窗切到 `#/recommend` | 通过 |
| 主窗口内播放中关窗 → 弹「当前有内容正在播放。」，取消后窗口存活 | 通过 |
| 设置持久化（默认不落盘、设置后落盘、重启读回、非法值被忽略、损坏 JSON 回落默认） | 通过 |

### 验证中发现并修复的缺陷（重要）

**接管指令与 `settings:changed` 的到达顺序竞争**：`settings:set` 里先 `takeOverWindowsIntoMain()` 再广播 `settings:changed`，于是「把推荐收回主窗口」的指令先到渲染层，而渲染层的 `playInMain` 还是旧值 `false`，`onNavigate('recommend')` 判定「仍要开独立窗」→ 刚被收回的推荐窗又被重新创建一遍，主窗 hash 停在 `#/`。
修复：接管指令不再走 `onNavigate`（带窗口开合决策），而是让监听器直接 `pushEntry(normalizeEntry({ view: 'recommend' }))` 落到路由，行为与当时的设置值无关。播放接管无此问题（`onNavigate('player')` 本身不含开窗决策）。

### 未覆盖（需人工/真机）

- 抖音「切换抖音账号」端到端（需手机实际扫一次码；关键看授权页是否还自动选中旧号）。
- 打包态（electron-builder）下的目视检查。
- 主窗口压到 960 宽时 `PlayerPage` 右侧信息栏布局。
---

## 11. 追加需求：登录弹窗统一在主窗口（2026-12-29）

**问题**：登录弹窗总线（`auth.js` 的 modalListeners）是渲染进程内的模块状态，每个窗口各有一份。设置窗、播放窗、推荐窗都各自挂了 `LoginHost`，于是谁的窗口里点登录，就在谁窗口里弹 —— 会出现"设置窗里点登录，弹窗被半透明遮在设置窗上""播放窗最小化主窗口后主界面根本看不到登录框"这类分散体验。

**做法**：
- `auth.openLoginModal()` 变成入口分派：非主窗口（地址带 `?player=1 / ?recommend=1 / ?settings=1`）不本地弹，改为 `hgWin.requestLogin(intent)`；主窗口直接本地弹。`openLoginModalLocal()` 保留为"只本地弹"的底层函数，供主进程回调使用。
- 主进程新增 `app:request-login`：`focusMainWindow()`（主窗口不存在则重建、最小化则 restore）→ `moveTop() + focus()` → `sendToMain('app:open-login', { intent })`。**聚焦是这一步的关键**：登录请求往往来自另一个窗口的点击（此时主窗口可能正被播放模式最小化在任务栏里），不主动恢复就"弹给用户看不见"。
- 主窗口 `App.jsx` 订阅 `onOpenLogin` → `openLoginModalLocal(intent)`；`intent` 透传，弹窗仍按"收藏/点赞/发表评论"显示上下文。
- 设置窗移除自己的 `<LoginHost />`（避免双份弹窗）。
- `App` 根组件加 `auth:changed` 订阅 → `syncAuthFromServer()`：登录只在主窗口发生，设置窗/播放窗靠这条广播回拉登录态（回拉不广播，无回环）。

**验证**（CDP，真实桌面模式）：设置窗点「登录其他账号」→ 设置窗内 0 个 `.lg-card`、主窗口 1 个、主窗口 `visibilityState=visible` 且 `document.hasFocus()=true`；独立播放窗调 `requestLogin` → 播放窗 0 个、主窗口弹出且从最小化恢复可见。