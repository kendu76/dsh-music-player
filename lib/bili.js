/**
 * lib/bili.js — 哔哩哔哩「扫码登录 + 收藏夹 + 音频直链 + 搜索/榜单」底层模块。
 *
 * 纯 Node（Node ≥ 20，用全局 fetch 与 node:crypto），无第三方运行时依赖（二维码用
 * 内嵌 MIT 的 qrcode-generator，见 lib/vendor/qrcode.mjs）。
 *
 * 调研佐证见 docs/bilibili-integration-research.md（本分支新增）；以下结论均为
 * 2026-11 本机实测（探针脚本在 tools/probe-bili*.mjs）：
 *   - 扫码登录：passport.bilibili.com 两跳（generate → poll），成功后从 Set-Cookie 取
 *     SESSDATA / bili_jct / DedeUserID / buvid3 / buvid4；poll 的 data.code：
 *     0=成功 / 86101=未扫码 / 86090=已扫待确认 / 86038=已过期
 *   - 收藏夹列表：x/v3/fav/folder/created/list-all?up_mid=<mid> → { count, list[] }；
 *     **匿名也能读公开收藏夹**（实测 mid=686127 → count=39），私密收藏夹才需要登录态
 *   - 收藏夹内容：x/v3/fav/resource/list?media_id=<mlid>&platform=web&pn=&ps=（ps 1-20）
 *     → data.info（元数据）+ data.medias[]（内容）+ data.has_more
 *   - 音频直链：x/web-interface/view 拿 cid → x/player/playurl?fnval=16 → dash.audio[]
 *     取 bandwidth 最大者；**必须带 Referer: https://www.bilibili.com，否则 403**
 *   - 搜索：x/web-interface/search/type **必须 wbi 签名**；不带 buvid cookie 会 412 风控
 *   - 风控形态：HTTP 412 / 200 但 content-type 是 text/html（验证页）/ 业务 code=-352
 *
 * ⚠️ 合规：均为非官方接口 + 流播受版权保护内容，仅用于个人试听/学习，违反平台 ToS，
 * 风险自担。严禁解灰/绕过版权限制。
 */

// @ts-check
import crypto from 'node:crypto'
import { qrcode } from './vendor/qrcode.mjs'

// =====================================================================
// 常量
// =====================================================================

/**
 * 浏览器 UA。取流/代理必须与真实网页请求一致，否则 B 站 CDN 会拒（403）。
 * 导出给 lib/index.js 的 `/bili/play` 代理使用——漏导出时那里拿到 undefined，
 * 请求头会变成字面量 "undefined"，表现为所有音轨 403。
 */
export const UA_WEB = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36'
const REFERER = 'https://www.bilibili.com/'
const ORIGIN = 'https://www.bilibili.com'
const API = 'https://api.bilibili.com'
const PASSPORT = 'https://passport.bilibili.com'

/** 音频轨 id → 音质名（B 站 DASH audio.id）。 */
const AUDIO_QUALITY = {
  30216: '流畅',
  30232: '标准',
  30280: '高音质',
  30250: '杜比环绕声',
  30251: 'Hi-Res 无损',
}

/** B 站分区（tid）。B 站没有「歌单分类」，用分区充当「分类」维度。 */
export const ZONES = [
  { id: 1, name: '动画' },
  { id: 3, name: '音乐' },
  { id: 4, name: '游戏' },
  { id: 5, name: '娱乐' },
  { id: 36, name: '科技' },
  { id: 119, name: '鬼畜' },
  { id: 155, name: '时尚' },
  { id: 160, name: '生活' },
  { id: 168, name: '国创相关' },
  { id: 181, name: '影视' },
  { id: 188, name: '纪录片' },
  { id: 202, name: '资讯' },
  { id: 211, name: '美食' },
  { id: 217, name: '动物圈' },
  { id: 223, name: '汽车' },
  { id: 234, name: '运动' },
]

// =====================================================================
// 基础工具
// =====================================================================

export function md5Hex(s) { return crypto.createHash('md5').update(String(s), 'utf8').digest('hex') }

async function fetchWithTimeout(url, opts = {}, timeoutMs = 12000) {
  const ctrl = new AbortController()
  const timer = setTimeout(() => ctrl.abort(), timeoutMs)
  try {
    return await fetch(url, { ...opts, signal: ctrl.signal })
  } finally {
    clearTimeout(timer)
  }
}

/** 从 cookie 串里取单个字段值。 */
export function cookieValue(cookie, name) {
  const m = new RegExp('(?:^|;\\s*)' + name + '=([^;]*)').exec(String(cookie || ''))
  return m ? m[1].trim() : ''
}

/**
 * B 站 cookie 名是**大小写敏感**的（`SESSDATA` / `DedeUserID`），而解析 Set-Cookie 时
 * 为了合并方便统一转了小写。拼回请求头时按这张表还原真实大小写，否则 nav 会认不出
 * 「登录成功但未登录」——实测踩过。
 */
const COOKIE_NAME_CASE = {
  sessdata: 'SESSDATA',
  bili_jct: 'bili_jct',
  dedeuserid: 'DedeUserID',
  dedeuserid__ckmd5: 'DedeUserID__ckMd5',
  sid: 'sid',
  buvid3: 'buvid3',
  buvid4: 'buvid4',
  b_nut: 'b_nut',
  b_lsid: 'b_lsid',
  bili_ticket: 'bili_ticket',
  buvid_fp: 'buvid_fp',
  uuid: 'uuid',
}

/** 把 { 键: 值 } 拼成 cookie 串（跳过空值；已知键还原真实大小写）。 */
export function cookieString(obj) {
  return Object.keys(obj || {})
    .filter((k) => obj[k] !== undefined && obj[k] !== null && String(obj[k]) !== '')
    .map((k) => `${COOKIE_NAME_CASE[String(k).toLowerCase()] || k}=${obj[k]}`)
    .join('; ')
}

/**
 * 把一段 cookie 字符串规整成 B 站认得的写法：解析成 {键:值} 再交给 cookieString，
 * 顺带去重、去空值、还原 SESSDATA/DedeUserID 真实大小写。
 * 兼容旧版本落盘的 `sessdata=...`（全小写）文件。
 */
export function canonicalCookie(cookie) {
  const s = String(cookie || '')
  if (s === '') return ''
  const out = {}
  for (const part of s.split(';')) {
    const eq = part.indexOf('=')
    if (eq <= 0) continue
    const k = part.slice(0, eq).trim().toLowerCase()
    const v = part.slice(eq + 1).trim()
    if (k !== '' && v !== '') out[k] = v
  }
  return cookieString(out)
}

/** 从 Set-Cookie 数组里挑出登录相关字段（键统一小写）。 */
export function pickLoginCookies(setCookies) {
  const WANT = new Set(['sessdata', 'bili_jct', 'dedeuserid', 'sid', 'buvid3', 'buvid4', 'b_nut', 'b_lsid', 'bili_ticket', 'buvid_fp', 'uuid'])
  const out = {}
  for (const sc of setCookies || []) {
    const first = String(sc).split(';')[0]
    const i = first.indexOf('=')
    if (i <= 0) continue
    const key = first.slice(0, i).trim().toLowerCase()
    const val = first.slice(i + 1).trim()
    if (!val || !WANT.has(key)) continue
    out[key] = val
  }
  return out
}

const httpsCover = (u) => String(u || '').replace(/^http:/, 'https:')
const dec = (s) => String(s ?? '').replace(/<[^>]*>/g, '').trim()

/** 把 "mm:ss" / "hh:mm:ss" 解析成秒。 */
function parseDuration(text) {
  const t = String(text ?? '').trim()
  if (!t) return 0
  if (/^\d+$/.test(t)) return Number(t)
  const parts = t.split(':').map((x) => Number(x) || 0)
  if (parts.length === 2) return parts[0] * 60 + parts[1]
  if (parts.length === 3) return parts[0] * 3600 + parts[1] * 60 + parts[2]
  return 0
}

// =====================================================================
// wbi 签名（B 站 web 接口通用签名；密钥从 /x/web-interface/nav 取）
// =====================================================================

/** 混淆表（社区公开常量，非凭据）。 */
const MIXIN_KEY_ENC_TAB = [
  46, 47, 18, 2, 53, 8, 23, 32, 15, 50, 10, 31, 58, 3, 45, 35, 27, 43, 5, 49,
  33, 9, 42, 19, 29, 28, 14, 39, 12, 38, 41, 13, 37, 48, 7, 16, 24, 55, 40, 61,
  26, 17, 0, 1, 60, 51, 30, 4, 22, 25, 54, 21, 56, 59, 6, 63, 57, 62, 11, 36,
  20, 34, 44, 52,
]

/** 由 img_key + sub_key 派生 mixin key（取前 32 位）。 */
export function getMixinKey(orig) {
  const s = String(orig || '')
  return MIXIN_KEY_ENC_TAB.map((n) => s[n]).join('').slice(0, 32)
}

/**
 * 生成 wbi 签名查询串：参数按键名排序 + wts + 去掉值里的 [!'()*] + md5(query+mixinKey)。
 * 返回形如 `a=1&wts=123&w_rid=xxxx`。
 */
export function wbiSign(params, imgKey, subKey) {
  const mixinKey = getMixinKey(String(imgKey || '') + String(subKey || ''))
  const wts = Math.round(Date.now() / 1000)
  const all = { ...(params || {}), wts }
  const query = Object.keys(all).sort()
    .map((k) => `${encodeURIComponent(k)}=${encodeURIComponent(String(all[k]).replace(/[!'()*]/g, ''))}`)
    .join('&')
  return `${query}&w_rid=${md5Hex(query + mixinKey)}`
}

let wbiCache = { imgKey: '', subKey: '', ts: 0 }
const WBI_TTL_MS = 30 * 60 * 1000

/** 取（并缓存）wbi 签名密钥。匿名也能取到（实测 nav 未登录仍返回 wbi_img）。 */
async function getWbiKeys(cookie = '') {
  if (wbiCache.imgKey && Date.now() - wbiCache.ts < WBI_TTL_MS) return wbiCache
  const j = await biliGet('/x/web-interface/nav', {}, { cookie })
  const d = j.data || {}
  const img = String((d.wbi_img && d.wbi_img.img_url) || '')
  const sub = String((d.wbi_img && d.wbi_img.sub_url) || '')
  const imgKey = img.split('/').pop().replace(/\.png$/i, '')
  const subKey = sub.split('/').pop().replace(/\.png$/i, '')
  if (!imgKey || !subKey) throw new Error('获取 wbi 签名密钥失败（B 站风控）')
  wbiCache = { imgKey, subKey, ts: Date.now() }
  return wbiCache
}

// =====================================================================
// buvid（设备指纹）
// =====================================================================

let spiCache = { b3: '', b4: '', ts: 0 }
const SPI_TTL_MS = 30 * 60 * 1000

/**
 * 补 buvid3 / buvid4：B 站对「没带 buvid 的请求」会 412 风控（实测搜索接口）。
 * 已登录的 cookie 自带 buvid 时直接用登录态的。
 */
export async function ensureBuvid(cookie = '') {
  const ck = String(cookie || '')
  if (cookieValue(ck, 'buvid3')) return ck
  if (!spiCache.b3 || Date.now() - spiCache.ts > SPI_TTL_MS) {
    try {
      // noBuvid:true —— 防止 ensureBuvid → biliGet → ensureBuvid 的无限递归
      const j = await biliGet('/x/frontend/finger/spi', {}, { cookie: ck, noBuvid: true })
      const d = j.data || {}
      spiCache = { b3: String(d.b_3 || ''), b4: String(d.b_4 || ''), ts: Date.now() }
    } catch { /* 取不到就按匿名裸请求试 */ }
  }
  const parts = []
  if (spiCache.b3) parts.push('buvid3=' + spiCache.b3)
  if (spiCache.b4) parts.push('buvid4=' + spiCache.b4)
  if (parts.length === 0) return ck
  return ck === '' ? parts.join('; ') : ck + '; ' + parts.join('; ')
}

// =====================================================================
// 请求封装
// =====================================================================

/**
 * GET 一个 B 站 web 接口并解析 JSON。
 * opts.cookie 登录态；opts.wbi=true 时自动补 wbi 签名。
 * 412 / HTML 验证页 → 抛中文错误（风控）。
 */
async function biliGet(path, params = {}, opts = {}) {
  const base = new URL(API + path)
  const plain = {}
  for (const [k, v] of Object.entries(params || {})) {
    if (v === undefined || v === null || v === '') continue
    plain[k] = v
  }
  const ck = opts.noBuvid ? String(opts.cookie || '') : await ensureBuvid(opts.cookie || '')
  let query
  if (opts.wbi) {
    const { imgKey, subKey } = await getWbiKeys(ck)
    query = wbiSign(plain, imgKey, subKey)
  } else {
    query = new URLSearchParams(plain).toString()
  }
  const url = query === '' ? base.toString() : base.toString() + '?' + query
  const headers = { 'User-Agent': UA_WEB, Referer: REFERER, Origin: ORIGIN }
  if (ck) headers['Cookie'] = ck
  const res = await fetchWithTimeout(url, { headers }, opts.timeoutMs || 12000)
  const text = await res.text()
  if (res.status === 412) {
    const err = new Error('B 站风控拦截（HTTP 412），请稍后重试')
    err.biliStatus = 412
    throw err
  }
  if (!text.trimStart().startsWith('{')) {
    if (res.status >= 400) throw new Error(`B 站请求失败（HTTP ${res.status}）`)
    const err = new Error('B 站返回了验证页（风控），请稍后重试')
    err.biliStatus = 'html'
    throw err
  }
  let j = null
  try { j = JSON.parse(text) } catch { throw new Error('B 站响应不是合法 JSON') }
  return j
}

/** POST 一个 B 站 web 接口（表单编码）。写操作（收藏夹增删）用。 */
async function biliPost(path, body = {}, opts = {}) {
  const ck = await ensureBuvid(opts.cookie || '')
  const headers = {
    'User-Agent': UA_WEB,
    Referer: REFERER,
    Origin: ORIGIN,
    'Content-Type': 'application/x-www-form-urlencoded',
  }
  if (ck) headers['Cookie'] = ck
  const res = await fetchWithTimeout(API + path, {
    method: 'POST',
    headers,
    body: new URLSearchParams(body).toString(),
  }, opts.timeoutMs || 12000)
  const text = await res.text()
  if (!text.trimStart().startsWith('{')) throw new Error(`B 站请求失败（HTTP ${res.status}）`)
  try { return JSON.parse(text) } catch { throw new Error('B 站响应不是合法 JSON') }
}

/** 业务 code≠0 统一抛错。 */
function assertOk(j, what) {
  if (!j) throw new Error(`${what}失败（无响应）`)
  const code = Number(j.code)
  if (code !== 0) {
    const msg = j.message || j.msg || ('code=' + code)
    const err = new Error(`${what}失败：${msg}`)
    err.biliCode = code
    throw err
  }
  return j
}

// =====================================================================
// 账号
// =====================================================================

/**
 * 账号信息（/x/web-interface/nav）。未登录返回 null。
 * 登录态判定依据 data.isLogin（实测未登录 code=-101 且 data.isLogin=false）。
 */
export async function getAccount(cookie = '') {
  const j = await biliGet('/x/web-interface/nav', {}, { cookie })
  const d = j.data || {}
  if (!d.isLogin) return null
  return {
    mid: String(d.mid || ''),
    nickname: String(d.uname || ''),
    avatar: httpsCover(d.face || ''),
    level: Number(d.level_info && d.level_info.current_level) || 0,
    vipType: Number(d.vipType) || 0,
    isVip: Number(d.vipStatus) === 1,
  }
}

// =====================================================================
// 扫码登录
// =====================================================================

/** ② 内嵌 qrcode-generator 把文本渲染成 SVG data URL（供 <img> 直接展示）。 */
export function qrSvgDataUrl(content) {
  const qr = qrcode(0, 'M')
  qr.addData(String(content || ''))
  qr.make()
  const svg = qr.createSvgTag({ cellSize: 4, margin: 2 })
  return 'data:image/svg+xml;base64,' + Buffer.from(svg, 'utf8').toString('base64')
}

/**
 * 扫码会话表：出码响应会下发 buvid3/buvid4/b_nut 等设备 cookie，轮询时要带回去，
 * 风控才能把「出码设备」和「正在轮询的设备」对上（官方 web 也是同一个 cookie jar）。
 * 键 = qrcode_key，10 分钟后清掉。
 */
const qrSessions = new Map()
const QR_SESSION_TTL_MS = 10 * 60 * 1000
function pruneQrSessions() {
  const now = Date.now()
  for (const [k, v] of qrSessions) if (now - v.ts > QR_SESSION_TTL_MS) qrSessions.delete(k)
}

/**
 * ① 出码：返回 { source:'bili', key:qrcode_key, url, imageDataUrl, expiresAt }。
 * 二维码内容 = passport 下发的 account.bilibili.com 扫码链接，用 B 站 App 扫。
 */
export async function createQRLogin() {
  const res = await fetchWithTimeout(`${PASSPORT}/x/passport-login/web/qrcode/generate?source=main-fe-header`, {
    headers: { 'User-Agent': UA_WEB, Referer: REFERER },
  })
  const setCookie = res.headers.getSetCookie ? res.headers.getSetCookie() : []
  const text = await res.text()
  let j = null
  try { j = JSON.parse(text) } catch { throw new Error('B 站出码失败（响应不是 JSON）') }
  const key = j && j.data && j.data.qrcode_key
  if (!key) throw new Error(`B 站出码失败（code=${j && j.code}）`)
  const url = String(j.data.url || '')
  qrSessions.set(String(key), { cookies: pickLoginCookies(setCookie), ts: Date.now() })
  pruneQrSessions()
  return {
    source: 'bili',
    key: String(key),
    url,
    imageDataUrl: qrSvgDataUrl(url),
    expiresAt: Date.now() + 3 * 60 * 1000,
    extra: {},
  }
}

const QR_STATUS_MESSAGE = {
  success: '登录成功',
  waiting: '等待扫码中',
  scanned: '已扫码，请在 B 站 App 中确认',
  expired: '二维码已过期，请重新获取',
  failed: '登录失败',
}

/**
 * ② 轮询。成功（data.code=0）时从 Set-Cookie 取 SESSDATA 等字段并补 buvid。
 * 返回 { status, message, cookie, cookies }。
 */
export async function checkQRLogin(keyStr) {
  const key = String(keyStr || '').trim()
  if (key === '') throw new Error('B 站扫码 key 缺失')
  const pollUrl = `${PASSPORT}/x/passport-login/web/qrcode/poll?qrcode_key=${encodeURIComponent(key)}&source=main-fe-header`
  const session = qrSessions.get(key)
  // 带上出码时的设备 cookie（官方 web 也是同一个 cookie jar）。
  const headers = { 'User-Agent': UA_WEB, Referer: REFERER }
  const sessionCookie = cookieString(session && session.cookies)
  if (sessionCookie) headers.Cookie = sessionCookie
  const res = await fetchWithTimeout(pollUrl, { headers })
  const setCookie = res.headers.getSetCookie ? res.headers.getSetCookie() : []
  const text = await res.text()
  let j = null
  try { j = JSON.parse(text) } catch { /* keep null */ }
  const code = Number(j && j.data && j.data.code)
  const status = code === 0 ? 'success'
    : code === 86101 ? 'waiting'
      : code === 86090 ? 'scanned'
        : code === 86038 ? 'expired'
          : 'failed'
  const result = {
    source: 'bili',
    key,
    status,
    message: QR_STATUS_MESSAGE[status] || (j && j.message) || '状态未知',
    extra: { code },
  }
  if (status === 'success') {
    // SESSDATA 在轮询响应的 Set-Cookie 里；极少数情况下会晚一拍，重试两次再判失败。
    let merged = { ...(session ? session.cookies : {}), ...pickLoginCookies(setCookie) }
    for (let i = 0; i < 2 && !merged.sessdata; i++) {
      await new Promise((r) => setTimeout(r, 300))
      try {
        const again = await fetchWithTimeout(pollUrl, { headers })
        const sc = again.headers.getSetCookie ? again.headers.getSetCookie() : []
        merged = { ...merged, ...pickLoginCookies(sc) }
        await again.text()
      } catch { /* 重试失败就按已拿到的走 */ }
    }
    if (!merged.sessdata) {
      result.status = 'failed'
      result.message = `登录已确认，但没取到 SESSDATA（收到：${Object.keys(merged).join('、') || '无'}），请点「刷新二维码」重试`
      return result
    }
    const filled = await fillBuvids(merged)
    result.cookies = filled
    // cookieString 会把 sessdata/dedeuserid 还原成 SESSDATA/DedeUserID（B 站大小写敏感）。
    result.cookie = cookieString(filled)
    qrSessions.delete(key)
  }
  return result
}

/** 用 /x/frontend/finger/spi 补齐缺失的 buvid3/buvid4。 */
export async function fillBuvids(cookies) {
  const out = { ...(cookies || {}) }
  if (out.buvid3 && out.buvid4) return out
  try {
    const j = await biliGet('/x/frontend/finger/spi', {}, { cookie: cookieString(out) })
    const d = j.data || {}
    if (!out.buvid3 && d.b_3) out.buvid3 = String(d.b_3)
    if (!out.buvid4 && d.b_4) out.buvid4 = String(d.b_4)
  } catch { /* 补不上也能用 */ }
  return out
}

// =====================================================================
// 归一化
// =====================================================================

/**
 * 收藏夹内容 / 搜索结果的统一曲目形状（对齐 qq.js / netease.js 的字段名）。
 * id：视频用 bvid（BV…）；音频（type=12）用 `au<auid>`。
 */
export function normalizeTrack(o) {
  const m = o || {}
  const mediaType = Number(m.type || m.mediaType || 2) || 2
  const bvid = String(m.bvid || m.bv_id || '')
  const avid = String(m.avid || m.aid || m.id || '')
  const id = bvid || (mediaType === 12 ? 'au' + avid : avid)
  return {
    id,
    bvid,
    avid,
    mediaType,
    title: dec(m.title || ''),
    artists: [(m.upper && m.upper.name) || m.author || ''].map((x) => dec(x)).filter(Boolean),
    album: dec(m.album || ''),
    cover: httpsCover(m.cover || m.pic || ''),
    interval: Number(m.duration) || parseDuration(m.duration) || 0,
    fee: 0,
    source: 'bili',
    link: bvid ? `https://www.bilibili.com/video/${bvid}` : String(m.link || ''),
    playCount: Number((m.cnt_info && m.cnt_info.play) || m.play) || 0,
    collectCount: Number((m.cnt_info && m.cnt_info.collect) || m.favorites) || 0,
    pubtime: Number(m.pubtime || m.pubdate || 0) || 0,
    page: Number(m.page) || 1,
  }
}

/** 收藏夹（= 歌单）归一化。 */
export function normalizeFolder(o) {
  const f = o || {}
  const mid = String(f.mid || '')
  const fid = String(f.fid || '')
  return {
    id: String(f.id || ''),
    name: dec(f.title || f.name || ''),
    cover: httpsCover(f.cover || ''),
    playCount: Number((f.cnt_info && f.cnt_info.collect) || f.playCount) || 0,
    trackCount: Number(f.media_count || f.trackCount) || 0,
    creator: dec((f.upper && f.upper.name) || f.creator || ''),
    description: dec(f.intro || f.description || ''),
    source: 'bili',
    link: mid ? `https://space.bilibili.com/${mid}/favlist?fid=${fid}` : '',
    kind: 'own',
    attr: Number(f.attr) || 0,
  }
}

// =====================================================================
// 收藏夹
// =====================================================================

/**
 * 我创建的收藏夹列表（= 「我的收藏夹」）。
 * 匿名也能列公开收藏夹；登录后连私密收藏夹一起列出。
 * 返回 [{ id, name, cover, trackCount, creator, description, kind, ... }]。
 */
export async function getMyPlaylists(cookie = '') {
  let mid = ''
  if (cookie) {
    const acc = await getAccount(cookie).catch(() => null)
    if (acc) mid = acc.mid
    else throw new Error('登录态已失效，请重新扫码登录')
  }
  if (mid === '') throw new Error('未登录，无法读取我的收藏夹')
  const j = await biliGet('/x/v3/fav/folder/created/list-all', { up_mid: mid }, { cookie })
  const list = (j.data && j.data.list) || []
  const folders = list.map((f) => ({
    ...normalizeFolder({ ...f, mid: f.mid || mid }),
    kind: String(f.title || '').includes('默认收藏夹') ? 'default' : 'own',
  }))
  // 列表接口不带封面/简介，逐个补（限流并发，取前 20 个；失败不阻塞）。
  await mapLimit(folders, 20, 5, async (f) => {
    try {
      const info = await biliGet('/x/v3/fav/folder/info', { media_id: f.id }, { cookie })
      const d = info.data || {}
      f.cover = httpsCover(d.cover || f.cover)
      f.description = dec(d.intro || f.description)
      f.creator = dec((d.upper && d.upper.name) || f.creator)
      f.playCount = Number((d.cnt_info && d.cnt_info.collect) || f.playCount) || 0
      f.trackCount = Number(d.media_count || f.trackCount) || 0
      f.attr = Number(d.attr || f.attr) || 0
    } catch { /* 保持原样 */ }
  })
  return folders
}

/**
 * 歌单内容。id 两种形态：
 *   - 纯数字 mlid → 收藏夹（x/v3/fav/resource/list）
 *   - `s:<mid>:<season_id>` → UP 主合集（x/polymer/web-space/seasons_archives_list）
 * opts.page 从 1 起；收藏夹的 ps 上限 20，合集上限 50。
 * 返回 { id, name, creator, description, cover, trackCount, hasMore, page, songs[] }。
 */
export async function getPlaylistSongs(mediaId, cookie = '', opts = {}) {
  const raw = String(mediaId || '').trim()
  if (raw === '') throw new Error('bad favourite folder id')
  const pn = Math.max(1, parseInt(opts.page, 10) || 1)
  if (/^s:(\d+):(\d+)$/.test(raw)) {
    const m = /^s:(\d+):(\d+)$/.exec(raw)
    const r = await getSeasonArchives(m[1], m[2], pn, opts.pageSize || 30, cookie)
    let meta = { name: '', creator: '', cover: '' }
    try {
      const seasons = await getUpSeasons(m[1], cookie)
      const hit = seasons.find((x) => x.id === raw)
      if (hit) meta = { name: hit.name, creator: hit.creator, cover: hit.cover }
    } catch { /* 忽略 */ }
    return {
      id: raw,
      name: meta.name,
      creator: meta.creator,
      description: meta.description || '',
      cover: meta.cover,
      trackCount: r.total,
      playCount: 0,
      source: 'bili',
      link: `https://space.bilibili.com/${m[1]}/lists/${m[2]}?type=season`,
      hasMore: r.hasMore,
      page: pn,
      pageSize: opts.pageSize || 30,
      songs: r.songs,
    }
  }
  if (!/^\d+$/.test(raw)) throw new Error('bad favourite folder id')
  const mid = raw
  const ps = Math.max(1, Math.min(20, parseInt(opts.pageSize, 10) || 20))
  const j = await biliGet('/x/v3/fav/resource/list', {
    media_id: raw,
    platform: 'web',
    pn,
    ps,
    order: 'mtime',
    type: 0,
    tid: 0,
    keyword: opts.keyword || '',
  }, { cookie })
  assertOk(j, '收藏夹内容')
  const d = j.data || {}
  const info = d.info || {}
  const songs = (d.medias || []).map(normalizeTrack).filter((s) => s.id)
  return {
    id: mid,
    name: dec(info.title || ''),
    creator: dec((info.upper && info.upper.name) || ''),
    description: dec(info.intro || ''),
    cover: httpsCover(info.cover || ''),
    trackCount: Number(info.media_count) || songs.length,
    playCount: Number((info.cnt_info && info.cnt_info.collect) || 0) || 0,
    source: 'bili',
    link: info.mid ? `https://space.bilibili.com/${info.mid}/favlist?fid=${info.fid || ''}` : '',
    hasMore: !!d.has_more,
    page: pn,
    pageSize: ps,
    songs,
  }
}

/**
 * 新建收藏夹（需登录 + bili_jct csrf）。
 * 返回新建的收藏夹（id 为 mlid）。
 */
export async function createFolder(title, cookie = '', intro = '') {
  if (!cookie) throw new Error('未登录，无法创建收藏夹')
  const csrf = cookieValue(cookie, 'bili_jct')
  if (!csrf) throw new Error('登录态缺少 bili_jct（csrf），请重新扫码登录')
  const name = String(title || '').trim()
  if (name === '') throw new Error('收藏夹名不能为空')
  const j = await biliPost('/x/v3/fav/folder/add', {
    title: name,
    intro: String(intro || ''),
    privacy: 0,
    csrf,
  }, { cookie })
  assertOk(j, '创建收藏夹')
  const d = j.data || {}
  if (!d.id) throw new Error('创建收藏夹失败（服务端未返回 id）')
  return normalizeFolder(d)
}

/**
 * 删除收藏夹（需登录 + csrf）。mediaIds 传数组。
 */
export async function deleteFolder(mediaIds, cookie = '') {
  if (!cookie) throw new Error('未登录，无法删除收藏夹')
  const csrf = cookieValue(cookie, 'bili_jct')
  if (!csrf) throw new Error('登录态缺少 bili_jct（csrf），请重新扫码登录')
  const ids = (Array.isArray(mediaIds) ? mediaIds : [mediaIds]).map((x) => String(x).trim()).filter((x) => /^\d+$/.test(x))
  if (ids.length === 0) throw new Error('缺少收藏夹 id')
  const j = await biliPost('/x/v3/fav/folder/del', { media_ids: ids.join(','), csrf }, { cookie })
  assertOk(j, '删除收藏夹')
  return true
}

/**
 * 把内容加入收藏夹（需登录 + csrf）。
 * resources 形如 ['BV1xxx'] 或 ['au123']；内部转成 B 站要的 `aid:type` 串。
 */
export async function addToFolder(mediaId, resources, cookie = '') {
  if (!cookie) throw new Error('未登录，无法收藏')
  const csrf = cookieValue(cookie, 'bili_jct')
  if (!csrf) throw new Error('登录态缺少 bili_jct（csrf），请重新扫码登录')
  const mid = String(mediaId || '').trim()
  if (!/^\d+$/.test(mid)) throw new Error('缺少收藏夹 id')
  const list = (Array.isArray(resources) ? resources : [resources]).map((x) => String(x || '').trim()).filter(Boolean)
  if (list.length === 0) throw new Error('缺少内容 id')
  const j = await biliPost('/x/v3/fav/resource/deal', {
    resources: (await resourceTokens(list, cookie)).join(','),
    media_id: mid,
    platform: 'web',
    csrf,
  }, { cookie })
  assertOk(j, '收藏到收藏夹')
  return true
}

/** 从收藏夹移除内容（需登录 + csrf）。 */
export async function removeFromFolder(mediaId, resources, cookie = '') {
  if (!cookie) throw new Error('未登录，无法取消收藏')
  const csrf = cookieValue(cookie, 'bili_jct')
  if (!csrf) throw new Error('登录态缺少 bili_jct（csrf），请重新扫码登录')
  const mid = String(mediaId || '').trim()
  if (!/^\d+$/.test(mid)) throw new Error('缺少收藏夹 id')
  const list = (Array.isArray(resources) ? resources : [resources]).map((x) => String(x || '').trim()).filter(Boolean)
  if (list.length === 0) throw new Error('缺少内容 id')
  const j = await biliPost('/x/v3/fav/resource/batch-del', {
    resources: (await resourceTokens(list, cookie)).join(','),
    media_id: mid,
    platform: 'web',
    csrf,
  }, { cookie })
  assertOk(j, '从收藏夹移除')
  return true
}

/** 把 bvid / au id 转成 B 站收藏接口要的 `id:type`（2=视频 12=音频）。 */
async function resourceTokens(list, cookie = '') {
  const out = []
  for (const raw of list) {
    const x = String(raw || '').trim()
    if (/^au\d+$/i.test(x)) { out.push(`${x.slice(2)}:12`); continue }
    if (/^\d+$/.test(x)) { out.push(`${x}:2`); continue }
    if (/^BV/i.test(x)) {
      const v = await getVideoInfo(x, cookie)
      if (v.aid) out.push(`${v.aid}:2`)
      continue
    }
    out.push(x)
  }
  return out
}

// =====================================================================
// 搜索
// =====================================================================

/**
 * 搜索视频（需 wbi 签名；带 buvid 才稳，412 是瞬时限流）。
 * 返回 { results, total, page }。
 */
export async function search(keyword, cookie = '', page = 1) {
  const kw = String(keyword || '').trim()
  const p = Math.max(1, parseInt(page, 10) || 1)
  if (kw === '') return { results: [], total: 0, page: p }
  const j = await biliGet('/x/web-interface/search/type', {
    search_type: 'video',
    keyword: kw,
    page: p,
    page_size: 42,
  }, { cookie, wbi: true })
  assertOk(j, '搜索')
  const list = (j.data && j.data.result) || []
  const results = list.map((v) => normalizeTrack({
    type: 2,
    bvid: v.bvid,
    aid: v.aid,
    title: v.title,
    author: v.author,
    pic: v.pic,
    duration: v.duration,
    play: v.play,
    favorites: v.favorites,
    pubdate: v.pubdate,
  })).filter((x) => x.id)
  return { results, total: Number(j.data && j.data.numResults) || results.length, page: p }
}

/**
 * 搜索收藏夹。B 站没有公开的「收藏夹搜索」接口（实测 search_type=collection 返回
 * 验证页），因此改为：先在「我的收藏夹」里按标题过滤，再退回到分区热门收藏夹里过滤。
 */
export async function searchPlaylist(keyword, cookie = '', page = 1) {
  const kw = String(keyword || '').trim()
  const p = Math.max(1, parseInt(page, 10) || 1)
  if (kw === '') return { results: [], total: 0, page: p }
  const hit = (x) => String(x.name || '').toLowerCase().includes(kw.toLowerCase())
  const results = []
  if (cookie) {
    try {
      for (const f of await getMyPlaylists(cookie)) if (hit(f)) results.push(f)
    } catch { /* 未登录就跳过 */ }
  }
  if (results.length === 0) {
    for (const f of await getRecommendedPlaylists(cookie)) if (hit(f)) results.push(f)
  }
  return { results, total: results.length, page: p }
}

// =====================================================================
// 榜单 / 分区 / 推荐收藏夹
// =====================================================================

/** 分区榜列表（对齐 kg 组结构：[{ id:'', name:'', toplists:[…] }]）。 */
export async function getTopLists(_cookie = '') {
  return [{
    id: '',
    name: '',
    toplists: ZONES.map((z) => ({ id: String(z.id), name: z.name, intro: '', cover: '' })),
  }]
}

/** 分区榜详情（ranking/v2?rid=&type=all）→ 该分区热门视频。 */
export async function getTopListSongs(rankId, cookie = '', offset = 0, num = 30) {
  const rid = String(rankId || '').trim()
  if (!/^\d+$/.test(rid)) throw new Error('bad rid')
  const off = Math.max(0, parseInt(offset, 10) || 0)
  const size = Math.max(1, parseInt(num, 10) || 30)
  const j = await biliGet('/x/web-interface/ranking/v2', { rid, type: 'all' }, { cookie })
  assertOk(j, '分区榜')
  const list = (j.data && j.data.list) || []
  const songs = list.map((v) => normalizeTrack({
    type: 2,
    bvid: v.bvid,
    aid: v.aid,
    title: v.title,
    upper: v.owner,
    pic: v.pic,
    duration: v.duration,
    play: v.stat && v.stat.view,
    favorites: v.stat && v.stat.favorite,
    pubdate: v.pubdate,
  })).filter((x) => x.id)
  const zone = ZONES.find((z) => String(z.id) === rid)
  return {
    id: rid,
    name: zone ? zone.name : '分区榜',
    cover: '',
    intro: (j.data && j.data.note) || '',
    updateTime: '',
    total: songs.length,
    hasMore: false,
    songs: songs.slice(off, off + size),
  }
}

/** 分类目录（B 站没有歌单分类，用分区充当分类）。 */
export async function getPlaylistCategories(_cookie = '') {
  return ZONES.map((z) => ({ id: String(z.id), name: z.name, group: 'B 站分区' }))
}

/**
 * 分类下的「歌单」= 该分区热门 UP 主创建的公开收藏夹 + 公开合集。
 * （B 站没有公开收藏夹广场，只能由分区热门视频的 UP 主反查其公开收藏夹/合集。）
 */
export async function getCategoryPlaylists(category, page = 1, limit = 20, cookie = '') {
  const rid = String(category || '').trim()
  if (!/^\d+$/.test(rid)) throw new Error('bad category id')
  const p = Math.max(1, parseInt(page, 10) || 1)
  const n = Math.max(1, Math.min(50, parseInt(limit, 10) || 20))
  const all = await playlistsFromZone(rid, cookie, 8, 60)
  const start = (p - 1) * n
  return all.slice(start, start + n)
}

/** 推荐歌单（= 热门 UP 主的公开合集 + 公开收藏夹）。 */
export async function getRecommendedPlaylists(cookie = '') {
  return playlistsFromZone(3, cookie, 8, 40)
}

/** 分区热门视频 → UP 主 → 其公开合集 + 公开收藏夹。 */
async function playlistsFromZone(rid, cookie, maxUp = 8, maxItems = 60) {
  const j = await biliGet('/x/web-interface/ranking/v2', { rid: String(rid), type: 'all' }, { cookie })
  assertOk(j, '分区榜')
  const list = (j.data && j.data.list) || []
  const mids = []
  for (const v of list) {
    const m = v && v.owner && Number(v.owner.mid)
    if (m && !mids.includes(m)) mids.push(m)
  }
  const out = []
  for (const mid of mids.slice(0, maxUp)) {
    // ① UP 主公开合集（B 站最像「歌单」的公开物）
    try {
      for (const s of await getUpSeasons(mid, cookie)) {
        out.push(s)
        if (out.length >= maxItems) break
      }
    } catch { /* 忽略 */ }
    if (out.length >= maxItems) break
    // ② UP 主公开收藏夹
    try {
      const f = await biliGet('/x/v3/fav/folder/created/list-all', { up_mid: mid }, { cookie })
      for (const fo of ((f.data && f.data.list) || [])) {
        out.push(normalizeFolder({ ...fo, mid: fo.mid || mid }))
        if (out.length >= maxItems) break
      }
    } catch { /* 忽略 */ }
    if (out.length >= maxItems) break
  }
  return out
}

/**
 * UP 主的公开合集（series）。合集 id 形如 `s:<mid>:<season_id>`，
 * 收藏夹 id 是纯数字 mlid —— getPlaylistSongs 按这两种形态分派。
 */
export async function getUpSeasons(mid, cookie = '') {
  const m = String(mid || '').trim()
  if (!/^\d+$/.test(m)) return []
  const j = await biliGet('/x/polymer/web-space/seasons_series_list', {
    mid: m,
    page_num: 1,
    page_size: 20,
    data_source: 'main',
  }, { cookie })
  if (Number(j.code) !== 0) return []
  const items = (j.data && j.data.items_lists) || {}
  const out = []
  for (const sl of items.seasons_list || []) {
    const meta = sl.meta || {}
    if (!meta.season_id) continue
    const archives = sl.archives || []
    out.push({
      id: `s:${m}:${meta.season_id}`,
      name: dec(meta.name || '合集'),
      cover: httpsCover(meta.cover || (archives[0] && archives[0].pic) || ''),
      playCount: 0,
      trackCount: Number(meta.total) || archives.length,
      creator: dec(meta.name || ''),
      description: dec(meta.description || ''),
      source: 'bili',
      link: `https://space.bilibili.com/${m}/lists/${meta.season_id}?type=season`,
      kind: 'season',
      attr: 0,
    })
  }
  return out
}

/** 合集里的视频（分页）。 */
async function getSeasonArchives(mid, seasonId, page = 1, pageSize = 30, cookie = '') {
  const j = await biliGet('/x/polymer/web-space/seasons_archives_list', {
    mid: String(mid),
    season_id: String(seasonId),
    sort_reverse: 'false',
    page_num: Math.max(1, parseInt(page, 10) || 1),
    page_size: Math.max(1, Math.min(50, parseInt(pageSize, 10) || 30)),
  }, { cookie })
  if (Number(j.code) !== 0) return { songs: [], hasMore: false, total: 0 }
  const d = j.data || {}
  const songs = (d.archives || []).map((a) => normalizeTrack({
    type: 2,
    bvid: a.bvid,
    aid: a.aid,
    title: a.title,
    pic: a.pic,
    duration: a.duration,
    play: a.stat && a.stat.view,
    favorites: a.stat && a.stat.favorite,
    pubdate: a.pubdate,
    upper: a.upper,
  })).filter((x) => x.id)
  return { songs, hasMore: !!d.page && Number(d.page.page_num) < Number(d.page.total), total: Number(d.page && d.page.total) || songs.length }
}

// =====================================================================
// 取链
// =====================================================================

/** 视频元信息（含 cid）。bvid 为空时按 aid 查（音频 au）。 */
export async function getVideoInfo(id, cookie = '') {
  const raw = String(id || '').trim()
  if (!raw) throw new Error('bad video id')
  if (/^au\d+$/i.test(raw)) {
    const aid = raw.slice(2)
    const j = await biliGet('/x/player/wbi/v2', { aid }, { cookie, wbi: true })
    assertOk(j, '音频信息')
    const d = j.data || {}
    return { bvid: '', aid, cid: String(d.cid || ''), title: dec(d.title || d.name || ''), duration: Number(d.duration) || 0, cover: httpsCover(d.cover || ''), owner: d.owner || null }
  }
  const j = await biliGet('/x/web-interface/view', { bvid: raw }, { cookie })
  assertOk(j, '视频信息')
  const d = j.data || {}
  const pages = Array.isArray(d.pages) ? d.pages : []
  return {
    bvid: String(d.bvid || raw),
    aid: String(d.aid || ''),
    cid: String(d.cid || (pages[0] && pages[0].cid) || ''),
    title: dec(d.title || ''),
    duration: Number(d.duration) || 0,
    cover: httpsCover(d.pic || ''),
    owner: d.owner || null,
    pages,
  }
}

/**
 * 取音频直链。
 * 走 x/player/playurl（fnval=16）拿 DASH 纯音轨，取 bandwidth 最大者；
 * 拿不到则退回 html5 变体（fnval=1&platform=html5）的 durl（音视频合流 mp4）。
 * ⚠️ 直链必须带 `Referer: https://www.bilibili.com`，否则 CDN 返回 403（实测）。
 * 返回 { url, quality, bandwidth, cid, bvid, referer }。
 */
export async function getDownloadURL(id, cookie = '', opts = {}) {
  const raw = String(id || '').trim()
  if (!raw) throw new Error('bad video id')
  const info = await getVideoInfo(raw, cookie)
  const cid = String(opts.cid || info.cid || '')
  if (!cid) throw new Error('未找到视频分 P 信息')
  const params = { cid, fnval: 16, qn: 64, fnver: 0, fourk: 0 }
  if (info.bvid) params.bvid = info.bvid
  else params.aid = info.aid
  const j = await biliGet('/x/player/playurl', params, { cookie })
  const audios = (j.data && j.data.dash && j.data.dash.audio) || []
  if (audios.length > 0) {
    const best = audios.slice().sort((a, b) => (Number(b.bandwidth) || 0) - (Number(a.bandwidth) || 0))[0]
    const url = String(best.baseUrl || best.base_url || '')
    if (url !== '') {
      return {
        url,
        quality: AUDIO_QUALITY[Number(best.id)] || '高音质',
        bandwidth: Number(best.bandwidth) || 0,
        cid,
        bvid: info.bvid,
        referer: REFERER,
      }
    }
  }
  // 兜底：html5 durl
  const fb = { cid, fnval: 1, qn: 16, platform: 'html5' }
  if (info.bvid) fb.bvid = info.bvid
  else fb.aid = info.aid
  const j2 = await biliGet('/x/player/playurl', fb, { cookie })
  const durl = (j2.data && j2.data.durl) || []
  if (durl[0] && durl[0].url) {
    return {
      url: String(durl[0].url),
      quality: '标准',
      bandwidth: 0,
      cid,
      bvid: info.bvid,
      referer: REFERER,
    }
  }
  throw new Error('未获取到音频直链（视频可能已失效或需要大会员）')
}

// =====================================================================
// 歌词（B 站没有歌词 API，用 CC 字幕兜底）
// =====================================================================

/**
 * 歌词：取视频的 CC 字幕（x/player/wbi/v2 → subtitle.subtitles → subtitle_url JSON），
 * 转成 LRC 文本返回。B 站大部分音乐视频没有字幕，会抛「没有字幕」。
 */
export async function getLyric(id, cookie = '') {
  const raw = String(id || '').trim()
  if (!raw) throw new Error('bad video id')
  const info = await getVideoInfo(raw, cookie)
  if (!info.cid) throw new Error('未找到视频信息')
  const params = { cid: info.cid }
  if (info.bvid) params.bvid = info.bvid
  else params.aid = info.aid
  const j = await biliGet('/x/player/wbi/v2', params, { cookie, wbi: true })
  const subs = (j.data && j.data.subtitle && j.data.subtitle.subtitles) || []
  if (!subs.length) throw new Error('该视频没有字幕')
  const pick = subs.find((s) => /zh/i.test(String(s.lan || ''))) || subs[0]
  let url = String(pick.subtitle_url || '')
  if (url.startsWith('//')) url = 'https:' + url
  if (!url) throw new Error('该视频没有字幕')
  const res = await fetchWithTimeout(url, { headers: { 'User-Agent': UA_WEB, Referer: REFERER } })
  const sj = await res.json()
  const body = Array.isArray(sj.body) ? sj.body : []
  const lines = body.map((x) => {
    const from = Number(x.from) || 0
    const mm = String(Math.floor(from / 60)).padStart(2, '0')
    const ss = String(Math.floor(from % 60)).padStart(2, '0')
    const cs = String(Math.round((from - Math.floor(from)) * 100)).padStart(2, '0')
    return `[${mm}:${ss}.${cs}]${String(x.content || '').trim()}`
  }).filter((l) => l.endsWith(']') ? l.split(']')[1] !== '' : true)
  if (lines.length === 0) throw new Error('该视频没有字幕')
  return { lyric: lines.join('\n'), trans: '', roma: '' }
}

// =====================================================================
// 小工具
// =====================================================================

/** 并发受限的 map（用于批量补封面）。 */
async function mapLimit(items, limit, concurrency, fn) {
  const list = Array.isArray(items) ? items.slice(0, limit) : []
  const size = Math.max(1, concurrency || 4)
  let idx = 0
  const workers = []
  for (let w = 0; w < Math.min(size, list.length); w++) {
    workers.push((async () => {
      while (true) {
        const i = idx++
        if (i >= list.length) return
        try { await fn(list[i], i) } catch { /* 单个失败不影响整体 */ }
      }
    })())
  }
  await Promise.all(workers)
}
