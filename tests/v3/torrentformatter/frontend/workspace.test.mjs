import assert from 'node:assert/strict'
import { after, test } from 'node:test'
import { setImmediate as settle } from 'node:timers/promises'
import { loadFrontend } from '../../frontend.mjs'
import { DEFAULT_RULES } from '../../../../frontend.v3/torrentformatter/src/api/torrentformatter.js'

const { load, vue, renderToString, close } = await loadFrontend('torrentformatter')
after(close)
const { useGlobalConfig } = await load('/src/composables/useGlobalConfig.js')
const { useTorrentFormatter, HISTORY_SELECTION_LIMIT } = await load('/src/composables/useTorrentFormatter.js')

function scoped(t, setup) {
  const scope = vue.effectScope()
  t.after(() => scope.stop())
  return scope.run(() => vue.reactive(setup()))
}

function workspace(t, client, options) {
  return scoped(t, () => useTorrentFormatter(client, options))
}

const target = { downloader: '甲', torrent_hash: 'a' }
const detail = hash => ({ torrent: { hash, name: hash, save_path: '/下载', files: [] }, processed: false })
const ready = (extra = {}) => ({
  ...target, status: 'ready', mode: 'format', preview_token: '预览', expires_in: 600,
  rules: { ...DEFAULT_RULES }, ...extra,
})
const historyItem = (id, presence) => ({
  id, name: `备份${id}`, downloader: '甲', torrent_hash: id,
  presence: { state: 'available', can_delete: true, delete_signature: `签名${id}`, ...presence },
})
const page = (...items) => ({ items, total: items.length })

// 记录到达宿主边界的请求，避免状态机捕获异常后让意外的请求悄悄通过。
function host(routes = {}) {
  const gets = []
  const posts = []
  const responses = {
    clients: () => [{ name: '甲', type: 'qbittorrent' }, { name: '乙', type: 'transmission' }],
    rules: () => ({ effective: { ...DEFAULT_RULES } }),
    torrents: () => page({ hash: 'a' }),
    torrent_detail: ({ torrent_hash }) => detail(torrent_hash),
    history: () => page(),
    preview: () => ready(),
    ...routes,
  }
  function request(calls, path, data, signal) {
    const endpoint = path.split('/').at(-1)
    calls.push([endpoint, data])
    return responses[endpoint](data, signal)
  }
  return {
    gets, posts,
    get: (path, { params, signal }) => request(gets, path, params, signal),
    post: (path, body) => request(posts, path, body),
  }
}

async function select(t, client, options) {
  const state = workspace(t, client, options)
  state.selectedDownloader = target.downloader
  assert.ok(await state.selectTorrent({ hash: target.torrent_hash }))
  return state
}

// 让同步提供的宿主响应与 Vue 更新在渲染前完成，无需等待真实网络或挂载浏览器。
async function renderEntry(name, props) {
  const { default: entry } = await load(`/src/components/${name}.vue`)
  const { createVuetify } = await load('vuetify')
  const components = await load('vuetify/components')
  const app = vue.createSSRApp(entry, props)
  app.use(createVuetify({ components }))
  app.component('VCronField', components.VTextField)
  app.mixin({ serverPrefetch: () => settle() })
  return renderToString(app)
}

test('联邦配置入口即使已开启自动处理也打开工作方式，并展示指定分身的下载器和周期', async () => {
  const client = host({ [encodeURIComponent('副本/2')]: () => ({
    cron_enabled: true, downloader: ['甲', '乙'], cron: '15 9 * * 1',
  }) })
  const html = await renderEntry('Config', { plugin_id: '副本/2', api: client })
  assert.match(html, /选择插件的工作方式/)
  assert.match(html, /甲、乙/)
  assert.match(html, /15 9 \* \* 1/)
  assert.doesNotMatch(html, /选择要处理的种子/)
})

test('联邦工作台在未选种子时引导选择下载器，不能直接进入下一步或执行', async () => {
  const api = host()
  const html = await renderEntry('Page', { api, startSection: 'select' })
  assert.match(html, /请先选择下载器/)
  assert.match(html, /请选择一个处理目标/)
  assert.match(html, /<button\b(?=[^>]*aria-label="下一步：媒体信息")(?=[^>]*\bdisabled\b)[^>]*>/)
  assert.doesNotMatch(html, /确认处理此种子/)
  assert.deepEqual(api.posts, [])
})

test('分身配置兼容旧布尔值和空模板，重载保留本地编辑并合并服务端未知字段', async t => {
  const reload = Promise.withResolvers()
  const requests = []
  const saves = []
  const client = {
    get(path) {
      requests.push(path)
      if (requests.length > 1) return reload.promise
      return { cron_enabled: 'false', event_enabled: 'YES', format_save_path: null, downloader: ['甲'] }
    },
    put(path, data) {
      saves.push([path, data])
      return saves.length === 1 ? { success: false, message: '周期无效' } : { success: true }
    },
  }
  const editor = scoped(t, () => useGlobalConfig(() => client, () => '分身/a'))
  await editor.load()
  assert.equal(editor.config.cron_enabled, false)
  assert.equal(editor.config.event_enabled, true)
  assert.equal(editor.config.format_save_path, '')
  const pending = editor.load()
  editor.config.downloader.push('乙')
  editor.config.event_enabled = false
  await editor.save()
  assert.deepEqual(saves, [])
  reload.resolve({ downloader: ['丙'], event_enabled: true, cron: '0 7 * * *', extension: { source: '宿主' } })
  await pending
  assert.deepEqual(editor.config.downloader, ['甲', '乙'])
  assert.equal(editor.config.cron, '0 7 * * *')
  assert.deepEqual(editor.changed.toSorted(), ['downloader', 'event_enabled'])
  await editor.save()
  assert.equal(editor.error, '周期无效')
  assert.equal(editor.changed.length, 2)
  await editor.save()
  assert.equal(editor.error, '')
  assert.deepEqual(editor.changed, [])
  await editor.save()
  const path = `plugin/${encodeURIComponent('分身/a')}`
  assert.deepEqual(requests, [path, path])
  assert.equal(saves.length, 2)
  assert.equal(saves[1][0], path)
  assert.deepEqual(saves[1][1].downloader, ['甲', '乙'])
  assert.equal(saves[1][1].event_enabled, false)
  editor.restoreDefaults()
  assert.deepEqual(editor.config.downloader, [])
  assert.equal(editor.config.extension.source, '宿主')
  assert.ok(editor.changed.includes('downloader'))
})

test('配置切换实例后取消旧读取，旧保存回执不能覆盖新实例草稿', async t => {
  const read = Promise.withResolvers()
  const save = Promise.withResolvers()
  let signal
  let id = 'A'
  const client = {
    get(path, options) {
      if (path === 'plugin/A') {
        signal = options.signal
        return read.promise
      }
      return { exclude_tags: id }
    },
    put: () => save.promise,
  }
  const editor = scoped(t, () => useGlobalConfig(() => client, () => id))
  const reading = editor.load()
  editor.reset()
  assert.ok(signal.aborted)
  id = 'B'
  await editor.load()
  read.resolve({ exclude_tags: '过期配置' })
  await reading
  assert.equal(editor.config.exclude_tags, 'B')
  editor.config.exclude_tags = 'B 的改动'
  const saving = editor.save()
  assert.ok(editor.saving)
  editor.reset()
  id = 'C'
  await editor.load()
  editor.config.exclude_tags = 'C 的改动'
  save.resolve({ success: true })
  await saving
  assert.equal(editor.config.exclude_tags, 'C 的改动')
  assert.deepEqual(editor.changed, ['exclude_tags'])
})

test('连续选择时取消旧详情，同一目标只读取一次，错配响应允许原地重试', async t => {
  const first = Promise.withResolvers()
  const second = Promise.withResolvers()
  let signal
  let attempts = 0
  const client = host({ torrent_detail: ({ torrent_hash }, currentSignal) => {
    if (torrent_hash === 'a') {
      signal = currentSignal
      return first.promise
    }
    return ++attempts === 1 ? second.promise : detail(torrent_hash)
  } })
  const state = workspace(t, client)
  state.selectedDownloader = '甲'
  const old = state.selectTorrent({ hash: 'a' })
  const current = state.selectTorrent({ hash: 'b' })
  assert.ok(signal.aborted)
  assert.equal(await state.selectTorrent({ hash: 'b' }), false)
  assert.equal(attempts, 1)
  first.resolve(detail('a'))
  await old
  assert.equal(state.detail, null)
  assert.ok(state.loading.detail)
  second.resolve(detail('a'))
  assert.equal(await current, false)
  assert.match(state.errors.detail, /详情响应无效/)
  assert.equal(state.canPreview, false)
  state.draftRules.format_save_path = '本次'
  assert.ok(await state.selectTorrent({ hash: 'b' }))
  assert.equal(state.detail.torrent.hash, 'b')
  assert.equal(state.draftRules.format_save_path, '本次')
  assert.equal(state.errors.detail, '')
})

test('预览只发送媒体身份、数值季度和规则差量，重复选择保留编辑，切换目标清空临时数据', async t => {
  const client = host({ preview: () => ready({
    rules: { ...DEFAULT_RULES, format_save_path: '' }, media: { title: '服务端核验结果' },
  }) })
  const state = await select(t, client)
  for (const season of [-1, 1.5, 100, '无效']) {
    state.season = season
    assert.equal(state.canPreview, false)
  }
  state.season = '0'
  state.manualMedia = { media_id: 42, media_type: 'tv', title: '显示标题', poster: '/海报', selection_method: 'search' }
  state.draftRules.format_save_path = ''
  assert.ok(state.canPreview)
  await state.generatePreview()
  assert.deepEqual(client.posts, [['preview', {
    ...target, mode: 'format', season: 0, overrides: { format_save_path: '' },
    media: { media_id: '42', media_type: 'tv', media_source: 'themoviedb' },
  }]])
  await state.selectTorrent({ hash: 'a' })
  assert.equal(client.gets.length, 1)
  assert.equal(state.detail.media.title, '服务端核验结果')
  assert.equal(state.manualMedia.media_id, 42)
  assert.equal(state.overrideCount, 1)
  assert.ok(state.canExecute)
  await state.selectTorrent({ hash: 'b' })
  assert.equal(state.manualMedia, null)
  assert.equal(state.season, null)
  assert.equal(state.overrideCount, 0)
  assert.equal(state.canExecute, false)
  state.selectedDownloader = '乙'
  assert.equal(state.selected, null)
  assert.equal(state.canPreview, false)
})

test('编辑规则、媒体或季度立即作废已生成的预览，旧目标的迟到预览也不能恢复执行资格', async t => {
  const late = Promise.withResolvers()
  let pending = false
  const client = host({ preview: () => pending ? late.promise : ready() })
  const state = await select(t, client)
  for (const edit of [
    () => { state.draftRules.rename_torrent = true },
    () => { state.manualMedia = { media_id: '42', media_type: 'movie' } },
    () => { state.season = 2 },
  ]) {
    await state.generatePreview()
    assert.ok(state.canExecute)
    edit()
    assert.equal(state.preview, null)
    assert.equal(await state.executePreview(), null)
  }
  pending = true
  const waiting = state.generatePreview()
  await state.selectTorrent({ hash: 'b' })
  late.resolve(ready())
  assert.equal(await waiting, null)
  assert.equal(state.preview, null)
  assert.equal(state.detail.torrent.hash, 'b')
  assert.equal(state.loading.preview, false)
  assert.ok(client.posts.every(([name]) => name === 'preview'))
})

test('刷新和保存全局配置只替换未覆盖的规则，保留当前目标的媒体并作废旧预览', async t => {
  let path = '/旧目录'
  const client = host({
    torrent_detail: () => ({ torrent: { hash: 'a', files: [], save_path: path } }),
    preview: () => ready({ rules: { ...DEFAULT_RULES, format_save_path: '临时' } }),
  })
  const state = await select(t, client)
  state.manualMedia = { media_id: '42', media_type: 'movie' }
  state.draftRules.format_save_path = '临时'
  await state.generatePreview()
  path = '/新目录'
  await state.refresh()
  assert.equal(state.detail.torrent.save_path, path)
  assert.equal(state.draftRules.format_save_path, '临时')
  assert.equal(state.preview, null)
  await state.generatePreview()
  state.applySavedConfig({ ...DEFAULT_RULES, rename_file: true, format_save_path: '全局', exclude_tags: '保护' })
  assert.equal(state.preview, null)
  assert.equal(state.draftRules.rename_file, true)
  assert.equal(state.draftRules.format_save_path, '临时')
  assert.equal(state.manualMedia.media_id, '42')
  assert.equal(state.rulesInfo.exclude_tags, '保护')
  state.resetRules()
  assert.equal(state.draftRules.format_save_path, '全局')
  assert.equal(state.overrideCount, 0)
})

test('组合分页只读取最终页，单改每页数量回到首页，翻页不丢失已核对的预览', async t => {
  const client = host({
    torrents: ({ page, page_size }) => ({ items: [{ hash: String((page - 1) * page_size) }], total: 355 }),
    preview: () => ready({ torrent_hash: '0', rules: { ...DEFAULT_RULES, format_save_path: '临时' } }),
  })
  const state = workspace(t, client)
  await state.initialize()
  state.selectedDownloader = '甲'
  await settle()
  await state.selectTorrent(state.torrents.items[0])
  state.manualMedia = { media_id: '42', media_type: 'movie' }
  state.draftRules.format_save_path = '临时'
  await state.generatePreview()
  state.page = 4
  await settle()
  client.gets.length = 0
  for (const [page, pageSize] of [[0, 20], [1.5, 20], [9, 50], [1, 25]]) {
    assert.equal(state.setTorrentPagination({ page, pageSize }), false)
  }
  assert.equal(state.page, 4)
  assert.ok(state.setTorrentPagination({ page: 3, pageSize: 50 }))
  await settle()
  assert.equal(state.torrents.items[0].hash, '100')
  state.pageSize = 100
  await settle()
  assert.deepEqual(client.gets.map(([, params]) => [params.page, params.page_size]), [[3, 50], [1, 100]])
  assert.equal(state.detail.torrent.hash, '0')
  assert.equal(state.manualMedia.media_id, '42')
  assert.equal(state.draftRules.format_save_path, '临时')
  assert.ok(state.canExecute)
})

test('被阻止、无变更、已过期的预览都不能提交，格式不符时展示错误', async t => {
  const responses = [ready({ status: 'blocked' }), ready({ status: 'no_changes' }), ready({ expires_in: 0 }), {}]
  const client = host({ preview: () => responses.shift() })
  const state = await select(t, client)
  for (const status of ['blocked', 'no_changes', 'ready']) {
    await state.generatePreview()
    assert.equal(state.preview.status, status)
    assert.equal(state.canExecute, false)
    assert.equal(await state.executePreview(), null)
  }
  assert.ok(state.expired)
  await state.generatePreview()
  assert.match(state.errors.preview, /预览响应无效/)
  assert.equal(state.preview, null)
  assert.deepEqual(client.posts.map(([name]) => name), Array(4).fill('preview'))
})

test('执行期间防止重复提交、切换和翻页，超时只回查同一操作，最终用实际布局更新详情', async t => {
  const pending = Promise.withResolvers()
  const actual = { ...detail('a').torrent, save_path: '/归档' }
  const client = host({
    process: () => pending.promise,
    operation_status: ({ operation_id }) => operation_id === '预览'
      ? { ...target, operation_id: '待确认', mode: 'format', status: 'verifying' }
      : { ...target, operation_id, mode: 'format', status: 'success', actual },
  })
  const state = await select(t, client, { maxPolls: 0 })
  await state.generatePreview()
  const execution = state.executePreview()
  assert.equal(await state.executePreview(), null)
  assert.equal(await state.selectTorrent({ hash: 'b' }), false)
  assert.equal(state.setTorrentPagination({ page: 1, pageSize: 50 }), false)
  pending.reject(new Error('提交超时'))
  await execution
  assert.equal(state.result.status, 'verifying')
  assert.equal(state.canExecute, false)
  await state.refreshResult()
  assert.equal(state.result.status, 'success')
  assert.equal(state.detail.torrent.save_path, '/归档')
  assert.ok(state.detail.processed)
  assert.deepEqual(client.posts.slice(1), [['process', { preview_token: '预览' }]])
  assert.deepEqual(client.gets.filter(([method]) => method === 'operation_status').map(([, params]) => params.operation_id),
    ['预览', '待确认'])
})

test('提交和回查均失败时保留不确定状态，禁止重放旧令牌', async t => {
  const client = host({
    process() { throw new Error('响应丢失') },
    operation_status() { throw new Error('未找到操作') },
  })
  const state = await select(t, client)
  await state.generatePreview()
  await state.executePreview()
  assert.equal(state.result, null)
  assert.match(state.errors.execute, /响应丢失/)
  assert.equal(state.canExecute, false)
  await state.executePreview()
  assert.deepEqual(client.posts.map(([endpoint]) => endpoint), ['preview', 'process'])
})

test('转种恢复只提交原备份身份和冻结令牌，回查成功后同步目标布局与处理标记', async t => {
  const original = { downloader: '乙', torrent_hash: 'a' }
  const actual = { ...detail('a').torrent, name: '原始名称' }
  const client = host({
    torrent_detail: () => ({ ...detail('a'), processed: true }),
    preview: () => ready({ mode: 'recover', preview_token: '恢复' }),
    recover_from_history: () => [true, '已提交'],
    operation_status: () => ({ ...target, operation_id: '恢复', mode: 'recover', status: 'success', actual }),
  })
  const state = await select(t, client)
  state.manualMedia = { media_id: '42', media_type: 'tv' }
  state.season = 3
  state.draftRules.format_save_path = '不参与恢复'
  const item = { ...historyItem('旧备份'), ...original }
  await state.generatePreview('recover', item)
  item.downloader = '被替换'
  await state.executePreview()
  assert.deepEqual(client.posts, [
    ['preview', { ...original, mode: 'recover' }],
    ['recover_from_history', { ...original, preview_token: '恢复' }],
  ])
  assert.ok(client.gets.some(([name, params]) => name === 'operation_status' && params.operation_id === '恢复'))
  assert.equal(state.detail.torrent.name, '原始名称')
  assert.equal(state.detail.processed, false)
  assert.equal(state.canExecute, false)
})

test('切换分身后旧执行结果和删除回执均不得改写或刷新新实例', async t => {
  const process = Promise.withResolvers()
  const deletion = Promise.withResolvers()
  const first = host({ process: () => process.promise })
  const second = host({ delete_history_batch: () => deletion.promise })
  const third = host({ history: () => page(historyItem('a')) })
  let active = first
  const state = await select(t, () => active)
  await state.generatePreview()
  const executing = state.executePreview()
  active = second
  state.resetWorkspace()
  await state.initialize()
  const deleting = state.deleteHistory(historyItem('a'))
  active = third
  state.resetWorkspace()
  await state.initialize()
  await state.loadHistory()
  state.toggleCurrentHistoryPage()
  const calls = third.gets.length
  process.resolve({ ...target, status: 'success', actual: detail('a').torrent })
  deletion.resolve({ results: [{ history_id: 'a', status: 'deleted' }] })
  await Promise.all([executing, deleting])
  assert.equal(state.result, null)
  assert.equal(state.selected, null)
  assert.equal(state.history.total, 1)
  assert.equal(state.selectedHistoryCount, 1)
  assert.deepEqual(state.historyDeleteResults, [])
  assert.equal(third.gets.length, calls)
})

test('历史同条件并发读取共享请求，强制刷新淘汰旧响应，重进页面只在有效期内复用', async t => {
  let now = 500
  const requests = []
  const client = host({ history: (params, signal) => {
    const pending = Promise.withResolvers()
    requests.push({ params, signal, ...pending })
    return pending.promise
  } })
  const state = workspace(t, client, { now: () => now, historyReuseMs: 100 })
  const old = state.enterHistory()
  const joined = state.loadHistory()
  assert.equal(requests.length, 1)
  const fresh = state.refreshHistory()
  assert.ok(requests[0].signal.aborted)
  assert.ok(requests[1].params.fresh)
  requests[1].resolve(page(historyItem('新')))
  await fresh
  requests[0].resolve(page(historyItem('旧')))
  await Promise.all([old, joined])
  assert.equal(state.history.items[0].id, '新')
  now += 90
  await state.enterHistory()
  assert.equal(requests.length, 2)
  now += 11
  const reload = state.enterHistory()
  requests[2].resolve(page(historyItem('再查')))
  await reload
  assert.equal(state.history.items[0].id, '再查')
})

test('历史跨页勾选排除忙碌、缺签名和不允许删除的条目，更换筛选后回到首页并清空选择', async t => {
  const client = host({ history: ({ page: current }) => current === 1 ? {
    items: [historyItem('a'), historyItem('b'), historyItem('忙', { state: 'busy' }),
      historyItem('缺', { delete_signature: '' }), historyItem('拒', { can_delete: false })], total: 21,
  } : { items: [historyItem('c')], total: 21 } })
  const state = workspace(t, client)
  await state.loadHistory()
  assert.equal(state.toggleHistorySelection(state.history.items[2]), false)
  state.toggleHistorySelection(state.history.items[0])
  assert.ok(state.someCurrentHistorySelected)
  state.toggleCurrentHistoryPage()
  assert.ok(state.allCurrentHistorySelected)
  assert.deepEqual(state.selectedHistory.map(row => row.id), ['a', 'b'])
  state.historyPage = 2
  await state.loadHistory()
  state.toggleCurrentHistoryPage()
  assert.deepEqual(state.selectedHistory.map(row => row.id), ['a', 'b', 'c'])
  state.toggleCurrentHistoryPage()
  assert.deepEqual(state.selectedHistory.map(row => row.id), ['a', 'b'])
  state.historyQuery = '剧集'
  state.historyPresenceFilter = 'missing'
  state.historyResultFilter = 'legacy'
  await vue.nextTick()
  await state.loadHistory()
  assert.equal(state.selectedHistoryCount, 0)
  assert.deepEqual(client.gets.at(-1)[1], {
    page: 1, page_size: state.historyPageSize, query: '剧集', presence_filter: 'missing', result_filter: 'legacy', fresh: false,
  })
})

test('批次上限按不同历史身份计数，全选超限保留先前条目且拒绝超量请求', async t => {
  const items = Array.from({ length: HISTORY_SELECTION_LIMIT + 1 }, (_, index) => historyItem(String(index)))
  const client = host({ history: () => page(...items.slice(-2)) })
  const state = workspace(t, client)
  for (const item of items.slice(0, -2)) state.toggleHistorySelection(item, true)
  await state.loadHistory()
  assert.equal(state.toggleCurrentHistoryPage(), false)
  assert.equal(state.selectedHistoryCount, HISTORY_SELECTION_LIMIT)
  assert.equal(state.selectedHistory[0].id, '0')
  assert.match(state.historySelectionError, /最多选择/)
  assert.equal(state.toggleHistorySelection(items.at(-1), true), false)
  assert.ok(state.toggleHistorySelection(items[0], true))
  assert.equal(await state.deleteHistoryBatch(items), null)
  assert.match(state.errors.historyDelete, /最多删除/)
  assert.deepEqual(client.posts, [])
})

test('批量删除去重并按提交顺序对齐乱序回执，部分成功仅移除已删除和已不存在项', async t => {
  const items = ['a', 'b', 'c', 'd', 'e'].map(id => historyItem(id))
  const pending = Promise.withResolvers()
  const client = host({ history: () => page(...items), delete_history_batch: () => pending.promise })
  const state = workspace(t, client)
  await state.loadHistory()
  state.toggleCurrentHistoryPage()
  const deleting = state.deleteHistoryBatch([...state.selectedHistory, items[0]])
  assert.equal(await state.deleteHistory(items[0]), null)
  assert.equal(state.toggleCurrentHistoryPage(), false)
  assert.equal(state.setTorrentPagination({ page: 1, pageSize: 50 }), false)
  pending.resolve({ results: [
    { history_id: 'e', status: 'failed', message: '保存失败' },
    { history_id: 'c', status: 'conflict', presence: historyItem('c', { delete_signature: '新签名' }).presence },
    { history_id: 'd', status: 'busy', presence: historyItem('d', { state: 'busy', can_delete: false }).presence },
    { history_id: 'b', status: 'not_found' }, { history_id: 'a', status: 'deleted' },
  ] })
  await deleting
  assert.deepEqual(client.posts, [['delete_history_batch', {
    items: items.map(item => ({ history_id: item.id, delete_signature: item.presence.delete_signature })), confirmed: true,
  }]])
  assert.deepEqual(state.historyDeleteResults.map(row => row.status), ['deleted', 'not_found', 'conflict', 'busy', 'failed'])
  assert.equal(state.history.total, 3)
  assert.deepEqual(state.history.items.map(row => row.id), ['c', 'd', 'e'])
  assert.deepEqual(state.selectedHistory.map(row => row.id), ['c', 'd', 'e'])
  assert.equal(state.selectedHistory[0].delete_signature, '新签名')
  assert.equal(state.selectedHistory[2].selection_message, '保存失败')
  assert.ok(state.selectedHistory.every(row => row.requires_confirmation))
  assert.equal(state.selectedHistoryReady, false)
})

test('逐项回执缺失时锁定未知记录，重选和重发均被阻止，显式核验后使用新签名', async t => {
  const item = historyItem('a')
  const checked = historyItem('a', { delete_signature: '重建后签名' })
  let found = false
  const client = host({
    history: () => page(item),
    delete_history_batch: () => ({ results: [{ history_id: '其他', status: 'deleted' }] }),
    history_lookup: () => ({ results: found ? [{ history_id: 'a', status: 'found', item: checked }] : [] }),
  })
  const state = workspace(t, client)
  await state.loadHistory()
  await state.deleteHistory(item)
  assert.equal(state.historyDeleteResults[0].status, 'unknown')
  assert.ok(state.history.items[0].deletion_unknown)
  assert.equal(state.toggleHistorySelection(item, true), false)
  assert.equal(await state.deleteHistory(item), null)
  await state.verifyHistorySelection()
  assert.match(state.errors.historyLookup, /缺失/)
  assert.equal(state.selectedHistoryReady, false)
  found = true
  await state.verifyHistorySelection()
  assert.ok(state.selectedHistoryReady)
  assert.equal(state.selectedHistory[0].delete_signature, '重建后签名')
  assert.ok(state.selectedHistory[0].requires_confirmation)
  assert.equal(state.history.items[0].deletion_unknown, false)
  assert.deepEqual(client.posts.map(([name]) => name), ['delete_history_batch', 'history_lookup', 'history_lookup'])
  assert.deepEqual(client.posts.at(-1)[1], { history_ids: ['a'] })
})

test('删除响应丢失后保留选择，刷新已反映删除时按 ID 核验不能再次扣减总数', async t => {
  const first = historyItem('a')
  const retained = historyItem('b')
  let removed = false
  const client = host({
    history: () => removed ? page(retained) : page(first, retained),
    delete_history_batch() { removed = true; throw new Error('响应丢失') },
    history_lookup: () => ({ results: [{ history_id: 'a', status: 'not_found' }] }),
  })
  const state = workspace(t, client)
  await state.loadHistory()
  await state.deleteHistory(first)
  assert.equal(state.selectedHistory[0].verification, 'unknown')
  assert.equal(state.history.total, 2)
  await state.refreshHistory()
  assert.equal(state.history.total, 1)
  await state.verifyHistorySelection()
  assert.equal(state.history.total, 1)
  assert.equal(state.history.items[0].id, 'b')
  assert.equal(state.selectedHistoryCount, 0)
  assert.deepEqual(client.posts.map(([name]) => name), ['delete_history_batch', 'history_lookup'])
})

test('删除末页唯一记录后只补读上一页，旧请求晚到不能复活记录，保留当前筛选', async t => {
  const late = Promise.withResolvers()
  const item = historyItem('末页')
  let signal
  const client = host({
    history: ({ page: current }, historySignal) => {
      if (current === 1) return { items: [historyItem('首页')], total: 20 }
      if (signal) return late.promise
      signal = historySignal
      return { items: [item], total: 21 }
    },
    delete_history_batch: () => ({ results: [{ history_id: item.id, status: 'deleted' }] }),
  })
  const state = workspace(t, client)
  state.historyQuery = '电影'
  state.historyPresenceFilter = 'transferred'
  state.historyResultFilter = 'legacy'
  await vue.nextTick()
  state.historyPage = 2
  await state.loadHistory()
  const loading = state.loadHistory()
  await state.deleteHistory(item)
  late.resolve({ items: [item], total: 21 })
  await loading
  assert.equal(state.historyPage, 1)
  assert.equal(state.history.items[0].id, '首页')
  assert.equal(state.history.total, 20)
  assert.deepEqual(client.gets.map(([name, params]) => [name, params.page]), [['history', 2], ['history', 2], ['history', 1]])
  assert.deepEqual(client.gets.at(-1)[1], {
    page: 1, page_size: state.historyPageSize, query: '电影', presence_filter: 'transferred', result_filter: 'legacy', fresh: false,
  })
})

test('删除关联备份后立即撤销预览和相关选择的资格，按需刷新转种目标详情和列表', async t => {
  const source = historyItem('源', { locations: [target] })
  const linked = historyItem('关联')
  let processed = true
  const client = host({
    history: () => page(source, linked),
    torrent_detail: () => ({ ...detail('a'), processed }),
    delete_history_batch: () => ({ results: [{ history_id: '源', status: 'deleted' }], invalidated_history_ids: ['关联'] }),
    history_lookup: () => ({ results: [{ history_id: '关联', status: 'found', item: linked }] }),
  })
  const state = await select(t, client)
  await state.loadHistory()
  state.toggleCurrentHistoryPage()
  await state.generatePreview()
  client.gets.length = 0
  await state.deleteHistory(source)
  assert.equal(state.canExecute, false)
  assert.ok(state.detailStale && state.torrentsStale)
  assert.ok(state.history.items[0].history_stale)
  assert.equal(state.selectedHistoryReady, false)
  assert.equal(await state.deleteHistory(linked), null)
  assert.deepEqual(client.gets, [])
  processed = false
  await state.generatePreview()
  assert.equal(state.detail.processed, false)
  assert.equal(state.detailStale, false)
  assert.ok(state.torrentsStale)
  await state.ensureTorrentsFresh()
  await state.ensureTorrentsFresh()
  assert.deepEqual(client.gets.map(([method]) => method), ['torrent_detail', 'torrents'])
  assert.equal(state.torrentsStale, false)
  const checked = await state.refreshHistoryItem(linked)
  assert.equal(checked.id, '关联')
  assert.ok(state.selectedHistoryReady)
})
