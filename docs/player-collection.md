# 播放器收藏（跨渠道本地索引）设计与实现

> 目标：把本地 / QQ 音乐 / 酷狗 / 网易云 / B 站的歌收进同一个「我喜欢」，按「歌名 + 来源」索引，
> 点歌时按曲目自身来源自动取流；支持自建收藏歌单、顺序/乱序、失败自动跳过与续播。
> 网络电台（直播流无稳定曲目身份）**不纳入**。

## 1. 为什么是「索引」而不是「歌单 + 歌单」

播放器引擎的曲目 ID 一直带渠道前缀（`p:<path>` / `qq:<songmid>` / `kg:<hash>` / `nc:<id>` / `bili:<bvid>`），
`startPlay`、`step`、乱序队列、取流失败自动跳过、歌词/音质补全**全部按前缀分派**。
因此跨渠道收藏不需要改播放引擎，只需要：

1. 一份与渠道无关的收藏数据（条目 = 渠道 + 原生 ID + 展示字段）；
2. 一个播放范围 `scope.kind = 'collection'`，让 `activeIds()` 返回收藏内所有曲目的原生 ID；
3. 一个「按 ID 取流」的入口 `startPlay(key)`——引擎本来就按前缀走。

这样收藏里的本地曲目（`local:<绝对路径>`）与在线曲目在同一队列里混排，顺序/随机/跳过天然成立。

## 2. 数据模型

存储文件：`$DSH_HOME/music-player-collection.json`（默认 `~/.dsh/music-player-collection.json`），
Host 端唯一写入方，客户端通过 HTTP 读写。

```json
{
  "version": 1,
  "rev": 7,
  "items": {
    "qq:003abc": { "source": "qq", "id": "003abc", "title": "稻香", "artists": ["周杰伦"],
                   "album": "魔杰座", "cover": "https://...", "duration": 223, "addedAt": 1700000000000 }
  },
  "playlists": [
    { "id": "col-fav", "name": "我喜欢", "fixed": true,  "trackKeys": ["qq:003abc"], "createdAt": 0, "updatedAt": 0 },
    { "id": "pl-1a2b", "name": "打游戏时听", "fixed": false, "trackKeys": [], "createdAt": 0, "updatedAt": 0 }
  ]
}
```

- `items` 以 **playId**（`<source>:<id>`）为键：同一条目最多出现一次，重复收藏即幂等。
- 「我喜欢」是固定的 `col-fav`，**不可删除/重命名**；所有收藏条目都会被追加进它的 `trackKeys`。
- `rev` 每次写入自增，客户端用它判断快照是否变化。
- 条目不存 URL：URL 由渠道在播放时现取（本地是 `/dsh-music/file?path=`，在线是各自代理），
  避免收藏里出现过期直链。

## 3. 来源与 ID 规则（`lib/collection.js`）

| source | 原生 ID | playId |
| --- | --- | --- |
| `local` | 绝对路径 | `local:<path>` |
| `qq` | songmid（字母数字） | `qq:<songmid>` |
| `kg` | 32 位小写 hash | `kg:<hash>` |
| `nc` | 数字歌曲 ID | `nc:<id>` |
| `bili` | `BV…` | `bili:<BV…>` |

`normalizeEntry` 校验渠道白名单与 ID 形式（`radio`、`av123`、大写 hash 等一律拒绝），
并把 `title` 回退成 ID、`artists` 截断到 8 个、`duration` 取整为非负秒。
`sanitizeCollection` 在读取时做一次防御：丢弃非法条目与键不一致的条目、剔除悬空 `trackKeys`、
补齐固定的「我喜欢」，并对损坏 JSON 退化为空集合。

## 4. Host 端（`lib/index.js`）

均挂在 `/dsh-music` 前缀下：

- `GET  /collection` → `{ ok, version, rev, items, playlists }`
- `POST /collection/toggle` `{ entry }` → `{ ok, added, ...snapshot }`（幂等；非法条目 400）
- `POST /collection/playlist/create` `{ name }` → `{ ok, playlist, ...snapshot }`
- `POST /collection/playlist/rename` `{ id, name }` → `{ ok, playlist, ...snapshot }`
- `POST /collection/playlist/delete` `{ id }` → `{ ok, ...snapshot }`（固定歌单 400）
- `POST /collection/playlist/add` `{ id, keys }` → `{ ok, added, playlist, ...snapshot }`
- `POST /collection/playlist/remove` `{ id, keys }` → `{ ok, playlist, ...snapshot }`

错误映射：歌单不存在 → 404，其余参数/规则错误 → 400。
文件写入沿用本地歌单的做法（`mkdirSync` + `writeFileSync`），`rev` 单调递增；
manifest 快照里同时带上 `collection`，客户端启动即拿到，不必再发一次请求。

## 5. 客户端（`lib/client.js`）

### 5.1 状态与工具

- store：`collection`（快照）、`collectionLoaded`、`collectionRev`。
- 工具：`collectionItems()`、`collectionPlaylists()`、`collectionPlaylistById(id)`、
  `isCollectedPlayId(playId)`、`collectionEntryOf(source, song)`（把各渠道歌曲对象映射成条目）、
  `collectionRequest/Refresh`、`toggleCollection(entry)`、`collectionStarBtn(source, song, extraClass)`、
  `startCollectionPlay(playlistId, key)`。

### 5.2 播放范围与续播

- `scopeKey`：`collection` → `'col:<歌单 id>'`（乱序队列按歌单分别缓存，切歌单不会互相污染）。
- `activeIds`：收藏范围返回当前歌单 `trackKeys` 过滤掉悬空键；「我喜欢」返回全部条目键。
- `startCollectionPlay`：`scope = { kind: 'collection', id }` → `startPlay(key)`。
- `savePlayback` 分支写偏好 `dsh-music-collection-playback`：
  `{ scopeId, id, name, artists, position, duration, ts }`；
  `restoreCollectionPlayback` 恢复时重置 `scope` 并钉住进度（`restoredMusicPos`）。
- `snapshotNewsResume` 先于前缀判定识别收藏范围，避免收藏里的 qq/bili 曲目被当成渠道种类。

### 5.3 界面

- 侧栏新增「播放器收藏」页签：列表层是「我喜欢」+ 自建歌单卡片（共 N 首收藏 / ＋ 新建歌单）；
  详情层是歌单歌曲行（来源标签、歌手、时长）+ 播放全部/随机播放/重命名/删除。
- 各渠道歌曲行与播放条新增 ☆（`collectionStarBtn` / 收藏按钮）：
  ☆ = 播放器收藏，平台爱心（QQ/酷狗「我喜欢」）保持不变；B 站/网易云没有平台写接口，只显示 ☆。
- 收藏面板的 pane 放在所有 `.dsh-music-qq-pane` 的**最后**：既有测试与样式依赖第一个 pane 是 QQ 面板。

## 6. 边界与已知限制

- **VIP/版权失败**：收藏只保证「能定位到渠道」，不保证能取流；失败由播放引擎自动跳下一首。
- **本地路径**：按绝对路径记录，换机器/挪目录后条目不可播（会跳过），不会静默删除条目。
- **多标签**：收藏读写走 Host，多标签看到的是同一份数据；`collectionRev` 单调递增便于排查。
- **合规**：只存索引不缓存音频，不解锁版权限制。
- **电台**：不纳入收藏（直播流没有稳定曲目身份）。

## 7. 测试

- `test/collection.test.js`：纯函数层（ID 规则、幂等收藏、歌单增删改、sanitize 防御、快照形状）。
- `test/index.test.js`：HTTP 层（空集合、toggle 幂等、create/add/rename/remove/delete 全链路、固定歌单不可删）。
- `test/client.test.js`：面板渲染与 ☆ 交互（收藏页签可见、条目带来源、点 ★ 发出 toggle 请求）。

运行（沙箱环境必须 `--pool=threads`，默认 forks worker 会被 `spawn EPERM` 拦下）：

```bash
node node_modules/vitest/vitest.mjs run --pool=threads
```
