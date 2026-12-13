import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { DOMWrapper, flushPromises, mount } from '@vue/test-utils'
import { createVuetify } from 'vuetify'
import * as components from 'vuetify/components'
import * as directives from 'vuetify/directives'
import { TextDecoder, TextEncoder } from 'node:util'
import { ReadableStream } from 'node:stream/web'
import HistoryPanel from '../../../../frontend.v3/curetmdbanime/src/components/HistoryPanel.vue'
import LogPanel from '../../../../frontend.v3/curetmdbanime/src/components/LogPanel.vue'
import { createApi, defaults, type LogPage } from '../../../../frontend.v3/curetmdbanime/src/api'

const wrappers: ReturnType<typeof mount>[] = []
const hosts: HTMLElement[] = []
beforeEach(() => {
 vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
 vi.stubGlobal('TextDecoder', TextDecoder)
 vi.stubGlobal('TextEncoder', TextEncoder)
 vi.stubGlobal('ReadableStream', ReadableStream)
 vi.stubGlobal('ResizeObserver', class { observe() {} unobserve() {} disconnect() {} })
 vi.stubGlobal('IntersectionObserver', class { observe() {} unobserve() {} disconnect() {} })
 vi.spyOn(window, 'matchMedia').mockImplementation(() => ({ matches: false, addEventListener() {}, removeEventListener() {} }) as MediaQueryList)
})
afterEach(async () => {
 wrappers.splice(0).forEach(wrapper => wrapper.unmount())
 hosts.splice(0).forEach(host => host.remove())
 await flushPromises()
 vi.restoreAllMocks()
 vi.unstubAllGlobals()
 vi.useRealTimers()
})
function attach() {
 const host = document.createElement('div')
 document.body.append(host)
 hosts.push(host)
 return { attachTo: host, global: { plugins: [createVuetify({ components, directives })] } }
}
const sheet = () => new DOMWrapper(document.querySelector('.v-overlay--active .ct-filter-sheet') as HTMLElement)
const button = (wrapper: ReturnType<typeof mount> | DOMWrapper<HTMLElement>, label: string) => wrapper.findAll('button').find(item => item.text() === label)!
const settle = async () => { await flushPromises() }
const debounce = async () => { await vi.advanceTimersByTimeAsync(300); await settle() }
async function update(wrapper: ReturnType<typeof mount>, selector: string, value: unknown) {
 wrapper.findComponent(selector).vm.$emit('update:modelValue', value)
 await settle()
}
function historyClient() {
 return {
  get: vi.fn(async (path: string) => path === 'history/records' ? { items: [], total: 0 } : {
   items: [{ media_key: 'tv:1', title: '保留媒体', tmdb_id: '1', latest: 1795341600, count: 3,
    counts: { changed: 2, failed: 1 }, last: { reason: '保留原因' } }],
   total: 63, counts: { changed: 2, failed: 1, skipped: 4 },
  }),
  post: vi.fn(async () => ({ deleted: 1 })),
 }
}
async function mountHistory(mobile = true) {
 const api = historyClient()
 const wrapper = mount(HistoryPanel, {
  ...attach(), props: { api, mobile, busy: false, maxRecords: defaults.history_max_records, integer: () => () => true },
 })
 wrappers.push(wrapper)
 await settle()
 return { wrapper, api }
}
function logClient() {
 const page = (ids: number[], after: number, older = true): LogPage => ({
  items: ids.map(id => ({ id, level: 'info', message: `record-${id}`, timestamp: '2026-07-05T10:20:30Z' })),
  next_after: after, next_before: ids[0], has_more: false, has_older: older, max_limit: 2000, gap: false,
  retention: { oldest_id: 1, newest_id: 10, file_count: 1, max_files: 5, max_size_bytes: 10485760 },
 })
 const signals: AbortSignal[] = []
 const client = {
  get: vi.fn(async (path: string, options: any = {}) => {
   if (path.endsWith('/status')) return { log_stream_available: true }
   if (path.endsWith('/logs/stream')) {
    signals.push(options.signal)
    return new ReadableStream({ start(controller) {
     controller.enqueue(new TextEncoder().encode('id: 10\nevent: cursor\ndata: {"after":10}\n\n'))
    } })
   }
   if (path.endsWith('/logs')) return options.params.before === undefined ? page([7, 8], 10) : page([5, 6], 6, false)
   throw new Error(`unexpected path ${path}`)
  }),
  post: vi.fn(),
 }
 return { client, signals, api: createApi(client, 'CloneA') }
}
const logCalls = (client: ReturnType<typeof logClient>['client'], suffix = '/logs') => client.get.mock.calls.filter(([path]) => path.endsWith(suffix))
const rows = (wrapper: ReturnType<typeof mount>) => wrapper.findAll('.ct-log').map(row => row.attributes('data-log-id'))
async function mountLogs(mobile = true) {
 const fix = logClient()
 const wrapper = mount(LogPanel, { ...attach(), props: { api: fix.api, mobile } })
 wrappers.push(wrapper)
 await settle()
 return { wrapper, ...fix }
}

describe('real Vuetify mobile filter sheets', () => {
 it('uses the controlled model for Done, Escape and desktop switches and restores activator focus', async () => {
   const { wrapper } = await mountHistory()
   const activator = wrapper.find('.ct-history-filter-button')
  ;(activator.element as HTMLButtonElement).focus()
  await activator.trigger('click'); await settle()
   expect(sheet().attributes('aria-label')).toBe('历史筛选')
   expect(wrapper.findComponent(components.VBottomSheet).props('modelValue')).toBe(true)
  ;(sheet().find('input').element as HTMLInputElement).focus()
  await button(sheet(), '完成').trigger('click'); await settle()
   expect(wrapper.findComponent(components.VBottomSheet).props('modelValue')).toBe(false)
   expect(document.querySelector('.v-overlay--active .ct-filter-sheet')).toBeNull()
  expect(document.activeElement).toBe(activator.element)
  await activator.trigger('click'); await settle()
  window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true })); await settle()
   expect(wrapper.findComponent(components.VBottomSheet).props('modelValue')).toBe(false)
  await activator.trigger('click'); await settle()
  await wrapper.setProps({ mobile: false }); await settle()
    expect(wrapper.findComponent(components.VBottomSheet).props('modelValue')).toBe(false)
    expect(wrapper.findComponent(components.VBottomSheet).props('disabled')).toBe(true)
  await wrapper.setProps({ mobile: true }); await settle()
   expect(document.querySelector('.v-overlay--active .ct-filter-sheet')).toBeNull()
 })

 it('moves history category, counters and page size into the sheet without losing filters, page or expanded details on mode switches', async () => {
  const { wrapper, api } = await mountHistory()
  expect(wrapper.find('.ct-history-filters').findAll('input')).toHaveLength(1)
   expect(wrapper.find('.ct-history-filters .ct-history-result-filter').exists()).toBe(false)
  expect(wrapper.find('.ct-history-frozen-header .ct-history-counts').exists()).toBe(false)
  expect(wrapper.find('.ct-history-pagination .ct-history-page-size').exists()).toBe(false)
  await wrapper.find('.ct-history-search input').setValue('保留媒体'); await debounce()
   await wrapper.find('.ct-history-filter-button').trigger('click'); await settle()
   const resultNode = sheet().find('.ct-history-result-filter').element
   const pageSizeNode = sheet().find('.ct-history-page-size').element
   const counters = sheet().find('.ct-history-counts').element
   const resultInstance = wrapper.findComponent('.ct-history-result-filter').vm.$
   const pageSizeInstance = wrapper.findComponent('.ct-history-page-size').vm.$
  expect(sheet().find('.ct-history-counts').text()).toContain('已修正 2')
  expect(sheet().find('.ct-history-counts').text()).toContain('失败 1')
   await update(wrapper, '.ct-history-result-filter', 'failed')
   await update(wrapper, '.ct-history-page-size', 20)
  expect(api.get).toHaveBeenLastCalledWith('history', { page: 1, page_size: 20, query: '保留媒体', result: 'failed' })
  await button(sheet(), '完成').trigger('click'); await settle()
  await update(wrapper, '.ct-history-page-buttons', 2)
  await wrapper.find('.ct-history-details-toggle').trigger('click'); await settle()
   expect(api.get).toHaveBeenLastCalledWith('history/records', { media_key: 'tv:1', page: 1, page_size: 10, result: 'failed', query: '保留媒体' })
  const count = api.get.mock.calls.length
  await wrapper.find('.ct-history-filter-button').trigger('click'); await settle()
  await wrapper.setProps({ mobile: false }); await settle()
   expect(document.querySelector('.v-overlay--active .ct-filter-sheet')).toBeNull()
   expect(wrapper.findComponent('.ct-history-result-filter').props('modelValue')).toBe('failed')
   expect(wrapper.findComponent('.ct-history-result-filter').vm.$).toBe(resultInstance)
   expect(wrapper.findComponent('.ct-history-page-size').vm.$).toBe(pageSizeInstance)
   expect(wrapper.find('.ct-history-result-filter').element).toBe(resultNode)
   expect(wrapper.find('.ct-history-page-size').element).toBe(pageSizeNode)
   expect(wrapper.find('.ct-history-frozen-header .ct-history-counts').element).toBe(counters)
   expect(document.querySelectorAll('.ct-history-result-filter')).toHaveLength(1)
   expect(document.querySelectorAll('.ct-history-page-size')).toHaveLength(1)
  expect(wrapper.findComponent('.ct-history-page-size').props('modelValue')).toBe(20)
  expect(wrapper.findComponent('.ct-history-page-buttons').props('modelValue')).toBe(2)
  expect(wrapper.find('.ct-history-page-summary').text()).toContain('21–40 / 63')
  expect(wrapper.find('.ct-history-frozen-header .ct-history-counts').exists()).toBe(true)
  expect(wrapper.find('.ct-history-details-toggle').attributes('aria-expanded')).toBe('true')
  await wrapper.setProps({ mobile: true }); await settle()
  expect(wrapper.find('.ct-history-search input').element).toHaveProperty('value', '保留媒体')
  expect(wrapper.find('.ct-history-filter-button').text()).toContain('1')
  expect(api.get).toHaveBeenCalledTimes(count)
  await wrapper.find('.ct-history-filter-button').trigger('click'); await settle()
  await button(sheet(), '重置结果筛选').trigger('click'); await settle()
  expect(api.get).toHaveBeenLastCalledWith('history', { page: 1, page_size: 20, query: '保留媒体', result: '' })
   expect(wrapper.findComponent('.ct-history-result-filter').props('modelValue')).toBe('')
   expect(sheet().find('.ct-history-result-filter').element).toBe(resultNode)
   expect(sheet().find('.ct-history-page-size').element).toBe(pageSizeNode)
 })

 it('disables history sheet filters, reset and pagination while busy but still allows Done', async () => {
  const { wrapper, api } = await mountHistory()
  await wrapper.find('.ct-history-filter-button').trigger('click'); await settle()
  await wrapper.setProps({ busy: true }); await settle()
  expect(wrapper.find('.ct-history-filter-button').attributes('disabled')).toBeDefined()
  expect(wrapper.find('.ct-history-search input').attributes('disabled')).toBeDefined()
   expect(sheet().find('.ct-history-result-filter input').attributes('disabled')).toBeDefined()
   expect(sheet().find('.ct-history-page-size input').attributes('disabled')).toBeDefined()
  expect(wrapper.findComponent('.ct-history-page-buttons').props('disabled')).toBe(true)
  expect(button(sheet(), '重置结果筛选').attributes('disabled')).toBeDefined()
  const count = api.get.mock.calls.length
  window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true })); await settle()
   expect(wrapper.findComponent(components.VBottomSheet).props('modelValue')).toBe(true)
  await button(sheet(), '完成').trigger('click'); await settle()
   expect(wrapper.findComponent(components.VBottomSheet).props('modelValue')).toBe(false)
  expect(api.get).toHaveBeenCalledTimes(count)
 })

 it('keeps INFO defaults and resumes automatic receiving after changing log filters in the sheet', async () => {
  const { wrapper, client, signals } = await mountLogs()
  expect(wrapper.find('.ct-log-toolbar').findAll('input')).toHaveLength(1)
  expect(wrapper.find('.ct-log-toolbar .ct-log-actions').exists()).toBe(false)
   expect(wrapper.find('.ct-log-toolbar .ct-log-auto').exists()).toBe(false)
  expect(wrapper.find('.ct-log-filter-button').text()).toBe('INFO')
  expect(logCalls(client)[0][1].params).toEqual({ limit: 200, level: 'info', keyword: '' })
  expect(logCalls(client, '/logs/stream')[0][1].params).toEqual({ limit: 200, level: 'info', keyword: '', after: 10 })
   await wrapper.find('.ct-log-filter-button').trigger('click'); await settle()
   const levelNode = sheet().find('.ct-log-filter-level').element
   const autoNode = sheet().find('.ct-log-auto').element
   const actionsNode = sheet().find('.ct-log-actions').element
   const levelInstance = wrapper.findComponent('.ct-log-filter-level').vm.$
   const autoInstance = wrapper.findComponent('.ct-log-auto').vm.$
   await update(wrapper, '.ct-log-auto', false)
  expect(signals[0].aborted).toBe(true)
   await update(wrapper, '.ct-log-filter-level', 'error')
  await wrapper.find('.ct-log-search input').setValue('失败'); await debounce()
  expect(logCalls(client).at(-1)![1].params).toEqual({ limit: 200, level: 'error', keyword: '失败' })
  expect(wrapper.findComponent('.ct-log-auto').props('modelValue')).toBe(true)
  expect(signals.filter(signal => !signal.aborted)).toHaveLength(1)
  expect(logCalls(client, '/logs/stream').at(-1)![1].params).toEqual({ limit: 200, level: 'error', keyword: '失败', after: 10 })
  await button(sheet(), '完成').trigger('click'); await settle()
  const count = client.get.mock.calls.length
  await wrapper.setProps({ mobile: false }); await settle()
   expect(wrapper.findComponent('.ct-log-filter-level').props('modelValue')).toBe('error')
   expect(wrapper.findComponent('.ct-log-filter-level').vm.$).toBe(levelInstance)
   expect(wrapper.findComponent('.ct-log-auto').vm.$).toBe(autoInstance)
   expect(wrapper.find('.ct-log-filter-level').element).toBe(levelNode)
   expect(wrapper.find('.ct-log-auto').element).toBe(autoNode)
   expect(wrapper.find('.ct-log-toolbar .ct-log-actions').element).toBe(actionsNode)
   expect(document.querySelectorAll('.ct-log-filter-level')).toHaveLength(1)
   expect(document.querySelectorAll('.ct-log-auto')).toHaveLength(1)
   expect(document.querySelectorAll('.ct-log-actions')).toHaveLength(1)
  expect(wrapper.findComponent('.ct-log-auto').props('modelValue')).toBe(true)
  expect(wrapper.find('.ct-log-search input').element).toHaveProperty('value', '失败')
  expect(wrapper.find('.ct-log-actions').findAll('button').map(item => item.text())).toEqual(['刷新最新', '加载更早'])
  expect(wrapper.find('.ct-log-help').text()).toContain('MoviePilot 插件日志')
  await wrapper.setProps({ mobile: true }); await settle()
  expect(rows(wrapper)).toEqual(['7', '8'])
  expect(client.get).toHaveBeenCalledTimes(count)
  await wrapper.find('.ct-log-filter-button').trigger('click'); await settle()
  await button(sheet(), '恢复 INFO').trigger('click'); await debounce()
  expect(logCalls(client).at(-1)![1].params).toEqual({ limit: 200, level: 'info', keyword: '失败' })
   expect(sheet().find('.ct-log-filter-level').element).toBe(levelNode)
   expect(sheet().find('.ct-log-auto').element).toBe(autoNode)
   expect(sheet().find('.ct-log-actions').element).toBe(actionsNode)
   await update(wrapper, '.ct-log-filter-level', ''); await debounce()
  expect(logCalls(client).at(-1)![1].params.level).toBe('')
   await update(wrapper, '.ct-log-auto', true)
  expect(logCalls(client, '/logs/stream').at(-1)![1].params).toEqual({ limit: 200, level: '', keyword: '失败', after: 10 })
  expect(client.get.mock.calls.every(([path]) => path.startsWith('plugin/CloneA/'))).toBe(true)
  expect(client.post).not.toHaveBeenCalled()
 })

 it('preserves older log rows, pause state and reading position across modes and resumes with refresh-latest', async () => {
  const { wrapper, client, signals } = await mountLogs()
  const container = wrapper.find('.ct-logs').element as HTMLElement
  container.scrollTop = 42
  await wrapper.find('.ct-log-filter-button').trigger('click'); await settle()
  await button(sheet(), '加载更早').trigger('click'); await settle()
  expect(logCalls(client).at(-1)![1].params).toEqual({ limit: 200, level: 'info', keyword: '', before: 7 })
  expect(signals[0].aborted).toBe(true)
  expect(rows(wrapper)).toEqual(['5', '6', '7', '8'])
  expect(button(sheet(), '加载更早').attributes('disabled')).toBeDefined()
  const count = client.get.mock.calls.length
  await wrapper.setProps({ mobile: false }); await settle()
  expect(wrapper.find('.ct-logs').element).toBe(container)
  expect(container.scrollTop).toBe(42)
  expect(rows(wrapper)).toEqual(['5', '6', '7', '8'])
  expect(wrapper.findComponent('.ct-log-auto').props('modelValue')).toBe(false)
  expect(wrapper.find('.ct-log-status').text()).toContain('实时连接已暂停')
  expect(button(wrapper, '刷新最新').exists()).toBe(true)
  await wrapper.setProps({ mobile: true }); await settle()
  expect(wrapper.find('.ct-log-status').text()).toContain('历史记录')
  expect(client.get).toHaveBeenCalledTimes(count)
  await wrapper.find('.ct-log-filter-button').trigger('click'); await settle()
  await button(sheet(), '刷新最新').trigger('click'); await settle()
  expect(rows(wrapper)).toEqual(['7', '8'])
   expect(wrapper.findComponent('.ct-log-auto').props('modelValue')).toBe(true)
  expect(logCalls(client).at(-1)![1].params).toEqual({ limit: 200, level: 'info', keyword: '' })
  expect(signals.filter(signal => !signal.aborted)).toHaveLength(1)
  expect(logCalls(client, '/logs/stream').at(-1)![1].params).toEqual({ limit: 200, level: 'info', keyword: '', after: 10 })
 })

 it('disables log snapshot actions while a request is pending and reenables them without closing the sheet', async () => {
  const { wrapper, client } = await mountLogs()
  let finish!: (value: unknown) => void
  client.get.mockImplementationOnce(() => new Promise(resolve => { finish = resolve }))
  await wrapper.find('.ct-log-filter-button').trigger('click'); await settle()
  await button(sheet(), '刷新最新').trigger('click'); await settle()
  expect(button(sheet(), '刷新最新').attributes('disabled')).toBeDefined()
  expect(button(sheet(), '加载更早').attributes('disabled')).toBeDefined()
   expect(wrapper.findComponent(components.VBottomSheet).props('modelValue')).toBe(true)
  finish({ items: [], next_after: 10, next_before: 0, has_more: false, has_older: false, max_limit: 2000, gap: false,
   retention: { oldest_id: 1, newest_id: 10, file_count: 1, max_files: 5, max_size_bytes: 10485760 } })
  await settle()
  expect(button(sheet(), '刷新最新').attributes('disabled')).toBeUndefined()
  expect(button(sheet(), '加载更早').attributes('disabled')).toBeDefined()
   expect(wrapper.findComponent(components.VBottomSheet).props('modelValue')).toBe(true)
 })
})
