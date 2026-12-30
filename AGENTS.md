# 红果短剧 PC · 项目宪法（AGENTS.md）

> 本文件是 HongGuo-PC 的**项目宪法**，也是**多会话协同的唯一入口**。
> 日常协同只看三段，照做即可：**① 触发指引 → ② 内容获取 → ③ 保存规则**。
> 重型机制（角色 / 五维度 / ADR 模板）默认**不用**，确有需要再按 `collab-kit` 原文启用。

---

## 0. 优先级与事实源

- 优先级：**用户即时指令 > 本宪法 > `collab-kit` 轻量约定 > 模型默认习惯**。
- **单一事实源**：跨会话协同状态**只**写在
  `C:\Users\KIN\Documents\collab-kit\memory\active.md`（热状态）＋ `tasks\board.md`（看板）。
  本文件、代码注释里的状态都是**引用**，不是第二套真相。
- 本项目**不新建协同文件夹**，复用全局 `collab-kit`（它是跨项目的状态仓库；改它要谨慎，勿动其对其它项目的约定）。

---

## 1. 项目速览（适配本项目）

- 技术栈：**Electron 45 + React 18 + Vite**（`desktop/`）；**无框架 Node 后端**（`backend/`）；GPL-3.0；Node ≥ 22。
- 结构：
  - `desktop/`：`main.js`（主进程/IPC/拉起后端）、`preload.js`（`window.hgWin` 安全桥）、`src/`（`App.jsx` 路由状态、`platform.js` 平台判定、`api.js` 后端接口、`components/`、`styles/`）。
  - `backend/`：`custom-server/`（HTTP 与路由）、`server/`（内容引擎适配）、`shared/`（含纯 JS `sm3.mjs`）、`scripts/service-launcher.mjs`（服务守护）。
  - `docs/`：文档与素材。
- 运行：
  - 后端 `cd backend; npm install; node scripts/service-launcher.mjs start`（默认端口 8788，占用自增）。
  - 桌面 `cd desktop; npm install; npm run desktop`（会先 `vite build`）；热更新 `npm run dev` + 另开终端 `npm start`。
- **四条硬坑（改核心前必读）**：
  1. 打包**必须先 `vite build`**，`app.asar` 缺 `dist/index.html` → 启动黑屏。
  2. Electron 自带 Node 是 **BoringSSL，不支持 SM3**；官方接口签名靠 `backend/shared/sm3.mjs` 纯 JS 回退，否则**打包后播放报 502**（开发环境用系统 Node 不复现）。
  3. macOS 标题栏 `titleBarStyle:'hidden'` + 红绿灯避让，自绘三键在 mac 下隐藏；改窗口/标题栏要双平台核对。
  4. **自动化验证窗口不得用原生边框**：测试 / 探针脚本里的 `new BrowserWindow` 一律带 `frame:false` + `Menu.setApplicationMenu(null)` + `skipTaskbar:true`（产品窗口全部无边框，默认选项会弹出带原生菜单栏和标题栏的陌生窗口，用户会误判为程序异常）；确需置顶可见才加 `alwaysOnTop`，且必须在脚本结束时关闭并恢复光标。

---

## 1.5 交互硬规矩（违反即返工）

1. **禁止用原生 `title` 属性做悬浮提示**。
   - 原生 `title` 会弹浏览器自带的灰框，字体、位置、延迟都和站内不一致；之前个人页卡片、分享链接、播放器标题都因此翻过车。
   - 一律用 `desktop/src/components/Tooltip.jsx`：`import Tip from './Tooltip.jsx'`，写成 `<Tip label="…">{控件}</Tip>`；长文本（链接、说明）加 `multiline`。它已经处理好距顶 <64px 自动改到下方、点击前置关闭、键盘 `:focus-visible` 才显示、组件卸载清理。
   - `Tip` 外层是 `display: contents` 的 `span.hg-tip-host`，不会破坏 grid/flex 布局；若某处需要宿主自己当盒（如固定尺寸图例），在该处 CSS 给 `.hg-tip-host` 覆写 `display`（参考 `player.css`、`detail.css`）。
   - 需要注意：**原生 `<img>`、`<div>`、`<button>`、`<span>` 上出现 `title` 即违规**；组件 props 叫 `title`（如 `<TitleBar title={...}/>`）不算。
   - 自检命令：`Get-ChildItem -Recurse -Include *.jsx | Select-String "\stitle="` —— 只应剩组件 props，不得剩 DOM 属性。
2. **页面底色与固定导航用同一个令牌**：页面用 `--hg-bg`（与 `html/body`、`.pc-page::before` 一致），`--hg-bg-window` 只留给播放器那种独立画面底；否则深色下导航那条会比页面浅一档，视觉上出现分界。

---

## 2. 触发指引（什么时候读 · 什么时候写）

**读触发** —— 出现以下任一，先执行第 3 段：
- 新会话开始、接到新任务、要改动核心逻辑前。

**写触发** —— 出现以下任一，**当场落笔，别攒到收工**：
- 改动了代码 / 接口 / 数据结构；
- 做了一个会改变后续判断的**决定**；
- 踩到坑并查明原因；
- 任务状态变化（开始 / 卡住 / 完成）；
- 一轮结束、上下文将满、要**交棒**给下一个会话。

> 一句话判据：**"如果此刻会话丢失，下一个会话能否凭落档内容无缝接上？"** 不能 → 该写了。

---

## 3. 内容获取（读哪 · 怎么读）

按成本从低到高，**最简三步**：

1. **热状态**：读 `C:\Users\KIN\Documents\collab-kit\memory\active.md`
   —— 看「正在做 / 下一步 / 未决问题 / 锁定约定 / 软锁认领」，先确认目标是否与在途工作、锁定项**撞车**。
2. **全局视图**（需要时）：`tasks\board.md` 看板快照；更重的历史 → `memory\sessions\` 最近几条。
3. **代码事实**（涉及实现时）：直接读 `E:\HongGuo-PC` 里的源码 / `README.md`，**不凭记忆**。

纪律：用绝对路径精确读；长文件按需分段读，别整篇灌入上下文；改代码前先读到相关片段再动手。

---

## 4. 保存规则（写哪 · 怎么写）

**默认只需维护一个文件即可跨会话接力**：

- **状态接力棒** → 更新 `memory\active.md`：
  - 把本轮从「正在做」改写成**真实结论**（完成即移出，未完则续写）；刷新「下一步 / 未决问题」。
  - 新开或接管任务时，在「**软锁认领**」登记你动的目录/文件（如 `dev · desktop/src/ · 改播放窗口连播`），收工**释放**。
- **每轮留痕**（推荐，成本≈一行）→ 追加 `memory\sessions\YYYY-MM-DD-<topic>.md`：
  做了什么 / 关键决定 / 踩的坑 / 未完成。**只追加，不改写历史。**

**写作硬纪律（防并发覆盖 —— 必须遵守）**：
- 一律**绝对路径**；**写前先读**目标行/段；只做**局部追加或替换**，**严禁整文件重写**。
- 一次一个原子改动；写完重读 / `git status` 自检，确认只反映预期改动。
- `git` 只 `add` 自己那两三个文件，**绝不 `git add -A`**（工作区常有其它会话未提交改动）。
- 危险操作（回退 / 删除 / 覆盖）前先落**回滚点**（沿用约定：`Temp\qwenwork\backups\*.bak`），**可恢复优先**，禁止永久删除用户文件。

---

## 5. 何时才升级到重型机制（默认不用）

- 出现**需正式记档的长期决策** → 才写 `collab-kit\docs\adr`。
- 出现**需要角色分工 / 多任务看板流转** → 才用 `.collab\roles`、`.collab\templates`、五维度地图。
- 其余一律停留在第 2–4 段，保持轻量。

---

## 6. 修宪记录（本文件）

- 2026-12-25 建立：将原散落于 5 个文件的协同流程**大幅精简**为「触发 / 获取 / 保存」三段主线；角色、五维度、ADR 降级为按需启用；协同状态继续复用 `collab-kit`，本项目不新建文件夹。
- 2026-12-26 追加第 4 条硬坑「自动化验证窗口不得用原生边框」：用户反馈「AI 会莫名弹出带原生菜单和标题栏的窗口又关掉」，查明是 `Temp\qwenwork\tests\tooltip-preclose\{hover,minimize}-test-main.cjs` 用默认 `new BrowserWindow` 造了可见置顶窗口（原生标题栏 + Electron 默认菜单栏）+ `window-singleton-e2e.js` 真载 `desktop/main.js` 显示真实窗口；两个 harness 已改为 `frame:false` + `Menu.setApplicationMenu(null)` + `skipTaskbar:true`。
- 2026-12-30 新增「1.5 交互硬规矩」：① **禁止原生 `title`**，悬浮提示统一走 `components/Tooltip.jsx`（个人页卡片/分享链接/播放器标题都已改回 Tip）；② 页面底色与固定导航同用 `--hg-bg`，避免深色下导航条比页面浅一档。
- 后续对本宪法的调整直接改本文件并在本节追加一行说明（只追加）。
- 2026-12-30 结构描述去掉 `frontend/`：该目录实为**参考项目（HongGuoTv / `apps/web-pc` 那套，已失效）的 web 编译产物原样拷贝**——100 个哈希命名 bundle、含 CategoryPanel/PlayerModal 等本仓库历史里从未存在过的组件名、Tailwind 原子类、桥接名 `window.hongguotvDesktop`（本项目是 `hgWin`）、按 `apps/web-pc/dist` 托管；本项目无源码可重建、代码与工作流零引用，已删除。桌面构建输出在 `desktop/dist`，后端静态目录为 `apps/web-pc/dist`（`HG_WEB_DIR` 可覆盖）。
