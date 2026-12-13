import assert from 'node:assert/strict'
import test from 'node:test'
import {
  createTorrentFormatterApi,
  DEFAULT_RULES,
  errorMessage,
  formatSize,
  mediaIdentity,
  normalizeMedia,
  ruleOverrides,
  shortHash,
  unwrapPayload,
} from '../../../../frontend.v3/torrentformatter/src/api/torrentformatter.js'

test('宿主请求解包成功数据，拒绝失败响应，保留插件自定义结果', () => {
  assert.equal(unwrapPayload({ success: true, data: false }), false)
  assert.throws(() => unwrapPayload({ success: false, message: '实例已停用', data: null }), /实例已停用/)
  const result = { success: false, status: 'partial', operations: [] }
  assert.deepEqual(unwrapPayload(result), result)
  assert.deepEqual(unwrapPayload([false, '备份已变化']), [false, '备份已变化'])
})

test('优先展示服务端校验详情，合并多项错误，缺少可读原因时使用业务提示', () => {
  const detail = [{ msg: '无效季度' }, {}, { msg: '文件路径为空' }]
  assert.equal(errorMessage({ message: 'HTTP 422', response: { data: { detail } } }), '无效季度；文件路径为空')
  assert.equal(errorMessage({ response: { data: { detail: '备份不可用', message: '请求失败' } } }), '备份不可用')
  assert.equal(errorMessage({ response: { data: { detail: [{}] } } }, '核验失败'), '核验失败')
})

test('搜索对齐新旧媒体身份，排除来源不符、类型不明和无效编号的结果', async () => {
  const signal = new AbortController().signal
  const api = createTorrentFormatterApi({
    get(path, options) {
      assert.equal(path, 'media/search')
      assert.equal(options.signal, signal)
      assert.equal(options.params.title, '长安')
      assert.equal(options.params.media_source, 'themoviedb')
      return { success: true, data: [
        { tmdbid: 42, type: '电视剧', name: '长安', year: 2019, poster_path: '/cover.jpg' },
        { media_id: '43', media_type: 'movie', media_source: 'tmdb', title: '长安三万里' },
        { media_id: 42, media_type: 'tv', media_source: 'douban' },
        { tmdb_id: 44, type: '综艺' },
        { tmdb_id: '0045', type: '电影' },
      ] }
    },
  })
  const items = await api.searchMedia('长安', signal)
  assert.deepEqual(items.map(mediaIdentity), [
    { media_source: 'themoviedb', media_id: '42', media_type: 'tv' },
    { media_source: 'themoviedb', media_id: '43', media_type: 'movie' },
  ])
  assert.equal(items[0].title, '长安')
  assert.equal(items[0].year, '2019')
  assert.equal(items[0].poster, 'https://image.tmdb.org/t/p/w185/cover.jpg')
  for (const media_id of [0, -1, '42.1', '1234567890123']) {
    assert.equal(normalizeMedia({ media_id, type: '电影' }), null)
  }
})

test('下载器列表保留兼容的旧数据，异常结构不能当成空列表或默认配置', async () => {
  const clients = [{ name: '旧实例' }, { name: '甲', type: 'qbittorrent' }, { name: '乙', type: 'transmission' }]
  const api = createTorrentFormatterApi({ get: () => [...clients, { name: '丙', type: 'other' }] })
  assert.deepEqual(await api.downloaders(), clients)
  await assert.rejects(api.loadConfig('实例'), /配置响应无效/)
  const invalid = createTorrentFormatterApi({ get: () => ({ success: true, data: null }) })
  await assert.rejects(invalid.downloaders(), /下载器列表响应无效/)
  await assert.rejects(invalid.searchMedia('长安'), /媒体搜索响应无效/)
})

test('临时规则只携带有差异的命名字段，保留显式关闭和清空模板的意图', () => {
  const base = { ...DEFAULT_RULES, rename_file: true, rename_torrent: true, format_save_path: '归档' }
  const draft = { ...base, rename_file: false, rename_torrent: null, format_save_path: '', format_tv_path: null, cron: '本次无关' }
  assert.deepEqual(ruleOverrides(draft, base), {
    rename_file: false, rename_torrent: false, format_save_path: '', format_tv_path: '',
  })
  assert.deepEqual(ruleOverrides({ ...base }, base), {})
})

test('单条删除同样提交批次签名和显式确认，历史接口不将宿主包装误作逐项回执', async () => {
  const calls = []
  const wrapped = { success: true, data: { results: [{ history_id: '甲', status: 'deleted' }] } }
  const api = createTorrentFormatterApi({ post(path, body) { calls.push([path, body]); return wrapped } })
  const response = await api.deleteHistory({
    id: '甲', presence: { delete_signature: '当前签名' }, delete_signature: '过期签名', torrent_hash: '不应提交',
  })
  assert.deepEqual(calls, [['plugin/TorrentFormatter/delete_history_batch', {
    items: [{ history_id: '甲', delete_signature: '当前签名' }], confirmed: true,
  }]])
  assert.equal(response.results, undefined)
})

test('文件摘要区分未知与零字节，缩写长哈希时保留两端供核对', () => {
  assert.equal(formatSize(-1), '—')
  assert.equal(formatSize('无数据'), '—')
  assert.equal(formatSize(0), '0 B')
  assert.equal(formatSize(1536), '1.5 KiB')
  assert.equal(shortHash('0123456789abcdef9876543210'), '0123456789…543210')
  assert.equal(shortHash('0123456789abcdef'), '0123456789abcdef')
})
