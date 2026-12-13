import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { flushPromises, mount } from '@vue/test-utils'
import { createVuetify } from 'vuetify'
import * as components from 'vuetify/components'
import * as directives from 'vuetify/directives'
import RuntimePanel from '../../../../frontend.v3/curetmdbanime/src/components/RuntimePanel.vue'
import UpstreamMonitor from '../../../../frontend.v3/curetmdbanime/src/components/UpstreamMonitor.vue'
import { formatUpstreamTime, type Status, type UpstreamHistory, type UpstreamProbe, type UpstreamSample, type UpstreamState } from '../../../../frontend.v3/curetmdbanime/src/api'

vi.stubGlobal('ResizeObserver', class { observe() {} unobserve() {} disconnect() {} })
vi.stubGlobal('IntersectionObserver', class { observe() {} unobserve() {} disconnect() {} })
beforeEach(() => {
 window.matchMedia = vi.fn().mockImplementation(() => ({ matches: false, addEventListener() {}, removeEventListener() {} }))
})
const wrappers: any[] = []
const global = () => ({ plugins: [createVuetify({ components, directives })] })
afterEach(() => {
 wrappers.splice(0).forEach(wrapper => wrapper.unmount())
 vi.useRealTimers()
 vi.restoreAllMocks()
})

function makeHistory(): UpstreamHistory {
 const current = Math.floor(1_700_000_000 / 1800) * 1800
 const start = current - 47 * 1800
 const items = ['tmdb', 'tvdb', 'bangumi'].map(name => {
  const samples: UpstreamSample[] = Array.from({ length: 48 }, (_, index) => {
   const state: UpstreamState = index === 44 ? 'available' : index === 45 ? 'degraded' : index === 46 ? 'failed' : 'unknown'
   const checked = index >= 44
   return {
    name, state, slot_start: start + index * 1800, slot_end: start + (index + 1) * 1800,
    checked_at: checked ? start + index * 1800 + 30 : null,
    reachable: state === 'unknown' ? null : state !== 'failed',
    available: state === 'unknown' ? null : state === 'available',
    status_code: state === 'unknown' ? null : state === 'available' ? 200 : state === 'degraded' ? 401 : 0,
    latency_ms: state === 'unknown' ? null : state === 'available' ? 100 : state === 'degraded' ? 300 : 5000,
    message: state === 'failed' ? 'connection failed or timed out' : checked && state === 'unknown' ? 'management temporarily unavailable' : checked ? 'automatic result' : '此时段未采样',
   }
  })
  return { name, latest: samples[47], samples, stats: {
   sample_count: 3, reachable_count: 2, reachability_percent: 66.67,
   latency_sample_count: 2, avg_latency_ms: 200, p90_latency_ms: 300,
  } }
 })
 return {
  interval_seconds: 1800, window_hours: 24, window_start: start, window_end: current + 1800,
  generated_at: current + 40, checked_at: current + 30, monitoring: true, message: '', items,
 }
}

function emptyHistory(): UpstreamHistory {
 const data = makeHistory()
 data.checked_at = null
 for (const row of data.items) {
  row.latest = null
  row.stats = { sample_count: 0, reachable_count: 0, reachability_percent: null, latency_sample_count: 0, avg_latency_ms: null, p90_latency_ms: null }
  row.samples = row.samples.map(sample => ({ ...sample, state: 'unknown', checked_at: null, reachable: null, available: null, status_code: null, latency_ms: null, message: '此时段未采样' }))
 }
 return data
}

function createClient() {
 const state = {
  history: makeHistory(), failHistory: false, failManual: '' as '' | 'probe' | 'upstreams',
  manual: { checked_at: '2025-01-01T00:00:00Z', items: [{ name: 'tmdb', reachable: true, available: true, status_code: 200, latency_ms: 9000, message: 'manual-only-result' }] } as UpstreamProbe,
  status: {
   state: 'running', error: '', mode: 'local', address: 'http://127.0.0.1:8632', pid: null,
   installed_version: 'dev', required_version: '1.4.0', binary_exists: true,
   health: { version: 'dev', status: 'healthy', capabilities: { upstreams: true } },
   busy: false, controllable: true, enabled: true, patched: true,
  } as Status,
 }
 const api = {
  openLogStream: vi.fn(),
  get: vi.fn(async (path: string) => {
   if (path === 'status') return state.status
   if (path === 'upstreams/history') {
    if (state.failHistory) throw new Error('history unavailable')
    return JSON.parse(JSON.stringify(state.history))
   }
   if (path === 'upstreams') {
    if (state.failManual === 'upstreams') throw new Error('manual upstream failed')
    return JSON.parse(JSON.stringify(state.manual))
   }
   throw new Error(`unexpected GET ${path}`)
  }),
  post: vi.fn(async (path: string) => {
   if (path !== 'probe') throw new Error(`unexpected POST ${path}`)
   if (state.failManual === 'probe') throw new Error('manual probe failed')
   return { health: state.status.health }
  }),
 }
 return { api, state }
}

const callsTo = (api: ReturnType<typeof createClient>['api'], path: string) => api.get.mock.calls.filter(([value]) => value === path)
function mountMonitor(history: UpstreamHistory | null = makeHistory(), mobile = false) {
 const wrapper = mount(UpstreamMonitor, { props: { history, loading: false, error: '', mobile }, global: global() })
 wrappers.push(wrapper)
 return wrapper
}
function mountRuntime(api: ReturnType<typeof createClient>['api']) {
 const wrapper = mount(RuntimePanel, { props: { api, dirty: false }, global: global() })
 wrappers.push(wrapper)
 return wrapper
}
const button = (wrapper: any, label: string) => wrapper.findAll('button').find((item: any) => item.text() === label)!
const automaticView = (chart: any) => ({
 history: JSON.parse(JSON.stringify(chart.props('history'))),
 rows: chart.findAll('.ct-upstream-history').map((row: any) => ({
  name: row.attributes('data-upstream'),
  latest: row.find('.ct-upstream-auto').html(),
  stats: row.find('.ct-upstream-stats').html(),
  track: row.find('.ct-upstream-track').exists() ? row.find('.ct-upstream-track').html() : null,
 })),
})


describe('automatic upstream history chart', () => {
 it('renders three compact rows, 48 chronological bars and actual response latency metrics', () => {
  const wrapper = mountMonitor()
  expect(wrapper.findAll('.ct-upstream-history')).toHaveLength(3)
  for (const row of wrapper.findAll('.ct-upstream-history')) {
    expect(row.classes()).toEqual(expect.arrayContaining(['ct-upstream-history', 'app-surface', 'app-surface-static']))
    expect(row.element.tagName).toBe('ARTICLE')
    expect(row.element.parentElement).toBe(wrapper.element)
    expect(row.findAll('.app-surface')).toHaveLength(0)
    expect(row.findAll('.ct-upstream-cell')).toHaveLength(48)
    expect(row.findAll('.ct-upstream-cell').map(cell => Number(cell.attributes('data-slot')))).toEqual(
     wrapper.props('history')!.items.find(item => item.name === row.attributes('data-upstream'))!.samples.map(sample => sample.slot_start),
    )
    expect(row.findAll('.ct-upstream-cell--current')).toHaveLength(1)
    expect(row.find('.ct-upstream-cell--current').element).toBe(row.findAll('.ct-upstream-cell').at(-1)!.element)
   expect(row.findAll('.ct-upstream-cell').slice(-4).map(cell => cell.attributes('data-state'))).toEqual(['available', 'degraded', 'failed', 'unknown'])
   expect(row.findAll('.ct-upstream-cell').slice(-4).map(cell => cell.attributes('data-tone'))).toEqual(['normal', 'normal', 'failed', 'unknown'])
   expect(row.findAll('dt').map(value => value.text())).toEqual(['连通率', 'P90 延迟', '平均延迟'])
   expect(row.findAll('dd').map(value => value.text())).toEqual(['66.67%', '300.0 ms', '200.0 ms'])
  }
  expect(wrapper.classes()).not.toContain('app-surface')
  expect(wrapper.findAll('.app-surface')).toHaveLength(3)
  expect(wrapper.props('history')?.interval_seconds).toBe(1800)
  expect(wrapper.find('.ct-monitor-legend').findAll('span').map(item => item.classes()[0])).toEqual([
   'ct-upstream-tone--normal', 'ct-upstream-tone--slow', 'ct-upstream-tone--high-latency', 'ct-upstream-tone--failed', 'ct-upstream-tone--unknown',
  ])
  expect(wrapper.text()).toContain('> 1000 且 ≤ 3000 ms')
  expect(wrapper.text()).not.toMatch(/HTTP \d{3}|非 2xx/)
  expect(wrapper.text()).not.toContain('TTFT')
  expect(wrapper.findAll('.ct-upstream-history')[0].attributes('data-upstream')).toBe('tmdb')
  expect(wrapper.find('dt').attributes('title')).toContain('缺测/不可测不计入分母')
  expect(wrapper.text()).not.toContain('可用率')
 })

 it.each([
  { delay: 0, tone: 'normal', label: '响应正常' },
  { delay: 1000, tone: 'normal', label: '响应正常' },
  { delay: 1000.1, tone: 'slow', label: '响应偏慢' },
  { delay: 3000, tone: 'slow', label: '响应偏慢' },
  { delay: 3000.1, tone: 'high-latency', label: '高延迟' },
 ])('grades automatic bars and automatic/manual badges by latency ($delay ms), regardless of response code', async ({ delay, tone, label }) => {
  const wrapper = mountMonitor()
  const history = makeHistory()
  for (const code of [200, 401, 403, 429, 503]) {
   const item = { name: 'tmdb', reachable: true, available: code >= 200 && code < 300, status_code: code, latency_ms: delay, message: 'upstream reachable' }
   const sample: UpstreamSample = { ...history.items[0].samples[44], ...item, state: item.available ? 'available' : 'degraded' }
   const row = { ...history.items[0], samples: [sample], latest: sample, stats: {
    sample_count: 1, reachable_count: 1, reachability_percent: 100,
    latency_sample_count: 1, avg_latency_ms: delay, p90_latency_ms: delay,
   } }
   await wrapper.setProps({ history: { ...history, items: [row] }, manualAttempted: true, manualUpstreams: [item] })
   const tmdb = wrapper.find('[data-upstream="tmdb"]')
   expect(tmdb.find('dd').text()).toBe('100.00%')
   const cell = tmdb.find('.ct-upstream-cell')
   expect(cell.attributes('data-tone')).toBe(tone)
   expect(cell.classes()).toContain(`ct-upstream-tone--${tone}`)
   expect(cell.attributes('aria-label')).toContain(`连通性：${label}`)
   for (const selector of ['.ct-upstream-auto', '.ct-upstream-manual']) {
    expect(tmdb.find(selector).classes()).toContain(`ct-upstream-tone--${tone}`)
    expect(tmdb.find(`${selector} .ct-upstream-state`).text()).toBe(label)
   }
   expect(tmdb.find('.ct-upstream-manual-metrics').text()).toBe(`${delay} ms`)
   expect(tmdb.html()).not.toContain(`HTTP ${code}`)
  }
 })

 it.each([null, -1, Number.NaN, Number.POSITIVE_INFINITY])('uses gray and a dash for reachable samples without a valid latency (%s)', delay => {
  const history = makeHistory()
  for (const row of history.items) {
   const sample = { ...row.samples[45], latency_ms: delay }
   row.samples = [sample]
   row.latest = sample
   row.stats = { sample_count: 1, reachable_count: 1, reachability_percent: 100, latency_sample_count: 0, avg_latency_ms: null, p90_latency_ms: null }
  }
  const wrapper = mountMonitor(history)
  expect(wrapper.findAll('.ct-upstream-history').every(row => row.find('dd').text() === '100.00%')).toBe(true)
  expect(wrapper.findAll('.ct-upstream-cell').every(cell => cell.attributes('data-tone') === 'unknown' && cell.attributes('aria-label')?.includes('延迟：—'))).toBe(true)
  expect(wrapper.findAll('.ct-upstream-auto').every(item => item.classes().includes('ct-upstream-tone--unknown') && item.text() === '无有效延迟')).toBe(true)
 })

 it.each([0, 1000, 3001, null])('keeps actual connection failures red, even when the failure latency is %s', delay => {
  const history = makeHistory()
  for (const row of history.items) {
   const sample = { ...row.samples[46], latency_ms: delay }
   row.samples = [sample]
   row.latest = sample
   row.stats = { sample_count: 1, reachable_count: 0, reachability_percent: 0, latency_sample_count: 0, avg_latency_ms: null, p90_latency_ms: null }
  }
  const wrapper = mountMonitor(history)
  expect(wrapper.findAll('.ct-upstream-history').every(row => row.find('dd').text() === '0.00%')).toBe(true)
  expect(wrapper.findAll('.ct-upstream-cell').every(cell => cell.attributes('data-tone') === 'failed' && cell.classes().includes('ct-upstream-tone--failed'))).toBe(true)
  expect(wrapper.findAll('.ct-upstream-auto').every(item => item.classes().includes('ct-upstream-tone--failed') && item.text() === '连接失败')).toBe(true)
 })

 it('keeps unsampled and untestable cells gray even if a stale latency is present', () => {
  const history = makeHistory()
  for (const row of history.items) {
   row.samples = [
    { ...row.samples[44], checked_at: null, latency_ms: 100 },
    { ...row.samples[47], latency_ms: 100 },
   ]
   row.latest = row.samples[1]
  }
  const wrapper = mountMonitor(history)
  expect(wrapper.findAll('.ct-upstream-cell').every(cell => cell.attributes('data-tone') === 'unknown')).toBe(true)
  const cells = wrapper.findAll('.ct-upstream-cell')
  expect(cells[0].attributes('aria-label')).toContain('连通性：未采样')
  expect(cells[1].attributes('aria-label')).toContain('连通性：无法探测')
 })

 it('uses gray gaps and dashes instead of fabricated uptime or latency for empty history', () => {
  const wrapper = mountMonitor(emptyHistory())
  expect(wrapper.text()).toContain('暂无自动监测记录')
  expect(wrapper.findAll('.ct-upstream-cell')).toHaveLength(144)
  expect(wrapper.findAll('.ct-upstream-cell').every(cell => cell.attributes('data-state') === 'unknown')).toBe(true)
  expect(wrapper.findAll('dd').every(value => value.text() === '—')).toBe(true)
  expect(wrapper.text()).not.toContain('0.00%')
  expect(wrapper.text()).not.toContain('100.00%')
 })

 it.each(['unloaded', 'missing-series'])('retains the three provider titles without inventing samples for %s history', async scenario => {
  const history = scenario === 'unloaded' ? null : { ...emptyHistory(), items: [] }
  const wrapper = mountMonitor(history)
  if (scenario === 'unloaded') await wrapper.setProps({ error: 'history unavailable' })
  expect(wrapper.findAll('.ct-upstream-history').map(row => row.attributes('data-upstream'))).toEqual(['tmdb', 'tvdb', 'bangumi'])
  expect(wrapper.findAll('.ct-upstream-auto').map(item => item.text())).toEqual(['未知', '未知', '未知'])
  expect(wrapper.findAll('dd').every(item => item.text() === '—')).toBe(true)
  expect(wrapper.findAll('.ct-upstream-cell')).toHaveLength(0)
  expect(wrapper.text()).not.toContain('0.00%')
 })

 it('shows only the hovered cell sampling time, connectivity and latency and follows the cursor', async () => {
  vi.useFakeTimers()
  const history = makeHistory()
  const wrapper = mountMonitor(history)
  const cells = wrapper.findAll('.ct-upstream-history')[0].findAll('.ct-upstream-cell')
  const visibleTips = () => Array.from(document.querySelectorAll('.v-overlay--active[role="tooltip"] .ct-upstream-tooltip')).map(element => element.textContent)
  const first = history.items[0].samples[44]
  const second = history.items[0].samples[45]
  expect(cells[44].attributes('title')).toBeUndefined()
  await cells[44].trigger('mouseenter')
  await vi.advanceTimersByTimeAsync(0)
  await flushPromises()
  expect(visibleTips()).toEqual([`采样时间：${formatUpstreamTime(first.checked_at!)}\n连通性：响应正常\n延迟：100.0 ms`])
  await cells[44].trigger('mouseleave')
  await cells[45].trigger('mouseenter')
  await vi.advanceTimersByTimeAsync(0)
  await flushPromises()
  expect(visibleTips()).toEqual([`采样时间：${formatUpstreamTime(second.checked_at!)}\n连通性：响应正常\n延迟：300.0 ms`])
  expect(visibleTips()[0]).not.toContain('HTTP')
  expect(visibleTips()[0]).not.toContain('automatic result')
  expect(visibleTips()[0]).not.toContain('时段')
  expect(visibleTips()[0]).not.toContain(String(new Date(second.checked_at! * 1000).getFullYear()))
  expect(wrapper.text()).not.toContain(String(new Date(history.generated_at * 1000).getFullYear()))
  expect(wrapper.find('.ct-upstream-detail').exists()).toBe(false)
  await cells[45].trigger('mouseleave')
  await vi.advanceTimersByTimeAsync(0)
  await flushPromises()
  expect(visibleTips()).toEqual([])
 })

 it.each([46, 47])('adds only the current failed or untestable cell reason (%s)', async index => {
  vi.useFakeTimers()
  const history = makeHistory()
  const wrapper = mountMonitor(history)
  const sample = history.items[0].samples[index]
  const cell = wrapper.findAll('.ct-upstream-history')[0].findAll('.ct-upstream-cell')[index]
  await cell.trigger('mouseenter')
  await vi.advanceTimersByTimeAsync(0)
  await flushPromises()
  const tips = document.querySelectorAll('.v-overlay--active[role="tooltip"] .ct-upstream-tooltip')
  expect(tips).toHaveLength(1)
  expect(tips[0].textContent).toBe([
   `采样时间：${formatUpstreamTime(sample.checked_at!)}`,
   `连通性：${index === 46 ? '连接失败' : '无法探测'}`,
   `延迟：${sample.latency_ms == null ? '—' : `${sample.latency_ms.toFixed(1)} ms`}`,
   `原因：${sample.message}`,
  ].join('\n'))
  expect(wrapper.find('.ct-upstream-detail').exists()).toBe(false)
 })

 it('shows each unsampled cell own time with an explicit missing-sample label', async () => {
  vi.useFakeTimers()
  const history = emptyHistory()
  const wrapper = mountMonitor(history)
  const cells = wrapper.findAll('.ct-upstream-history')[0].findAll('.ct-upstream-cell')
  for (const index of [0, 1]) {
   await cells[index].trigger('mouseenter')
   await vi.advanceTimersByTimeAsync(0)
   await flushPromises()
   const tip = document.querySelector('.v-overlay--active[role="tooltip"] .ct-upstream-tooltip')
   expect(tip?.textContent).toBe(`采样时间：${formatUpstreamTime(history.items[0].samples[index].slot_start)}（未采样）\n连通性：未采样\n延迟：—`)
   await cells[index].trigger('mouseleave')
   await vi.advanceTimersByTimeAsync(0)
   await flushPromises()
  }
 })

 it('does not open or pin a detail panel on focus or click', async () => {
  vi.useFakeTimers()
  const wrapper = mountMonitor()
  const cell = wrapper.find('.ct-upstream-cell')
  expect(cell.element.tagName).toBe('SPAN')
  await cell.trigger('focus')
  await cell.trigger('click')
  await vi.advanceTimersByTimeAsync(0)
  await flushPromises()
  expect(document.querySelector('.v-overlay--active[role="tooltip"]')).toBeNull()
  expect(wrapper.find('.ct-upstream-detail').exists()).toBe(false)
  expect(wrapper.findAll('button').some(item => item.text() === '关闭检测详情')).toBe(false)
 })

 it('uses a 24-column mobile grid with the newest sample visible in the last cell and no horizontal track', () => {
  const history = makeHistory()
  const wrapper = mountMonitor(history, true)
  expect(wrapper.findAll('.ct-upstream-track--desktop')).toHaveLength(0)
  expect(wrapper.findAll('.ct-upstream-track--mobile')).toHaveLength(3)
  for (const row of wrapper.findAll('.ct-upstream-history')) {
   const grid = row.find('.ct-upstream-bars--mobile')
   const cells = grid.findAll('.ct-upstream-cell')
   expect(cells).toHaveLength(48)
   expect(cells.every(cell => cell.element.tagName === 'BUTTON')).toBe(true)
   expect(cells.map(cell => Number(cell.attributes('data-slot')))).toEqual(
    history.items.find(item => item.name === row.attributes('data-upstream'))!.samples.map(sample => sample.slot_start),
   )
   expect(cells.at(-1)!.classes()).toContain('ct-upstream-cell--current')
   expect(cells.at(-1)!.attributes('aria-pressed')).toBe('false')
   expect(row.find('.ct-upstream-track-caption').text()).toBe('较早最新')
  }
 })

 it('pins a mobile floating sample tooltip on click, switches cells, and dismisses it on repeat, outside click or scroll', async () => {
  vi.useFakeTimers()
  const history = makeHistory()
  const wrapper = mountMonitor(history, true)
  const cells = wrapper.find('[data-upstream="tmdb"]').findAll('.ct-upstream-cell')
  const visibleTips = () => Array.from(document.querySelectorAll('.v-overlay--active[role="tooltip"] .ct-upstream-tooltip')).map(element => element.textContent)
  await cells[44].trigger('click'); await vi.advanceTimersByTimeAsync(0); await flushPromises()
  expect(cells[44].attributes('aria-pressed')).toBe('true')
  expect(cells[44].classes()).toContain('ct-upstream-cell--selected')
  expect(visibleTips()[0]).toContain(`采样时间：${formatUpstreamTime(history.items[0].samples[44].checked_at!)}`)
  await cells[44].trigger('mouseleave'); await vi.advanceTimersByTimeAsync(0); await flushPromises()
  expect(visibleTips()).toHaveLength(1)
  await cells[45].trigger('click'); await vi.advanceTimersByTimeAsync(0); await flushPromises()
  expect(cells[44].attributes('aria-pressed')).toBe('false')
  expect(cells[45].attributes('aria-pressed')).toBe('true')
  expect(visibleTips()[0]).toContain('延迟：300.0 ms')
  await cells[45].trigger('click'); await vi.advanceTimersByTimeAsync(0); await flushPromises()
  expect(visibleTips()).toEqual([])
  await cells[46].trigger('click'); await vi.advanceTimersByTimeAsync(0); await flushPromises()
  document.body.dispatchEvent(new MouseEvent('pointerdown', { bubbles: true })); await flushPromises()
  expect(visibleTips()).toEqual([])
  await cells[47].trigger('click'); await vi.advanceTimersByTimeAsync(0); await flushPromises()
  wrapper.element.parentElement!.scrollTop = 10
  wrapper.element.parentElement!.dispatchEvent(new Event('scroll')); await flushPromises()
  expect(visibleTips()).toEqual([])
 })

 it('keeps desktop hover and mobile click layouts exclusive while preserving the same samples', async () => {
  const wrapper = mountMonitor()
  const firstDesktopCell = wrapper.find('.ct-upstream-cell').element
  expect(firstDesktopCell.tagName).toBe('SPAN')
  await wrapper.setProps({ mobile: true })
  expect(wrapper.findAll('.ct-upstream-cell')).toHaveLength(144)
  expect(wrapper.find('.ct-upstream-cell').element.tagName).toBe('BUTTON')
  await wrapper.setProps({ mobile: false })
  expect(wrapper.findAll('.ct-upstream-cell')).toHaveLength(144)
  expect(wrapper.find('.ct-upstream-cell').element.tagName).toBe('SPAN')
 })

 it('retains loaded bars during loading/errors and emits only a refresh request', async () => {
  const wrapper = mountMonitor()
  await wrapper.setProps({ loading: true })
  expect(wrapper.findAll('.ct-upstream-cell')).toHaveLength(144)
  await wrapper.setProps({ loading: false, error: 'history unavailable' })
  expect(wrapper.findAll('.ct-upstream-cell')).toHaveLength(144)
  expect(wrapper.text()).toContain('已加载的历史不会被清空')
  await button(wrapper, '刷新图表').trigger('click')
  expect(wrapper.emitted('refresh')).toEqual([[]])
 })
})


describe('manual upstream layout and hover explanations', () => {
 const manualItems = [
  { name: 'TMDB', reachable: true, available: true, status_code: 200, latency_ms: 120, message: 'tmdb manual explanation' },
  { name: 'TVDB', reachable: true, available: false, status_code: 401, latency_ms: 35, message: 'authentication not verified' },
  { name: 'bangumi', reachable: false, available: false, status_code: 0, latency_ms: 5000, message: 'bangumi timeout' },
 ]
 const health = { version: 'dev', status: 'healthy', capabilities: { upstreams: true } }
 const visibleTips = () => Array.from(document.querySelectorAll('.v-overlay--active[role="tooltip"] .ct-upstream-tooltip')).map(element => element.textContent)
 const settleTooltip = async () => { await vi.advanceTimersByTimeAsync(0); await flushPromises() }
 const readyMonitor = async () => {
  const wrapper = mountMonitor()
  await wrapper.setProps({ manualAttempted: true, manualUpstreams: manualItems, manualHealth: health, manualCheckedAt: '2025-01-01T00:00:00Z' })
  return wrapper
 }

 it('keeps the original conditional layout without rendering service health or reserved placeholders', async () => {
  const wrapper = mountMonitor()
  const beforeAutomatic = automaticView(wrapper)
  expect(wrapper.find('.ct-upstream-manual').exists()).toBe(false)
  expect(wrapper.find('.ct-upstream-manual-metrics').exists()).toBe(false)
  expect(wrapper.text()).not.toContain('HTTP —')
  await wrapper.setProps({ manualAttempted: true, checking: true })
  expect(wrapper.findAll('.ct-upstream-manual .ct-upstream-state').map(node => node.text())).toEqual(Array(3).fill('检测中'))
  expect(wrapper.find('.ct-upstream-manual-metrics').exists()).toBe(false)
  expect(automaticView(wrapper)).toEqual(beforeAutomatic)
  const hiddenHealth = { ...health, version: 'manual-health-version-not-for-display' }
  const scenarios = [
   { manualUpstreams: manualItems, manualHealth: hiddenHealth, manualCheckedAt: '2025-01-01T00:00:00Z' },
   { manualError: 'manual request failed '.repeat(100), manualHealth: hiddenHealth },
   { manualHealth: { ...hiddenHealth, status: 'legacy', capabilities: {} }, manualNotice: 'requires a newer service '.repeat(100) },
   { loading: true },
  ]
  for (const scenario of scenarios) {
   await wrapper.setProps({ checking: false, loading: false, manualHealth: null, manualUpstreams: [], manualError: '', manualNotice: '', manualCheckedAt: '', ...scenario })
   expect(wrapper.find('.ct-monitor-health').exists()).toBe(false)
   expect(wrapper.find('.ct-monitor-manual-meta').exists()).toBe(false)
   expect(wrapper.find('.ct-monitor-manual-feedback').exists()).toBe(false)
   expect(wrapper.find('.ct-upstream-manual-reason').exists()).toBe(false)
   expect(wrapper.text()).not.toContain('服务健康')
   expect(wrapper.text()).not.toContain(hiddenHealth.version)
   expect(wrapper.findAll('.ct-upstream-manual-metrics')).toHaveLength('manualUpstreams' in scenario ? manualItems.length : 0)
   expect(automaticView(wrapper)).toEqual(beforeAutomatic)
  }
 })

 it('shows only latency in manual metrics and never renders response codes in text or accessible labels', async () => {
  const wrapper = await readyMonitor()
  expect(wrapper.findAll('.ct-upstream-manual-metrics').map(item => item.text())).toEqual(['120 ms', '35 ms', '5000 ms'])
  expect(wrapper.findAll('.ct-upstream-manual .ct-upstream-state').map(item => item.text())).toEqual(['响应正常', '响应正常', '连接失败'])
  expect(wrapper.html()).not.toMatch(/HTTP \d{3}|非 2xx/)
 })

 it('keeps a fast manual connection failure red instead of treating its short latency as a healthy response', async () => {
  const wrapper = await readyMonitor()
  await wrapper.setProps({ manualUpstreams: [{ ...manualItems[0], reachable: false, available: false, status_code: 0, latency_ms: 0, message: 'connection refused' }] })
  const tmdb = wrapper.find('[data-upstream="tmdb"] .ct-upstream-manual')
  expect(tmdb.classes()).toContain('ct-upstream-tone--failed')
  expect(tmdb.find('.ct-upstream-state').text()).toBe('连接失败')
  expect(tmdb.find('.ct-upstream-manual-metrics').text()).toBe('0 ms')
 })

 it('shows only the matching provider explanation when hovering latency and hides it on mouse leave', async () => {
  vi.useFakeTimers()
  const wrapper = await readyMonitor()
  const before = automaticView(wrapper)
  expect(wrapper.text()).not.toContain('tmdb manual explanation')
  expect(wrapper.find('.ct-upstream-manual-reason').exists()).toBe(false)
  const tmdb = wrapper.find('[data-upstream="tmdb"] .ct-upstream-manual-metrics')
  const tvdb = wrapper.find('[data-upstream="tvdb"] .ct-upstream-manual-metrics')
  expect(tmdb.attributes('title')).toBeUndefined()
  expect(tmdb.attributes('aria-label')).toContain('tmdb manual explanation')
  await wrapper.find('[data-upstream="tmdb"] .ct-upstream-manual .ct-upstream-state').trigger('mouseenter')
  await settleTooltip()
  expect(visibleTips()).toEqual([])
  await tmdb.trigger('mouseenter')
  await settleTooltip()
  expect(visibleTips()).toEqual(['手动说明：tmdb manual explanation'])
  await tmdb.trigger('mouseleave')
  await tvdb.trigger('mouseenter')
  await settleTooltip()
  expect(visibleTips()).toEqual(['手动说明：authentication not verified'])
  await tvdb.trigger('click')
  await tvdb.trigger('mouseleave')
  await settleTooltip()
  expect(visibleTips()).toEqual([])
  await wrapper.findAll('.ct-upstream-cell')[44].trigger('mouseenter')
  await settleTooltip()
  expect(visibleTips()).toHaveLength(1)
  expect(visibleTips()[0]).toContain('采样时间：')
  expect(visibleTips()[0]).not.toContain('手动说明')
  await wrapper.findAll('.ct-upstream-cell')[44].trigger('mouseleave')
  await settleTooltip()
  expect(automaticView(wrapper)).toEqual(before)
 })

 it.each(['focus', 'click'])('does not open or pin manual explanations on %s', async event => {
  vi.useFakeTimers()
  const wrapper = await readyMonitor()
  await wrapper.find('.ct-upstream-manual-metrics').trigger(event)
  await settleTooltip()
  expect(visibleTips()).toEqual([])
 })

 it.each(['unattempted', 'checking', 'missing-result', 'empty-message'])('does not show an explanation for %s metrics', async scenario => {
  vi.useFakeTimers()
  const wrapper = await readyMonitor()
  await wrapper.setProps({
   manualAttempted: scenario !== 'unattempted', checking: scenario === 'checking',
   manualUpstreams: scenario === 'missing-result' ? [] : manualItems.map(item => ({ ...item, message: scenario === 'empty-message' ? '' : item.message })),
  })
  const metrics = wrapper.find('.ct-upstream-manual-metrics')
  expect(metrics.exists()).toBe(scenario === 'empty-message')
  if (metrics.exists()) await metrics.trigger('mouseenter')
  await settleTooltip()
  expect(visibleTips()).toEqual([])
  expect(wrapper.find('.ct-upstream-manual-metrics--has-reason').exists()).toBe(false)
 })

 it('removes a visible explanation when a new attempt starts and never retains stale results after failure', async () => {
  vi.useFakeTimers()
  const wrapper = await readyMonitor()
  const metrics = wrapper.find('.ct-upstream-manual-metrics')
  await metrics.trigger('mouseenter')
  await settleTooltip()
  expect(visibleTips()).toEqual(['手动说明：tmdb manual explanation'])
  await wrapper.setProps({ checking: true, manualUpstreams: [], manualHealth: null, manualCheckedAt: '' })
  await settleTooltip()
  expect(visibleTips()).toEqual([])
  expect(wrapper.find('.ct-upstream-manual-metrics').exists()).toBe(false)
  await wrapper.setProps({ checking: false, manualError: 'request failed' })
  await settleTooltip()
  expect(visibleTips()).toEqual([])
  expect(wrapper.find('.ct-upstream-manual-metrics').exists()).toBe(false)
  expect(wrapper.find('.ct-upstream-manual .ct-upstream-state').text()).toBe('未完成')
  await wrapper.setProps({ manualError: '', manualUpstreams: manualItems, manualHealth: health })
  await settleTooltip()
  expect(visibleTips()).toEqual([])
  const newMetrics = wrapper.find('.ct-upstream-manual-metrics')
  expect(newMetrics.element).not.toBe(metrics.element)
  await newMetrics.trigger('mouseenter')
  await settleTooltip()
  expect(visibleTips()).toEqual(['手动说明：tmdb manual explanation'])
 })
})


describe('runtime panel automatic/manual isolation', () => {
 it('loads only stored history at mount and every minute, never probing automatically from the page', async () => {
  vi.useFakeTimers()
  vi.setSystemTime(0)
  const { api } = createClient()
  mountRuntime(api)
  await flushPromises()
  expect(callsTo(api, 'upstreams/history')).toHaveLength(1)
  expect(callsTo(api, 'status')).toHaveLength(1)
  expect(callsTo(api, 'upstreams')).toHaveLength(0)
  expect(api.post).not.toHaveBeenCalled()
  await vi.advanceTimersByTimeAsync(60000)
  expect(callsTo(api, 'upstreams/history')).toHaveLength(2)
  expect(callsTo(api, 'status').length).toBeGreaterThan(2)
  expect(callsTo(api, 'upstreams')).toHaveLength(0)
  expect(api.post).not.toHaveBeenCalled()
 })

 it('shows manual success after the matching title without changing automatic data, state, bars or metrics', async () => {
  const { api } = createClient()
  const wrapper = mountRuntime(api)
  await flushPromises()
  const chart = wrapper.findComponent(UpstreamMonitor)
  const before = automaticView(chart)
  expect(wrapper.find('.ct-runtime-card').findAll('button').some(item => item.text() === '立即检测')).toBe(false)
  expect(chart.find('.ct-monitor-actions').findAll('button').map(item => item.text())).toEqual(['立即检测', '刷新图表'])
  await button(chart, '立即检测').trigger('click')
  await flushPromises()
  expect(api.post).toHaveBeenCalledWith('probe')
  expect(callsTo(api, 'upstreams')).toHaveLength(1)
  expect(callsTo(api, 'upstreams/history')).toHaveLength(1)
  expect(wrapper.find('.ct-manual-probe').exists()).toBe(false)
  const tmdb = chart.find('[data-upstream="tmdb"]')
  expect(tmdb.find('.ct-upstream-manual .ct-upstream-state').text()).toBe('高延迟')
  expect(tmdb.find('.ct-upstream-manual').classes()).toContain('ct-upstream-tone--high-latency')
  expect(tmdb.find('.ct-upstream-manual-metrics').text()).toBe('9000 ms')
  expect(tmdb.find('.ct-upstream-identity').text()).not.toContain('HTTP')
  expect(tmdb.find('.ct-upstream-manual-reason').exists()).toBe(false)
  expect(tmdb.find('.ct-upstream-manual-metrics').attributes('aria-label')).toContain('manual-only-result')
  expect(tmdb.find('strong').element.nextElementSibling!.classList.contains('ct-upstream-auto')).toBe(true)
  expect(tmdb.find('strong').element.nextElementSibling!.nextElementSibling!.classList.contains('ct-upstream-manual')).toBe(true)
  for (const name of ['tvdb', 'bangumi']) expect(chart.find(`[data-upstream="${name}"] .ct-upstream-manual .ct-upstream-state`).text()).toBe('未返回结果')
  expect(chart.find('.ct-monitor-health').exists()).toBe(false)
  expect(chart.text()).not.toContain('服务健康')
  expect(automaticView(chart)).toEqual(before)
 })

 it.each(['probe', 'upstreams'] as const)('keeps manual %s request failures unknown rather than turning them into provider outages', async failManual => {
  const { api, state } = createClient()
  state.failManual = failManual
  const wrapper = mountRuntime(api)
  await flushPromises()
  const chart = wrapper.findComponent(UpstreamMonitor)
  const before = automaticView(chart)
  await button(chart, '立即检测').trigger('click')
  await flushPromises()
  expect(chart.props('manualError')).toContain(`manual ${failManual === 'probe' ? 'probe' : 'upstream'} failed`)
  expect(chart.findAll('.ct-upstream-manual').every(item => item.find('.ct-upstream-state').text() === '未完成' && item.classes().includes('ct-upstream-tone--unknown'))).toBe(true)
  expect(automaticView(chart)).toEqual(before)
  expect(callsTo(api, 'upstreams/history')).toHaveLength(1)
 })

 it.each(['fields', 'timestamp'])('rejects malformed manual %s without breaking or replacing loaded history', async invalid => {
  const { api, state } = createClient()
  const get = api.get.getMockImplementation()!
  const malformed = invalid === 'fields' ? { checked_at: state.manual.checked_at, items: [{ missing: 'required fields' }] } : { ...state.manual, checked_at: 'not-a-date' }
  api.get.mockImplementation(async path => path === 'upstreams' ? malformed : get(path))
  const wrapper = mountRuntime(api)
  await flushPromises()
  const chart = wrapper.findComponent(UpstreamMonitor)
  const before = automaticView(chart)
  await button(chart, '立即检测').trigger('click')
  await flushPromises()
  expect(chart.props('manualError')).toContain('上游检测响应无效')
  expect(chart.find('.ct-upstream-manual-metrics').exists()).toBe(false)
  expect(chart.find('.ct-upstream-manual-metrics--has-reason').exists()).toBe(false)
  expect(automaticView(chart)).toEqual(before)
  expect(callsTo(api, 'upstreams/history')).toHaveLength(1)
 })

 it('refreshes the chart with a read-only GET even with unsaved config, never running a manual test', async () => {
  const { api } = createClient()
  const wrapper = mountRuntime(api)
  await flushPromises()
  await wrapper.setProps({ dirty: true })
  expect(button(wrapper, '立即检测').attributes('disabled')).toBeDefined()
  await button(wrapper, '刷新图表').trigger('click')
  await flushPromises()
  expect(callsTo(api, 'upstreams/history')).toHaveLength(2)
  expect(callsTo(api, 'upstreams')).toHaveLength(0)
  expect(api.post).not.toHaveBeenCalled()
 })

 it('keeps missing management capability states without requesting live upstream tests', async () => {
  const { api, state } = createClient()
  state.history = emptyHistory()
  state.history.message = '当前服务缺少上游管理能力'
  state.status.health = { version: 'old', status: 'legacy', capabilities: {} }
  const wrapper = mountRuntime(api)
  await flushPromises()
  const chart = wrapper.findComponent(UpstreamMonitor)
  const before = automaticView(chart)
  await button(chart, '立即检测').trigger('click')
  await flushPromises()
  expect(chart.text()).toContain('当前服务缺少上游管理能力')
  expect(chart.props('manualNotice')).toContain('若服务启用管理鉴权，还需配置匹配的令牌')
  expect(chart.find('.ct-monitor-health').exists()).toBe(false)
  expect(chart.text()).not.toContain('服务健康检查已完成')
  expect(chart.findAll('.ct-upstream-manual .ct-upstream-state').every(item => item.text() === '不可测')).toBe(true)
  expect(callsTo(api, 'upstreams')).toHaveLength(0)
  expect(automaticView(chart)).toEqual(before)
  expect(wrapper.findAll('.ct-upstream-cell')).toHaveLength(144)
 })

 it('matches all three manual results by normalized provider name while keeping automatic provider order', async () => {
  const { api, state } = createClient()
  state.history.items.reverse()
  state.manual.items = [
   { name: 'bangumi', reachable: false, available: false, status_code: 0, latency_ms: 5000, message: 'bangumi timeout' },
   { name: 'TVDB', reachable: true, available: false, status_code: 401, latency_ms: 35, message: 'authentication not verified' },
   { name: 'TMDB', reachable: true, available: true, status_code: 200, latency_ms: 120, message: 'tmdb available' },
  ]
  const wrapper = mountRuntime(api)
  await flushPromises()
  const chart = wrapper.findComponent(UpstreamMonitor)
  const before = automaticView(chart)
  await button(chart, '立即检测').trigger('click')
  await flushPromises()
  expect(chart.findAll('.ct-upstream-history').map(row => row.attributes('data-upstream'))).toEqual(['tmdb', 'tvdb', 'bangumi'])
  expect(chart.find('[data-upstream="tmdb"] .ct-upstream-manual').text()).toContain('响应正常120 ms')
  expect(chart.find('[data-upstream="tvdb"] .ct-upstream-manual').text()).toContain('响应正常35 ms')
  expect(chart.find('[data-upstream="bangumi"] .ct-upstream-manual').text()).toContain('连接失败5000 ms')
  expect(chart.text()).not.toMatch(/HTTP \d{3}/)
  expect(chart.find('[data-upstream="bangumi"] .ct-upstream-manual').classes()).toContain('ct-upstream-tone--failed')
  expect(automaticView(chart)).toEqual(before)
 })

 it('shows manual progress, locks lifecycle actions and still permits a read-only history refresh', async () => {
  const { api, state } = createClient()
  const get = api.get.getMockImplementation()!
  let finish!: (value: UpstreamProbe) => void
  const waiting = new Promise<UpstreamProbe>(resolve => { finish = resolve })
  api.get.mockImplementation(async path => path === 'upstreams' ? waiting : get(path))
  const wrapper = mountRuntime(api)
  await flushPromises()
  const chart = wrapper.findComponent(UpstreamMonitor)
  const before = automaticView(chart)
  await button(chart, '立即检测').trigger('click')
  await flushPromises()
  expect(chart.findAll('.ct-upstream-manual .ct-upstream-state').every(item => item.text() === '检测中')).toBe(true)
  expect(wrapper.emitted('busy')).toEqual([[true]])
  expect(button(chart, '立即检测').attributes('disabled')).toBeDefined()
  expect(wrapper.find('.ct-runtime-actions').findAll('button').every(item => item.attributes('disabled') !== undefined)).toBe(true)
  await button(chart, '刷新图表').trigger('click')
  await flushPromises()
  expect(callsTo(api, 'upstreams/history')).toHaveLength(2)
  expect(api.post).toHaveBeenCalledTimes(1)
  expect(automaticView(chart)).toEqual(before)
  finish(state.manual)
  await flushPromises()
  expect(wrapper.emitted('busy')).toEqual([[true], [false]])
  expect(button(chart, '立即检测').attributes('disabled')).toBeUndefined()
 })

 it('clears previous manual results on a new attempt that fails instead of showing stale success', async () => {
  const { api, state } = createClient()
  const wrapper = mountRuntime(api)
  await flushPromises()
  const chart = wrapper.findComponent(UpstreamMonitor)
  const before = automaticView(chart)
  await button(chart, '立即检测').trigger('click')
  await flushPromises()
  expect(chart.find('.ct-upstream-manual-metrics').attributes('aria-label')).toContain('manual-only-result')
  state.failManual = 'upstreams'
  await button(chart, '立即检测').trigger('click')
  await flushPromises()
  expect(chart.find('.ct-upstream-manual-metrics').exists()).toBe(false)
  expect(chart.props('manualUpstreams')).toEqual([])
  expect(chart.findAll('.ct-upstream-manual .ct-upstream-state').every(item => item.text() === '未完成')).toBe(true)
  expect(automaticView(chart)).toEqual(before)
 })

 it('renders manual results even if the initial history request fails and keeps them when history is later recovered', async () => {
  const { api, state } = createClient()
  state.failHistory = true
  const wrapper = mountRuntime(api)
  await flushPromises()
  const chart = wrapper.findComponent(UpstreamMonitor)
  const before = automaticView(chart)
  expect(chart.findAll('.ct-upstream-history')).toHaveLength(3)
  expect(chart.findAll('.ct-upstream-cell')).toHaveLength(0)
  await button(chart, '立即检测').trigger('click')
  await flushPromises()
  expect(chart.find('[data-upstream="tmdb"] .ct-upstream-manual').text()).toContain('9000 ms')
  expect(chart.findAll('dd').every(item => item.text() === '—')).toBe(true)
  expect(automaticView(chart)).toEqual(before)
  state.failHistory = false
  await button(chart, '刷新图表').trigger('click')
  await flushPromises()
  expect(chart.findAll('.ct-upstream-cell')).toHaveLength(144)
  expect(chart.find('[data-upstream="tmdb"] .ct-upstream-manual-metrics').attributes('aria-label')).toContain('manual-only-result')
  expect(api.post).toHaveBeenCalledTimes(1)
 })

 it('allows a manual upstream check for an external service without exposing lifecycle controls', async () => {
  const { api, state } = createClient()
  state.status.mode = 'external'
  state.status.controllable = false
  const wrapper = mountRuntime(api)
  await flushPromises()
  await button(wrapper, '立即检测').trigger('click')
  await flushPromises()
  expect(wrapper.find('.ct-runtime-actions').exists()).toBe(false)
  expect(wrapper.find('[data-upstream="tmdb"] .ct-upstream-manual .ct-upstream-state').text()).toBe('高延迟')
  expect(api.post).toHaveBeenCalledWith('probe')
 })

 it('preserves previously loaded history on read errors and retries without probing', async () => {
  const { api, state } = createClient()
  const wrapper = mountRuntime(api)
  await flushPromises()
  const chart = wrapper.findComponent(UpstreamMonitor)
  const before = chart.props('history')
  state.failHistory = true
  await button(wrapper, '刷新图表').trigger('click')
  await flushPromises()
  expect(chart.props('history')).toEqual(before)
  expect(chart.text()).toContain('history unavailable')
  expect(chart.findAll('.ct-upstream-cell')).toHaveLength(144)
  state.failHistory = false
  await button(wrapper, '刷新图表').trigger('click')
  await flushPromises()
  expect(chart.props('error')).toBe('')
  expect(api.post).not.toHaveBeenCalled()
  expect(callsTo(api, 'upstreams')).toHaveLength(0)
 })

 it('stops view polling while hidden or unmounted without changing backend monitoring', async () => {
  vi.useFakeTimers()
  vi.setSystemTime(0)
  const { api } = createClient()
  const wrapper = mountRuntime(api)
  await flushPromises()
  const hidden = vi.spyOn(document, 'hidden', 'get').mockReturnValue(true)
  api.get.mockClear()
  await vi.advanceTimersByTimeAsync(65000)
  expect(api.get).not.toHaveBeenCalled()
  hidden.mockReturnValue(false)
  await vi.advanceTimersByTimeAsync(5000)
  expect(callsTo(api, 'upstreams/history')).toHaveLength(1)
  expect(callsTo(api, 'status')).toHaveLength(1)
  wrapper.unmount()
  wrappers.length = 0
  api.get.mockClear()
  await vi.advanceTimersByTimeAsync(120000)
  expect(api.get).not.toHaveBeenCalled()
  expect(api.post).not.toHaveBeenCalled()
 })

 it('does not emit status or schedule view updates for responses arriving after unmount', async () => {
  vi.useFakeTimers()
  const { api, state } = createClient()
  let finishStatus!: (value: Status) => void
  let finishHistory!: (value: UpstreamHistory) => void
  const status = new Promise<Status>(resolve => { finishStatus = resolve })
  const history = new Promise<UpstreamHistory>(resolve => { finishHistory = resolve })
  api.get.mockImplementation(async path => path === 'status' ? status : history)
  const wrapper = mountRuntime(api)
  await flushPromises()
  expect(wrapper.emitted('status')).toBeUndefined()
  wrapper.unmount()
  wrappers.length = 0
  finishStatus(state.status)
  finishHistory(state.history)
  await flushPromises()
  expect(wrapper.emitted('status')).toBeUndefined()
  const count = api.get.mock.calls.length
  await vi.advanceTimersByTimeAsync(120000)
  expect(api.get.mock.calls.length).toBe(count)
 })

 it('does not launch a manual upstream request after unmount during its status refresh', async () => {
  const { api, state } = createClient()
  let finishStatus!: (value: Status) => void
  const waiting = new Promise<Status>(resolve => { finishStatus = resolve })
  const get = api.get.getMockImplementation()!
  let statusCalls = 0
  api.get.mockImplementation(async path => path === 'status' && ++statusCalls === 2 ? waiting : get(path))
  const wrapper = mountRuntime(api)
  await flushPromises()
  await button(wrapper, '立即检测').trigger('click')
  await flushPromises()
  expect(wrapper.emitted('status')).toHaveLength(1)
  wrapper.unmount()
  wrappers.length = 0
  finishStatus(state.status)
  await flushPromises()
  expect(callsTo(api, 'upstreams')).toHaveLength(0)
  expect(wrapper.emitted('status')).toBeUndefined()
 })
})
