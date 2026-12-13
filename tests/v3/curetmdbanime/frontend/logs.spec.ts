import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { flushPromises, mount } from '@vue/test-utils'
import { nextTick } from 'vue'
import { TextDecoder, TextEncoder } from 'node:util'
import { ReadableStream } from 'node:stream/web'
import LogPanel from '../../../../frontend.v3/curetmdbanime/src/components/LogPanel.vue'
import { createApi, type LogEntry, type LogPage } from '../../../../frontend.v3/curetmdbanime/src/api'

const Field = { props: ['modelValue'], emits: ['update:modelValue'], template: '<input :value="modelValue" @input="$emit(\'update:modelValue\', $event.target.value)" />' }
const Switch = { ...Field, name: 'LogSwitch' }
const global = { stubs: {
 'v-bottom-sheet': { props: ['modelValue', 'activator', 'openOnClick'], template: '<div />' },
 'v-card': true, 'v-card-title': true, 'v-card-text': true, 'v-card-actions': true, 'v-spacer': true,
 'v-select': Field, 'v-text-field': Field, 'v-switch': Switch,
 'v-btn': { props: ['disabled', 'loading'], template: '<button :disabled="disabled"><slot /></button>' },
 'v-alert': { template: '<div><slot /></div>' }, 'v-icon': true,
} }
const wrappers: ReturnType<typeof mount>[] = []
beforeEach(() => {
 vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
 vi.stubGlobal('TextDecoder', TextDecoder); vi.stubGlobal('TextEncoder', TextEncoder); vi.stubGlobal('ReadableStream', ReadableStream)
 vi.stubGlobal('EventSource', vi.fn(() => { throw new Error('native EventSource must not be used') }))
})
afterEach(async () => {
 wrappers.splice(0).forEach(wrapper => wrapper.unmount())
 await flushPromises()
 vi.restoreAllMocks(); vi.useRealTimers(); vi.unstubAllGlobals()
})
const entry = (id: number, level: LogEntry['level'] = 'info', message = `record-${id}`): LogEntry => ({ id, level, message, timestamp: '2026-07-05T10:20:30Z' })
const ids = (start: number, end: number) => Array.from({ length: end - start + 1 }, (_, i) => start + i)
function page(values = [7, 8], options: Partial<LogPage> = {}): LogPage {
 return { items: values.map(id => entry(id)), next_after: 10, next_before: values[0] || 0, has_more: false, has_older: values.length > 0, max_limit: 2000, gap: false,
  retention: { oldest_id: 1, newest_id: 1100, file_count: 2, max_files: 5, max_size_bytes: 10485760 }, ...options }
}
function event(name: string, data: unknown, id?: number) { return `${id === undefined ? '' : `id: ${id}\n`}event: ${name}\ndata: ${JSON.stringify(data)}\n\n` }
function channel() {
 let controller!: ReadableStreamDefaultController<Uint8Array>
 let closed = false
 const cancel = vi.fn(() => { closed = true })
 const body = new ReadableStream<Uint8Array>({ start(value) { controller = value }, cancel })
 return {
  body, cancel,
  raw(text: string) { if (!closed) controller.enqueue(new TextEncoder().encode(text)) },
  emit(name: string, data: unknown, id?: number) { this.raw(event(name, data, id)) },
  end() { if (!closed) { closed = true; controller.close() } },
  fail(error = new Error('network interrupted')) { if (!closed) { closed = true; controller.error(error) } },
 }
}
function fixture(latest = page()) {
 const state = {
  latest, earlier: new Map<number, LogPage>(), channels: [] as ReturnType<typeof channel>[],
  snapshotHandler: null as null | ((params: any) => unknown), streamFailure: null as unknown,
  status: { log_stream_available: true, health: { version: 'dev', status: 'healthy', capabilities: { logs: true, persistent_logs: true, log_stream: true }, logging: { available: true } } },
 }
 const client = {
  get: vi.fn(async (path: string, options: any = {}) => {
   if (path.endsWith('/status')) return state.status
   if (path.endsWith('/logs/stream')) {
    if (state.streamFailure) { const err = state.streamFailure; state.streamFailure = null; throw err }
    const stream = channel(); state.channels.push(stream); return stream.body
   }
   if (path.endsWith('/logs')) {
    if (options.params.before !== undefined) return state.earlier.get(options.params.before)
    return state.snapshotHandler ? await state.snapshotHandler(options.params) : structuredClone(state.latest)
   }
   throw new Error(`unexpected path ${path}`)
  }),
  post: vi.fn(),
 }
 return { state, client, api: createApi(client, 'Clone') }
}
async function mountLogs(fix = fixture()) {
 const wrapper = mount(LogPanel, { props: { api: fix.api }, global })
 wrappers.push(wrapper)
 await flushPromises(); await nextTick()
 return { wrapper, ...fix }
}
const button = (wrapper: ReturnType<typeof mount>, label: string) => wrapper.findAll('button').find(value => value.text() === label)!
const activeStreams = (client: ReturnType<typeof fixture>['client']) => calls(client, '/logs/stream').filter(([, options]) => !options.signal.aborted)
const rows = (wrapper: ReturnType<typeof mount>) => wrapper.findAll('.ct-log').map(row => Number(row.attributes('data-log-id')))
const calls = (client: ReturnType<typeof fixture>['client'], suffix: string) => client.get.mock.calls.filter(([path]) => path.endsWith(suffix))
async function pause(wrapper: ReturnType<typeof mount>, paused = true) {
 wrapper.findComponent(Switch).vm.$emit('update:modelValue', !paused)
 await nextTick(); await flushPromises()
}

function mockViewport(wrapper: ReturnType<typeof mount>, rowHeight = 20, height = 100, quantized = false) {
 const container = wrapper.find('.ct-logs').element as HTMLElement
 let top = 0
 Object.defineProperties(container, {
  scrollHeight: { configurable: true, get: () => {
   const size = container.querySelectorAll('.ct-log').length * rowHeight
   return quantized ? Math.round(size) : size
  } },
  clientHeight: { configurable: true, value: height },
  scrollTop: { configurable: true, get: () => top, set: value => { top = Math.max(0, Math.min(quantized ? Math.round(value) : value, container.scrollHeight - height)) } },
 })
 const originalRect = HTMLElement.prototype.getBoundingClientRect
 vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(function () {
  if (this === container) return { top: 10, bottom: 10 + height, height } as DOMRect
  if (this.matches('.ct-log') && this.parentElement === container) {
   const index = Array.prototype.indexOf.call(container.children, this)
   return { top: 10 + index * rowHeight - top, bottom: 10 + (index + 1) * rowHeight - top, height: rowHeight } as DOMRect
  }
  return originalRect.call(this)
 })
 container.scrollTop = container.scrollHeight
 return container
}

describe('binary JSON snapshot + SSE log panel', () => {
  it('restores the same visible row after responsive wrapping and disconnects the resize observer', async () => {
   let resize!: () => void
   const disconnect = vi.fn()
   vi.stubGlobal('ResizeObserver', class {
    constructor(callback: () => void) { resize = callback }
    observe() {}
    disconnect = disconnect
   })
   const { wrapper, client } = await mountLogs(fixture(page(ids(1, 30), { next_after: 30 })))
   const container = mockViewport(wrapper)
   let width = 390
   let rowHeight = 20
   Object.defineProperty(container, 'clientWidth', { configurable: true, get: () => width })
   wrapper.findAll('.ct-log').forEach((row, index) => {
    vi.spyOn(row.element, 'getBoundingClientRect').mockImplementation(() => ({
     top: 10 + index * rowHeight - container.scrollTop,
     bottom: 10 + (index + 1) * rowHeight - container.scrollTop,
    } as DOMRect))
   })
   resize()
   container.scrollTop = 100
   await wrapper.find('.ct-logs').trigger('scroll')
   const requests = client.get.mock.calls.length
   width = 1280
   rowHeight = 10
   // 模拟浏览器在 ResizeObserver 前发出的尺寸相关 scroll。
   await wrapper.find('.ct-logs').trigger('scroll')
   resize()
   expect(container.scrollTop).toBe(50)
   expect(wrapper.find('[data-log-id="6"]').element.getBoundingClientRect().top).toBe(10)
   expect(client.get).toHaveBeenCalledTimes(requests)
   wrapper.unmount()
   wrappers.splice(wrappers.indexOf(wrapper), 1)
   expect(disconnect).toHaveBeenCalledOnce()
  })

  it('preserves the log node, reading position, pending count and connection across responsive changes', async () => {
   const { wrapper, state, client } = await mountLogs(fixture(page(ids(1, 30), { next_after: 30 })))
   const container = mockViewport(wrapper)
   container.scrollTop = 100
   await wrapper.find('.ct-logs').trigger('scroll')
   state.channels[0].emit('log', entry(31), 31)
   await flushPromises()
   expect(wrapper.find('.ct-log-latest').text()).toContain('1 条新日志')
   const count = client.get.mock.calls.length
   for (const mobile of [true, false, true]) {
    await wrapper.setProps({ mobile })
    expect(wrapper.find('.ct-logs').element).toBe(container)
    expect(container.scrollTop).toBe(100)
    expect(wrapper.find('.ct-log-latest').text()).toContain('1 条新日志')
    expect(client.get).toHaveBeenCalledTimes(count)
    expect(state.channels).toHaveLength(1)
    expect(state.channels[0].cancel).not.toHaveBeenCalled()
   }
  })

 it('defaults to INFO for the snapshot and SSE while still allowing all log levels', async () => {
  const fix = fixture()
  const source = [entry(7, 'info'), entry(8, 'warn'), entry(9, 'error')]
  fix.state.snapshotHandler = params => {
   const items = source.filter(item => !params.level || item.level === params.level)
   return page(items.map(item => item.id), { items, has_older: false })
  }
  const { wrapper, client } = await mountLogs(fix)
  expect((wrapper.findAll('input')[0].element as HTMLInputElement).value).toBe('info')
  expect(rows(wrapper)).toEqual([7])
  expect(calls(client, '/logs')[0][1].params).toEqual({ limit: 200, level: 'info', keyword: '' })
  expect(calls(client, '/logs/stream')[0][1].params).toMatchObject({ after: 10, level: 'info' })
  await wrapper.findAll('input')[0].setValue('')
  await vi.advanceTimersByTimeAsync(300); await flushPromises()
  expect(rows(wrapper)).toEqual([7, 8, 9])
  expect(calls(client, '/logs').at(-1)![1].params.level).toBe('')
  expect(calls(client, '/logs/stream').at(-1)![1].params.level).toBe('')
 })

 it('renders separate time, level and message fields without merging same-second same-level records', async () => {
  const message = `中文长日志 ${'https://example.test/very-long-path/'.repeat(10)}\n  stack trace line\n    another line`
  const fix = fixture(page([7, 8], { items: [entry(7, 'info', message), entry(8, 'info', 'same timestamp and level')] }))
  const { wrapper } = await mountLogs(fix)
  expect(rows(wrapper)).toEqual([7, 8])
  const row = wrapper.find('.ct-log')
  expect(Array.from(row.element.children).map(element => element.tagName)).toEqual(['TIME', 'SPAN', 'SPAN'])
  expect(row.find('time').attributes('datetime')).toBe(fix.state.latest.items[0].timestamp)
  expect(row.find('.ct-log-level').text()).toBe('[INFO]')
  expect(row.find('.ct-log-message').element.textContent).toBe(message)
 })

 it('stops following above the bottom threshold, counts only new logs and jumps without making API requests', async () => {
  const { wrapper, state, client } = await mountLogs(fixture(page(ids(1, 20), { next_after: 20 })))
  const container = mockViewport(wrapper)
  container.scrollTop -= 33
  await wrapper.find('.ct-logs').trigger('scroll')
  expect(wrapper.find('.ct-log-latest').text()).toBe('跳到底部')
  container.scrollTop += 1
  await wrapper.find('.ct-logs').trigger('scroll')
  expect(wrapper.find('.ct-log-latest').exists()).toBe(false)
  container.scrollTop = 40
  await wrapper.find('.ct-logs').trigger('scroll')
  state.channels[0].raw(event('log', entry(21), 21) + event('log', entry(21), 21) + event('cursor', { after: 22 }, 22) + event('log', entry(23), 23))
  await flushPromises(); await nextTick()
  expect(container.scrollTop).toBe(40)
  expect(rows(wrapper).slice(-2)).toEqual([21, 23])
  expect(wrapper.find('.ct-log-latest').text()).toBe('跳到底部（2 条新日志）')
  expect(calls(client, '/logs/stream')).toHaveLength(1)
  expect(calls(client, '/logs/stream')[0][1].signal.aborted).toBe(false)
  const requestCount = client.get.mock.calls.length
  await wrapper.find('.ct-log-latest button').trigger('click')
  expect(client.get.mock.calls).toHaveLength(requestCount)
  expect(container.scrollTop).toBe(container.scrollHeight - container.clientHeight)
  expect(wrapper.find('.ct-log-latest').exists()).toBe(false)
  state.channels[0].emit('log', entry(24), 24)
  await flushPromises(); await nextTick()
  expect(container.scrollTop).toBe(container.scrollHeight - container.clientHeight)
 })

 it('preserves the reading position when receiving is paused and resumed', async () => {
  const { wrapper, state, client } = await mountLogs(fixture(page(ids(1, 20), { next_after: 20 })))
  const container = mockViewport(wrapper)
  container.scrollTop = 80
  await wrapper.find('.ct-logs').trigger('scroll')
  await pause(wrapper)
  expect(container.scrollTop).toBe(80)
  await pause(wrapper, false)
  state.channels[1].emit('log', entry(21), 21)
  await flushPromises(); await nextTick()
  expect(container.scrollTop).toBe(80)
  expect(wrapper.find('.ct-log-latest').text()).toContain('1 条新日志')
  expect(calls(client, '/logs')).toHaveLength(1)
  expect(calls(client, '/logs/stream')[1][1].params.after).toBe(20)
 })

 it('resets following and unread counts and resumes receiving after latest snapshots and filter changes', async () => {
  const { wrapper, state, client } = await mountLogs(fixture(page(ids(1, 20), { next_after: 20 })))
  const container = mockViewport(wrapper)
  container.scrollTop = 40
  await wrapper.find('.ct-logs').trigger('scroll')
  state.channels[0].emit('log', entry(21), 21)
  await flushPromises()
  await pause(wrapper)
  state.latest = page(ids(101, 120), { next_after: 120 })
  await button(wrapper, '刷新最新').trigger('click'); await flushPromises()
  expect(rows(wrapper)).toEqual(ids(101, 120))
  expect(container.scrollTop).toBe(container.scrollHeight - container.clientHeight)
  expect(wrapper.find('.ct-log-latest').exists()).toBe(false)
  expect(wrapper.findComponent(Switch).props('modelValue')).toBe(true)
  expect(activeStreams(client)).toHaveLength(1)
  expect(activeStreams(client)[0][1].params.after).toBe(120)
  container.scrollTop = 40
  await wrapper.find('.ct-logs').trigger('scroll')
  state.channels.at(-1)!.emit('log', entry(121), 121)
  await flushPromises()
  expect(wrapper.find('.ct-log-latest').text()).toContain('1 条新日志')
  await pause(wrapper)
  state.latest = page(ids(201, 220), { next_after: 220 })
  await wrapper.findAll('input')[1].setValue('新关键词')
  expect(wrapper.find('.ct-log-latest').exists()).toBe(false)
  await vi.advanceTimersByTimeAsync(300); await flushPromises()
  expect(rows(wrapper)).toEqual(ids(201, 220))
  expect(container.scrollTop).toBe(container.scrollHeight - container.clientHeight)
  expect(calls(client, '/logs').at(-1)![1].params.keyword).toBe('新关键词')
  expect(wrapper.findComponent(Switch).props('modelValue')).toBe(true)
  expect(activeStreams(client)).toHaveLength(1)
  expect(activeStreams(client)[0][1].params).toMatchObject({ after: 220, keyword: '新关键词' })
 })

 it('preserves a retained visible row during batched live evictions and never jumps when that row is gone', async () => {
  const { wrapper, state } = await mountLogs(fixture(page(ids(1, 200), { next_after: 200 })))
  state.channels[0].raw(ids(201, 600).map(id => event('log', entry(id), id)).join(''))
  await flushPromises(); await nextTick()
  const container = mockViewport(wrapper)
  container.scrollTop = 4000
  await wrapper.find('.ct-logs').trigger('scroll')
  state.channels[0].raw(ids(601, 620).map(id => event('log', entry(id), id)).join(''))
  await flushPromises(); await nextTick()
  expect(rows(wrapper)).toEqual(ids(21, 620))
  expect(container.scrollTop).toBe(3600)
  expect(wrapper.find('[data-log-id="201"]').element.getBoundingClientRect().top).toBe(10)
  expect(wrapper.find('.ct-log-latest').text()).toContain('20 条新日志')
  container.scrollTop = 0
  await wrapper.find('.ct-logs').trigger('scroll')
  state.channels[0].raw(ids(621, 640).map(id => event('log', entry(id), id)).join(''))
  await flushPromises(); await nextTick()
  expect(rows(wrapper)).toEqual(ids(41, 640))
  expect(container.scrollTop).toBe(0)
  expect(wrapper.find('.ct-log-latest').text()).toContain('40 条新日志')
 })

 it('keeps fractional-height rows anchored when the browser quantizes scrollTop during repeated evictions', async () => {
  const { wrapper, state } = await mountLogs(fixture(page(ids(1, 200), { next_after: 200 })))
  state.channels[0].raw(ids(201, 600).map(id => event('log', entry(id), id)).join(''))
  await flushPromises()
  const container = mockViewport(wrapper, 40.1875, 100, true)
  container.scrollTop = 4000
  await wrapper.find('.ct-logs').trigger('scroll')
  const anchor = wrapper.find('[data-log-id="100"]')
  const top = anchor.element.getBoundingClientRect().top
  for (const id of ids(601, 620)) {
   state.channels[0].emit('log', entry(id), id)
   await flushPromises(); await nextTick()
  }
  expect(Math.abs(anchor.element.getBoundingClientRect().top - top)).toBeLessThan(1)
  expect(wrapper.find('.ct-log-latest').text()).toContain('20 条新日志')
 })

 it('clears unread counts for historical browsing and restores following after refreshing the latest snapshot', async () => {
  const fix = fixture(page(ids(201, 400), { next_after: 400 }))
  fix.state.earlier.set(201, page(ids(1, 200), { next_after: 200, has_older: false }))
  const { wrapper, state, client } = await mountLogs(fix)
  const container = mockViewport(wrapper)
  container.scrollTop = 40
  await wrapper.find('.ct-logs').trigger('scroll')
  state.channels[0].emit('log', entry(401), 401)
  await flushPromises()
  expect(wrapper.find('.ct-log-latest').text()).toContain('1 条新日志')
  await button(wrapper, '加载更早').trigger('click'); await flushPromises()
  expect(container.scrollTop).toBe(4040)
  expect(wrapper.find('.ct-log-latest').exists()).toBe(false)
  expect(wrapper.text()).toContain('实时连接已暂停')
  container.scrollTop = container.scrollHeight
  await wrapper.find('.ct-logs').trigger('scroll')
  state.latest = page(ids(901, 1100), { next_after: 1100 })
  await button(wrapper, '刷新最新').trigger('click'); await flushPromises()
  expect(container.scrollTop).toBe(container.scrollHeight - container.clientHeight)
  expect(wrapper.find('.ct-log-latest').exists()).toBe(false)
  expect(wrapper.findComponent(Switch).props('modelValue')).toBe(true)
  expect(activeStreams(client)).toHaveLength(1)
  expect(activeStreams(client)[0][1].params.after).toBe(1100)
  state.channels.at(-1)!.emit('log', entry(1101), 1101)
  await flushPromises()
  expect(rows(wrapper).at(-1)).toBe(1101)
  expect(container.scrollTop).toBe(container.scrollHeight - container.clientHeight)
 })

 it('clears old unread counts and reading anchors when the injected saved target changes', async () => {
  const { wrapper, state, client } = await mountLogs(fixture(page(ids(1, 20), { next_after: 20 })))
  const container = mockViewport(wrapper)
  container.scrollTop = 40
  await wrapper.find('.ct-logs').trigger('scroll')
  state.channels[0].emit('log', entry(21), 21)
  await flushPromises()
  const next = fixture(page(ids(101, 120), { next_after: 120 }))
  await wrapper.setProps({ api: next.api }); await flushPromises()
  expect(calls(client, '/logs/stream')[0][1].signal.aborted).toBe(true)
  expect(rows(wrapper)).toEqual(ids(101, 120))
  expect(container.scrollTop).toBe(container.scrollHeight - container.clientHeight)
  expect(wrapper.find('.ct-log-latest').exists()).toBe(false)
 })

 it('joins the snapshot cursor to a single authenticated stream, follows logs and never polls JSON', async () => {
  const { wrapper, state, client } = await mountLogs()
  expect(rows(wrapper)).toEqual([7, 8])
  const options = calls(client, '/logs/stream')[0][1]
  expect(options.params).toMatchObject({ after: 10, limit: 200, keyword: '', level: 'info' })
  expect(options.adapter).toBe('fetch')
  expect(options.headers).toBeUndefined()
  const container = wrapper.find('.ct-logs').element as HTMLElement
  Object.defineProperty(container, 'scrollHeight', { value: 900 })
  state.channels[0].emit('cursor', { after: 10 }, 10)
  state.channels[0].raw(event('log', entry(11, 'error', 'Failed <img src=x>'), 11) + event('log', entry(11, 'error', 'duplicate'), 11))
  await flushPromises(); await nextTick()
  expect(rows(wrapper)).toEqual([7, 8, 11])
  expect(wrapper.find('.ct-level-error').text()).toContain('[ERROR]')
  expect(wrapper.find('img').exists()).toBe(false)
  expect(container.scrollTop).toBe(900)
  await vi.advanceTimersByTimeAsync(20000)
  expect(calls(client, '/logs')).toHaveLength(1)
  expect(calls(client, '/logs/stream')).toHaveLength(1)
  expect(wrapper.text()).not.toContain('下载日志')
  expect(EventSource).not.toHaveBeenCalled()
  expect(client.get.mock.calls.every(([path]) => path.startsWith('plugin/Clone/'))).toBe(true)
 })

 it('pauses and reconnects from scanned cursor events even when no logs matched', async () => {
  const { wrapper, state, client } = await mountLogs()
  state.channels[0].emit('cursor', { after: 30 }, 30)
  await flushPromises()
  await pause(wrapper)
  expect(calls(client, '/logs/stream')[0][1].signal.aborted).toBe(true)
  expect(state.channels[0].cancel).toHaveBeenCalled()
  await vi.advanceTimersByTimeAsync(20000)
  expect(state.channels).toHaveLength(1)
  await pause(wrapper, false)
  expect(calls(client, '/logs/stream')[1][1].params.after).toBe(30)
  expect(calls(client, '/logs')).toHaveLength(1)
  expect(rows(wrapper)).toEqual([7, 8])
 })

 it('reconnects after EOF with bounded backoff, not from an uncommitted half-frame', async () => {
  const { wrapper, state, client } = await mountLogs()
  state.channels[0].emit('cursor', { after: 12 }, 12)
  state.channels[0].raw('id: 13\nevent: log\ndata: ' + JSON.stringify(entry(13)))
  state.channels[0].end()
  await flushPromises()
  expect(rows(wrapper)).toEqual([7, 8])
  expect(wrapper.text()).toContain('中断')
  await vi.advanceTimersByTimeAsync(999)
  expect(calls(client, '/logs/stream')).toHaveLength(1)
  await vi.advanceTimersByTimeAsync(1); await flushPromises()
  expect(calls(client, '/logs/stream')[1][1].params.after).toBe(12)
  expect(calls(client, '/logs')).toHaveLength(1)
 })

 it('closes hidden-page streams and resumes with the previous cursor', async () => {
  const { state, client } = await mountLogs()
  state.channels[0].emit('cursor', { after: 40 }, 40)
  await flushPromises()
  const hidden = vi.spyOn(document, 'hidden', 'get')
  hidden.mockReturnValue(true); document.dispatchEvent(new Event('visibilitychange'))
  await flushPromises()
  expect(calls(client, '/logs/stream')[0][1].signal.aborted).toBe(true)
  await vi.advanceTimersByTimeAsync(60000)
  expect(state.channels).toHaveLength(1)
  hidden.mockReturnValue(false); document.dispatchEvent(new Event('visibilitychange'))
  await flushPromises()
  expect(calls(client, '/logs/stream')[1][1].params.after).toBe(40)
 })

 it('debounces server-side filters into one snapshot query and resumes receiving after loading', async () => {
  const { wrapper, state, client } = await mountLogs()
  await pause(wrapper)
  state.snapshotHandler = params => page(params.keyword === 'FAILED' ? [20] : [], { next_after: 40, items: params.keyword === 'FAILED' ? [entry(20, 'error', 'FAILED 中文')] : [], has_older: false })
  await wrapper.findAll('input')[0].setValue('error')
  await wrapper.findAll('input')[1].setValue('FAIL')
  await vi.advanceTimersByTimeAsync(200)
  await wrapper.findAll('input')[1].setValue('FAILED')
  await vi.advanceTimersByTimeAsync(299)
  expect(calls(client, '/logs')).toHaveLength(1)
  await vi.advanceTimersByTimeAsync(1); await flushPromises()
  expect(calls(client, '/logs')[1][1].params).toEqual({ level: 'error', keyword: 'FAILED', limit: 200 })
  expect(rows(wrapper)).toEqual([20])
  expect(calls(client, '/logs')).toHaveLength(2)
  expect(wrapper.findComponent(Switch).props('modelValue')).toBe(true)
  expect(activeStreams(client)).toHaveLength(1)
  expect(activeStreams(client)[0][1].params).toMatchObject({ after: 40, level: 'error', keyword: 'FAILED' })
 })

 it('prepends matching earlier pages, pauses SSE and preserves the visible row anchor', async () => {
  const fix = fixture(page(ids(901, 1100), { next_after: 1100 }))
  fix.state.earlier.set(901, page(ids(701, 900), { next_after: 900, has_more: true }))
  fix.state.earlier.set(701, page(ids(501, 700), { next_after: 700, has_more: true }))
  fix.state.earlier.set(501, page(ids(301, 500), { next_after: 500, has_more: true }))
  const { wrapper, state, client } = await mountLogs(fix)
  state.channels[0].emit('cursor', { after: 1200 }, 1200)
  await flushPromises()
  const container = wrapper.find('.ct-logs').element as HTMLElement
  Object.defineProperty(container, 'scrollHeight', { get: () => wrapper.findAll('.ct-log').length * 10 })
  container.scrollTop = 40
  vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(function () {
   if (this === container) return { top: 10, bottom: 110, height: 100 } as DOMRect
   const index = wrapper.findAll('.ct-log').findIndex(row => row.element === this)
   return { top: 10 + index * 10 - container.scrollTop, bottom: 20 + index * 10 - container.scrollTop, height: 10 } as DOMRect
  })
  await button(wrapper, '加载更早').trigger('click'); await flushPromises(); await nextTick()
  expect(rows(wrapper)).toEqual(ids(701, 1100))
  expect(container.scrollTop).toBe(2040)
  expect(calls(client, '/logs/stream')[0][1].signal.aborted).toBe(true)
  expect(calls(client, '/logs')[1][1].params).toEqual({ before: 901, limit: 200, level: 'info', keyword: '' })
  await button(wrapper, '加载更早').trigger('click'); await flushPromises()
  await button(wrapper, '加载更早').trigger('click'); await flushPromises()
  expect(rows(wrapper)).toEqual(ids(301, 900))
  expect(wrapper.text()).toContain('实时连接已暂停')
  expect(state.channels).toHaveLength(1)
  state.latest = page(ids(1201, 1400), { next_after: 1400, retention: { ...state.latest.retention, newest_id: 1400 } })
  await button(wrapper, '刷新最新').trigger('click'); await flushPromises()
  expect(rows(wrapper)).toEqual(ids(1201, 1400))
  expect(wrapper.findComponent(Switch).props('modelValue')).toBe(true)
  expect(activeStreams(client)).toHaveLength(1)
  expect(activeStreams(client)[0][1].params.after).toBe(1400)
 })

 it('updates the reverse boundary when live rows are evicted from the 600-row window', async () => {
  const fix = fixture(page(ids(1, 200), { next_after: 200, has_older: false }))
  fix.state.earlier.set(101, page(ids(1, 100), { next_after: 100, has_older: false }))
  const { wrapper, state, client } = await mountLogs(fix)
  state.channels[0].raw(ids(201, 700).map(id => event('log', entry(id), id)).join(''))
  await flushPromises(); await nextTick()
  expect(rows(wrapper)).toEqual(ids(101, 700))
  expect(button(wrapper, '加载更早').attributes('disabled')).toBeUndefined()
  await button(wrapper, '加载更早').trigger('click'); await flushPromises()
  expect(calls(client, '/logs')[1][1].params.before).toBe(101)
  expect(rows(wrapper)).toEqual(ids(1, 600))
  expect(button(wrapper, '加载更早').attributes('disabled')).toBeDefined()
 })

 it('keeps the history window when rotation prunes an earlier cursor and does not return newer rows', async () => {
  const fix = fixture(page([7, 8]))
  fix.state.earlier.set(7, page([], { next_after: 6, gap: true, reset: 'history_pruned', retention: { ...fix.state.latest.retention, oldest_id: 7 } }))
  const { wrapper, client } = await mountLogs(fix)
  await button(wrapper, '加载更早').trigger('click'); await flushPromises()
  expect(rows(wrapper)).toEqual([7, 8])
  expect(wrapper.text()).toContain('无法补回')
  expect(button(wrapper, '加载更早').attributes('disabled')).toBeDefined()
  expect(calls(client, '/logs')).toHaveLength(2)
 })

 it('handles sequence reset and error events without turning them into log rows', async () => {
  const { wrapper, state, client } = await mountLogs(fixture(page(ids(1, 20), { next_after: 20 })))
  const container = mockViewport(wrapper)
  container.scrollTop = 40
  await wrapper.find('.ct-logs').trigger('scroll')
  state.channels[0].emit('log', entry(21), 21)
  await flushPromises()
  expect(wrapper.find('.ct-log-latest').text()).toContain('1 条新日志')
  state.channels[0].emit('reset', { reason: 'cursor_ahead', retention: { ...state.latest.retention, newest_id: 4 } }, 0)
  state.channels[0].emit('log', entry(1, 'warn', 'new sequence'), 1)
  state.channels[0].emit('cursor', { after: 4 }, 4)
  state.channels[0].emit('error', { message: 'replay failed' })
  await flushPromises()
  expect(rows(wrapper)).toEqual([1])
  expect(wrapper.find('.ct-log-latest').exists()).toBe(false)
  expect(container.scrollTop).toBe(0)
  expect(wrapper.text()).toContain('旧序列已清空')
  expect(wrapper.text()).toContain('replay failed')
  await vi.advanceTimersByTimeAsync(1000); await flushPromises()
  expect(calls(client, '/logs/stream')[1][1].params.after).toBe(4)
 })

 it('marks storage failure explicitly and reconnects live-only without a replay cursor', async () => {
  const fix = fixture()
  fix.state.streamFailure = Object.assign(new Error('HTTP 503'), { response: { status: 503, data: new ReadableStream({ start(controller) { controller.enqueue(new TextEncoder().encode('{"detail":"存储不可用"}')); controller.close() } }) } })
  const { wrapper, state, client } = await mountLogs(fix)
  expect(wrapper.text()).toContain('仅接收后续实时输出')
  expect(button(wrapper, '加载更早').attributes('disabled')).toBeDefined()
  await vi.advanceTimersByTimeAsync(1000); await flushPromises()
  expect(calls(client, '/logs/stream')[1][1].params).not.toHaveProperty('after')
  state.channels[0].emit('cursor', { after: 50 }, 50)
  state.channels[0].emit('log', entry(51), 51)
  await flushPromises()
  expect(rows(wrapper)).toContain(51)
  expect(wrapper.text()).toContain('断连期间的日志无法补回')
 })

 it('keeps static results for a build without SSE instead of silently polling', async () => {
  const fix = fixture()
  fix.state.status.log_stream_available = false
  fix.state.status.health.capabilities.log_stream = false
  const { wrapper, state, client } = await mountLogs(fix)
  expect(wrapper.text()).toContain('不支持实时日志流')
  expect(rows(wrapper)).toEqual([7, 8])
  await vi.advanceTimersByTimeAsync(60000)
  expect(state.channels).toHaveLength(0)
  expect(calls(client, '/logs')).toHaveLength(1)
 })

 it('times out stalled streams and closes all readers/retry timers when unmounted', async () => {
  const { wrapper, state, client } = await mountLogs()
  await vi.advanceTimersByTimeAsync(45000); await flushPromises()
  expect(wrapper.text()).toContain('心跳超时')
  expect(calls(client, '/logs/stream')[0][1].signal.aborted).toBe(true)
  wrapper.unmount(); wrappers.splice(wrappers.indexOf(wrapper), 1)
  await vi.advanceTimersByTimeAsync(60000); await flushPromises()
  expect(state.channels).toHaveLength(1)
  expect(vi.getTimerCount()).toBe(0)
 })

 it('recovers a reset backward sequence with a fresh snapshot, not the historical forward cursor', async () => {
  const fix = fixture()
  const retention = { ...fix.state.latest.retention, newest_id: 2 }
  fix.state.earlier.set(7, page([1, 2], { next_after: 2, gap: true, reset: 'cursor_ahead', has_older: false, retention }))
  const { wrapper, state, client } = await mountLogs(fix)
  state.latest = page([1, 2], { next_after: 2, has_older: false, retention })
  await button(wrapper, '加载更早').trigger('click'); await flushPromises()
  expect(rows(wrapper)).toEqual([1, 2])
  expect(wrapper.text()).toContain('已退出旧历史')
  expect(wrapper.findComponent(Switch).props('modelValue')).toBe(true)
  expect(activeStreams(client)).toHaveLength(1)
  expect(activeStreams(client)[0][1].params.after).toBe(2)
  expect(calls(client, '/logs').at(-1)![1].params).not.toHaveProperty('before')
 })

 it('supports SSE but disables backward browsing for a forward-only persistent build', async () => {
  const fix = fixture()
  delete fix.state.latest.next_before; delete fix.state.latest.has_older
  const { wrapper, state } = await mountLogs(fix)
  expect(wrapper.text()).toContain('尚未提供反向分页')
  expect(button(wrapper, '加载更早').attributes('disabled')).toBeDefined()
  expect(state.channels).toHaveLength(1)
 })

 it('can start live-only when the initial history query is unavailable, without faking empty history', async () => {
  const fix = fixture()
  fix.state.snapshotHandler = () => { throw Object.assign(new Error('storage failed'), { response: { status: 503 } }) }
  const { wrapper, state, client } = await mountLogs(fix)
  expect(calls(client, '/logs/stream')[0][1].params).not.toHaveProperty('after')
  state.channels[0].emit('cursor', { after: 10 }, 10)
  await flushPromises()
  expect(wrapper.text()).toContain('尚未收到符合条件的实时日志')
  expect(wrapper.text()).toContain('持久化日志或补发暂不可用')
  expect(button(wrapper, '加载更早').attributes('disabled')).toBeDefined()
 })

 it('cancels a late stream handshake after the injected API changes', async () => {
  const old = fixture()
  const base = old.client.get.getMockImplementation()!
  let finish!: (body: unknown) => void
  old.client.get.mockImplementation(async (path: string, options: any) => path.endsWith('/logs/stream') ? await new Promise(resolve => { finish = resolve }) : await base(path, options))
  const { wrapper } = await mountLogs(old)
  const next = fixture(page([50], { next_after: 60 }))
  await wrapper.setProps({ api: next.api }); await flushPromises()
  const delayed = channel()
  finish(delayed.body); await flushPromises()
  expect(delayed.cancel).toHaveBeenCalled()
  expect(calls(old.client, '/logs/stream')[0][1].signal.aborted).toBe(true)
  expect(rows(wrapper)).toEqual([50])
  expect(next.state.channels).toHaveLength(1)
 })

 it('discards a stale snapshot after the injected instance API changes', async () => {
  const old = fixture()
  let finish!: (value: LogPage) => void
  old.state.snapshotHandler = () => new Promise(resolve => { finish = resolve })
  const wrapper = mount(LogPanel, { props: { api: old.api }, global }); wrappers.push(wrapper)
  await flushPromises()
  const next = fixture(page([50], { next_after: 60 }))
  await wrapper.setProps({ api: next.api }); await flushPromises()
  finish(page([1], { next_after: 2 }))
  await flushPromises()
  expect(rows(wrapper)).toEqual([50])
  expect(old.state.channels).toHaveLength(0)
  expect(next.state.channels).toHaveLength(1)
 })
})
