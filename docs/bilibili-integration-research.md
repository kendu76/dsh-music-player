# 接入哔哩哔哩 · 可行性调研与实现记录

> 目标：在 dsh-music-player 中接入 **B 站（哔哩哔哩）** 作为第四个在线来源，对齐现有 QQ 音乐
> （`lib/qq.js`）、酷狗（`lib/kugou.js`）、网易云（`lib/netease.js`）的能力：扫码登录、歌单
> （= 收藏夹/合集）、搜索、排行榜、歌词、播放队列与续播，以及浏览器面板 UI。
>
> 方法：先在**本机对线上接口逐条实测**（探针脚本 `tools/probe-bili*.mjs`、端到端
> `tools/smoke-bili.mjs`），再按现有三源的适配器契约实现。本文记录实测结论、端点语义、
> 风控边界与实现落点。
>
> 结论先行：**B 站是四源里唯一可以整站匿名使用的**——搜索/推荐/分区/分区榜/取 DASH 音轨
> 都不需要登录；登录只影响「我的收藏夹」与私密收藏夹。真正需要工程处理的是三件事：
> ①音轨带 **Referer 防盗链**（缺 Referer → 403，必须由 Host 代理转发）；
> ②**没有「歌单/歌曲」概念**，要用「收藏夹 + UP 主合集 + 分区热门」拼出歌单维度；
> ③**没有逐字歌词接口**，歌词只能取视频 CC 字幕（无字幕则无歌词）。

## 实施状态（2026-12，已完成）

| 模块 | 文件 | 内容 |
|---|---|---|
| 底层模块 | `lib/bili.js` | wbi 签名（md5 + 混淆表）、buvid3/4 补齐、扫码登录两跳、账号、收藏夹 CRUD、收藏夹/合集内容分页、搜索（视频/收藏夹）、分区/分区榜、视频信息 + DASH 取流、CC 字幕→LRC。零第三方依赖（`node:crypto` + 内嵌二维码由 `lib/vendor/qrcode.mjs` 渲染） |
| 内嵌二维码 | `lib/vendor/qrcode.mjs` | 复用网易云已内置的 MIT qrcode-generator，Host 端把扫码 URL 渲染成 SVG data URL |
| Host 路由 | `lib/index.js` | `/dsh-music/bili/*`：status / login/start / login/check / login/logout / search / play（DASH 流式代理 + Referer + 真实音质头）/ lyric / playlists / playlist-categories / playlist-search / playlist/:id / my-playlists / playlist-create / playlist-delete / playlist-add / playlist-remove / top-lists / top-songs；cookie 持久化 `~/.dsh/music-player-bili-cookie.json`（0600）；`music_play` 工具新增 `source='bili'` |
| 浏览器 UI | `lib/client.js` | 新增「B站」页签 `BiliPanel`：**不设登录门禁**（未登录可搜索/浏览/播放，仅「我的收藏夹」提示登录）、扫码登录弹窗、我的收藏夹（默认/自建标签、新建、删除、加入/移出）、推荐、分区、分区榜（含详情「▶ 播放全部」）、搜索（视频 + 相关收藏夹 + 历史 + 加载更多）、收藏夹详情分页 |
| 播放引擎 | `lib/client.js` | `bili:` 前缀曲目：`resolvePlayable` / `startBiliPlayback` / `loadBiliQuality` / `loadBiliLyric` / `restoreBiliPlayback` / 上下曲 `activeIds` / 失败自动跳下一首 / 新闻恢复快照 / 意图通道 / 播放条来源徽标与音质 |
| 测试 | `test/bili.test.js` | wbi 签名结构不变量与独立复算、mixin key、cookie 工具、`normalizeTrack`（bvid / au id / mm:ss）、`normalizeFolder`、QR SVG、`UA_WEB` 导出回归 |

已实测通过的端到端链路（`tools/smoke-bili.mjs`，本机 2026-12-01）：匿名账号态、出码、
分区/分区榜、公开收藏夹列表与内容（28 首 / hasMore=true）、搜索（「周杰伦」total=1000）、
视频信息、DASH 取流（`高音质` `30280`，bandwidth≈203786）、推荐列表（27 条）。

## 0. 与现有三源的能力对照

| 维度 | QQ 音乐 | 酷狗 | 网易云 | **B 站（本次）** | 判定 |
|---|---|---|---|---|---|
| 匿名搜索 | 可用 | 可用 | 可用 | **可用**（需 wbi 签名 + buvid cookie，否则 412） | ✅ |
| 匿名播放 | 部分免费曲 | **必须登录** | 免费曲匿名可用 | **可用**（DASH 音轨 + Referer） | ✅ 最宽松 |
| 扫码登录 | 微信/QQ 两路 | App 扫码 | App 扫码 | **App 扫码两跳**（出码 → 轮询，成功响应带 Set-Cookie） | ✅ 最简单 |
| 歌单体系 | 歌单 | 歌单 | 歌单 | **无**：用「收藏夹（fav）」+「UP 主合集（season）」代替 | ⚠️ 语义映射 |
| 公开歌单发现 | 推荐/分类/榜单 | 推荐/分类/榜 | 推荐/分类/63 榜 | **无公开歌单 API**：用「分区热门视频的 UP 主」反推其合集/公开收藏夹 | ⚠️ 启发式 |
| 排行榜 | 有 | 有 | 有 | **分区榜**（`ranking/v2?rid=`，16 个分区） | ✅ |
| 歌词 | QRC 逐字 | KRC 逐字 | YRC 逐字 | **仅 CC 字幕**（整行 LRC），无字幕则无 | ❌ 明显弱 |
| 收藏/我喜欢 | 有写接口 | 有写接口 | 有写接口 | **收藏夹写接口有**；「我喜欢」无接口 → 不显示爱心按钮 | ⚠️ |
| 取流防盗链 | 部分需要 | 需要 | 需要 | **必须 Referer**（否则 403） | ⚠️ 代理转发 |
| 风控 | 一般 | 一般 | 一般 | **较严**：412（风控页）/ `-352` / 空 `data:null` | ⚠️ |

## 1. 端点实测清单（2026-11 / 2026-12 本机）

所有请求统一带浏览器 UA 与 `Referer: https://www.bilibili.com/`。

| 能力 | 端点 | 登录要求 | 实测返回 |
|---|---|---|---|
| 账号 | `GET /x/web-interface/nav` | 否 | 未登录 `data.isLogin=false`（code=-101）；登录后 `mid/uname/face/level_info` |
| wbi 密钥 | 同 nav | 否 | 未登录也返回 `wbi_img.img_url/sub_url`（文件名即 key） |
| buvid | `GET /x/frontend/finger/spi` | 否 | `data.b_3/b_4`；搜索必须带 buvid，否则 412 |
| 出码 | `GET passport /x/passport-login/web/qrcode/generate?source=main-fe-header` | 否 | `data.qrcode_key/url`（url 即 `account.bilibili.com/h5/account-h5/auth/scan-web?...`） |
| 轮询 | `GET passport /x/passport-login/web/qrcode/poll?qrcode_key=` | 否 | `data.code`：0 成功 / 86101 未扫 / 86090 已扫 / 86038 过期；**成功响应头 Set-Cookie 带 SESSDATA/DedeUserID/bili_jct** |
| 我创建的收藏夹 | `GET /x/v3/fav/folder/created/list-all?up_mid=&platform=web` | **匿名可列公开收藏夹** | `{count, list[]}`（`id/title/media_count/attr/mid/fid`） |
| 收藏夹详情 | `GET /x/v3/fav/folder/info?media_id=` | 公开可用 | 封面/简介/UP/收藏数 |
| 收藏夹内容 | `GET /x/v3/fav/resource/list?media_id=&platform=web&pn=&ps=&order=mtime&type=0&tid=0` | 公开可用 | `data.info` + `data.medias[]` + `data.has_more`；**ps 上限 20**（>20 被截断） |
| UP 主合集列表 | `GET /x/polymer/web-space/seasons_series_list?mid=&page_num=&page_size=` | 否 | 合集 `id/name/meta.total`（`s:<mid>:<season_id>`） |
| 合集内容 | `GET /x/polymer/web-space/seasons_archives_list?mid=&season_id=&page_num=&page_size=` | 否 | `archives[]` + `page.total` |
| 搜索 | `GET /x/web-interface/search/type?search_type=video&keyword=&page=` | 否（需 wbi + buvid） | `data.result[]`（标题含 `<em>` 高亮，需剥标签） |
| 视频信息 | `GET /x/web-interface/view?bvid=` | 否 | `aid/cid/title/duration/owner/pages` |
| 取流 | `GET /x/player/playurl?bvid=&cid=&fnval=16&fourk=1` | 否 | `dash.audio[]`（`id/bandwidth/base_url`），`id` 即音质档 |
| CC 字幕索引 | `GET /x/player/wbi/v2?bvid=&cid=` | 否 | `subtitle.subtitles[]`（`lan/subtitle_url`） |
| 字幕内容 | `GET <subtitle_url>`（`//aisubtitle.hdslb.com/...json`） | 否 | `{body:[{from,to,content}]}` |
| 分区榜 | `GET /x/web-interface/ranking/v2?rid=&type=all` | 否 | `data.list[]`（视频维度，供「分区榜」用） |
| 收藏夹新建 | `POST /x/v3/fav/folder/add`（`title/intro/privacy=0/csrf`） | **需登录 + bili_jct** | 返回新 folder |
| 收藏夹删除 | `POST /x/v3/fav/folder/del`（`media_ids/csrf`） | 需登录 | code=0 |
| 收藏夹加内容 | `POST /x/v3/fav/resource/deal`（`resources/media_id/platform=web/csrf`） | 需登录 | code=0 |
| 收藏夹移内容 | `POST /x/v3/fav/resource/batch-del`（`resources/media_id/csrf`） | 需登录 | code=0 |

### 1.1 风控边界（实测）

- **搜索**：不带 `buvid3` cookie 会稳定命中 **HTTP 412**（返回风控 HTML 页）；带上 spi 下发的
  buvid3 后恢复正常（另有一次瞬时 412 属限流，重试即好）。
- **收藏夹列表**：`/x/v3/fav/folder/created/list-all` **不带 `up_mid`** 时返回 `code=0` 但
  `data:null`——不是"接口挂了"，而是缺参数；匿名带 `up_mid`（任意公开 UP 的 mid）即可列公开收藏夹。
- **私密收藏夹**：匿名请求私密收藏夹内容返回空/风控；必须带 `SESSDATA`。
- 风险码：`-352`（风控）、`-101`（未登录）、HTTP 412、HTML 验证页；实现里统一转成
  「B 站风控/登录态」可读错误。

### 1.2 音轨与防盗链

`playurl?fnval=16` 返回 **DASH**（不再有 `durl` 直链，兜底分支只为兼容旧接口）：

```
dash.audio[] = [{ id: 30280, base_url: 'https://.../....m4s?...', bandwidth: 203786 }, ...]
```

- `id` 即音质档：`30216 流畅 / 30232 标准 / 30280 高音质 / 30250 杜比 / 30251 Hi-Res`；
  实现取 `bandwidth` 最大的一条。
- 直接 `<audio src="https://...m4s">` 会 **403**：音轨 URL 需要 `Referer: https://www.bilibili.com/`
  （实测缺 Referer 返回 403 空体）。因此播放必须走 Host 代理：转发 Range、补 Referer/UA、
  用 `X-DSH-BILI-Quality` 头回传真实档位。
- 音轨是 fMP4 分片（`.m4s`），浏览器 `<audio>` 可直接播（`audio/mp4`），无需解封装。

## 2. 登录链路（两跳）

```
① Host → passport /qrcode/generate              → { key, url }  ── 渲染成二维码
② Host → passport /qrcode/poll?qrcode_key=key   → data.code
       0 成功 → 从响应 Set-Cookie 提取 SESSDATA / bili_jct / DedeUserID / buvid3 / buvid4 …
               → 补 buvid（缺则 /x/frontend/finger/spi）→ 拼 cookie 串持久化
       86101 / 86090 → 继续轮询（1.5s 间隔）
       86038 → 过期，重新出码
```

- 与网易云（unikey）同级简单：**无需设备注册、无需二次换票**；成功态直接落在 Set-Cookie。
- cookie 只需登录字段（`pickLoginCookies` 白名单），不保存整个请求头；`bili_jct` 是写操作的 csrf。
- **cookie 名大小写敏感**：`SESSDATA` / `DedeUserID` 写成小写后 nav 会认成未登录（实测：同一份
  cookie 小写时 `getAccount` 返回 null、还原大小写后能读到账号）。因此落盘/读盘都走
  `canonicalCookie` 规整，旧版本存下的全小写文件在启动时自动修复并回写。
- 轮询要带上出码那一步下发的设备 cookie（`buvid3`/`b_nut` 等）：出码与轮询必须看起来是同一台设备，
  官方 web 也是共用一个 cookie jar。
- Host 侧 `checkQRLogin` 会把「成功但没取到 SESSDATA」降级为 `failed` 并给出可读原因。

## 3. 歌单维度：收藏夹 + 合集（B 站没有歌单）

映射策略（对齐前三个源的 `playlist` 概念）：

| 概念 | B 站等价物 | id 形态 |
|---|---|---|
| 我的歌单 | **我创建的收藏夹**（默认收藏夹 + 自建） | 数字 `mlid` |
| 公开歌单 | 公开收藏夹 / UP 主合集 | `mlid` 或 `s:<mid>:<season_id>` |
| 歌单歌曲 | 收藏夹内容 / 合集视频 | 视频 `bvid`；音频区 `au<auid>` |
| 收藏/取消收藏 | 加入/移出收藏夹（**需要登录**） | — |
| 「我喜欢」 | **无对应**（B 站没有公开的喜欢写接口） | — |

- 收藏夹内容接口 `ps` 上限 **20**，合集上限 50；因此详情页统一走「分页 + 加载更多」。
- `created/list-all` 不返回封面/简介 → 逐个 `/fav/folder/info` 补（限前 20 个、并发 5、失败不阻塞）。
- 资源 token：视频 `aid:2`、音频 `auid:12`——加/移内容时要先转 token（`getVideoInfo` 取 aid）。

## 4. 推荐 / 分类 / 排行榜的构造（没有歌单发现接口）

B 站没有「推荐歌单」「分类歌单」接口，用**分区热门反推**：

```
分区 rid → ranking/v2 → 取该分区热门视频的前 8 个 UP 主
        → 每个 UP 主：seasons_series_list（合集）+ fav/folder/created/list-all（公开收藏夹）
        → 归一化成 playlist 卡片（最多 60 个）
```

- 「推荐」= 音乐区（rid=3）同款反推，取前 40（多落在音乐 UP 主的合集上）。
- 「分区」= 16 个 B 站分区，点某个分区再反推该分区的合集/收藏夹（分页 20/页）。
- 「分区榜」= `ranking/v2?rid=` 的视频列表（一次拉 100，`hasMore:false` 不分页），
  头部带「▶ 播放全部」。
- 这条链路**全部匿名可用**，且比「搜歌」更贴近 B 站内容生态（音乐区大量是翻唱/演奏/歌单视频）。

## 5. 歌词：只有 CC 字幕

- `/x/player/wbi/v2` → `subtitle.subtitles[]` → `subtitle_url`（`//aisubtitle.hdslb.com/...json`）
  → `body[{from,to,content}]` → 转 LRC 行（`[mm:ss.xx]文本`），整行显示。
- 没有字幕的视频：`loadBiliLyric` 静默保持无歌词（不报错、不影响播放）。Host 的
  `/dsh-music/bili/lyric` 把「该视频没有字幕」归一成 `{ok:true,hasLyric:false,lrc:[]}`
  （HTTP 200），只有真正的网络/风控错误才 502 —— 否则控制台会被绝大多数无字幕视频刷屏。
- 不提供翻译/罗马音（B 站字幕本身可能含多语言轨，实现取第一条中文/默认轨）。

## 6. 实现落点

| 层 | 位置 | 说明 |
|---|---|---|
| 适配器 | `lib/bili.js` | `md5Hex / getMixinKey / wbiSign / cookieValue / cookieString / pickLoginCookies / ensureBuvid / fillBuvids / getAccount / qrSvgDataUrl / createQRLogin / checkQRLogin / normalizeTrack / normalizeFolder / getMyPlaylists / getPlaylistSongs / createFolder / deleteFolder / addToFolder / removeFromFolder / search / searchPlaylist / getTopLists / getTopListSongs / getPlaylistCategories / getCategoryPlaylists / getRecommendedPlaylists / getUpSeasons / getVideoInfo / getDownloadURL / getLyric / ZONES / UA_WEB` |
| Host | `lib/index.js` | `/dsh-music/bili/*` 全套路由；`biliTake` 5 分钟取流缓存；manifest 下发 `biliLoggedIn/biliMid/biliNickname/biliLevel/biliAvatar`；`music_play source='bili'`（搜索第一条 → intent `kind:'bili'`） |
| 播放引擎 | `lib/client.js` | `bili:` 前缀全链路：`resolvePlayable`、`startBiliPlayback`、`loadBiliQuality`（读 `X-DSH-BILI-Quality`）、`loadBiliLyric`、`restoreBiliPlayback`、`activeIds`/`scopeKey`、`stop`/`togglePanel`/`snapshotNewsResume`/`resumeAfterNews`/意图通道/播放条徽标 |
| UI | `lib/client.js` `BiliPanel` | 复用 `.dsh-music-qq-*` 外壳与 `.dsh-music-track` 行样式；两层（main/playlist）、搜索历史（`dsh-music-bili-history`）、加入收藏夹弹窗、新建/删除收藏夹 |
| 持久化 | `~/.dsh/music-player-bili-cookie.json` | `{cookie, mid, nickname, avatar, level, savedAt}`，0600 |
| 续播 | `dsh-music-bili-playback` | `{id, name, artists, position, duration, queue, source, queueFrom, ts}` |

## 7. 限制与风险

1. **没有逐字歌词**：CC 字幕是整行时间轴，且多数视频没有字幕 → 歌词体验弱于三源。这是接口
   层面的硬限制，不是实现取舍。
2. **没有「我喜欢」**：爱心按钮在 B 站曲目上隐藏（`toggleFav` 对 `bili:` 直接 no-op）。
3. **音轨防盗链**：所有播放必须经 Host 代理（`Referer` 不能由浏览器伪造）；直链无法复用。
4. **风控**：搜索需 buvid；高频请求可能 412/`-352`。实现里对 412/`-352` 统一提示，不重试轰炸。
5. **内容语义**：B 站「视频」不是「歌曲」——标题/时长/UP 主对齐了曲目字段，但专辑、版权、
   音质概念与音乐平台不同（`fee` 恒为 0，不显示 VIP 标）。
6. **账号风险**：非官方接口，扫码登录只读取收藏夹/账号信息；写操作（增删收藏夹）走官方 web
   接口，频率需克制。仅供个人使用。

## 8. 验证记录

- `tools/smoke-bili.mjs`（匿名态全链路）：账号空、出码成功、分区/分区榜、公开收藏夹
  `1052622027`（28 首，hasMore=true）、搜索「周杰伦」total=1000、视频信息、DASH 取流
  `高音质/30280`、推荐 27 条——全部通过。
- `test/bili.test.js`：16 项纯函数测试通过（wbi 结构不变量 + 独立复算、cookie 工具、
  归一化、QR SVG、`UA_WEB` 导出回归）。
- 全量 `vitest run`：见提交说明（本次新增测试已并入）。
