import assert from 'node:assert/strict'
import { after, test } from 'node:test'
import { setImmediate as flush } from 'node:timers/promises'
import { loadFrontend } from '../../frontend.mjs'

const { load, vue, close } = await loadFrontend('subscribecal')
after(close)
const { useSchedule } = await load('/src/composables/useSchedule.ts')
const { usePluginHost } = await load('/src/composables/usePluginHost.ts')
const { default: Config } = await load('/src/components/Config.vue')
const { default: Dashboard } = await load('/src/components/Dashboard.vue')
const { default: AppPage } = await load('/src/components/AppPage.vue')

// 只挂载 setup 和生命周期，注释节点足以让 Vue 处理 KeepAlive 的移入、移出。
const renderer = vue.createRenderer({
  createElement: () => ({}),
  createComment: text => ({ text }),
  insert(node, parent) { node.parent = parent },
  remove(node) { delete node.parent },
  parentNode: node => node.parent,
  nextSibling: () => null,
})

function mount(t, component, props = {}, { hash = '', provide = {}, keepAlive = false } = {}) {
  const tz = process.env.TZ
  process.env.TZ = 'UTC'
  t.mock.timers.enable({ apis: ['Date', 'setInterval', 'setTimeout'], now: Date.UTC(2025, 0, 10, 12) })
  const location = new URL(`https://calendar.example/?view=overview${hash}`)
  location.replace = target => { location.hash = target }
  const browser = {
    window: Object.assign(new EventTarget(), { location, setTimeout, clearTimeout }),
    document: Object.assign(new EventTarget(), { hidden: false }),
    requestAnimationFrame: callback => setTimeout(callback, 16),
    cancelAnimationFrame: clearTimeout,
    ResizeObserver: class {
      elements = new Set()
      observe(element) { this.elements.add(element) }
      disconnect() { this.elements.clear() }
    },
  }
  const previous = Object.fromEntries(Object.keys(browser).map(key => [key, Object.getOwnPropertyDescriptor(globalThis, key)]))
  Object.assign(globalThis, browser)
  const route = vue.reactive({ fullPath: location.hash })
  const shown = vue.ref(true)
  let state
  const root = {
    props: component.props,
    emits: component.emits,
    setup(props, context) {
      state = component.setup(props, context)
      return () => null
    },
  }
  const app = keepAlive ? renderer.createApp({
    render: () => vue.h(vue.KeepAlive, null, { default: () => shown.value ? vue.h(root, props) : null }),
  }) : renderer.createApp(root, props)
  app.provide(vue.ssrContextKey, {})
  for (const [key, value] of Object.entries(provide)) app.provide(key, value)
  app.config.globalProperties.$route = route
  let mounted = false
  function unmount() {
    if (mounted) app.unmount()
    mounted = false
  }
  t.after(() => {
    unmount()
    for (const key of Object.keys(browser)) {
      if (previous[key]) Object.defineProperty(globalThis, key, previous[key])
      else delete globalThis[key]
    }
    if (tz === undefined) delete process.env.TZ
    else process.env.TZ = tz
  })
  app.mount({})
  mounted = true
  return { state, location, route, shown, unmount }
}

// 每个请求独立完成，取消后仍可模拟晚到的响应。
function requests() {
  const calls = []
  function send(path, body, options) {
    return new Promise((resolve, reject) => calls.push({ path, body, ...options, resolve, reject }))
  }
  return {
    api: { get: (path, options) => send(path, undefined, options), post: send },
    calls,
    take() {
      assert.ok(calls.length, '应有未处理的宿主请求')
      return calls.shift()
    },
  }
}

function calendar(t, options) {
  const client = requests()
  const host = { pluginId: vue.ref('日历/A'), api: vue.shallowRef(client.api) }
  const allowed = vue.ref(true)
  const mounted = mount(t, { setup: () => useSchedule(host, { allowRefresh: () => allowed.value }) }, {}, options)
  return { ...mounted, ...client, host, allowed }
}

function visibility(hidden) {
  document.hidden = hidden
  document.dispatchEvent(new Event('visibilitychange'))
}

function event(overrides) {
  return { id: 1, summary: '星海', dtstart: '20250110T130000Z', ...overrides }
}

function pending(overrides) {
  return event({ uid: 'star', season: 2, episode: 3, enrichment_key: 'a', metadata_pending: true,
    library_pending: true, title: '快照', original_title: 'Snapshot', genres: ['剧情'], library_state: 'none',
    dtend: '20250110T134500Z', poster: 'cache://poster', backdrop: 'cache://backdrop', ...overrides })
}

function result(overrides) {
  return { id: 1, key: 'a', valid: true, season: 2, title: ' 新片名 ', original_title: 'New',
    genres: [' 科幻', '科幻', ' '], library_states: { 3: 'complete' },
    metadata_pending: false, library_pending: false, ...overrides }
}

test('扩展失败保留已确认日程，重试合并原窗口，刷新重试则替换快照', async t => {
  const { state, take } = calendar(t)
  const initial = take()
  assert.equal(initial.path, 'plugin/%E6%97%A5%E5%8E%86%2FA/events')
  assert.deepEqual(initial.params, { before_days: 9, after_days: 16 })
  initial.resolve([event(), event({ dtstart: '20250125T130000Z' })])
  await flush()
  const extension = state.loadMore()
  const failed = take()
  assert.equal(await state.loadMore(), false)
  failed.reject(new Error('扩展失败'))
  assert.equal(await extension, false)
  assert.equal(state.error.value, '扩展失败')
  assert.deepEqual(state.range.value, { start: '2025-01-03', end: '2025-01-24' })
  assert.deepEqual(state.events.value.map(e => e.date), ['2025-01-10'])
  const retry = state.retry()
  const again = take()
  assert.deepEqual(again.params, failed.params)
  again.resolve([event({ dtstart: '20250125T130000Z' })])
  assert.equal(await retry, true)
  assert.deepEqual(state.groups.value.map(group => group.date), ['2025-01-10', '2025-01-25'])
  const refresh = state.refresh()
  take().resolve([event({ library_pending: 'false' })])
  assert.equal(await refresh, false)
  assert.match(state.error.value, /日程响应格式无效/)
  const replace = state.retry()
  take().resolve([event({ summary: '重排' })])
  assert.equal(await replace, true)
  assert.deepEqual(state.events.value.map(e => e.title), ['重排'])
  assert.equal(state.error.value, '')
})

test('首次失败后重试继续查找下一次更新，自动查询止于 90 天，仍允许手动翻页', async t => {
  const { state, take, calls } = calendar(t)
  take().reject(new Error('加载失败'))
  await flush()
  const search = state.retry()
  for (const end of [14, 28, 42, 56, 70, 84, 90]) {
    const request = take()
    assert.equal(request.params.after_days, end + 2)
    request.resolve([])
    await flush()
  }
  assert.equal(calls.length, 0)
  assert.equal(await search, true)
  assert.equal(state.range.value.end, '2025-04-10')
  const more = state.loadMore()
  take().resolve([event({ dtstart: '20250411T130000Z' })])
  assert.equal(await more, true)
  assert.equal(state.upcoming.value.date, '2025-04-11')
})

test('切换实例立即清空旧数据，旧请求、禁止刷新和卸载期间的结果均不得回写', async t => {
  const { state, host, allowed, take, unmount } = calendar(t)
  take().resolve([event()])
  await flush()
  const old = state.refresh()
  const stale = take()
  host.pluginId.value = 'B'
  assert.equal(stale.signal.aborted, true)
  assert.deepEqual(state.events.value, [])
  const replacement = take()
  assert.equal(replacement.path, 'plugin/B/events')
  replacement.resolve([event({ summary: '新账户' })])
  await flush()
  stale.resolve([event()])
  assert.equal(await old, false)
  assert.equal(state.events.value[0].title, '新账户')
  allowed.value = false
  assert.equal(await state.refresh(), false)
  allowed.value = true
  const resumed = take()
  unmount()
  assert.equal(resumed.signal.aborted, true)
  resumed.resolve([event()])
  await flush()
  assert.equal(state.events.value[0].title, '新账户')
})

test('页面隐藏期间暂停刷新，恢复时更新过期快照并继续寻找下一次播出', async t => {
  const { state, take, calls } = calendar(t)
  take().resolve([event()])
  await flush()
  visibility(true)
  t.mock.timers.tick(30 * 60000)
  assert.equal(calls.length, 0)
  visibility(false)
  take().resolve([])
  await flush()
  take().resolve([event({ dtstart: '20250207T150000Z' })])
  await flush()
  assert.equal(state.upcoming.value.date, '2025-02-07')
  assert.equal(calls.length, 0)
})

test('同订阅多集只补充一次，元数据与媒体库分别完成，保留卡片、时间和海报', async t => {
  const { state, take, calls } = calendar(t)
  take().resolve([pending(), pending({ uid: 'four', episode: 4 })])
  await flush()
  const poll = take()
  assert.equal(poll.path, 'plugin/%E6%97%A5%E5%8E%86%2FA/subscriptions/enrichment')
  assert.deepEqual(poll.body, { subscriptions: [{ id: 1, key: 'a' }], refresh_library: false })
  assert.equal(state.loading.value, false)
  const [card, fourth] = state.events.value
  const before = { ...card }
  poll.resolve([result({ title: null, original_title: null, genres: [], metadata_pending: true,
    library_states: {}, library_pending: true })])
  await flush()
  assert.deepEqual({ ...card }, before)
  t.mock.timers.tick(1000)
  take().resolve([result({ library_states: {}, library_pending: true })])
  await flush()
  assert.equal(card.library_state, 'none')
  assert.equal(card.metadata_pending, false)
  assert.equal(card.title, '新片名')
  t.mock.timers.tick(2000)
  take().resolve([result()])
  await flush()
  assert.equal(state.events.value[0], card)
  assert.deepEqual({ ...card }, { ...before, title: '新片名', original_title: 'New', genres: ['科幻'],
    library_state: 'complete', library_pending: false, metadata_pending: false })
  assert.equal(fourth.library_state, 'unknown')
  t.mock.timers.tick(10000)
  assert.equal(calls.length, 0)
})

test('手动刷新只对新旧身份合并强制刷新一次，后续轮询只带未完成目标且退避有上限', async t => {
  const { state, take, calls } = calendar(t)
  take().resolve([event({ enrichment_key: 'a' })])
  await flush()
  const manual = state.refresh()
  take().resolve([event({ id: 2, season: 2, episode: 3, enrichment_key: 'b', library_state: 'complete' })])
  assert.equal(await manual, true)
  const forced = take()
  const target = { id: 2, key: 'b' }
  assert.deepEqual(forced.body, { subscriptions: [{ id: 1, key: 'a' }, target], refresh_library: true })
  const waiting = result({ ...target, library_pending: true, library_states: {} })
  forced.resolve([waiting, { id: 1, key: 'a', valid: false, library_pending: false, metadata_pending: false }])
  await flush()
  for (const delay of [1000, 2000, 4000, 5000, 5000]) {
    t.mock.timers.tick(delay - 1)
    assert.equal(calls.length, 0)
    assert.equal(state.events.value[0].library_state, 'complete')
    t.mock.timers.tick(1)
    const poll = take()
    assert.deepEqual(poll.body, { subscriptions: [target], refresh_library: false })
    poll.resolve([waiting])
    await flush()
  }
  visibility(true)
  t.mock.timers.tick(5000)
  assert.equal(calls.length, 0)
  visibility(false)
  take().resolve([result({ ...target, library_states: {} })])
  await flush()
  assert.equal(state.events.value[0].library_state, 'unknown')
})

test('扩展范围撤销旧富化，迟到响应不能污染新身份，失效身份只结束等待', async t => {
  const { state, take } = calendar(t)
  take().resolve([pending()])
  await flush()
  const stale = take()
  const more = state.loadMore()
  assert.equal(stale.signal.aborted, true)
  take().resolve([pending({ enrichment_key: 'b', title: '新身份' })])
  assert.equal(await more, true)
  const current = take()
  assert.deepEqual(current.body.subscriptions, [{ id: 1, key: 'b' }])
  stale.resolve([result({ title: '旧身份' })])
  current.resolve([{ id: 1, key: 'b', valid: false, metadata_pending: false, library_pending: false }])
  await flush()
  const [item] = state.events.value
  assert.equal(item.title, '新身份')
  assert.equal(item.library_state, 'none')
  assert.equal(item.library_pending, false)
  assert.equal(item.metadata_pending, false)
})

test('切换 API 后旧富化不能覆盖同键新数据，隐藏和缓存停用时取消请求，恢复不重复强制刷新', async t => {
  const { state, take, host, shown, unmount } = calendar(t, { keepAlive: true })
  take().resolve([pending()])
  await flush()
  const stale = take()
  const client = requests()
  host.api.value = client.api
  assert.equal(stale.signal.aborted, true)
  client.take().resolve([pending({ title: '切换后' })])
  await flush()
  const replaced = client.take()
  const refresh = state.refresh()
  assert.equal(replaced.signal.aborted, true)
  client.take().resolve([pending({ title: '切换后' })])
  await refresh
  const forced = client.take()
  assert.equal(forced.body.refresh_library, true)
  visibility(true)
  assert.equal(forced.signal.aborted, true)
  visibility(false)
  const visible = client.take()
  assert.equal(visible.body.refresh_library, false)
  shown.value = false
  await vue.nextTick()
  assert.equal(visible.signal.aborted, true)
  shown.value = true
  await vue.nextTick()
  const active = client.take()
  assert.equal(active.body.refresh_library, false)
  for (const request of [stale, replaced, forced, visible]) request.resolve([result()])
  await flush()
  assert.equal(state.events.value[0].title, '切换后')
  unmount()
  assert.equal(active.signal.aborted, true)
  active.resolve([result()])
  await flush()
  assert.equal(state.events.value[0].library_state, 'none')
})

test('错配、重复或非法富化结果整批拒绝，保留快照并停止自动重试', async t => {
  const { state, take, calls } = calendar(t)
  const other = pending({ id: 2, uid: 'second', enrichment_key: 'b' })
  for (const response of [
    [result(), result({ id: 2, key: 'wrong' })],
    [result(), result()],
    [result(), result({ id: 2, key: 'b', library_states: { 3: 'invalid' } })],
  ]) {
    if (state.error.value) void state.refresh()
    take().resolve([pending(), other])
    await flush()
    take().resolve(response)
    await flush()
    assert.match(state.error.value, /补充响应/)
    assert.deepEqual(state.events.value.map(e => e.title), ['快照', '快照'])
    visibility(true)
    visibility(false)
    t.mock.timers.tick(6000)
    assert.equal(calls.length, 0)
  }
})

test('宿主显式 API 和实例优先，支持 SDK 导航、取消与错误，能力缺失时沿用旧弹窗', async t => {
  const calls = []
  const dialog = t.mock.fn()
  const sdk = {
    apiVersion: 1, context: { pluginId: 'SDK' }, api: requests().api,
    supports: name => ['navigation', 'ui.toast'].includes(name), ui: { toast: { error: t.mock.fn() } },
    navigation: {
      push(target) { calls.push(target); return { success: false, code: 'CANCELLED' } },
      replace(target) { calls.push(target); return { success: false, message: '无法访问' } },
    },
  }
  const props = vue.shallowReactive({ pluginId: 'A/B', api: requests().api })
  const { state: host } = mount(t, { setup: () => usePluginHost(props) }, {}, {
    provide: { 'moviepilot:sdk': sdk, 'moviepilot:dialog': dialog },
  })
  assert.equal(host.api.value, props.api)
  assert.equal(host.dialog.value, dialog)
  assert.equal(host.toast.value, sdk.ui.toast)
  await host.openApp('2025-01-13')
  props.pluginId = props.api = undefined
  assert.equal(host.api.value, sdk.api)
  await assert.rejects(host.navigate({ view: 'overview' }, true), /无法访问/)
  assert.deepEqual(calls, [
    { path: '/plugin-app/A%2FB/main', query: { date: '2025-01-13', view: 'day' } },
    { path: '/plugin-app/SDK/main', query: { view: 'overview' } },
  ])
})

test('不可用的 SDK 回退到哈希路由，响应路由器、浏览历史和查询串，卸载后不再同步', async t => {
  const props = { hostSdk: { context: { pluginId: 'invalid' }, supports: () => true } }
  const { state: host, route, location, unmount } = mount(t, { setup: () => usePluginHost(props) })
  assert.deepEqual(host.routeQuery.value, { view: 'overview' })
  await host.openApp('2025-01-12')
  assert.equal(location.hash, '#/plugin-app/SubscribeCal/main?date=2025-01-12&view=day')
  assert.equal(host.appHref('2025-01-12'), location.hash)
  location.hash = '#/calendar?date=2025-01-14&view=day'
  route.fullPath = location.hash
  await vue.nextTick()
  assert.equal(host.routeQuery.value.date, '2025-01-14')
  location.hash = '#/calendar?date=2025-01-15'
  window.dispatchEvent(new Event('popstate'))
  assert.equal(host.routeQuery.value.date, '2025-01-15')
  await host.navigate({ view: 'overview' }, true)
  assert.equal(location.hash, '#/plugin-app/SubscribeCal/main?view=overview')
  unmount()
  location.hash = '#/calendar?date=2025-01-16'
  window.dispatchEvent(new Event('hashchange'))
  assert.deepEqual(host.routeQuery.value, { view: 'overview' })
})

test('配置分段读取订阅地址与权限，切换只读 Gist 地址，保存时剔除旧字段且不污染初值', async t => {
  const { api, take } = requests()
  const saved = []
  const initialConfig = { calname: '我的日历', enabled: true, gist_enabled: true, dashboard_size: 8 }
  const { state } = mount(t, Config, { api, pluginId: 'A/B', initialConfig, onSave: data => saved.push(data) })
  const status = take()
  assert.equal(status.path, 'plugin/A%2FB/config/status')
  assert.deepEqual(status.params, { domain: 'https://calendar.example', check_gist: true })
  const config = JSON.stringify({ type: 'config', data: {
    public_domain: 'my.example', public_url: 'https://my.example/calendar.ics', gist_url: 'https://gist.example/old',
  } })
  const gist = JSON.stringify({ type: 'gist', data: { available: false, message: '需要权限' } })
  const progress = responseText => status.onDownloadProgress({ event: { target: { responseText } } })
  progress(config.slice(0, 20))
  assert.equal(state.selectedUrl.value, '')
  progress(`${config}\n${gist.slice(0, 12)}`)
  assert.equal(state.selectedUrl.value, 'https://my.example/calendar.ics')
  assert.equal(state.gistStatus.loaded, false)
  status.resolve(`${config}\n${gist}`)
  await flush()
  assert.equal(state.gistUnavailableMessage.value, '需要权限')
  state.linkInputValue.value = 'custom.example'
  state.onGistEnabledChange(true)
  const recheck = take()
  recheck.resolve(`${config}\n${JSON.stringify({ type: 'gist', data: { available: true } })}`)
  await flush()
  assert.equal(state.linkInputValue.value, 'custom.example')
  assert.equal(state.gistUnavailableMessage.value, '')
  state.linkType.value = 'gist'
  state.linkInputValue.value = '禁止覆盖'
  assert.equal(state.selectedUrl.value, 'https://gist.example/old')
  const sync = state.syncGist()
  take().resolve({ success: true, data: 'https://gist.example/new' })
  await sync
  state.submitConfig()
  state.resetForm()
  assert.equal(saved[0].gist_url, 'https://gist.example/new')
  assert.equal(saved[0].calname, '我的日历')
  assert.ok(!('dashboard_size' in saved[0]))
  assert.ok(!('gist_url' in initialConfig))
  assert.equal(state.selectedUrl.value, '')
})

test('仪表盘优先展示今日待播、未定、已播，按剩余位置折叠，今日为空时切换下一更新日', async t => {
  const { api, take } = requests()
  const { state } = mount(t, Dashboard, { api })
  const future = event({ dtstart: '20250113T120000Z', summary: '下周' })
  take().resolve([
    event({ summary: '已播', dtstart: '20250110T100000Z' }), event({ summary: '待播' }), future,
    event({ summary: '未定', id: 2, dtstart: '20250110T000000Z' }),
  ])
  await flush()
  state.capacity.value = 2
  assert.equal(state.countLabel.value, '2 部 · 3 个事件')
  assert.deepEqual(state.visible.value.map(e => e.title), ['待播', '未定'])
  assert.equal(state.footerLabel.value, '另有 1 个事件')
  const refresh = state.schedule.refresh()
  take().resolve([future])
  await refresh
  assert.equal(state.dateLabel.value, '下一次 · 2025-01-13 · 3 天后')
  assert.deepEqual(state.visible.value.map(e => e.title), ['下周'])
})

test('完整日程等待首次请求后扩展深链日期，切换总览时按标题和播出状态共同筛选', async t => {
  const { api, take, calls } = requests()
  const { state, location } = mount(t, AppPage, { api }, { hash: '#/calendar?date=2025-02-01&view=day' })
  const initial = take()
  await vue.nextTick()
  assert.equal(initial.signal.aborted, false)
  assert.equal(calls.length, 0)
  initial.resolve([
    event({ summary: 'Cosmos', dtstart: '20250109T130000Z' }), event({ summary: 'COSMOS' }),
    event({ summary: '月亮', dtstart: '20250116T170000Z' }), event({ dtstart: '20250117T130000Z' }),
  ])
  await flush()
  const extension = take()
  assert.equal(extension.params.after_days, 24)
  extension.resolve([event({ summary: '二月', dtstart: '20250201T090000Z' })])
  await flush()
  assert.deepEqual(state.visibleEvents.value.map(e => e.title), ['二月'])
  await state.navigate()
  assert.equal(state.heading.value, '近期总览')
  state.searchQuery.value = ' cosmos '
  state.broadcastFilter.value = 'pending'
  assert.deepEqual(state.visibleEvents.value.map(e => e.title), ['COSMOS'])
  assert.equal(state.overviewGroups.value[0].total, 1)
  assert.deepEqual(state.overviewGroups.value[0].items, [])
  state.clearFilters()
  assert.deepEqual(state.visibleEvents.value.map(e => e.title), ['Cosmos', 'COSMOS', '月亮'])
  location.hash = '#/calendar?date=2025-02-30&view=day'
  window.dispatchEvent(new Event('hashchange'))
  assert.equal(state.heading.value, '今日放送')
  assert.equal(state.nextScheduledDay.value.date, '2025-01-16')
})
