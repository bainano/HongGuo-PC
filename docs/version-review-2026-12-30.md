# 红果短剧 PC（HongGuo-PC）· 版本全面评估

- 评估时间：2026-12-30
- 评估基线：`74ba797`（v2.0.3 搜索页演员规划）+ 8 处未提交改动（`main.js`、`DetailSocial.jsx`、`PlayerPage.jsx`、`mine.css`、`player.css`、`socialPulse.js`、`toggleIntent.mjs`、`useToggleIntent.js`）
- 构建实测：`npm run build` 通过，1.49s；`index-*.js` 355.99 kB（gzip 118.54 kB），`index-*.css` 101.77 kB（gzip 18.70 kB）
- 代码规模：`desktop/src` 1.9 MB（组件 34 个 / 样式 14 个），`main.js` 1522 行，`backend/custom-server/index.mjs` 1695 行，`provider.mjs` 1429 行

---

## 一、结论先行

这个版本的功能密度和「表面还原度」确实超过绝大多数同类开源 Electron 复刻项目：它不是一个只做「列表 + 播放」的壳，而是把 **分块加载、SWR、预取缓存、弹幕引擎、评论富文本、登录链路、多窗口协作、设置持久化、发布流水线** 整合到了一起，而且大量细节（控制栏尺寸、玻璃面板、评论排版、分页算法）是照官方站实测扒下来的。

但它现在的强项集中在「做得出来」，弱项集中在「**能长期做下去、能证明没做坏**」。所以整体判断是：

> **像一个高手手工打磨出来的产品，还不是一个能被别人接手、能自动防回归的产品。**

| 维度 | 判断 | 依据 |
| --- | --- | --- |
| 功能覆盖 | 9 / 10 | 浏览 / 播放 / 账号 / 桌面四块闭环，四端能力基本齐 |
| 官方还原度 | 9 / 10 | 大量尺寸、SVG path、颜色取自原站实测（`docs/player-feature-analysis.md`） |
| 性能 | 7.5 / 10 | 详情页 3s→30ms 级、历史页 15s→0.5s 已解决；剩主窗口内推荐流首帧 9–10s |
| 运行稳定性 | 7 / 10 | 手势/弹层/竞态被逐个修过，但**没有全局错误隔离** |
| 可维护性 | 5.5 / 10 | 2322 行的 `PlayerPage`、1695 行的后端路由、1522 行的 `main.js` |
| 工程化底座 | 4 / 10 | 仓库内**零测试、零 lint、零类型检查**，E2E 全在 `Temp/` |
| 开源合规 | 8.5 / 10 | GPL-3.0 + NOTICE + 二进制随带许可证已补齐 |

一句话的行动优先级：**先补「防回归」和「错误隔离」，再做「拆巨石」，最后才是新功能。**

---

## 二、能力盘点：哪些是真的做得好

**1. 数据层有「能力探测」，不是硬编码假设**
`/health` 回传 capabilities（`detailBlocks`、`playerExtras`、`commentReplies` …），前端 `api.js` 按能力选后端、缺能力就明确报错而不是静默降级。这在一个「全部依赖未公开接口」的项目里是非常关键的抗脆弱设计，比多数开源复刻项目做得成熟。

**2. 加载策略是分层做出来的，不是堆骨架屏**
详情页拆 core / episodes / reviews / related 四路独立请求 + 独立骨架 + 独立重试；后端 SWR（过期先给旧值、后台重抓）+ 10min 分集缓存 + 无推荐负缓存；前端 5min 会话缓存 + hover 意图预取 + 首图 preconnect。实测 hero 首屏 325ms、暖缓存 /core 3–21ms，属于「真优化」而不是「看起来快」。

**3. 写操作有状态机**
`toggleIntent.mjs` 把「收藏/点赞允许中途打断」抽象成纯逻辑控制器（立即翻转 / 最多一个在途写 / 落定后按最新意图补发 / 失败只回滚最后一次意图），`socialPulse.js` 用 WAAPI 从当前帧接续动画。这类交互在同类项目里基本都是「禁用按钮直到请求回来」。

**4. 视觉规范被收敛成令牌**
`--hg-bg` / `--hg-bg-window` / `--hg-shadow-ink`、`meta.css` 的评分热度与标签三档、`Tip` 统一浮层、`Pagination` 统一分页、`PlayerPopover` 统一浮层关闭语义。这让「同一个东西在三个页面长得不一样」这类问题被系统性消灭了。

**5. 发布链路真的能出包**
GitHub Actions 四 job（prepare-release + win + mac + verify），绕开私有仓库制品配额、用 `gh release upload` 直传、`workflow_dispatch` 兜底标签事件丢失。这些坑是踩出来的，写进了 `docs/RELEASE_PROCESS.md`。

**6. 边界诚实**
关注写入被官方风控判死（`103012 hit shark rule`）就整体撤掉关注功能、只留真实数据；短信号登录被滑块挡就如实回显并引导扫码。没有假装成功，这在复刻类项目里很少见。

---

## 三、结构性风险（按严重度排序）

### P0-1｜零自动化测试入库，回归全靠人肉
仓库内没有 `*.test.*` / `*.spec.*`；所有 E2E harness 都在 `E:\HongGuo-PC\Temp\qwenwork\`（`.gitignore` 已忽略），**`Temp/` 目前 2691 MB / 25170 个文件**。后果：
- 清一次临时目录 = 全部回归资产蒸发；
- 换机器、换人接手无法复跑；
- 历史已经栽过：`RankPage` 漏 `import parseTags` → 整棵 React 树崩、全站白屏，是靠无头截图「抓不到元素」才定位的。

**做法（低成本高收益）**：新建 `desktop/test/`，把 3–5 个最有价值的 harness 收编（播放页控制栏、选集分段、评论对齐、收藏/点赞打断、推荐切换），统一入口 `npm run test:e2e`；再加一个 `node --check` + `vite build` 的 `npm run smoke`。不必追求覆盖率，追求「改坏了能立刻发现」。

### P0-2｜没有错误边界，一页崩 = 全站白屏
全仓无 `ErrorBoundary` / `componentDidCatch`（grep 0 命中）。`App.jsx` 是单路由状态机，任何页面组件 throw 都会把整棵树带走。建议：在路由出口包一层 `ErrorBoundary`（展示「这页出问题了 + 重试 / 回首页」），并在 `main.jsx` 挂 `window.onerror` / `unhandledrejection` 上报到本地日志。这是一个下午的工作量，收益是全站可用性。

### P1-1｜三个巨石文件，功能越多越难改
- `PlayerPage.jsx`：2322 行、45 个 `useState`、34 个 `useEffect` —— 播放/弹幕/评论/分享/画质/倍速/滚轮切集/进度上报全部挤在一个组件里；
- `backend/custom-server/index.mjs`：1695 行，路由、静态托管、上游代理、健康检查混在一个函数；
- `desktop/main.js`：1522 行，窗口生命周期、IPC、登录嗅探、单实例、设置存储全在里面。

拆法（不建议一次性大重构）：`PlayerPage` 先抽 4 个 hook（`usePlayerSource`、`useDanmaku`、`useEpisodeNav`、`useProgressReport`），组件只留编排；后端按域拆 `routes/*.mjs`；`main.js` 拆 `windows/`、`ipc/`、`auth/`。每拆一步都要有 E2E 兜底——所以这条必须排在 P0-1 之后。

### P1-2｜桌面安全基线偏松
- 主窗口 `sandbox: false`（`main.js:122`），播放窗/登录窗是 `sandbox: true`；
- `index.html` **没有 CSP**，`file://` 加载 + 远程图片/字体，一旦上游返回的 HTML 片段被当文本渲染就有注入面；
- preload 暴露了 30+ 个 IPC 方法（都做了白名单，属于可控范围，但值得审计是否每个都校验入参）。

**做法**：加一条 `meta CSP`（`default-src 'self'; img-src 'self' data: https://*.fqnovelpic.com https://*.byteimg.com https://*.bytednsdoc.com; connect-src 'self' http://127.0.0.1:* https://*;` 之类），主窗尝试改 `sandbox: true` 并验证 preload 不依赖 `require('fs')`。

### P1-3｜上游接口是「未公开 + 签名」的全依赖
这是项目基因决定的，无法消除，但可以**把失败做得体面**：目前能力探测有了，缺一张「能力降级矩阵」——哪个接口挂了、哪个页面退化成什么样、给用户看什么文案。建议在 `docs/` 落一页矩阵，并让后端 `provider` 层统一把上游错误映射成 4 类（未登录 / 风控 / 上游变更 / 网络），前端按类给不同提示，避免「页面空着不说话」。

### P1-4｜发布链路仍是手工的
没有 `electron-updater`：每次发版都要用户自己下载重装；而**安装包 2.0.2 里跑的还是旧代码**（应用级单实例锁、收藏/点赞打断都是发版后才改的）。两条路选一条：① 接 `electron-updater` + GitHub Release（`publish: null` 改成 `provider: github`，CI 里已有 Release 资产，改动不大）；② 至少在「关于」页做「检查更新」，引导到 Release 页。

### P2-1｜首屏资源有直接压缩空间
- `logo-title.svg` / `logo-title-dark.svg` / `icon-pc.svg` 各 76–81 KB，**内容是 base64 内嵌位图**（gzip 后仍 57 KB 一个）→ 换成真正的矢量 path 或直接用 webp/png，可省 150 KB 量级；
- `dialog-glow.webp` 86 KB 只有登录弹窗用 → 挪到懒加载 chunk；
- 目前只有 `ReviewsPage` 一个懒加载 chunk，主 chunk 356 KB → 详情/播放/榜单/演员/我的都可路由级 `lazy()`，首屏可再降 100 KB 左右。

### P2-2｜仓库卫生
- 根目录入库了 `sharelink.md`、`红果榜单热度API文档.md`、`RELEASE_NOTES.md`（与 `docs/` 内容重复），`debug.log` 靠 `*.log` 规则挡住；
- `Temp/` 2.7 GB / 2.5 万文件就在仓库目录里，任何递归操作（包括备份、杀毒、`Get-ChildItem -Recurse`）都会被拖慢；
- `docs/rank-scrape/` 284 MB（已 ignore，但仍在工作目录）。

**做法**：根目录三份 md 移到 `docs/` 并在 README 里改链接；`Temp/` 迁到 `%LOCALAPPDATA%` 或仓库外层；定期清理。

### P2-3｜可访问性只做了「点状」
`aria-*` / `role=` 有 295 处，覆盖不错；但缺系统性验证：Tab 顺序、弹层焦点陷阱（`LoginModal` / `ShareLinkModal` / 设置窗）、`Esc` 全链路一致性。播放器已有空格/方向键、`contenteditable` 编辑器有快捷键，属于偏好的那部分。

---

## 四、别在重构中弄丢的东西

这些是这版的真资产，重构时优先级高于「代码好不好看」：

1. `/health` capabilities 协议（后端能力 ⇄ 前端选择）；
2. 分块请求 + SWR + 会话缓存 + hover 预取这套加载架构；
3. `toggleIntent` / `useToggleIntent` 的中途打断语义与 `socialPulse` 的接续动画；
4. `Tip` 统一浮层（**禁止原生 `title`**，见 `AGENTS.md` 1.5）与 `--hg-bg` 令牌纪律；
5. 骨架「同源 parity 断言」——骨架就是真实组件的加载态，不是另画一套；
6. 发布流程文档里那 15 条踩坑记录。

---

## 五、可执行路线（建议排期）

### Sprint A：防回归 + 防白屏（1–2 天，收益最大）
| 事项 | 做法 | 验收 |
| --- | --- | --- |
| 测试入仓 | 建 `desktop/test/`，收编 5 个 harness，`npm run test:e2e` | 新机器 `npm i` 后可复跑并全绿 |
| 冒烟脚本 | `npm run smoke` = `node --check` 全 JS + `vite build` | CI 加一步即可拦截语法/构建级错误 |
| 错误边界 | 路由出口包 `ErrorBoundary` + 全局 `onerror` 日志 | 故意 throw 一页，其余页面仍可用 |
| 提交在途改动 | 8 个未提交文件先 commit（`toggleIntent` 那批） | `git status` 干净 |

### Sprint B：拆巨石（3–5 天，配合 A 的 E2E）
- `PlayerPage` → 4 个 hook + 3 个子组件（舞台 / 侧栏 / 控制栏），行数目标 < 900；
- `backend/custom-server/index.mjs` → `routes/{content,account,auth,media}.mjs`；
- `desktop/main.js` → `windows/`、`ipc/`、`auth/`、`settings`。
- 每一步只搬代码不改行为，跑一遍 E2E 再往下走。

### Sprint C：体积与发布（2–3 天）
- logo SVG 换真矢量；`dialog-glow` 懒加载；详情/播放/榜单/我的路由级 `lazy()`；
- 接 `electron-updater`（或「关于」页检查更新）；
- 根目录杂物归档、`Temp/` 迁出仓库。

---

## 六、度量基线（改前 → 改后对比用）

| 指标 | 当前值 |
| --- | --- |
| 构建耗时 | 1.49 s |
| 主 JS chunk | 355.99 kB / gzip 118.54 kB |
| 主 CSS chunk | 101.77 kB / gzip 18.70 kB |
| 懒加载 chunk | 1 个（ReviewsPage 2.64 kB） |
| `PlayerPage.jsx` | 2322 行 / 45 `useState` / 34 `useEffect` |
| `main.js` | 1522 行 |
| `backend/custom-server/index.mjs` | 1695 行 |
| 组件数 / 样式数 | 34 / 14 |
| 仓库内测试文件 | 0 |
| `Temp/` 体积 | 2691 MB / 25170 文件 |

---

## 七、一句话建议

先把「**改坏了能立刻发现**」（测试入仓 + 冒烟 + 错误边界）这一天做完，再动手拆文件；功能层面 v2.0.3 的「搜索页演员 + 红果号精确搜索」已经规划好（`docs/v2.0.3-search-actor-plan.md`），等底座补上再上，返工成本最低。
