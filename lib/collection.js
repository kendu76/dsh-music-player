/**
 * lib/collection.js — 「播放器收藏」纯逻辑（无 IO）。
 *
 * 设计：跨渠道的**本地索引**，只存定位信息（渠道 + 稳定 id + 展示用元数据），
 * 不缓存音频、不同步平台「我喜欢」。播放时把条目还原成原生播放 id，由
 * /dsh-music/<渠道>/play/... 现取现播。
 *
 * 稳定 id 约定（与播放引擎的 id 前缀一致）：
 *   local → 本地文件绝对路径，播放 id = `local:<路径>`
 *   qq    → songmid，  播放 id = `qq:<songmid>`
 *   kg    → 32 位 hash，播放 id = `kg:<hash>`
 *   nc    → 数字 songid，播放 id = `nc:<id>`
 *   bili  → bvid，      播放 id = `bili:<bvid>`
 *
 * 数据形态：
 *   { version:1, rev:0, items:{ [playId]:entry }, playlists:[{id,name,fixed,trackKeys[],createdAt,updatedAt}] }
 *   entry = { source,id,title,artists[],album,cover,duration,path?,addedAt }
 */

export const FAV_ID = 'col-fav'
export const FAV_NAME = '我喜欢'

const SOURCE_SET = new Set(['local', 'qq', 'kg', 'nc', 'bili'])
const ID_RULES = {
  local: (id) => id.length > 0,
  qq: (id) => /^[A-Za-z0-9]+$/.test(id),
  kg: (id) => /^[0-9a-f]{32}$/.test(id),
  nc: (id) => /^\d+$/.test(id),
  bili: (id) => /^BV[A-Za-z0-9]+$/.test(id),
}
const SOURCE_LABEL = { local: '本地', qq: 'QQ音乐', kg: '酷狗音乐', nc: '网易云音乐', bili: '哔哩哔哩' }
const MAX_TITLE = 200
const MAX_ARTISTS = 8
const MAX_TRACK_KEYS = 2000

const str = (v, max = MAX_TITLE) => String(v === undefined || v === null ? '' : v).trim().slice(0, max)
const listOfStrs = (v) => (Array.isArray(v) ? v.map((x) => str(x, 80)).filter(Boolean).slice(0, MAX_ARTISTS) : [])

/** 一个条目的播放 id / 收藏键（两者相同）。 */
export function entryPlayId(entry) {
  return String(entry.source) + ':' + String(entry.id)
}

/** 规整一条收藏条目；非法返回 null（只接受白名单渠道 + 合法 id）。 */
export function normalizeEntry(raw) {
  if (raw === null || typeof raw !== 'object') return null
  const source = str(raw.source, 16).toLowerCase()
  if (!SOURCE_SET.has(source)) return null
  const id = str(raw.id, 512)
  if (id === '' || !ID_RULES[source](id)) return null
  const title = str(raw.title) || (source === 'local' ? id.split(/[\\/]/).pop() : id)
  const entry = {
    source,
    id,
    title,
    artists: listOfStrs(raw.artists),
    album: str(raw.album, 200),
    cover: str(raw.cover, 1000),
    duration: Math.max(0, Math.round(Number(raw.duration) || 0)),
    addedAt: Number(raw.addedAt) || Date.now(),
  }
  if (source === 'local') entry.path = id
  return entry
}

function newPlaylist(id, name, fixed) {
  return { id, name, fixed: !!fixed, trackKeys: [], createdAt: Date.now(), updatedAt: Date.now() }
}

/** 空集合（总是带一个固定的「我喜欢」）。 */
export function emptyCollection() {
  return { version: 1, rev: 0, items: {}, playlists: [newPlaylist(FAV_ID, FAV_NAME, true)] }
}

/**
 * 反序列化 + 修复：丢掉非法条目、去掉悬空 trackKey、补「我喜欢」。
 * 任何一层损坏都退化为可用的空集合，不抛异常。
 */
export function sanitizeCollection(data) {
  // 先按裸数据重建，最后再补「我喜欢」，避免与数据里已有的固定歌单重复。
  const coll = { version: 1, rev: 0, items: {}, playlists: [] }
  if (data === null || typeof data !== 'object') {
    coll.playlists.push(newPlaylist(FAV_ID, FAV_NAME, true))
    return coll
  }
  coll.rev = Math.max(0, Math.round(Number(data.rev) || 0))
  const items = (data.items !== null && typeof data.items === 'object') ? data.items : {}
  for (const [key, raw] of Object.entries(items)) {
    const e = normalizeEntry(raw)
    if (e === null) continue
    if (entryPlayId(e) !== key) continue
    coll.items[key] = e
  }
  const seen = new Set()
  const lists = Array.isArray(data.playlists) ? data.playlists : []
  for (const raw of lists) {
    if (raw === null || typeof raw !== 'object') continue
    const id = str(raw.id, 64)
    const name = str(raw.name, 60)
    if (id === '' || name === '' || seen.has(id)) continue
    seen.add(id)
    const keys = Array.isArray(raw.trackKeys)
      ? raw.trackKeys.map((k) => str(k, 512)).filter((k) => coll.items[k] !== undefined)
      : []
    const fixed = id === FAV_ID || raw.fixed === true
    coll.playlists.push({
      id,
      name: fixed && id === FAV_ID ? FAV_NAME : name,
      fixed,
      trackKeys: Array.from(new Set(keys)).slice(0, MAX_TRACK_KEYS),
      createdAt: Number(raw.createdAt) || Date.now(),
      updatedAt: Number(raw.updatedAt) || Date.now(),
    })
  }
  if (!coll.playlists.some((p) => p.id === FAV_ID)) coll.playlists.unshift(newPlaylist(FAV_ID, FAV_NAME, true))
  return coll
}

const bump = (coll) => { coll.rev = Math.max(0, Math.round(Number(coll.rev) || 0)) + 1 }
const findList = (coll, id) => coll.playlists.find((p) => p.id === id) || null
const favList = (coll) => findList(coll, FAV_ID) || coll.playlists[0]

/**
 * 切换收藏：已在集合里 → 从 items 和所有歌单移除；否则写入 items 并追加到「我喜欢」。
 * 返回 { collection, added }（原地修改传入对象）。
 */
export function toggleEntry(coll, raw) {
  const entry = normalizeEntry(raw)
  if (entry === null) throw new Error('条目非法（渠道或 id 不合法）')
  const key = entryPlayId(entry)
  if (coll.items[key]) {
    delete coll.items[key]
    for (const pl of coll.playlists) pl.trackKeys = pl.trackKeys.filter((k) => k !== key)
    bump(coll)
    return { collection: coll, added: false }
  }
  coll.items[key] = entry
  const fav = favList(coll)
  if (!fav.trackKeys.includes(key)) fav.trackKeys.push(key)
  bump(coll)
  return { collection: coll, added: true }
}

/** 新建歌单（名字去重、限长；固定歌单不可被覆盖）。 */
export function createPlaylist(coll, rawName) {
  const name = str(rawName, 60)
  if (name === '') throw new Error('歌单名不能为空')
  if (coll.playlists.some((p) => p.name === name)) throw new Error('已有同名歌单：' + name)
  if (coll.playlists.length >= 100) throw new Error('歌单数量已达上限（100）')
  const id = 'col-' + Math.random().toString(36).slice(2, 10)
  const pl = newPlaylist(id, name, false)
  coll.playlists.push(pl)
  bump(coll)
  return { collection: coll, playlist: pl }
}

export function renamePlaylist(coll, id, rawName) {
  const pl = findList(coll, id)
  if (pl === null) throw new Error('歌单不存在')
  if (pl.fixed) throw new Error('「我喜欢」不可重命名')
  const name = str(rawName, 60)
  if (name === '') throw new Error('歌单名不能为空')
  if (coll.playlists.some((p) => p.id !== id && p.name === name)) throw new Error('已有同名歌单：' + name)
  pl.name = name
  pl.updatedAt = Date.now()
  bump(coll)
  return { collection: coll, playlist: pl }
}

export function deletePlaylist(coll, id) {
  const pl = findList(coll, id)
  if (pl === null) throw new Error('歌单不存在')
  if (pl.fixed) throw new Error('「我喜欢」不可删除')
  coll.playlists = coll.playlists.filter((p) => p.id !== id)
  bump(coll)
  return { collection: coll }
}

/** 批量加入歌单：keys 必须已在 items 里（前端只用已收藏条目的键）。 */
export function addToPlaylist(coll, id, keys) {
  const pl = findList(coll, id)
  if (pl === null) throw new Error('歌单不存在')
  const wanted = (Array.isArray(keys) ? keys : []).map((k) => str(k, 512)).filter((k) => coll.items[k] !== undefined)
  if (wanted.length === 0) return { collection: coll, playlist: pl, added: 0 }
  let added = 0
  for (const k of wanted) {
    if (!pl.trackKeys.includes(k)) { pl.trackKeys.push(k); added += 1 }
    if (pl.trackKeys.length >= MAX_TRACK_KEYS) break
  }
  pl.updatedAt = Date.now()
  bump(coll)
  return { collection: coll, playlist: pl, added }
}

export function removeFromPlaylist(coll, id, keys) {
  const pl = findList(coll, id)
  if (pl === null) throw new Error('歌单不存在')
  const drop = new Set((Array.isArray(keys) ? keys : []).map((k) => str(k, 512)))
  pl.trackKeys = pl.trackKeys.filter((k) => !drop.has(k))
  pl.updatedAt = Date.now()
  bump(coll)
  return { collection: coll, playlist: pl }
}

/** 下发给客户端的形状：items 全量 + 歌单（含 count，不含重复的 tracks 数组）。 */
export function publicCollection(coll) {
  const playlists = coll.playlists.map((p) => ({
    id: p.id,
    name: p.name,
    fixed: !!p.fixed,
    count: p.trackKeys.filter((k) => coll.items[k] !== undefined).length,
    trackKeys: p.trackKeys.filter((k) => coll.items[k] !== undefined),
  }))
  return { version: 1, rev: coll.rev, items: coll.items, playlists }
}

export const SOURCE_LABELS = SOURCE_LABEL
