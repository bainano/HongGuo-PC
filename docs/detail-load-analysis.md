# 详情页加载流程分析报告（2026-12-26 · 最终版）

对象：`desktop/src/components/DetailPage.jsx`（红果短剧 PC 客户端详情页）
参照原站：https://hongguoduanju.com/detail?series_id=7717711678774709310
实测样本剧：7717711678774709310（1000 集，热评总数 ~4330，无"相关短剧"推荐）

---

## 一、改造前的加载链路（现状与瓶颈）

### 1. 请求链路（单请求串行聚合）

```
DetailPage mount
  └─ fetchSeries(id)                          desktop/src/api.js
       └─ GET /api/series/:id                 backend/custom-server/index.mjs
            └─ provider.detail(id)            backend/server/provider.mjs
                 ├─ ① loadDetailPage(id)      官网 SSR HTML ~114KB（实测 ~1.5s，缓存 10min）
                 ├─ ② openhongguo.fetchEpisodeVidList(id)
                 │                            签名接口取全量分集（实测 ~1–2s，无缓存每次现拉）
                 ├─ ③ related 为空 → 强制二次 SSR（又 ~1.5s）
                 │                            ※ 对"本来就没有推荐"的剧每次都白白重抓
                 └─ ④ 一次性返回全部字段
```

### 2. 渲染流程

- 单一 `data` state，`data === null` 时整页 `SkeletonDetail` 全局骨架。
- hero/分集/热评/相关短剧全部等同一个响应，任一上游慢整页白等。
- 实测暖缓存下 `/api/series/:id` 仍需 **2210–3401ms**；冷缓存首屏可交互 3–5s。

### 3. 瓶颈清单

| # | 瓶颈 | 影响 |
|---|---|---|
| B1 | 单请求聚合：hero 被迫等分集签名接口 + 推荐重试 | 首屏 3–5s |
| B2 | openhongguo 分集列表无缓存 | 每次 +1–2s |
| B3 | "无推荐"负结果不记忆，每次强制二次 SSR；该场景页面缓存 TTL 仅 15s | 每次 +1.5s |
| B4 | 全局骨架屏，无分局部加载 | 可交互时间=最慢区块 |
| B5 | 热评双重截断：SSR 仅 8 条；CSS flex overflow:hidden 只露一行 4 张 | 4330 条热评 99.9% 不可见 |
| B6 | 骨架与真实组件两套手写平行尺寸（旧骨架封面 260×364 vs 真实 152×212） | 加载完成时布局跳动 |

### 4. 热评全量可行性（实测）

官网评论接口匿名可用、无需签名：
`GET /api/pc/comments?series_id={id}&group_id={id}&scope=series&offset={n}&count={≤30}`
（count=50 → 400；group_id 必须等于 series_id；无需 Referer/登录态）

**关键上游特性（实测证实）**：
- 热评流**每次请求都会重排**——同 offset 连续两次请求返回不同条目集合；无 sort 参数可用。
  单轮 offset 扫描必有遗漏（实测单轮并集 ~4123/4325 ≈ 95%），需多轮 fresh 补扫取并集逼近全量。
- `has_more` 不可靠（尾部仍可能 true）；偶发空页/失败页。终止判据只能看 offset 覆盖 total，
  单页异常不得终止整轮（否则一次抖动截断全量扫描，实测曾停在 2440/4327）。

---

## 二、最终架构

### 后端（provider.mjs + index.mjs）

四个轻量分块端点（旧 `/api/series/:id` 保留，播放页/预取继续用且同步提速）：

| 端点 | 内容 | 缓存策略 |
|---|---|---|
| `GET /api/series/:id/core` | hero 全字段（仅 SSR） | 页面缓存 10min，命中≈即时 |
| `GET /api/series/:id/episodes` | 全量分集（openhongguo，SSR 兜底） | **新增 10min 结果缓存** + sharedResource 去重 |
| `GET /api/series/:id/reviews?offset&count&fresh` | 热评分页代理 | 页级缓存 5min；**空页不缓存**（防投毒）；fresh=1 旁路缓存供补扫 |
| `GET /api/series/:id/related-list` | 相关/热门推荐 | **负缓存 10min**：确无推荐的剧不再每次二次 SSR |

`/health` 增加 `detailBlocks:true` 能力标记，前端探测据此跳过旧后端。
旧 `detail()` 重构为复用分集缓存 + 负缓存守护的推荐加载，暖缓存 **2210–3401ms → 3–21ms**。

### 前端

**1. 四分块独立加载**（DetailPage.jsx）：core/分集/热评/相关各自独立 state + 独立请求 +
独立局部骨架 + 独立错误态（带重试）。任一区块慢/失败不拖累其他区块。
播放按钮不等分集：分集未就绪时点击进按钮内 loading，就绪自动起播。

**2. 热评分段展示 + 独立全部热评页**：
- 详情页默认 **8 条（2 行×4 列）**；「展开更多」每次 +8；**上限 24 条（6 行）**，
  到顶后按钮变为「查看全部热评」→ 跳转 `#/reviews/:seriesId`（防详情页过长）。
- 头部右侧常驻「查看全部热评」入口。
- 全部热评页（ReviewsPage.jsx）：路由级 **React.lazy** 懒加载分包；首屏渲染 40 张，
  IntersectionObserver 哨兵滚动追加；卡片 `content-visibility:auto` 视口外跳过绘制；
  头像 `loading="lazy"`。

**3. 静默预加载 + 共享缓存**（reviewsStore.js）：
- hero 到达后启动后台加载（不阻塞渲染、详情页无进度打扰）：首页 → 顺序续页 →
  最多 3 轮 fresh 补扫取并集（对抗上游重排），零新增即收敛。
- 单页失败隔离：一次重试 → 失败 offset 收集 → 轮末集中补取，不截断整轮。
- 模块级共享仓库（最多 8 部剧）：详情页与全部热评页共用，进入全部热评页直接命中秒开。
- `useSyncExternalStore` 订阅，数据分批到达按需消费。

**4. 骨架几何同源化（系统性防漂移）**：
- **骨架 = 真实组件的加载态**：Skeletons.jsx 复用真实布局类（dt-hero/dt-episode-grid/
  dt-section/dt-review-list/dt-card-container），SeriesCard/ReviewCard 提供 skeleton 变体
  （同 DOM 同类名，内容换微光占位）；文字占位用真实文字类 + `.sk-text`（保留行高度量）。
- detail.css 顶部**共享尺寸令牌**（--dt-cover-w/h、--dt-cell-size、--dt-review-h、
  --dt-poster-ratio、--dt-section-gap 等），真实组件与骨架共同消费，改一处自动跟随。
- hero 骨架钳制到封面高度（真实 hero 的 min-height）= 最小保证布局。
- 删除旧 `.sk-detail`（260×364）与 `.dt-ep-skeleton` 等全部平行手写尺寸。
- E2E S4 逐区块延迟加载，骨架/终态盒模型逐项比对（parity 断言防未来漂移）。

---

## 三、验证记录（Electron E2E，真实 main.js + dev server + 真实后端）

脚本：`Temp\qwenwork\detail-blocks-e2e.js`，**29/29 全绿**。

| 场景 | 关键结果 |
|---|---|
| S1 区块独立性 | hero **325ms** 可交互（旧整页 3–5s）；分集人为延迟 3.5s 期间 hero/热评照常渲染，仅分集区局部骨架；hero 位置/宽度零位移 |
| S2 播放排队 | 分集未就绪点击播放→按钮排队态→分集到达自动起播（播放窗口创建）；分集失败仅本区块报错+重试恢复 |
| S3 热评分段 | 默认 8 条 2 行；展开 16 条缓存命中 47ms；上限 24 条后按钮变「查看全部热评」；全部热评页 **150ms 秒开**（预加载命中）；lazy 首屏 40 张；后台补全 **4198/4329 = 97.0%** 覆盖；多行 4 列无横向截断 |
| S4 骨架 parity | hero 封面盒 152×212、分集容器 106px、分集格子 56×56、热评卡片 298×138、区块头 28px —— 骨架与终态逐项恒等 |
| 控制台 | 全程零渲染错误 |

接口计时（本地后端）：core 冷 1360ms / 暖 1ms；episodes 冷 499ms / 暖 4ms；
reviews 首页 ~200ms；related-list 二次 1ms（负缓存）；旧 /api/series 暖 3–21ms。

### 已知限制

1. **上游热评流每次请求重排**（无排序/游标参数），多轮补扫并集实测覆盖 ~97%；
   剩余 ~3% 为上游不可达条目，非客户端截断。重启后端启用 fresh 补扫后覆盖更稳。
2. related parity 项本轮跳过：实测热门榜前 16 部剧均无推荐数据（上游推荐注入近期普遍缺失），
   相关区块骨架与真实卡片共用 SeriesCard skeleton 变体，几何同源由构造保证。
3. 运行中的后端为用户上次重启的版本（含分集缓存/负缓存，不含 fresh 旁路与空页不缓存）；
   **再运行一次 `启动红果短剧.cmd` 即可启用最终后端逻辑**。前端已经 HMR/构建生效。

### 回滚点

`Temp\qwenwork\backups\{provider.mjs,index.mjs,DetailPage.jsx,api.js,detail.css,Skeletons.jsx}.20261226-133452-detail-blocks.bak`

---

## 七、第二轮提速（2026-12-26 晚 · 主页+详情页再分析）

新样本剧：`7722426020598385689`（《我合成了全世界啊第4季》，197 集，热评 5214，无推荐）
参照主页：https://hongguoduanju.com/?tab=home

### 1. 再分析结论

分块改造后，详情页剩余耗时几乎全部是**上游网络冷启动**，客户端渲染已无瓶颈：

| 环节 | 冷 | 暖 | 说明 |
|---|---|---|---|
| 主页 /api/home | 417ms | 1ms | 60s LRU，已足够快 |
| core（SSR 抓取） | **1583ms** | 1ms | 剩余最大头，上游 TTFB 决定 |
| episodes（签名接口） | 261ms | 0ms | 10min 缓存 |
| reviews 首页 | 188ms | — | 评论接口直连 |
| related-list（无推荐剧） | 1606ms | 0ms | 含一次 fresh 重试，负缓存后 0ms |

结论：无法压缩上游 TTFB，但可以**把冷启动挪到用户点击之前**（意图预取），
并让**缓存到期/返回访问不再产生等待尖峰**（SWR + 前端会话缓存）。

### 2. 本轮优化（四层）

1. **hover 意图预取**（`api.js prefetchDetail/cancelPrefetch`）：
   卡片 mouseenter 120ms 防抖后静默预热 core/episodes/related，全局并发上限 2，
   mouseleave 取消。覆盖全部入口：SeriesCard（首页/分类/详情相关）、榜单页、
   搜索页、演员页作品卡、播放页推荐卡。点击时后端缓存已暖 → hero 即时。
2. **前端会话缓存**（`api.js detailCache`，TTL 5min）：
   core/episodes/related 命中即同步返回；DetailPage 用 `peek*` 做 useState 同步初始化
   → 返回/前进/再次进入同一详情页**零骨架、零网络往返**。标题栏刷新会 bust 缓存。
3. **后端 stale-while-revalidate**（`provider.mjs`）：
   详情页 SSR 缓存与分集缓存 TTL（10min）过期后 30min 窗口内，
   **即时返回旧数据 + 后台静默重抓**，消除"缓存到期后第一次访问必等 1.5s"的尖峰。
4. **首图提速**：`index.html` 预连接封面 CDN（p3-reading-sign.fqnovelpic.com），
   hero 封面 `fetchpriority="high" decoding="async"`。

### 3. 验证（E2E 31/31 全绿）

新增 S5/S6，其余 29 项回归通过：

| 场景 | 结果 |
|---|---|
| S5 hover 预取 | 悬停卡片后预取 core 请求发出（coreReqs=1），点击 hero **18ms** 就绪 |
| S6 返回/前进 | core 网络人为延迟 3.5s 下，前进回详情仍**即时渲染、零骨架、标题一致**（会话缓存命中，判别性通过） |

### 4. 待用户

后端 SWR/fresh/空页不缓存需**再运行一次 `启动红果短剧.cmd`** 启用；
前端预取/会话缓存/首图优化已 HMR/构建生效。