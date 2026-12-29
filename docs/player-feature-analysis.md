# 播放页功能补齐 · 原版分析与实现方案

分析时间：2026-12-27 · 样本：`https://hongguoduanju.com/player/7716027118269778969`（闪婚老公动了心，84 集）
依据：在线 SSR 页面 + 原站 JS 反编译（`_scrape/js/tw.5342f926a5.js`、`w.36a01dc06d.js`、`player.84422c8ec4.js`、`j.edcd90681a.js`、`h.d7d51147b8.js`）+ 在线 CSS（`tw.69337a0150.css` 等）。

## 一、原版播放页功能全貌

| 区块 | 原版实现 | 本项目现状 |
|---|---|---|
| 播放器控制栏 | 播放/下一集/进度/时间 + **清屏开关、弹幕开关(含设置)、清晰度、倍速、小窗、音量、全屏** | 已有播放/下一集/进度/时间/清晰度/倍速/音量/全屏，缺清屏/弹幕/小窗 |
| 画面信息浮层 | 左下剧集信息+「选集 · 全N集」入口；右下竖排互动栏（收藏/评论/点赞/分享，58×62 按钮、46px 图标、12px 计数） | 无 |
| 右侧栏 | 详情/评论双 Tab（评论=本集评论+整剧热评） | 只有详情内容（封面/简介/演员/选集/推荐） |
| 相关推荐 | 为你推荐（hot） | 已有（related-list 分块接口） |

### 1. 清屏（tw.js @100227）
- 控制栏文字开关：`清屏` 18px/500 + 26×16 圆角滑轨（白 35% → 激活 `#ff8500`），12px 白色圆钮 `translateX(10px)`，过渡 .15s，`role=switch`。
- 开启时：**隐藏画面信息浮层**（`renderInfoOverlay: cleanScreen ? null : …`）并**强制关闭弹幕**（`onCleanScreenChange(e){ set(e); e && setDanmaku(false) }`）。
- 本项目适配：清屏同时收起右侧栏、视频铺满窗口（通用清屏习惯），隐藏互动浮层，关弹幕；再点恢复。
- 推荐页联动：`stageOverlay`（推荐窗的「上一个 / 下一个」浮层）由 `PlayerPage` 在 `!cleanScreen` 时渲染 ——
  清屏语义是「画面上只剩视频」，任何覆盖画面的浮层都要一起清掉，退出清屏后恢复（E2E：清屏后 `.pl-feed-nav` 0 个、按钮 0 个，退出后 1 个/2 个）。

### 2. 弹幕（xgplayer danmu 引擎 + `/api/pc/danmaku`）
- 开关：32×32 按钮（主图标 16×17 + 右下 10×10 状态角标），`aria-pressed`。
- 设置面板（j.js @437300）：屏蔽类型（滚动/顶部/底部/色彩）、**不透明度**滑条 0–100、**显示区域** 1/4·1/2·3/4·全屏（默认 1/2）、**弹幕速度** 慢/中/快（默认中）。
- 数据：`GET /api/pc/danmaku?series_id&item_id&start_time&end_time&video_duration&count=50&offset=0[&cursor]`
  → `{items:[{id,content,offset_time,offset_time_ms}], has_more, next_cursor, next_query_time_ms}`，**匿名可用（已实测）**，按时间窗分页，内容含 `[鼓掌]` 式表情码。
- 本项目适配：不引入 xgplayer（会整体替换现有自研播放器），按现有自研控制栏同风格实现 DOM 弹幕层（轨道分配、随播放暂停/seek 重置、倍速联动），设置取不透明度/显示区域/速度三项（本项目弹幕全部为滚动类型，屏蔽类型面板无实际对象，不做）。

### 3. 倍速（tw.js @36175）
- 档位集合 `[0.75, 1, 1.25, 1.5, 2, 3]`，`sessionStorage['hg_pc_playback_rate_v1']` 会话持久化。
- 本项目现状 `[0.5,1,1.25,1.5,2]` 且不持久化、`load()` 后会被重置 → 对齐档位 + 持久化 + loadedmetadata 重应用。

### 4. 小窗（w.js `hg-pip-*`，页内浮动小窗，非原生 PiP）
- 原站 `<video disablePictureInPicture>`，自实现页内迷你播放器：触发按钮（屏幕+箭头+小矩形图标）→ 视频缩为可拖动浮窗；
- 浮窗结构：顶栏（返回原页面播放 / 关闭×）+ 暂停时中央播放键 + 底部（剧名+第N集、进度滑条、播放/暂停、时间、倍速菜单、弹幕开关、音量）。
- 本项目适配：同一 `<video>` 元素不卸载，`.pl-stage` 切为 fixed 浮动面板（默认右下、可拖拽、边界钳制），原位置渲染「正在小窗播放 + 返回」占位；侧栏可继续浏览。

### 5. 互动（收藏/评论/点赞/分享）
- 竖排浮层：右 11px、底 24px（相对控制栏上方区域），按钮 58×62、图标 46、计数 12px；计数 ≥1万 显示 `x.x万`。
- 数据：SSR `seriesSocialInfo.series_favorite_count`（整剧收藏）、`episodeSocialInfo.episode_like_count`（本集点赞）、`episodeSocialInfo.reviews.total_count`（本集评论数）。core 分块已带 `social.favoriteCount`；单集点赞/评论数新增 `/api/episodes/:vid/social`（播放页 SSR 提取，10min 缓存）。
- 收藏/点赞/评论提交依赖登录 → **本项目登录未开发**：建 `auth.js` 标准状态框架（isLoggedIn/requireLogin/订阅）+ api 占位接口（返回 NOT_LOGIN），点击弹「登录后即可…」提示。
- 分享：面板含频道复制链接 + 复制链接 + App 扫码二维码；本项目实现「复制链接」面板（`https://hongguoduanju.com/player/:sid/:vid`），成功提示沿用原站文案「复制链接成功 可粘贴 (Ctrl+V) 使用」；二维码依赖 App 引流不做。

### 6. 评论区
- 本集评论：`GET /api/pc/comments?series_id&group_id=<vid>&scope=episode&offset&count`（**匿名可用，已实测**，样本 total=2615）；整剧热评复用现有 `seriesReviews`。
- 原版侧栏 详情/评论 Tab；本项目右侧栏加同款 Tab：评论 Tab = 输入占位（登录占位）+ 本集评论分页列表（复用 ReviewCard）+ 整剧热评前几条。

## 二、实现清单与优先级

1. **清屏**（控制栏开关 + 侧栏收起/浮层隐藏 + 关弹幕）
2. **弹幕**（后端 danmaku 代理 + 弹幕层 + 开关/设置面板 + localStorage 持久化）
3. **倍速**（档位对齐 + 会话持久化 + 切集保持）
4. **小窗**（页内浮动小窗 + 拖拽 + 迷你控制条 + 占位/返回）
5. **互动/关联**（social 计数接口、互动浮层、auth 占位框架、分享复制面板、侧栏评论 Tab、推荐核对）

API 规则：全部复用现有后端代理模式（upstreamClient + 缓存 + sharedResource），公开 API 已实测匿名可用；不新增第三方依赖。

## 三、实现与验证结果（2026-12-27 完成）

真实桌面模式 E2E（真实 `desktop/main.js` + preload + dev server + 后端 8789）**10/10 PASS**，harness：`Temp/qwenwork/tests/player-features/main.cjs`。

| 功能 | 验证点 | 结果 |
|---|---|---|
| 清屏 | 开关切换、隐藏互动浮层、收起右侧栏、强制关弹幕、可恢复 | ✅ |
| 弹幕 | 层渲染、设置面板（不透明度/显示区域4档/速度3档）、上屏、暂停冻结/恢复、开关 | ✅ |
| 倍速 | 档位 0.75/1/1.25/1.5/2/3、选 1.5 生效、sessionStorage 持久化 | ✅ |
| 小窗 | 进入浮动面板、同一 video 不卸载、顶栏拖拽位移、返回恢复 | ✅ |
| 互动 | 4 按钮（收藏126.2万/评论/点赞18.8万/分享）、收藏点赞登录占位 toast、分享复制链接（真实剪贴板回读一致） | ✅ |
| 评论区 | 评论 Tab、本集评论 2615 条加载、整剧热评、发表评论登录占位 | ✅ |
| 相关推荐 | 渲染与上游 related-list 数据保真（该剧上游无推荐→正确不渲染，与原版一致） | ✅ |
| 桌面模式 | 主窗/播放窗 hgWin + IS_ELECTRON | ✅ |
| 稳定性 | 全程无意外页面 JS 错误 | ✅ |

### 关键修复
- **弹幕首窗 400**：上游 `/api/pc/danmaku` 要求 `video_duration >= end_time`（传 0 返回 `invalid_request`）。视频未就绪时 duration=0 导致首窗拉取失败、弹幕不上屏。后端 `episodeDanmaku` 兜底 `d = max(end, duration)` 修复。

## 三、发弹幕（本项目新增，原站 PC 端没有发送入口）

原站播放页只有弹幕开关/设置（读取），发送能力只在官方 App 内。本项目补齐发送，与评论共用「审核 + 本地留存」闭环。

- **接口**：与评论同一个 `POST /novel/commentapi/comment/add/v1/`（api5-normal-sinfonlineb），字段换成弹幕通道：
  `data_type=20`、`commit_source=1500`、`group_type=30`、`group_id=<vid>`、
  `business_param={book_id:<seriesId>, ignore_urge_rule:false, offset:<毫秒>}`；正文 ≤50 字。
  签名沿用 `vendor/hgapp/comment-sign.cjs`（X-Gorgon/X-Ladon/X-Argus + X-SS-STUB），不需要 X-Medusa。
- **后端**：`account-service.postDanmaku()` + `POST /api/account/danmaku`（未登录 401 NOT_LOGIN、空/超 50 字 400）。
- **前端**：`PlayerPage` 控制栏内的圆角矩形输入框（`height:32px` = 控制栏行高、`border-radius:8px` 与评论输入框/搜索框同语汇，
  **不是药丸**；**无发送按钮，回车发送**），仅弹幕开启时出现、清屏隐藏；未登录：占位「登录后发弹幕…」+ focus → `requireLogin('发送弹幕')`；位置取 `currentTime*1000`。
  推荐页 `RecommendPage` 直接渲染 `PlayerPage`，所以 feed 同步具备。
- **审核态显示（关键设计）**：官方实测返回 `code:0`、`service_id:20`、**`status:2`（审核中）**，审核前不进公开弹幕流；
  本账号没有「我的弹幕/我的评论」回读接口（`comment/del` 也删不掉：service_id=20 → 103008 无社区功能）。
  因此新增 `desktop/src/pendingUgc.js` 本地台账（localStorage、按 `user.id` 隔离、7 天过期）：
  - 发送成功即落一条记录 → 弹幕层用 `pendingItems` 立刻上屏，用**灰色药丸描边**（`pl-danmaku-mine`，`border:1px solid rgba(255,255,255,.34)` +
    `border-radius:999px`，文字 flex 居中；不再用「我」文字角标）标识「是我发的」；
  - 评论置顶为「我 / 审核中」卡片（`pl-comment-mine`），回复同理挂在父评论下并跨刷新保留；
  - **状态同步**：每次拉弹幕时间窗 / 本集评论首页时，用公开数据里的 id 与台账比对，命中即视为审核通过并公开 → 台账移除，
    改由官方条目展示（评论 5min 页缓存会让标记略有延迟）。
- **轨道分配（防重叠）**：对照 danmaku.js / bilibili player 的 space 判据，但落地用**实测矩形**而非时钟推算——
  新弹幕要进某轨道，该轨道内**每一条**在屏弹幕的右边缘都必须已越过起跑线（`layerW - 28px`），逐条量而非只比上一条
  （宽窄差异、变速会追尾）；实测不受暂停/掉帧/隐藏窗口动画节流影响。轨道全忙时：官方弹幕按原站语义丢弃（自然限流），
  **「我」的弹幕不丢** → 进 `deferred` 队列，之后每次播放推进重试，有空轨再上（宁可晚几秒，也不压字）。
- **验证**：隐藏无边框 Electron（真实 preload + dist）E2E：输入条存在/可见、maxLength=50、本地待审核弹幕上屏（文案 + 药丸描边）、
  待审核评论置顶（「审核中」）、台账留存 2 条命中；网络打桩版 E2E：打字 8/50 → 点发送 → 请求体
  `{seriesId,vid,content,offsetMs:1435,durationMs:164769}` 正确 → 台账落一条 → 弹幕立刻上屏 → 输入框清空、console 无错误。

### 登录占位框架
`desktop/src/auth.js` 提供 `isLoggedIn / requireLogin(intent) / onAuthChange / setAuthState / onLoginPrompt` 标准接口；收藏/点赞/评论提交统一经 `requireLogin` 拦截，未登录弹「登录后即可…，登录功能即将上线」toast。未来登录模块接入后调用 `setAuthState({loggedIn:true,user})` 即可解锁全部互动，业务组件无需改判断逻辑。`api.js` 的 `toggleSeriesFavorite / toggleEpisodeLike / submitEpisodeComment` 为占位接口（未登录返回 `{ok:false,code:'NOT_LOGIN'}`）。

### 实机生效
新后端守护起在 **8789**（8788 为非守护残留旧后端）；新前端按 `playerExtras` 能力探测自动选 8789。实机经 `启动红果短剧.cmd` 重启应用即可加载新前端 + 新后端看到全部功能。

## 四、评论输入框（富文本，表情直显）

原站用 `<textarea>`（只能显示字符，插表情只剩 `[名称]` 文本）。本项目改为 `desktop/src/components/CommentEditor.jsx`（contenteditable 富文本）：

- **表情始终显示成图**：插入/粘贴/打字带 `[名称]` 时，DOM 里落到官方 dragon-emoji `<img class="pl-emoji" data-emoji-name>`（同一套 `emoji_dr_N.png`），不再显示 token 文本；发送时序列化回 `[名称]`，列表渲染仍走 `EmojiText`，自己发的评论与官方评论同一套表情。
- **动态高度**：`min-height:64px / max-height:160px`，内容多了自然长高，超过 160px 后 `overflow-y:auto` 内部滚动；没有 rows、没有浏览器拖拽手柄。
- **未用 `value` 受控**：DOM 是事实源，`onChange` 只向外抛序列化文本（受控 + contenteditable 会让光标乱跳）；`clear()` 由父级通过 ref 调用。
- 交互：Enter 换行（统一 `insertLineBreak` 插 `<br>`，避免默认 `<div>` 污染序列化）、Ctrl/Cmd+Enter 发送、Esc 取消；`maxLength 500` 按序列化长度校验，超限回退上一次合法内容；表情面板点击导致失焦时，用 `selectionchange` 记录的光标偏移把表情插回原位置。
- 占位文案：空态由 `.pl-composer-input-empty::before{content:attr(data-placeholder)}` 呈现（contenteditable 不能用 `::placeholder`）。
- 验证（隐藏无边框 Electron E2E）：`textarea` 数量 0、空态高度 64、插入表情后输入框内出现 `img.pl-emoji[alt=微笑]` 且 `textContent` 为空、计数 4/500、连按 20 次 Enter 后 `clientHeight=160 / scrollHeight=436`（上限滚动生效）、发送请求体 `content:"[微笑]"`、待审核评论卡片里表情正常显示为图。