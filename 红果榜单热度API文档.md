# 红果短剧 榜单热度数据 取数文档

> 页面：`https://hongguoduanju.com/rank/hot-drama`
> 目的：统一获取**所有榜单**每条短剧的**热度数据**，供后续复用。
> 更新日期：2026-12-25

---

## 0. 结论速览（TL;DR）

- **统一接口**：`GET https://hongguoduanju.com/api/home/rank/`，用 `rank_key` 区分不同榜单。
- **重要限制**：该接口受站点**风控 SDK（bdms）签名**保护。**裸请求**（不带签名/Cookie）会返回 `isSuccess:false`、`board.failed:true`、`videos:[]`（空）。
- **推荐取数方式**：直接抓取榜单页面 HTML `https://hongguoduanju.com/rank/<rank_key>`，页面 **SSR 内嵌**了完整榜单 JSON（含 20 条 `heatText` 热度），可稳定解析，无需签名。
- 榜单结构、字段、rank_key 清单见下。

---

## 1. 统一接口定义

```
GET https://hongguoduanju.com/api/home/rank/?rank_key=<key>
```

| 参数 | 必填 | 说明 |
|------|------|------|
| `rank_key` | 是 | 榜单标识，见第 2 节清单 |
| `offset` | 否 | 翻页偏移（接口响应里有 `nextOffset` / `hasMore`） |

### 响应结构

```jsonc
{
  "isSuccess": true,          // 裸请求常为 false
  "board": {
    "id": "all",
    "name": "红果热播榜",       // 榜单名
    "rankType": "hot_play",   // 榜单类型
    "videos": [ /* 榜单条目，见第 3 节 */ ],
    "failed": false,
    "nextOffset": 20,
    "hasMore": true
  },
  "offset": 0,
  "nextOffset": 20,
  "hasMore": true
}
```

> ⚠️ 实测（2026-12-25）：不带签名的 `curl` 请求返回 `isSuccess:false / failed:true / videos:[]`。
> 若要直接调此接口，需要携带浏览器同款的 bdms 签名头/Cookie（由前端 SDK 动态生成，不便长期维护）。
> 因此下文第 4 节给出**基于页面 SSR 的稳定取数方案**。

---

## 2. 全部榜单（rank_key 清单）

| rank_key | 页面 URL | 榜单名 | rankType |
|----------|----------|--------|----------|
| `hot-drama` | `/rank/hot-drama` | 红果热播榜 | `hot_play` |
| `new-drama` | `/rank/new-drama` | 红果新剧榜 | — |
| `hot-search-drama` | `/rank/hot-search-drama` | 红果热搜榜 | — |
| `prestige-drama` | `/rank/prestige-drama` | 口碑榜 | — |
| `must-watch-drama` | `/rank/must-watch-drama` | 必看榜 | — |
| `followed-drama` | `/rank/followed-drama` | 追剧榜 | — |
| `subscribe-drama` | `/rank/subscribe-drama` | 预约榜 | — |
| `hot-comic-drama` | `/rank/hot-comic-drama` | 热番榜（漫剧） | — |
| `hot-ai-drama` | `/rank/hot-ai-drama` | 热 AI 榜 | — |
| `hot-real-drama` | `/rank/hot-real-drama` | 热真人榜 | — |

> 页面本身是 React 客户端渲染，榜单导航栏里可切换以上各榜；每个榜单对应一个 `rank_key`。

---

## 3. 单条榜单条目字段（核心是热度）

```jsonc
{
  "id": "7717711678774709310",
  "seriesId": "7717711678774709310",   // 短剧 ID
  "rank": 1,                           // 榜内名次
  "title": "天物觉醒：我能刻印一切魔法", // 剧名
  "cover": "https://p3-novel.byteimg.com/...image",
  "href": "/detail?series_id=7717711678774709310",
  "playHref": "/player/7717711678774709310",
  "rankType": "hot_play",
  "reservationOnly": false,
  "primaryMetricText": "8503万热度",    // ★ 主指标（即热度）
  "heatText": "8503万热度",             // ★ 热度文本
  "statusTags": [],
  "scoreText": "9.1分",
  "favoriteText": "416.2万收藏",
  "likeText": "1794.4万点赞",
  "scoreCountText": "1.9万人评分",
  "shareText": "12.5万分享",
  "tags": ["漫剧", "奇幻", "尽飞尘 · 白芝芝"],
  "description": "……",
  "episodeVids": ["v1_...", "..."],
  "episodeCount": 1000,
  "openEpisodeCount": 5,
  "isPaid": false
}
```

**热度字段**：`heatText`（与 `primaryMetricText` 一致），形如 `"8503万热度"`。
解析为数值：去掉后缀 `万/亿` 与 `热度`，`万 ×1e4`、`亿 ×1e8`。

---

## 4. 推荐取数方案：解析页面 SSR

榜单页面 HTML 中 SSR 内嵌了上述 `videos` 数组，直接解析即可，**无需风控签名**。

### 4.1 Python 示例

```python
import re, json, requests

UA = {"User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 "
                    "(KHTML, like Gecko) Chrome/124.0 Safari/537.36"}

# rank_key -> 见第 2 节
def fetch_rank(rank_key: str = "hot-drama"):
    url = f"https://hongguoduanju.com/rank/{rank_key}"
    html = requests.get(url, headers=UA, timeout=15).text

    items = []
    # 每个榜单条目都是一个含 "heatText" 的 JSON 对象
    for m in re.finditer(r'\{"id":"\d+","seriesId":"\d+","rank":\d+.*?"isPaid":(true|false)\}', html):
        obj = json.loads(m.group(0))
        items.append({
            "rank": obj["rank"],
            "seriesId": obj["seriesId"],
            "title": obj["title"],
            "heatText": obj["heatText"],           # 如 "8503万热度"
            "heat": parse_heat(obj["heatText"]),    # 转成数值
            "scoreText": obj.get("scoreText"),
            "favoriteText": obj.get("favoriteText"),
        })
    return items

def parse_heat(text: str):
    m = re.match(r"([\d.]+)\s*(万|亿)?热度", text or "")
    if not m:
        return None
    n = float(m.group(1))
    return int(n * ({"万": 1e4, "亿": 1e8}.get(m.group(2), 1)))

if __name__ == "__main__":
    for key in ["hot-drama", "new-drama", "hot-search-drama"]:
        print("===", key, "===")
        for it in fetch_rank(key)[:3]:
            print(it["rank"], it["title"], it["heatText"], it["heat"])
```

### 4.2 Node.js 示例

```js
const UA = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/124 Safari/537.36";

function parseHeat(t) {
  const m = /^([\d.]+)\s*(万|亿)?热度$/.exec(t || "");
  if (!m) return null;
  return Math.round(parseFloat(m[1]) * ({ "万": 1e4, "亿": 1e8 }[m[2] ?? ""] ?? 1));
}

async function fetchRank(key = "hot-drama") {
  const html = await (await fetch(`https://hongguoduanju.com/rank/${key}`,
    { headers: { "User-Agent": UA } })).text();
  const items = [];
  const re = /\{"id":"\d+","seriesId":"\d+","rank":\d+.*?"isPaid":(?:true|false)\}/g;
  let m;
  while ((m = re.exec(html))) {
    const o = JSON.parse(m[0]);
    items.push({ rank: o.rank, seriesId: o.seriesId, title: o.title,
      heatText: o.heatText, heat: parseHeat(o.heatText) });
  }
  return items;
}

(async () => {
  for (const key of ["hot-drama", "new-drama", "hot-search-drama"]) {
    const list = await fetchRank(key);
    console.log(`=== ${key} (${list.length}) ===`);
    list.slice(0, 3).forEach(x => console.log(x.rank, x.title, x.heatText, x.heat));
  }
})();
```

---

## 5. 实测校验（2026-12-25）

| 榜单 | 条目数 | Top1 | Top2 | Top3 |
|------|--------|------|------|------|
| hot-drama（热播榜） | 20 | 8503万热度 | 7999万热度 | 7678万热度 |
| new-drama（新剧榜） | 20 | 6799万热度 | 6661万热度 | 6579万热度 |
| hot-search-drama（热搜榜） | 20 | 5599万热度 | 5320万热度 | 4770万热度 |

---

## 6. 维护提示

- 若页面改版导致正则失效，优先在 HTML 中定位 `"heatText":"…热度"` 与 `"rank":N` 字段重建解析。
- 若必须走 `api/home/rank/` 接口，需从浏览器 DevTools 复制**已签名**的请求（含 bdms 生成的 query/头），但该签名有时效，不宜长期硬编码。
- 热度为运营展示值，随时间变化；如需趋势，应定时抓取并落库（可用定时任务按小时/天采集）。
