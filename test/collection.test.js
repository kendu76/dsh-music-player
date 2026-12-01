import { describe, it, expect } from 'vitest'
import {
  FAV_ID,
  FAV_NAME,
  entryPlayId,
  normalizeEntry,
  emptyCollection,
  sanitizeCollection,
  toggleEntry,
  createPlaylist,
  renamePlaylist,
  deletePlaylist,
  addToPlaylist,
  removeFromPlaylist,
  publicCollection,
} from '../lib/collection.js'

const song = {
  source: 'qq',
  id: '003OUlho2HcRHC',
  title: '稻香',
  artists: ['周杰伦'],
  album: '魔杰座',
  duration: 223,
  addedAt: 1700000000000,
}

describe('entryPlayId / normalizeEntry', () => {
  it('拼出各渠道原生播放 id', () => {
    expect(entryPlayId({ source: 'qq', id: 'abc123' })).toBe('qq:abc123')
    expect(entryPlayId({ source: 'local', id: 'C:\\Music\\a.mp3' })).toBe('local:C:\\Music\\a.mp3')
    expect(entryPlayId({ source: 'bili', id: 'BV1GJ411x7h7' })).toBe('bili:BV1GJ411x7h7')
  })

  it('白名单渠道 + 各渠道 id 规则', () => {
    expect(normalizeEntry(song)).toMatchObject({ source: 'qq', id: '003OUlho2HcRHC', title: '稻香' })
    expect(normalizeEntry({ source: 'kg', id: 'a'.repeat(32) })).toMatchObject({ source: 'kg' })
    expect(normalizeEntry({ source: 'nc', id: '123456' })).toMatchObject({ source: 'nc' })
    expect(normalizeEntry({ source: 'bili', id: 'BV1GJ411x7h7' })).toMatchObject({ source: 'bili' })
    expect(normalizeEntry({ source: 'local', id: 'C:\\a.mp3' })).toMatchObject({ source: 'local', path: 'C:\\a.mp3' })
    expect(normalizeEntry({ source: 'radio', id: 'x' })).toBeNull()
    expect(normalizeEntry({ source: 'qq', id: '中文 id' })).toBeNull()
    expect(normalizeEntry({ source: 'kg', id: 'A'.repeat(32) })).toBeNull()
    expect(normalizeEntry({ source: 'nc', id: '12a' })).toBeNull()
    expect(normalizeEntry({ source: 'bili', id: 'av123' })).toBeNull()
    expect(normalizeEntry({ source: 'local', id: '' })).toBeNull()
    expect(normalizeEntry(null)).toBeNull()
    expect(normalizeEntry('qq:1')).toBeNull()
  })

  it('缺标题时按渠道回退，artists 限长且去空白', () => {
    const e = normalizeEntry({ source: 'local', id: 'C:\\Music\\夜曲.mp3', artists: ['  ', 'a', 'b', 'c', 'd', 'e', 'f', 'g', 'h', 'i'] })
    expect(e.title).toBe('夜曲.mp3')
    expect(e.artists).toEqual(['a', 'b', 'c', 'd', 'e', 'f', 'g', 'h'])
    expect(normalizeEntry({ source: 'nc', id: '9' }).title).toBe('9')
  })

  it('duration 取整为非负数', () => {
    expect(normalizeEntry({ ...song, duration: -3 }).duration).toBe(0)
    expect(normalizeEntry({ ...song, duration: 12.6 }).duration).toBe(13)
    expect(normalizeEntry({ ...song, duration: 'abc' }).duration).toBe(0)
  })
})

describe('sanitizeCollection', () => {
  it('空/损坏数据退化为可用空集合，且总带「我喜欢」', () => {
    for (const bad of [null, undefined, 0, 'x', []]) {
      const c = sanitizeCollection(bad)
      expect(c.playlists).toHaveLength(1)
      expect(c.playlists[0]).toMatchObject({ id: FAV_ID, name: FAV_NAME, fixed: true })
      expect(c.items).toEqual({})
    }
  })

  it('丢弃非法条目与键不一致条目，剔除悬空 trackKey', () => {
    const c = sanitizeCollection({
      version: 1,
      rev: 7,
      items: {
        'qq:aaa': { source: 'qq', id: 'aaa', title: 'A' },
        'qq:bbb': { source: 'qq', id: 'ccc', title: '键不一致' },
        'radio:x': { source: 'radio', id: 'x' },
        'nc:zzz': { source: 'nc', id: 'zzz' },
      },
      playlists: [
        { id: FAV_ID, name: '被改名', fixed: true, trackKeys: ['qq:aaa', 'qq:missing'] },
        { id: 'col-1', name: '自建', trackKeys: ['qq:aaa', 'qq:aaa'] },
        { id: 'col-1', name: '重名 id', trackKeys: [] },
      ],
    })
    expect(c.rev).toBe(7)
    expect(Object.keys(c.items)).toEqual(['qq:aaa'])
    expect(c.playlists[0].name).toBe(FAV_NAME)
    expect(c.playlists[0].trackKeys).toEqual(['qq:aaa'])
    expect(c.playlists[1]).toMatchObject({ id: 'col-1', name: '自建', trackKeys: ['qq:aaa'] })
    expect(c.playlists).toHaveLength(2)
  })

  it('缺少「我喜欢」时补到最前', () => {
    const c = sanitizeCollection({ items: {}, playlists: [{ id: 'col-x', name: '自建' }] })
    expect(c.playlists.map((p) => p.id)).toEqual([FAV_ID, 'col-x'])
  })
})

describe('toggleEntry', () => {
  it('加入时进 items 并追加到「我喜欢」，再点移除', () => {
    const c = emptyCollection()
    const first = toggleEntry(c, song)
    expect(first.added).toBe(true)
    expect(c.items['qq:003OUlho2HcRHC'].title).toBe('稻香')
    expect(c.playlists[0].trackKeys).toEqual(['qq:003OUlho2HcRHC'])
    expect(c.rev).toBe(1)

    const second = toggleEntry(c, song)
    expect(second.added).toBe(false)
    expect(c.items).toEqual({})
    expect(c.playlists[0].trackKeys).toEqual([])
    expect(c.rev).toBe(2)
  })

  it('移除时同时从自建歌单里摘掉', () => {
    const c = emptyCollection()
    toggleEntry(c, song)
    createPlaylist(c, '演唱会')
    addToPlaylist(c, c.playlists[1].id, ['qq:003OUlho2HcRHC'])
    toggleEntry(c, song)
    expect(c.playlists[1].trackKeys).toEqual([])
  })

  it('重复加入不会在「我喜欢」里出现两次', () => {
    const c = emptyCollection()
    toggleEntry(c, song)
    toggleEntry(c, song)
    toggleEntry(c, song)
    expect(c.playlists[0].trackKeys).toEqual(['qq:003OUlho2HcRHC'])
  })

  it('非法条目抛错', () => {
    expect(() => toggleEntry(emptyCollection(), { source: 'radio', id: 'x' })).toThrow(/非法/)
  })
})

describe('歌单管理', () => {
  const withFav = () => { const c = emptyCollection(); toggleEntry(c, song); return c }

  it('新建 / 重名拒绝 / 空名拒绝', () => {
    const c = withFav()
    const { playlist } = createPlaylist(c, ' 健身 ')
    expect(playlist.name).toBe('健身')
    expect(playlist.fixed).toBe(false)
    expect(c.playlists).toHaveLength(2)
    expect(() => createPlaylist(c, '健身')).toThrow(/同名/)
    expect(() => createPlaylist(c, '   ')).toThrow(/不能为空/)
  })

  it('重命名；「我喜欢」不可改；重名拒绝', () => {
    const c = withFav()
    createPlaylist(c, '健身')
    renamePlaylist(c, c.playlists[1].id, '跑步')
    expect(c.playlists[1].name).toBe('跑步')
    expect(() => renamePlaylist(c, FAV_ID, 'x')).toThrow(/不可重命名/)
    createPlaylist(c, '睡眠')
    expect(() => renamePlaylist(c, c.playlists[1].id, '睡眠')).toThrow(/同名/)
  })

  it('删除自建歌单；「我喜欢」不可删；删不存在报错', () => {
    const c = withFav()
    createPlaylist(c, '健身')
    deletePlaylist(c, c.playlists[1].id)
    expect(c.playlists).toHaveLength(1)
    expect(() => deletePlaylist(c, FAV_ID)).toThrow(/不可删除/)
    expect(() => deletePlaylist(c, 'col-nope')).toThrow(/不存在/)
  })

  it('批量加入过滤未收藏键、去重；移除', () => {
    const c = withFav()
    createPlaylist(c, '健身')
    const id = c.playlists[1].id
    const res = addToPlaylist(c, id, ['qq:003OUlho2HcRHC', 'qq:not-collected', 'qq:003OUlho2HcRHC'])
    expect(res.added).toBe(1)
    expect(c.playlists[1].trackKeys).toEqual(['qq:003OUlho2HcRHC'])
    removeFromPlaylist(c, id, ['qq:003OUlho2HcRHC'])
    expect(c.playlists[1].trackKeys).toEqual([])
  })
})

describe('publicCollection', () => {
  it('输出计数并过滤悬空键', () => {
    const c = emptyCollection()
    toggleEntry(c, song)
    toggleEntry(c, { source: 'bili', id: 'BV1GJ411x7h7', title: 'B 站视频' })
    createPlaylist(c, '健身')
    c.playlists[1].trackKeys.push('qq:missing')
    addToPlaylist(c, c.playlists[1].id, ['bili:BV1GJ411x7h7'])
    const pub = publicCollection(c)
    expect(pub.rev).toBe(c.rev)
    expect(pub.items['bili:BV1GJ411x7h7'].source).toBe('bili')
    expect(pub.playlists[0]).toMatchObject({ id: FAV_ID, name: FAV_NAME, fixed: true, count: 2 })
    expect(pub.playlists[1]).toMatchObject({ name: '健身', count: 1, trackKeys: ['bili:BV1GJ411x7h7'] })
  })
})
