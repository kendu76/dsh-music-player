/**
 * test/bili.test.js — B 站（bili）底层模块纯函数测试。
 *
 * 覆盖：
 *   - wbi 签名：结构不变量（w_rid=32 位 hex、参数按键名排序、值里的 [!'()*] 被剔除、
 *     固定时间下可重复）
 *   - getMixinKey：按混淆表重排后取前 32 位
 *   - cookie 工具：cookieValue / cookieString / pickLoginCookies（键统一小写、白名单过滤）
 *   - normalizeTrack：bvid / au<aid> id 规则、UP 主→artists、duration("mm:ss")→秒、
 *     封面 http→https、fee=0、source='bili'、视频链接
 *   - normalizeFolder：收藏夹→歌单字段（id/name/cover/playCount/trackCount/creator/kind）
 *   - qrSvgDataUrl：SVG dataURL 可解出 <svg> 且不同内容产出不同码
 *   - UA_WEB 必须导出（Host 的 /bili/play 代理要把真实 UA 转发给 bilivideo，漏导出会 403）
 *
 * 不发网络请求。
 */

import { describe, it, expect, vi, afterEach } from 'vitest'
import crypto from 'node:crypto'
import {
  md5Hex, getMixinKey, wbiSign, cookieValue, cookieString, pickLoginCookies,
  canonicalCookie, normalizeTrack, normalizeFolder, qrSvgDataUrl, UA_WEB,
  createQRLogin, checkQRLogin,
} from '../lib/bili.js'

const md5 = (s) => crypto.createHash('md5').update(String(s), 'utf8').digest('hex')

describe('bili md5Hex', () => {
  it('与 Node crypto 一致（已知向量）', () => {
    expect(md5Hex('abc')).toBe('900150983cd24fb0d6963f7d28e17f72')
    expect(md5Hex('')).toBe('d41d8cd98f00b204e9800998ecf8427e')
  })
})

describe('bili getMixinKey', () => {
  // 混淆表是社区公开常量（非凭据）：重排后取前 32 位。
  it('长度 32 且只取重排结果的前 32 位', () => {
    const orig = '0123456789abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ-_'
    const k = getMixinKey(orig)
    expect(k.length).toBe(32)
    expect(orig.slice(0, 32)).not.toBe(k) // 确实重排过
    expect(k).toBe(getMixinKey(orig)) // 确定性
  })
  it('空输入 → 32 个 undefined 拼接后的空串（长度 0）', () => {
    expect(getMixinKey('')).toBe('')
  })
})

describe('bili wbiSign', () => {
  afterEach(() => { vi.useRealTimers() })

  it('w_rid 是 32 位 hex，参数按键名排序，wts 固定时结果稳定', () => {
    vi.useFakeTimers()
    vi.setSystemTime(new Date('2026-12-01T03:04:05Z'))
    const img = 'imgkey00000'
    const sub = 'subkey11111'
    const q = wbiSign({ b: 2, a: 1 }, img, sub)
    expect(q).toMatch(/^a=1&b=2&wts=\d+&w_rid=[0-9a-f]{32}$/)
    expect(q).toBe(wbiSign({ b: 2, a: 1 }, img, sub))
  })

  it('值里的 [!\'()*] 会被剔除后再签名', () => {
    vi.useFakeTimers()
    vi.setSystemTime(new Date('2026-12-01T03:04:05Z'))
    const q = wbiSign({ keyword: "a!b'c(d)e*f" }, 'i', 's')
    expect(q).toContain('keyword=abcdef')
    expect(q).not.toContain('%21')
    expect(q).not.toContain('%27')
  })

  it('w_rid = md5(query + mixinKey)（独立复算）', () => {
    vi.useFakeTimers()
    vi.setSystemTime(new Date('2026-12-01T03:04:05Z'))
    const q = wbiSign({ w: '周杰伦', page: 1 }, 'abc', 'def')
    const m = /^(.*)&w_rid=([0-9a-f]{32})$/.exec(q)
    expect(m).not.toBeNull()
    expect(m[2]).toBe(md5(m[1] + getMixinKey('abcdef')))
  })
})

describe('bili cookie 工具', () => {
  it('cookieValue 取字段、缺字段返回空串', () => {
    const ck = 'SESSDATA=abc%2C123; bili_jct=csrf456; DedeUserID=789'
    expect(cookieValue(ck, 'SESSDATA')).toBe('abc%2C123')
    expect(cookieValue(ck, 'bili_jct')).toBe('csrf456')
    expect(cookieValue(ck, 'nope')).toBe('')
    expect(cookieValue('', 'SESSDATA')).toBe('')
  })

  it('cookieString 跳过空值并拼成标准串', () => {
    expect(cookieString({ a: '1', b: '', c: null, d: undefined, e: 0 })).toBe('a=1; e=0')
  })

  it('cookieString 把已知键还原成 B 站真实大小写（SESSDATA 大小写敏感）', () => {
    expect(cookieString({ sessdata: 'abc', dedeuserid: '789', bili_jct: 'csrf', buvid3: 'b3' }))
      .toBe('SESSDATA=abc; DedeUserID=789; bili_jct=csrf; buvid3=b3')
  })

  it('canonicalCookie 把旧版全小写 cookie 串规整成 B 站认的大小写', () => {
    expect(canonicalCookie('sessdata=abc; dedeuserid=42; buvid3=b3; sid=s1'))
      .toBe('SESSDATA=abc; DedeUserID=42; buvid3=b3; sid=s1')
    expect(canonicalCookie('')).toBe('')
    expect(canonicalCookie('garbage')).toBe('')
    // 大小写重复的键去重（后写的值生效）
    expect(canonicalCookie('sessdata=old; SESSDATA=new')).toBe('SESSDATA=new')
  })

  it('pickLoginCookies 键统一小写、只保留白名单、忽略空值', () => {
    const out = pickLoginCookies([
      'SESSDATA=abc; Path=/; Domain=.bilibili.com',
      'bili_jct=csrf; Path=/',
      'DedeUserID=789; Path=/',
      'buvid3=b3value; Path=/',
      'unrelated=x; Path=/',
      'sessdata=; Path=/', // 空值：后面的同名空值不能覆盖前面的真值
    ])
    expect(out.sessdata).toBe('abc')
    expect(out.bili_jct).toBe('csrf')
    expect(out.dedeuserid).toBe('789')
    expect(out.buvid3).toBe('b3value')
    expect(out.unrelated).toBeUndefined()
  })
})

describe('bili QR 登录', () => {
  afterEach(() => { vi.unstubAllGlobals() })

  it('出码 cookie 会带回轮询请求，成功时还原 SESSDATA/DedeUserID 大小写', async () => {
    const calls = []
    vi.stubGlobal('fetch', vi.fn(async (url, init) => {
      const u = String(url)
      const headers = new Headers()
      calls.push({ url: u, cookie: String((init && init.headers && init.headers.Cookie) || '') })
      if (u.includes('/qrcode/generate')) {
        headers.append('set-cookie', 'buvid3=b3dev; Path=/; Domain=.bilibili.com')
        return new Response(JSON.stringify({ code: 0, data: { qrcode_key: 'key-1', url: 'https://account.bilibili.com/h5/scan' } }), { status: 200, headers })
      }
      if (u.includes('/qrcode/poll')) {
        headers.append('set-cookie', 'SESSDATA=sess%2C1; Path=/; Domain=.bilibili.com')
        headers.append('set-cookie', 'DedeUserID=42; Path=/; Domain=.bilibili.com')
        return new Response(JSON.stringify({ code: 0, data: { code: 0, message: '0' } }), { status: 200, headers })
      }
      // buvid 补齐接口
      return new Response(JSON.stringify({ code: 0, data: { b_3: 'spi3', b_4: 'spi4' } }), { status: 200, headers })
    }))

    const { key } = await createQRLogin()
    expect(key).toBe('key-1')
    const r = await checkQRLogin(key)
    expect(r.status).toBe('success')
    expect(r.cookie).toContain('SESSDATA=sess%2C1')
    expect(r.cookie).toContain('DedeUserID=42')
    expect(r.cookie).not.toMatch(/sessdata=/)
    const poll = calls.find((c) => c.url.includes('/qrcode/poll'))
    expect(poll.cookie).toContain('buvid3=b3dev') // 出码设备 cookie 必须带回去
  })

  it('轮询拿不到 SESSDATA 时返回 failed 而不是一直傻转', async () => {
    vi.stubGlobal('fetch', vi.fn(async (url) => {
      const headers = new Headers()
      if (String(url).includes('/qrcode/generate')) {
        return new Response(JSON.stringify({ code: 0, data: { qrcode_key: 'key-2', url: 'https://account.bilibili.com/h5/scan' } }), { status: 200, headers })
      }
      return new Response(JSON.stringify({ code: 0, data: { code: 0, message: '0' } }), { status: 200, headers })
    }))
    const { key } = await createQRLogin()
    const r = await checkQRLogin(key)
    expect(r.status).toBe('failed')
    expect(r.message).toContain('SESSDATA')
  })
})

describe('bili normalizeTrack', () => {
  it('视频：bvid 作 id，UP 主→artists，"mm:ss" duration→秒，封面 https，fee=0', () => {
    const t = normalizeTrack({
      bvid: 'BV1GJ411x7h7',
      avid: 123,
      title: '<em>晴天</em>',
      author: '周杰伦',
      pic: 'http://i0.hdslb.com/x.jpg',
      duration: '03:33',
      play: 1000,
      favorites: 20,
      pubdate: 1600000000,
    })
    expect(t.id).toBe('BV1GJ411x7h7')
    expect(t.bvid).toBe('BV1GJ411x7h7')
    expect(t.avid).toBe('123')
    expect(t.mediaType).toBe(2)
    expect(t.title).toBe('晴天')
    expect(t.artists).toEqual(['周杰伦'])
    expect(t.interval).toBe(213)
    expect(t.cover).toBe('https://i0.hdslb.com/x.jpg')
    expect(t.fee).toBe(0)
    expect(t.source).toBe('bili')
    expect(t.link).toBe('https://www.bilibili.com/video/BV1GJ411x7h7')
    expect(t.playCount).toBe(1000)
    expect(t.collectCount).toBe(20)
    expect(t.pubtime).toBe(1600000000)
  })

  it('音频（type=12）：id 用 au<aid>', () => {
    const t = normalizeTrack({ type: 12, id: 555, title: '某音频', duration: 61 })
    expect(t.mediaType).toBe(12)
    expect(t.id).toBe('au555')
    expect(t.interval).toBe(61)
    expect(t.artists).toEqual([])
  })

  it('缺省字段容错', () => {
    const t = normalizeTrack({})
    expect(t.id).toBe('')
    expect(t.title).toBe('')
    expect(t.artists).toEqual([])
    expect(t.interval).toBe(0)
    expect(t.link).toBe('')
  })
})

describe('bili normalizeFolder', () => {
  it('收藏夹→歌单字段（播放量取 cnt_info.collect，kind=own）', () => {
    const f = normalizeFolder({
      id: 1052622027,
      title: '猛 男 生 存',
      media_count: 28,
      cover: 'http://i0.hdslb.com/f.jpg',
      intro: '简介',
      upper: { name: '籽岷' },
      cnt_info: { collect: 4321 },
      attr: 0,
      mid: 946974,
      fid: 1052622027,
    })
    expect(f.id).toBe('1052622027')
    expect(f.name).toBe('猛 男 生 存')
    expect(f.trackCount).toBe(28)
    expect(f.playCount).toBe(4321)
    expect(f.cover).toBe('https://i0.hdslb.com/f.jpg')
    expect(f.creator).toBe('籽岷')
    expect(f.description).toBe('简介')
    expect(f.source).toBe('bili')
    expect(f.kind).toBe('own')
    expect(f.link).toBe('https://space.bilibili.com/946974/favlist?fid=1052622027')
  })
})

describe('bili qrSvgDataUrl', () => {
  it('返回 SVG dataURL，可解出 <svg> 且含 viewBox', () => {
    const dataUrl = qrSvgDataUrl('https://account.bilibili.com/h5/account-h5/auth/scan-web?key=abc')
    expect(dataUrl.startsWith('data:image/svg+xml;base64,')).toBe(true)
    const svg = Buffer.from(dataUrl.slice('data:image/svg+xml;base64,'.length), 'base64').toString('utf8')
    expect(svg).toContain('<svg')
    expect(svg).toContain('viewBox=')
    expect(svg).toContain('</svg>')
  })
  it('不同内容产出不同二维码', () => {
    expect(qrSvgDataUrl('a')).not.toBe(qrSvgDataUrl('b'))
  })
})

describe('bili UA_WEB 导出', () => {
  // 回归：曾经 UA_WEB 只是模块内 const、没有 export，lib/index.js 的 /bili/play 代理
  // 读 BILI.UA_WEB 得到 undefined，上游收到字面量 "undefined" UA → 403。
  it('是导出的非空 Chrome UA 字符串', () => {
    expect(typeof UA_WEB).toBe('string')
    expect(UA_WEB).toMatch(/^Mozilla\/5\.0/)
    expect(UA_WEB).toContain('Chrome/')
  })
})
