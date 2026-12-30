<div align="center">

<img src="docs/assets/logo.png" alt="红果短剧" width="128" height="128" />

<h1>红果短剧（HongGuo-PC）</h1>

<p><b>好看的短剧尽在红果短剧</b></p>

<p>红果短剧的 PC 桌面客户端：Windows 与 macOS 跨平台，内置本地内容服务，打开即用，无需配置。</p>

<p>
  <a href="https://github.com/bainano/HongGuo-PC/releases"><img alt="版本" src="https://img.shields.io/github/v/release/bainano/HongGuo-PC?include_prereleases&amp;style=flat-square&amp;label=%E7%89%88%E6%9C%AC&amp;color=FF6A2B"></a>
  <img alt="支持平台" src="https://img.shields.io/badge/%E5%B9%B3%E5%8F%B0-Windows%2010%2F11%20%7C%20macOS-0078D6?style=flat-square&amp;logo=windows&amp;logoColor=white">
  <a href="https://github.com/bainano/HongGuo-PC/actions/workflows/build.yml"><img alt="构建状态" src="https://img.shields.io/github/actions/workflow/status/bainano/HongGuo-PC/build.yml?branch=main&amp;style=flat-square&amp;label=%E6%9E%84%E5%BB%BA"></a>
  <a href="LICENSE"><img alt="许可证" src="https://img.shields.io/github/license/bainano/HongGuo-PC?style=flat-square&amp;label=%E8%AE%B8%E5%8F%AF%E8%AF%81&amp;color=3DA639"></a>
</p>

<p>
  <img alt="Electron" src="https://img.shields.io/badge/Electron-45-47848F?style=flat-square&amp;logo=electron&amp;logoColor=white">
  <img alt="React" src="https://img.shields.io/badge/React-18-61DAFB?style=flat-square&amp;logo=react&amp;logoColor=white">
  <a href="https://github.com/bainano/HongGuo-PC/stargazers"><img alt="Stars" src="https://img.shields.io/github/stars/bainano/HongGuo-PC?style=flat-square&amp;label=stars&amp;color=F5C518&amp;logo=github&amp;logoColor=white"></a>
</p>

</div>

> 当前版本 **v2.0.2 预览版**（Pre-release）：2.0 系列的修复版，主要修掉「手机分享的创作者单条视频链接
> 识别后打不开」的问题，并补齐 NOTICE 版权声明与安装包内的许可证随带。
> 发布说明见 [docs/releases/v2.0.2.md](docs/releases/v2.0.2.md)。

## 功能特性

**浏览**

- **首页**：推荐栏目 + 横幅轮播，剧集海报墙
- **分类**：真人剧 / 漫剧 / AI 剧
- **榜单**：剧型（全部 / 漫剧 / 真人剧 / AI 剧）× 榜单（热播 / 臻果 / 预约 / 新剧 / 热搜 / 必看 / 收藏），
  共 20 个可用组合；预约榜展示「X 万人预约 / 预计 X 上线」
- **搜索**：关键词联想（剧集 / 关键词建议），直达详情
- **详情**：hero 信息区、选集、演员，播放正片居中；右上角收藏 / 分享
- **推荐**：导航末尾独立入口，打开独立窗口，滚轮或上下拖拽切换下一部剧，标题栏居中显示剧名

**播放**

- **播放窗口**：多清晰度切换、上下集、自动连播；鼠标滚轮切集
- **控制栏**：倍速（0.75x–3.0x）、画质、弹幕、清屏、音量、全屏，按官方播放页规格重制
- **弹幕**：可开关、可设置（透明度 / 字号 / 速度 / 显示区域），支持自己发弹幕（50 字上限）
- **评论**：播放页侧栏评论区，Ctrl/Cmd + Enter 发送，500 字计数
- **分享链接**：粘贴手机端分享口令 / 链接，直接跳到对应剧集与选集；创作者单条视频的分享会按剧名回查剧集
- **演员关系数据（只读）**：演员页展示该演员的粉丝 / 获赞，取 `profile/get` 的真实关系数据；个人页「关注 / 粉丝 / 获赞」三数取自官方账号接口（关注= `/reading/user/follow/more_users` 列表条数，粉丝/获赞= `profile/get`，查询键是登录态 `user.id`，不是红果号 `biz_user_id`）。**不提供关注 / 取关操作**：官方 App 的 `comment/do_action` 关注写入对本账号被风控挡回（`103012 hit shark rule`），三条通道全败，故移除关注按钮与关注列表弹窗，只保留数据展示
- **起播优化**：直连流式 Range 起播 + 后台落盘缓存，邻条预取

**账号**

- **登录**：搜索框右侧个人信息入口，登录弹窗复刻官网样式；短信验证码走 App 端 passport 签名通道
- **收藏 / 点赞 / 评论 / 观看历史 / 播放进度**：全部真实写入官方接口（先写再回读校验），进度按
  3 秒首报 + 30 秒心跳同步
- **账号中心**：收藏 / 点赞 / 观看历史三个页签，头部显示头像、昵称与**红果号**（可一键复制）
- **审核态可见**：官方没有「我的弹幕 / 我的评论」回读接口，待审核内容用本地台账先展示，再用公开数据 id 判定通过

**桌面**

- **系统设置**：账号 / 播放 / 关于三页，设置项落盘；可切换「在主窗口内播放」并把正在播的进度带过去、
  关闭播放窗口前确认、清除登录状态
- **窗口体验**：无边框自绘标题栏（Windows）/ 系统原生红绿灯（macOS），主窗口 / 播放窗口 / 推荐窗口单实例联动
- **交互统一**：悬浮提示走站内 Tip（不用浏览器原生 title），弹出面板点空白关闭

所有内容均实时取自红果短剧官方公开接口，本地不存储、不转存任何视频文件。

---

## 系统支持范围

| 系统 | 架构 | 支持情况 |
| --- | --- | --- |
| Windows 10 / 11 | x64（64 位，Intel / AMD） | 支持（主要目标平台） |
| Windows 10 / 11 | ARM64（骁龙等 ARM 设备） | 支持，提供原生 ARM64 包 |
| Windows 10 / 11 | x86（32 位） | **不提供**：Electron 44 起上游不再发布 32 位 Windows 运行时，本项目使用的 Electron 版本无法产出 32 位包 |
| Windows 7 / 8 / 8.1 | — | 不支持：Electron 已放弃这些系统 |
| macOS | Intel（x64） | 支持，未签名，首次启动需手动放行 |
| macOS | Apple Silicon（arm64） | 支持，未签名，首次启动需手动放行 |

## 下载安装

前往 [Releases](https://github.com/bainano/HongGuo-PC/releases) 下载对应平台的安装包：

| 文件 | 适用 | 说明 |
| --- | --- | --- |
| `HongGuo-PC-Setup-<版本>.exe` | Windows 10/11 | **通用安装器**，内含 x64 + ARM64，安装时按机型自动选择；双击即可，自动申请管理员权限（UAC） |
| `HongGuo-PC-Setup-<版本>-win-x64.exe` | Windows 10/11 64 位 | 仅 x64 的安装器，体积更小 |
| `HongGuo-PC-Setup-<版本>-win-arm64.exe` | Windows 10/11 ARM | 仅 ARM64 的安装器 |
| `HongGuo-PC-<版本>-win-x64.zip` | Windows 10/11 64 位 | 免安装便携版，解压后运行 `红果短剧.exe` |
| `HongGuo-PC-<版本>-win-arm64.zip` | Windows 10/11 ARM | ARM64 免安装便携版 |
| `HongGuo-PC-<版本>-mac-x64.dmg` | macOS Intel | 打开 dmg，把 App 拖进「应用程序」 |
| `HongGuo-PC-<版本>-mac-arm64.dmg` | macOS Apple Silicon | 同上，M 系列机型专用 |

> 资产名使用 ASCII：GitHub Release 上传接口会剥离文件名中的非 ASCII 字符。
> 平台前缀统一：Windows 带 `-win-`，macOS 带 `-mac-`（v2.0.1 起；更早版本的 dmg 没有 `mac` 前缀）。
> 7 个安装包由仓库内置工作流构建（`.github/workflows/build.yml`）：推 `v*` 标签，或在 Actions 里手动
> dispatch（`ref` 填标签名）出包并发布 Release；构建产物直传 Release，不占用制品存储配额。

### macOS 首次打开提示

本项目未接入 Apple 开发者签名，首次启动可能被 Gatekeeper 拦下：

1. 在「访达 → 应用程序」中找到 **红果短剧**，**右键 → 打开**；
2. 弹窗中点「打开」；
3. 或到「系统设置 → 隐私与安全性」，在「仍要打开」处确认一次。

之后即可正常双击启动。（后续若配置 Apple 证书，CI 会自动签名并公证。）

---

## 本地运行

要求：Node.js ≥ 22（推荐 24；Electron 45 的 npm 包声明 ≥ 22.12，Node 20 已于 2026-04 EOL）、npm ≥ 10。

```bash
# 1) 启动本地内容服务（后台常驻，默认端口 8788，被占用会自动递增）
cd backend
npm install
node scripts/service-launcher.mjs start
# 需要停止时：node scripts/service-launcher.mjs stop

# 2) 启动桌面端（会先执行 vite build，再拉起 Electron）
cd ../desktop
npm install
npm run desktop
```

开发模式（前端热更新，后端需单独启动）：

```bash
cd desktop
npm run dev      # Vite dev server
npm start        # 另开一个终端，拉起 Electron 窗口
```

## 打包

```bash
cd desktop
npm run pack:win           # Windows x64 + ARM64 安装器与便携版
npm run pack:mac           # macOS Intel + Apple Silicon dmg
npm run dist               # 当前平台全量构建
```

产物输出到 `desktop/dist-electron/`。打包脚本内部都会先执行 `vite build`，
保证 `app.asar` 中包含 `dist/index.html`（缺失会导致启动黑屏）。

> macOS 安装包只能在 macOS 上产出：正式发布统一交给 GitHub Actions（见
> [docs/RELEASE_PROCESS.md](docs/RELEASE_PROCESS.md)），本机 Windows 只能出 Windows 包。

## 发布流程

每个版本的发布说明单独一文件：`docs/releases/v<版本>.md`，它就是 Release 正文；
标题取文件一级标题，正文含 `<!-- prerelease -->` 即勾选 Pre-release。
资产清单、命名规范、踩坑记录见 [docs/RELEASE_PROCESS.md](docs/RELEASE_PROCESS.md)。

## 项目结构

```
HongGuo-PC/
├─ desktop/                 Electron 桌面端
│  ├─ main.js               主进程：多窗口、IPC、拉起内置后端
│  ├─ preload.js            安全桥接（window.hgWin）
│  ├─ settings-store.js     设置持久化（JSON，main 进程读写）
│  ├─ electron-builder.config.cjs
│  └─ src/                  React 渲染层
│     ├─ App.jsx            路由与状态
│     ├─ api.js             后端接口
│     ├─ auth.js/authApi.js 登录态与账号接口
│     ├─ pendingUgc.js      待审核弹幕/评论的本地台账
│     ├─ actorRelation.js   演员官方关系读数（粉丝/获赞，只读）
│     ├─ components/        页面与组件（播放页、详情页、推荐页、个人页、设置窗…）
│     └─ styles/            样式
├─ backend/                 本地内容服务（Node，无框架依赖）
│  ├─ custom-server/        HTTP 服务与路由（含 auth / account / avatar / 设备身份）
│  ├─ server/               内容引擎适配层
│  ├─ shared/               通用工具（含纯 JS SM3 实现）
│  └─ scripts/service-launcher.mjs  服务守护启动器
├─ docs/
│  ├─ releases/             按版本归档的发布说明（v1.0.0 / v1.0.1 / v2.0.1 / v2.0.2）
│  └─ RELEASE_PROCESS.md    发版执行手册
└─ .github/workflows/       构建与发布工作流（推 v* 标签 / 手动触发）
```

## 技术要点

- **Electron + React 18 + Vite**：多窗口模型（主窗口 / 播放窗口 / 推荐窗口 / 设置窗口），窗口间通过 IPC 协同，
  单实例与关闭联动由主进程控制。
- **内置后端**：打包时后端随 `extraResources` 分发，主进程以 `ELECTRON_RUN_AS_NODE` 复用 Electron 自带 Node 拉起，开箱即用。
- **SM3 兼容层**：Electron 自带 Node 使用 BoringSSL，不支持 SM3 摘要；官方接口签名依赖 SM3，
  因此 `backend/shared/sm3.mjs` 提供纯 JS 实现，由 `engine-crypto.mjs` 在引擎沙箱内做回退，
  解决「打包后播放报 502」的问题（开发环境用系统 Node 不会暴露）。
- **登录**：Web 端发码必须携带 `a_bogus`，缺了必触发滑块风控；客户端改走 App 端 passport 签名通道，
  短信验证码可用（签名实现见 `backend/custom-server/vendor/hgapp/`）。
- **审核态台账**：官方无「我的内容」回读、也删不掉，弹幕/评论发出后先入本地台账（按账号隔离、7 天 TTL），
  被公开数据命中即视为审核通过并清理。
- **macOS 标题栏**：`titleBarStyle: 'hidden'` + `trafficLightPosition` 复用系统原生红绿灯，
  自绘三键在 macOS 下隐藏，标题栏左侧留出避让区，双击空白处最大化。

## 免责声明

- 本项目为**个人学习与技术交流**用途的第三方客户端，与红果短剧官方无任何隶属、授权或合作关系。
- 项目不托管、不转存、不修改任何影视内容，所有数据均实时请求官方公开接口，版权归原权利人所有。
- 请勿用于任何商业用途；因使用本项目产生的任何后果由使用者自行承担。
- 如涉及侵权，请联系删除。

## 许可证

本项目采用 **GPL-3.0**（许可证正文见 [LICENSE](LICENSE)，版权与第三方来源见 [NOTICE](NOTICE)）。

> GPL-3.0 的官方文本没有 `[year] [fullname]` 占位符（只有 MIT / BSD / Apache 那类模板才有，
> 所以 GitHub「选择许可证」不会自动填作者）。本项目的版权声明按 GPL 附录的推荐做法写在 `NOTICE`：
> `Copyright (C) 2026 bainano (https://github.com/bainano)`。

原因：内容引擎 `backend/**/vendor/hongguo.cjs` 源自 GPL-3.0 授权的第三方项目
（见 `backend/server/vendor/NOTICE.md`，许可证原文见同目录 `LICENSE.drpys`），
随应用一同分发，因此整体以 GPL-3.0 开源。项目自研部分同样按 GPL-3.0 提供。
