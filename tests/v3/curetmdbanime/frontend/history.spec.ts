import { readFileSync } from 'node:fs'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { flushPromises, mount } from '@vue/test-utils'
import { nextTick } from 'vue'
import HistoryPanel from '../../../../frontend.v3/curetmdbanime/src/components/HistoryPanel.vue'
import HistoryRecords from '../../../../frontend.v3/curetmdbanime/src/components/HistoryRecords.vue'
import { defaults, formatTime, type Group, type RecordItem } from '../../../../frontend.v3/curetmdbanime/src/api'
import { createHostPreviewApi } from './host-preview.api'

const Field = { props: ['modelValue', 'disabled'], emits: ['update:modelValue'], template: '<input :value="modelValue" :disabled="disabled" @input="$emit(\'update:modelValue\', $event.target.value)" />' }
const Pagination = { props: ['modelValue', 'disabled'], emits: ['update:modelValue'], template: '<nav :data-page="modelValue" :aria-disabled="disabled" />' }
const global = { stubs: {
 'v-bottom-sheet': { props: ['modelValue', 'activator', 'persistent', 'openOnClick'], template: '<div />' },
 'v-card': true, 'v-card-title': true, 'v-card-text': true, 'v-card-actions': true, 'v-spacer': true,
 'v-select': Field, 'v-text-field': Field, 'v-pagination': Pagination,
 'v-btn': { props: ['disabled', 'loading', 'icon'], template: '<button type="button" :disabled="disabled || loading" :data-icon="icon"><slot /></button>' },
 'v-chip': { template: '<span><slot /></span>' }, 'v-alert': { template: '<div role="alert"><slot /></div>' },
 'v-icon': { props: ['icon'], template: '<i :data-icon="icon" />' }, 'v-progress-linear': true,
} }
const wrappers: ReturnType<typeof mount>[] = []
const elements: HTMLElement[] = []
const observers: { callback: () => void; observe: ReturnType<typeof vi.fn>; disconnect: ReturnType<typeof vi.fn> }[] = []
beforeEach(() => {
 vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
 vi.stubGlobal('ResizeObserver', class {
  disconnect = vi.fn()
  observe = vi.fn()
  constructor(callback: () => void) { observers.push({ callback, observe: this.observe, disconnect: this.disconnect }) }
 })
})
afterEach(() => {
 wrappers.splice(0).forEach(wrapper => wrapper.unmount())
 elements.splice(0).forEach(element => element.remove())
 observers.length = 0
 vi.restoreAllMocks(); vi.useRealTimers(); vi.unstubAllGlobals()
})
const record: RecordItem = {
 id: 'attempt-1', title: '胆大党', created_at: 1795341600, resource_title: 'DAN DA DAN S01E01',
 result: 'changed', original_range: 'S1E1', final_range: 'S1E2', reason: '已修正季集范围', strategy: 'mapping', source: 'recognition',
 resource_subtitle: '原始副标题', subtitle_known: true, count: 9, selected_count: 6,
 counts: { changed: 6, failed: 3 }, results: {
  changed: { count: 6, latest_at: 1795341600, latest_order: 2, original_range: 'S1E1', final_range: 'S1E2', reason: '已修正季集范围', strategy: 'mapping', source: 'search' },
  failed: { count: 3, latest_at: 1795341590, latest_order: 1, original_range: 'S1E1', final_range: 'S1E1', reason: '分类失败摘要', strategy: '', source: 'subscribe' },
 },
}
const groups: Group[] = [
 { media_key: 'tv:240411', title: '胆大党', tmdb_id: '240411', latest: record.created_at, count: 6,
   counts: { skipped: 3, failed: 1, changed: 2, unchanged: 0 }, call_count: 18, call_counts: { changed: 6, skipped: 9, failed: 3 }, last: record },
 { media_key: 'unknown:hash', title: '未识别媒体', tmdb_id: '', latest: record.created_at, count: 1,
   counts: { skipped: 1 }, call_count: 2, call_counts: { skipped: 2 }, last: { ...record, id: 'attempt-2', reason: '' } },
]
function fixture() {
 return {
  get: vi.fn(async (path: string) => path === 'history/records'
   ? { items: [record], total: 1 }
    : { items: groups, total: 23, counts: { changed: 2, skipped: 4, failed: 1 }, resource_count: 7, call_count: 20, call_counts: { changed: 6, skipped: 11, failed: 3 } }),
   post: vi.fn(async () => ({ deleted: 3, deleted_results: 3, deleted_calls: 9, success: true, failed_media: [] })),
 }
}
async function mountHistory(api = fixture(), extraProps = {}) {
 const wrapper = mount(HistoryPanel, {
  props: { api, busy: false, maxRecords: defaults.history_max_records, integer: () => () => true, ...extraProps },
  slots: { intro: '<div class="ct-heading"><h2>修正历史</h2></div>' }, global,
 })
 wrappers.push(wrapper)
 await flushPromises()
 return { wrapper, api }
}
const button = (wrapper: ReturnType<typeof mount>, label: string) => wrapper.findAll('button').find(item => item.text() === label)!
async function select(wrapper: ReturnType<typeof mount>, selector: string, value: string | number) {
 wrapper.findComponent(selector).vm.$emit('update:modelValue', value)
 await nextTick(); await flushPromises()
}

describe('correction history layout and controls', () => {
 it('marks retention, list, media and resource cards as static host surfaces without marking controls or summaries', async () => {
  const { wrapper, api } = await mountHistory()
  expect(api.get.mock.calls.map(([path]) => path)).toEqual(['history'])
  for (const selector of ['.ct-history-retention', '.ct-history-list', '.ct-history-card']) {
   const cards = wrapper.findAll(selector)
   expect(cards.length).toBeGreaterThan(0)
   for (const card of cards) {
    expect(card.classes()).toEqual(expect.arrayContaining(['ct-card', 'app-surface', 'app-surface-static']))
   }
  }
  await wrapper.get('.ct-history-details-toggle').trigger('click'); await flushPromises()
  const resource = wrapper.get('.ct-record')
  expect(resource.classes()).toEqual(expect.arrayContaining(['ct-record', 'app-surface', 'app-surface-static']))
  expect(resource.element.tagName).toBe('ARTICLE')
  expect(resource.get('.ct-record-title').text()).toBe(record.resource_title)
  expect(resource.get('.ct-record-subtitle').text()).toBe(`副标题：${record.resource_subtitle}`)
  expect(resource.get('.ct-record-total').text()).toBe('累计处理 9 次')
  expect(resource.get('.ct-record-summary time').text()).toBe(formatTime(record.created_at))
  expect(resource.get('.ct-record-source').text()).toContain('来源：recognition')
  expect(resource.findAll('.app-surface')).toHaveLength(0)
  expect(wrapper.findAll('.app-surface')).toHaveLength(5)
  for (const selector of ['.ct-history-frozen-header', '.ct-history-counts', '.ct-history-title-line', '.ct-history-details-toggle', '.ct-record-count', '.ct-record-summary']) {
   expect(wrapper.findAll(selector).every(node => !node.classes().includes('app-surface'))).toBe(true)
  }
  expect(api.get).toHaveBeenLastCalledWith('history/records', { media_key: 'tv:240411', page: 1, page_size: 10, result: '', query: '' })
  expect(api.get.mock.calls.map(([path]) => path)).toEqual(['history', 'history/records'])
  expect(api.post).not.toHaveBeenCalled()
 })

 it('wraps the toolbar and padded results in one themed card after retention, without an extra title', async () => {
  const { wrapper, api } = await mountHistory()
  const list = wrapper.get('.ct-history-list')
  expect(list.classes()).toContain('ct-card')
  expect(list.element.previousElementSibling).toBe(wrapper.get('.ct-history-intro').element)
  expect(list.element.children).toHaveLength(2)
  expect(list.element.children[0]).toBe(list.get('.ct-history-frozen-header').element)
  expect(list.element.children[1]).toBe(list.get('.ct-history-list-body').element)
  expect(list.get('.ct-history-list-body').classes()).toContain('ct-card-body')
  expect(list.findAll('.ct-history-list-body > .ct-history-card')).toHaveLength(2)
  expect(list.find('.ct-card-header').exists()).toBe(false)
  expect(list.findAll('h2')).toHaveLength(0)
  api.get.mockResolvedValueOnce({ items: [], total: 0, counts: {}, status: {
   pending_objects: 2, pending_bytes: 0, scheduler_available: true, last_error: '', rejected: 0,
  } } as any)
  await wrapper.get('[aria-label="刷新修正历史"]').trigger('click'); await flushPromises()
  const body = list.get('.ct-history-list-body')
  expect(body.text()).toContain('2 个资源尚未落库')
  expect(body.text()).toContain('暂无符合条件的修正记录')
  const css = readFileSync('src/styles/cure.css', 'utf8')
  expect(css.match(/\.ct-history-list \{[^}]+\}/)?.[0]).toContain('overflow: visible')
  expect(css.match(/\.ct-history-frozen-header \{[^}]+\}/)?.[0]).toContain('position: sticky')
  expect(css).toContain('clip-path: var(--ct-history-body-clip, none)')
  expect(css).not.toContain('.ct-history-frozen-header--stuck::before')
 })

 it('shows resource-only overview and media counters even when calls differ and category resources overlap', async () => {
  const api = fixture()
  api.get.mockResolvedValueOnce({ items: [{ ...groups[0], counts: { changed: 4, skipped: 4, failed: 1 } }],
   total: 1, resource_count: 6, call_count: 18, counts: { changed: 4, skipped: 4, failed: 1 },
   call_counts: { changed: 12, skipped: 12, failed: 3 },
  } as any)
  const { wrapper } = await mountHistory(api)
  expect(wrapper.get('.ct-history-counts').findAll('span').map(chip => chip.text())).toEqual([
   '已修正 4', '未改动 0', '已跳过 4', '失败 1',
  ])
  expect(wrapper.get('.ct-history-total').text()).toBe('共 6 次')
  expect(wrapper.get('.ct-history-title-line').text()).toContain('已修正 4')
  expect(wrapper.get('.ct-history-title-line').text()).toContain('已跳过 4')
  const counters = wrapper.get('.ct-history-counts').text() + wrapper.get('.ct-history-title-line').text()
  expect(counters).not.toMatch(/累计处理|个资源|18|12|\//)
  await wrapper.get('.ct-history-details-toggle').trigger('click'); await flushPromises()
  expect(wrapper.get('.ct-record-total').text()).toBe('累计处理 9 次')
  expect(wrapper.get('.ct-record-counts').text()).toContain('已修正 6 次')
 })

 it('places title, TMDB ID and ordered counters on the first row, followed by latest attempt and reason', async () => {
  const { wrapper } = await mountHistory()
  const card = wrapper.find('.ct-history-card')
  const title = card.find('.ct-history-title-line')
  expect(Array.from(title.element.children).map(element => element.textContent)).toEqual([
    '胆大党', 'TMDB 240411', '共 6 次', '已修正 2', '已跳过 3', '失败 1',
  ])
  const body = card.find('.ct-card-body')
  expect(Array.from(body.element.children).slice(0, 3).map(element => element.className)).toEqual([
   'ct-history-title-line', 'ct-history-latest', 'ct-history-reason',
  ])
   expect(card.find('.ct-history-latest').text()).toBe(`最近处理 ${formatTime(record.created_at)}`)
  expect(card.find('.ct-history-reason').text()).toBe(record.reason)
  const unknown = wrapper.findAll('.ct-history-card')[1]
  expect(unknown.find('.ct-history-tmdb').exists()).toBe(false)
  expect(unknown.find('.ct-history-reason').text()).toBe('无额外原因')
  expect(wrapper.find('.ct-history-counts').text()).toContain('未改动 0')
  expect(wrapper.text()).not.toContain('查看修正尝试')
 })

 it('uses a full-width footer toggle and only loads attempt details when expanded', async () => {
  const { wrapper, api } = await mountHistory()
  const card = wrapper.find('.ct-history-card')
  const toggle = card.find('.ct-history-details-toggle')
  const details = wrapper.find(`[id="${toggle.attributes('aria-controls')}"]`).element
  expect(toggle.element.parentElement).toBe(card.element)
  expect(toggle.element.previousElementSibling).toBe(card.find('.ct-card-body').element)
  expect(toggle.element.nextElementSibling).toBe(details)
  expect(card.find('.ct-card-body').find('.ct-history-details-toggle').exists()).toBe(false)
  expect(toggle.text()).toBe('')
   expect(toggle.attributes()).toMatchObject({ type: 'button', 'aria-expanded': 'false', 'aria-label': '展开 胆大党 的资源明细' })
  expect(toggle.find('[data-icon]').attributes('data-icon')).toBe('mdi-chevron-down')
  expect(details.hasAttribute('hidden')).toBe(true)
  expect(api.get.mock.calls.some(([path]) => path === 'history/records')).toBe(false)
  await card.find('.ct-history-reason').trigger('click')
  expect(toggle.attributes('aria-expanded')).toBe('false')
  await toggle.trigger('click'); await flushPromises()
  expect(toggle.attributes('aria-expanded')).toBe('true')
  expect(toggle.find('[data-icon]').attributes('data-icon')).toBe('mdi-chevron-up')
  expect(details.hasAttribute('hidden')).toBe(false)
   expect(api.get).toHaveBeenCalledWith('history/records', { media_key: 'tv:240411', page: 1, page_size: 10, result: '', query: '' })
  expect(wrapper.find('.ct-record').text()).toContain(record.resource_title)
  await toggle.trigger('click')
  expect(wrapper.find('.ct-record').exists()).toBe(false)
  await select(wrapper, '.ct-history-result-filter', 'failed')
  await toggle.trigger('click'); await flushPromises()
   expect(api.get).toHaveBeenLastCalledWith('history/records', { media_key: 'tv:240411', page: 1, page_size: 10, result: 'failed', query: '' })
  const targets = wrapper.findAll('.ct-history-details-toggle').map(item => item.attributes('aria-controls'))
  expect(new Set(targets).size).toBe(groups.length)
 })

 it('keeps manual cleanup below retention settings and snapshots the confirmed filters', async () => {
  const { wrapper, api } = await mountHistory()
  const retention = wrapper.find('.ct-history-retention-body')
  expect(Array.from(retention.element.children).slice(0, 2).map(element => element.className)).toEqual(['ct-settings-list', 'ct-cleanup'])
  await wrapper.find('.ct-history-search').setValue('胆大党')
  await vi.advanceTimersByTimeAsync(300); await flushPromises()
  await select(wrapper, '.ct-history-result-filter', 'skipped')
  await select(wrapper, '.ct-cleanup input', 'filtered')
  await button(wrapper, '清理历史').trigger('click')
  expect(retention.text()).toContain('当前筛选的所有页')
  expect(api.post).not.toHaveBeenCalled()
  await wrapper.find('.ct-history-search').setValue('其他标题')
  await select(wrapper, '.ct-history-result-filter', 'failed')
  await select(wrapper, '.ct-cleanup input', 'all')
  await button(wrapper, '确认清理').trigger('click'); await flushPromises()
  expect(api.post).toHaveBeenCalledWith('history/cleanup', { scope: 'filtered', query: '胆大党', result: 'skipped', confirmed: true })
   expect(wrapper.text()).toContain('清理完成：影响 3 个资源，删除 3 个分类，移除 9 次累计处理。')
 })

 it('keeps pagination outside the scroll region and resets reading position and page when filters change', async () => {
  const { wrapper, api } = await mountHistory()
  const scroller = wrapper.find('.ct-history-records').element as HTMLElement
  const list = wrapper.find('.ct-history-list').element
  vi.spyOn(scroller, 'getBoundingClientRect').mockReturnValue({ top: 40 } as DOMRect)
  vi.spyOn(scroller, 'clientTop', 'get').mockReturnValue(2)
  vi.spyOn(list, 'clientTop', 'get').mockReturnValue(1)
  vi.spyOn(list, 'getBoundingClientRect').mockImplementation(() => ({ top: 300 - scroller.scrollTop } as DOMRect))
  expect(wrapper.find('.ct-history-records .ct-history-pagination').exists()).toBe(false)
  expect(wrapper.find('.ct-history-pagination').element.parentElement).toBe(wrapper.element)
  expect(wrapper.find('.ct-history-page-summary').text()).toContain('1–10 / 23 部媒体')
  scroller.scrollTop = 800
  wrapper.findComponent(Pagination).vm.$emit('update:modelValue', 2)
  await nextTick(); await flushPromises()
  expect(scroller.scrollTop).toBe(259)
  expect(api.get).toHaveBeenLastCalledWith('history', { page: 2, page_size: 10, query: '', result: '' })
  expect(wrapper.find('.ct-history-page-summary').text()).toContain('11–20 / 23 部媒体')
  await select(wrapper, '.ct-history-page-size', 20)
  expect(api.get).toHaveBeenLastCalledWith('history', { page: 1, page_size: 20, query: '', result: '' })
  await wrapper.find('.ct-history-search').setValue('胆')
  await vi.advanceTimersByTimeAsync(200)
  await wrapper.find('.ct-history-search').setValue('胆大党')
  const requestCount = api.get.mock.calls.length
  await vi.advanceTimersByTimeAsync(299)
  expect(api.get).toHaveBeenCalledTimes(requestCount)
  await vi.advanceTimersByTimeAsync(1); await flushPromises()
  expect(api.get).toHaveBeenLastCalledWith('history', { page: 1, page_size: 20, query: '胆大党', result: '' })
 })

 it('teleports the mobile pager and rebinds sticky-header measurement when the scroll container changes', async () => {
  const scroller = document.createElement('div')
  const target = document.createElement('div')
  document.body.append(scroller, target); elements.push(scroller, target)
  scroller.style.scrollPaddingTop = '17px'
  let listTop = 300
  let toolbarHeight = 88
  vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(function () {
   return { top: this.matches('.ct-history-list') ? listTop : 40, bottom: 400 } as DOMRect
  })
  vi.spyOn(HTMLElement.prototype, 'offsetHeight', 'get').mockImplementation(function () { return this.matches('.ct-history-frozen-header') ? toolbarHeight : 0 })
  const removeListener = vi.spyOn(scroller, 'removeEventListener')
  const { wrapper } = await mountHistory(fixture(), { mobile: true, scrollElement: scroller, paginationTarget: target })
  const header = wrapper.find('.ct-history-frozen-header')
  expect(target.querySelector('.ct-history-pagination')).not.toBeNull()
  expect(wrapper.find('.ct-history-pagination').exists()).toBe(false)
  expect(scroller.style.scrollPaddingTop).toBe('100px')
  expect(header.classes()).not.toContain('ct-history-frozen-header--stuck')
  listTop = 20
  scroller.dispatchEvent(new Event('scroll')); await nextTick()
  expect(header.classes()).toContain('ct-history-frozen-header--stuck')
  toolbarHeight = 120
  observers[0].callback()
  expect(scroller.style.scrollPaddingTop).toBe('132px')
  await wrapper.setProps({ mobile: false })
  expect(target.querySelector('.ct-history-pagination')).toBeNull()
  expect(wrapper.find('.ct-history-pagination').exists()).toBe(true)
  expect(scroller.style.scrollPaddingTop).toBe('17px')
  expect(removeListener).toHaveBeenCalledWith('scroll', expect.any(Function))
  expect(observers[0].disconnect).toHaveBeenCalledOnce()
  const records = wrapper.find('.ct-history-records').element as HTMLElement
  expect(records.style.scrollPaddingTop).toBe('132px')
  wrapper.unmount(); wrappers.splice(wrappers.indexOf(wrapper), 1)
  expect(records.style.scrollPaddingTop).toBe('')
  expect(observers[1].disconnect).toHaveBeenCalledOnce()
 })

 it('shares card surface tokens across the frozen header and pagination while clipping scrolled content', () => {
  const css = readFileSync('src/styles/cure.css', 'utf8')
  const rule = (selector: string) => css.match(new RegExp(`${selector.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')} \\{([^}]+)\\}`))?.[1]
  const header = rule('.ct-history-frozen-header')
  expect(header).toContain('position: sticky')
  expect(header).toContain('isolation: isolate')
  expect(header).toContain('background: transparent')
  for (const corner of ['border-start-start-radius', 'border-start-end-radius']) {
   expect(header).toContain(`${corner}: var(--ct-radius)`)
  }
  const material = rule('.ct-history-frozen-header::after')
  expect(material).toContain('inset: 0')
  expect(material).toContain('border-radius: inherit')
  expect(material).toContain('background: var(--ct-surface-fill)')
  expect(material).toContain('backdrop-filter: var(--ct-surface-filter, var(--app-grouped-list-backdrop-filter, none))')
  expect(css).not.toContain('.ct-history-frozen-header::before')
  expect(rule('.ct-history-frozen-header--stuck')).not.toMatch(/radius|inset|background|overflow/)
  const list = rule('.ct-history-list')
  expect(list).toContain('overflow: visible')
  expect(list).toContain('background: transparent')
  expect(list).toContain('border-width: 0')
  expect(list).not.toContain('clip-path:')
  expect(header).toContain('border: var(--ct-border)')
  const body = rule('.ct-history-list-body')
  expect(body).toContain('background: var(--ct-surface-fill)')
  expect(body).toContain('border-inline: var(--ct-border)')
  expect(body).toContain('clip-path: var(--ct-history-body-clip, none)')
  const pagination = rule('.ct-history-pagination')
  expect(pagination).toContain('background: var(--ct-surface-fill)')
  expect(pagination).toContain('border-inline: var(--ct-border)')
  expect(pagination).toContain('border-block: var(--ct-border)')
  expect(pagination).toContain('border-end-start-radius: var(--ct-radius)')
  expect(css).toContain('border-radius: 9px !important')
  expect(css).toContain('background-color: rgba(var(--v-theme-primary), 0.14) !important')
 })

 it('clips only the tall results body behind a stuck header and restores it on resize, return-to-top and unmount', async () => {
  let listTop = 220
  let bodyTop = 309
  let toolbarHeight = 88
  vi.spyOn(HTMLElement.prototype, 'clientTop', 'get').mockImplementation(function () {
   return this.matches('.ct-history-records') ? 2 : this.matches('.ct-history-list') ? 1 : 0
  })
  vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(function () {
   const top = this.matches('.ct-history-list') ? listTop : this.matches('.ct-history-list-body') ? bodyTop :
    this.matches('.ct-history-frozen-header') ? Math.max(listTop + 1, 42) : 40
   return { top, bottom: top + (this.matches('.ct-history-frozen-header') ? toolbarHeight : 12000) } as DOMRect
  })
  vi.spyOn(HTMLElement.prototype, 'offsetHeight', 'get').mockImplementation(function () {
   return this.matches('.ct-history-frozen-header') ? toolbarHeight : 12000
  })
  const { wrapper, api } = await mountHistory()
  const scroller = wrapper.get('.ct-history-records').element as HTMLElement
  const header = wrapper.get('.ct-history-frozen-header')
  const body = wrapper.get('.ct-history-list-body').element as HTMLElement
  const list = wrapper.get('.ct-history-list').element as HTMLElement
  const clip = () => body.style.getPropertyValue('--ct-history-body-clip')
  const removeListener = vi.spyOn(scroller, 'removeEventListener')
  expect(header.classes()).not.toContain('ct-history-frozen-header--stuck')
  expect(clip()).toBe('')
  expect(scroller.style.scrollPaddingTop).toBe('100px')
  expect(observers).toHaveLength(1)
  expect(observers[0].observe).toHaveBeenCalledWith(body)
  listTop = 30; bodyTop = 119
  scroller.dispatchEvent(new Event('scroll')); await nextTick()
  expect(header.classes()).toContain('ct-history-frozen-header--stuck')
  expect(clip()).toBe('inset(11px -100vmax -100vmax)')
  listTop = -2000; bodyTop = -1911
  scroller.dispatchEvent(new Event('scroll')); await nextTick()
  expect(clip()).toBe('inset(2041px -100vmax -100vmax)')
  toolbarHeight = 120
  observers[0].callback()
  expect(scroller.style.scrollPaddingTop).toBe('132px')
  expect(clip()).toBe('inset(2073px -100vmax -100vmax)')
  // Resizing the body back below the header must not leave an unnecessary clip while still stuck.
  bodyTop = 180
  observers[0].callback()
  expect(clip()).toBe('')
  listTop = 220; bodyTop = 341
  scroller.dispatchEvent(new Event('scroll')); await nextTick()
  expect(header.classes()).not.toContain('ct-history-frozen-header--stuck')
  expect(clip()).toBe('')
  listTop = -2000; bodyTop = -1879
  scroller.dispatchEvent(new Event('scroll')); await nextTick()
  expect(clip()).toBe('inset(2041px -100vmax -100vmax)')
  expect(list.style.getPropertyValue('--ct-history-body-clip')).toBe('')
  expect(header.element.getAttribute('style')).toBeNull()
  expect(observers).toHaveLength(1)
  expect(api.get).toHaveBeenCalledTimes(1)
  wrapper.unmount(); wrappers.splice(wrappers.indexOf(wrapper), 1)
  expect(clip()).toBe('')
  expect(scroller.style.scrollPaddingTop).toBe('')
  expect(removeListener).toHaveBeenCalledWith('scroll', expect.any(Function))
  expect(observers[0].disconnect).toHaveBeenCalledOnce()
 })

 it('waits for a mobile scroller and restores prior body clip and scroll padding when rebinding or refs become unavailable', async () => {
  const first = document.createElement('div')
  const second = document.createElement('div')
  document.body.append(first, second); elements.push(first, second)
  first.style.scrollPaddingTop = '17px'; second.style.scrollPaddingTop = '23px'
  vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(function () {
   return { top: this.matches('.ct-history-list') ? -400 : this.matches('.ct-history-list-body') ? -300 : 40, bottom: 128 } as DOMRect
  })
  vi.spyOn(HTMLElement.prototype, 'offsetHeight', 'get').mockReturnValue(88)
  const { wrapper, api } = await mountHistory(fixture(), { mobile: true, scrollElement: null })
  const body = wrapper.get('.ct-history-list-body').element as HTMLElement
  const header = wrapper.get('.ct-history-frozen-header')
  const previousClip = 'inset(4px -10px -10px)'
  body.style.setProperty('--ct-history-body-clip', previousClip, 'important')
  const previousClipPriority = body.style.getPropertyPriority('--ct-history-body-clip')
  expect(observers).toHaveLength(0)
  expect(header.classes()).not.toContain('ct-history-frozen-header--stuck')
  await wrapper.setProps({ scrollElement: first })
  expect(first.style.scrollPaddingTop).toBe('100px')
  expect(body.style.getPropertyValue('--ct-history-body-clip')).toBe('inset(428px -100vmax -100vmax)')
  expect(header.classes()).toContain('ct-history-frozen-header--stuck')
  await wrapper.setProps({ scrollElement: second })
  expect(first.style.scrollPaddingTop).toBe('17px')
  expect(second.style.scrollPaddingTop).toBe('100px')
  expect(observers[0].disconnect).toHaveBeenCalledOnce()
  await wrapper.setProps({ scrollElement: null })
  expect(second.style.scrollPaddingTop).toBe('23px')
  expect(body.style.getPropertyValue('--ct-history-body-clip')).toBe(previousClip)
  expect(body.style.getPropertyPriority('--ct-history-body-clip')).toBe(previousClipPriority)
  expect(header.classes()).not.toContain('ct-history-frozen-header--stuck')
  expect(observers[1].disconnect).toHaveBeenCalledOnce()
  await wrapper.setProps({ mobile: false })
  expect(body.style.getPropertyValue('--ct-history-body-clip')).toBe('inset(428px -100vmax -100vmax)')
  const records = wrapper.get('.ct-history-records').element as HTMLElement
  expect(records.style.scrollPaddingTop).toBe('100px')
  wrapper.unmount(); wrappers.splice(wrappers.indexOf(wrapper), 1)
  expect(records.style.scrollPaddingTop).toBe('')
  expect(body.style.getPropertyValue('--ct-history-body-clip')).toBe(previousClip)
  expect(body.style.getPropertyPriority('--ct-history-body-clip')).toBe(previousClipPriority)
  expect(observers[2].disconnect).toHaveBeenCalledOnce()
  expect(api.get).toHaveBeenCalledTimes(1)
 })

 it('disables filters, cleanup, details and pagination while busy', async () => {
  const { wrapper } = await mountHistory(fixture(), { busy: true })
  expect(wrapper.find('.ct-history-search').attributes('disabled')).toBeDefined()
  expect(wrapper.find('.ct-history-result-filter').attributes('disabled')).toBeDefined()
  expect(wrapper.find('.ct-history-page-size').attributes('disabled')).toBeDefined()
  expect(wrapper.findComponent(Pagination).props('disabled')).toBe(true)
  expect(button(wrapper, '清理历史').attributes('disabled')).toBeDefined()
  expect(wrapper.find('.ct-history-details-toggle').attributes('disabled')).toBeDefined()
 })

 it('keeps progress in the frozen header and reports loading failures without showing a false empty state', async () => {
  let fail!: (reason: Error) => void
  const api = fixture()
  api.get.mockImplementationOnce(() => new Promise((_, reject) => { fail = reject }))
  const { wrapper } = await mountHistory(api)
  expect(wrapper.find('.ct-history-frozen-header [aria-label="正在读取修正历史"]').exists()).toBe(true)
  expect(wrapper.findComponent(Pagination).props('disabled')).toBe(true)
  fail(new Error('历史读取失败')); await flushPromises()
  expect(wrapper.text()).toContain('历史读取失败')
  expect(wrapper.text()).not.toContain('暂无符合条件的修正记录')
  await button(wrapper, '重试').trigger('click'); await flushPromises()
  expect(wrapper.findAll('.ct-history-card')).toHaveLength(2)
  expect(wrapper.findComponent(Pagination).props('disabled')).toBe(false)
 })
})

describe('聚合历史查询与状态', () => {
  it('分类摘要时间使用摘要本身时间，不误用资源其他分类的最近处理时间', async () => {
   const api = fixture()
   api.get.mockResolvedValue({ items: [{ ...groups[0], latest: record.created_at + 100 }], total: 1,
    counts: { changed: 2, failed: 1 }, call_counts: { changed: 6, failed: 3 }, resource_count: 2, call_count: 9 } as any)
   const { wrapper } = await mountHistory(api)
   expect(wrapper.find('.ct-history-latest').text()).toBe(`最近处理 ${formatTime(record.created_at + 100)}`)
   await select(wrapper, '.ct-history-result-filter', 'changed')
   expect(wrapper.find('.ct-history-latest').text()).toBe(`分类摘要时间 ${formatTime(record.created_at)}`)
   expect(wrapper.find('.ct-history-reason').text()).toBe(record.reason)
  })
  it('离线预览按资源精筛，分类统计独立于结果且明细继承字面查询', async () => {
   const { api } = createHostPreviewApi()
   const grouped = await api.get('history', { query: '原始副标题', result: 'skipped' })
   expect(grouped.resource_count).toBe(63 * 2)
   expect(grouped.call_count).toBe(63 * 6)
   expect(grouped.counts).toMatchObject({ changed: 63 * 4, skipped: 63 * 2 })
   expect(grouped.call_counts).toMatchObject({ changed: 63 * 12, skipped: 63 * 6 })
   const details = await api.get('history/records', { media_key: grouped.items[0].media_key, query: '原始副标题', result: 'skipped' })
   expect(details.total).toBe(grouped.items[0].count)
   expect(details.items.every((item: RecordItem) => item.resource_subtitle === '原始副标题' && item.result === 'skipped')).toBe(true)
   expect((await api.get('history', { query: 'dan da dan' })).resource_count).toBe(63 * 12)
   expect((await api.get('history', { query: ' DAN DA DAN ' })).total).toBe(0)
   expect((await api.get('history', { query: '%_' })).total).toBe(0)
  })
 it('每资源一行，空副标题不显示占位，保留分类次数且筛选摘要由响应决定', async () => {
  const api = fixture()
   api.get.mockResolvedValue({ items: [{ ...record, result: 'failed', reason: '分类失败摘要', selected_count: 3, subtitle_known: false, resource_subtitle: null }, { ...record, id: 'known-empty', resource_subtitle: '' }], total: 2 } as any)
  const wrapper = mount(HistoryRecords, { props: { api, mediaKey: 'tv:1', result: 'failed', query: '完整%_ 字面' }, global })
  wrappers.push(wrapper); await flushPromises()
  expect(api.get).toHaveBeenLastCalledWith('history/records', { media_key: 'tv:1', page: 1, page_size: 10, result: 'failed', query: '完整%_ 字面' })
   expect(wrapper.findAll('.ct-record')).toHaveLength(2)
   expect(wrapper.findAll('.ct-record')[0].get('.ct-record-summary time').text()).toBe(formatTime(record.created_at))
   expect(wrapper.findAll('.ct-record')[0].findAll('.ct-record-count').map(chip => chip.text())).toEqual(['已修正 6 次', '失败 3 次'])
   expect(wrapper.findAll('.ct-record')[0].get('[data-result="failed"]').classes()).toContain('ct-record-count--selected')
   expect(wrapper.findAll('.ct-record')[0].get('[data-result="failed"]').attributes('aria-current')).toBe('true')
   expect(wrapper.findAll('.ct-record')[0].get('[data-result="changed"]').attributes('aria-current')).toBeUndefined()
   for (const card of wrapper.findAll('.ct-record')) {
    expect(card.find('.ct-record-subtitle').exists()).toBe(false)
    expect(card.text()).not.toContain('（已确认为空）')
    expect(card.text()).not.toContain('未知来源')
   }
  expect(wrapper.text()).toContain('累计处理 9 次')
  expect(wrapper.text()).toContain('选中分类 3 次')
  expect(wrapper.text()).toContain('已修正 6 次')
  expect(wrapper.text()).toContain('失败 3 次')
  expect(wrapper.text()).toContain('选中分类最新摘要')
  expect(wrapper.text()).toContain('分类失败摘要')
 })

 it('renders nonempty subtitles regardless of provenance, hides empty subtitles and preserves identity/summary fallbacks', async () => {
  const api = fixture()
  const longTitle = 'Long.Resource.Name.非常长的中英文资源标题.'.repeat(20)
  api.get.mockResolvedValue({ items: [
   { ...record, resource_title: longTitle },
   { ...record, id: 'empty', resource_subtitle: '' },
   { ...record, id: 'unknown-empty', subtitle_known: false, resource_subtitle: null },
   { ...record, id: 'unknown-text', subtitle_known: false, resource_subtitle: '仍需保留的文本' },
   { ...record, id: 'missing', resource_title: '', original_range: '', final_range: '', reason: '', source: '', strategy: '' },
  ], total: 5 } as any)
  const wrapper = mount(HistoryRecords, { props: { api, mediaKey: 'tv:1', result: '', query: '' }, global })
  wrappers.push(wrapper); await flushPromises()
  const cards = wrapper.findAll('.ct-record')
  expect(cards).toHaveLength(5)
  expect(cards[0].get('.ct-record-title').text()).toBe(longTitle)
  expect(cards[0].get('.ct-record-subtitle').text()).toBe('副标题：原始副标题')
  expect(cards[1].find('.ct-record-subtitle').exists()).toBe(false)
  expect(cards[2].find('.ct-record-subtitle').exists()).toBe(false)
  expect(cards[3].get('.ct-record-subtitle').text()).toBe('副标题：仍需保留的文本')
  expect(cards[4].get('.ct-record-title').text()).toBe('无资源标题')
  expect(cards[4].get('.ct-record-range').text()).toBe('未解析 → 未解析')
  expect(cards[4].get('.ct-record-reason').text()).toBe('无额外原因')
  expect(cards[4].get('.ct-record-source').text()).toBe('来源：未知')
  expect(cards[4].get('.ct-record-summary').text()).toContain('资源最新摘要')
  expect(wrapper.find('.ct-record-selected-count').exists()).toBe(false)
  const css = readFileSync('src/styles/cure.css', 'utf8')
  const titleStyle = css.match(/\.ct-record-title \{[^}]+\}/)?.[0]
  const subtitleStyle = css.match(/\.ct-record-subtitle \{[^}]+\}/)?.[0]
  expect(titleStyle).toContain('font-size: 14px')
  expect(titleStyle).toContain('font-weight: 600')
  expect(titleStyle).toContain('color: rgb(var(--v-theme-on-surface))')
  expect(subtitleStyle).toContain('font-size: 12px')
  expect(subtitleStyle).toContain('font-weight: 400')
  expect(subtitleStyle).toContain('color: var(--ct-muted)')
  expect(subtitleStyle).not.toContain('opacity:')
  expect(css.match(/\.ct-record \{[^}]+\}/)?.[0]).toContain('overflow-wrap: anywhere')
 })

 it('keeps loading, failure and retry inside details and only shows empty state after successful empty results', async () => {
  let fail!: (reason: Error) => void
  const api = fixture()
  api.get.mockImplementationOnce(() => new Promise((_, reject) => { fail = reject }))
  const wrapper = mount(HistoryRecords, { props: { api, mediaKey: 'tv:1', result: '', query: '' }, global })
  wrappers.push(wrapper); await flushPromises()
  expect(wrapper.find('[aria-label="正在读取资源明细"]').exists()).toBe(true)
  expect(wrapper.find('.ct-record-empty').exists()).toBe(false)
  fail(new Error('明细读取失败')); await flushPromises()
  expect(wrapper.get('[role="alert"]').text()).toContain('明细读取失败')
  expect(wrapper.find('.ct-record-empty').exists()).toBe(false)
  api.get.mockResolvedValueOnce({ items: [], total: 0 } as any)
  await button(wrapper, '重试').trigger('click'); await flushPromises()
  expect(wrapper.find('[role="alert"]').exists()).toBe(false)
  expect(wrapper.get('.ct-record-empty').text()).toBe('暂无符合条件的资源明细')
  expect(wrapper.find('[aria-label="资源明细分页"]').exists()).toBe(false)
 })

 it('paginates details independently from the media page and retains content while loading the next ten resources', async () => {
  const api = fixture()
  api.get.mockImplementation(async (path: string) => path === 'history/records'
   ? { items: [record], total: 21 } as any
   : { items: groups, total: 23, counts: {} } as any)
  const { wrapper } = await mountHistory(api)
  await select(wrapper, '.ct-history-page-buttons', 2)
  await wrapper.get('.ct-history-details-toggle').trigger('click'); await flushPromises()
  let finish!: (value: any) => void
  api.get.mockImplementationOnce(() => new Promise(resolve => { finish = resolve }))
  await select(wrapper, '[aria-label="资源明细分页"]', 2)
  expect(api.get).toHaveBeenLastCalledWith('history/records', { media_key: 'tv:240411', page: 2, page_size: 10, result: '', query: '' })
  expect(wrapper.get('.ct-record-title').text()).toBe(record.resource_title)
  expect(wrapper.findComponent('.ct-history-page-buttons').props('modelValue')).toBe(2)
  finish({ items: [{ ...record, id: 'page-two', resource_title: '第二页资源' }], total: 21 }); await flushPromises()
  expect(wrapper.get('.ct-record-title').text()).toBe('第二页资源')
  expect(wrapper.findComponent('[aria-label="资源明细分页"]').props('modelValue')).toBe(2)
  expect(wrapper.findComponent('.ct-history-page-buttons').props('modelValue')).toBe(2)
 })

 it('查询编辑立即废弃旧列表响应，防抖后查询并继承明细条件', async () => {
  let finish!: (value: any) => void
  const api = fixture()
  api.get.mockImplementationOnce(() => new Promise(resolve => { finish = resolve }))
  const { wrapper } = await mountHistory(api)
  await wrapper.find('.ct-history-search').setValue('副标题 字面%_')
  finish({ items: [{ ...groups[0], title: '旧响应' }], total: 1, counts: {} }); await flushPromises()
  expect(wrapper.text()).not.toContain('旧响应')
  await vi.advanceTimersByTimeAsync(300); await flushPromises()
  await wrapper.find('.ct-history-details-toggle').trigger('click'); await flushPromises()
  expect(api.get).toHaveBeenLastCalledWith('history/records', { media_key: 'tv:240411', page: 1, page_size: 10, result: '', query: '副标题 字面%_' })
 })

 it('明细条件变化复位页码且旧响应不能覆盖新摘要', async () => {
  const api = fixture()
  api.get.mockResolvedValue({ items: [record], total: 21 } as any)
  const wrapper = mount(HistoryRecords, { props: { api, mediaKey: 'tv:1', result: '', query: '' }, global })
  wrappers.push(wrapper); await flushPromises()
  let finish!: (value: any) => void
  api.get.mockImplementationOnce(() => new Promise(resolve => { finish = resolve }))
  await select(wrapper, 'nav', 2)
  expect(wrapper.get('.ct-record').text()).toContain(record.resource_title)
  expect(wrapper.find('[aria-label="正在读取资源明细"]').exists()).toBe(true)
  expect(wrapper.findComponent(Pagination).props('disabled')).toBe(true)
  await wrapper.setProps({ query: '原副标题', result: 'failed' }); await flushPromises()
  expect(api.get).toHaveBeenLastCalledWith('history/records', { media_key: 'tv:1', page: 1, page_size: 10, result: 'failed', query: '原副标题' })
  finish({ items: [{ ...record, reason: '过时明细' }], total: 1 }); await flushPromises()
  expect(wrapper.text()).not.toContain('过时明细')
 })

 it('清理分类确认不宣称删除完整资源，部分失败和待写状态不能显示全成功', async () => {
  const api = fixture()
  api.get.mockResolvedValue({ items: groups, total: 23, counts: {}, status: { pending_objects: 2, pending_bytes: 1024, scheduler_available: false, last_error: '数据库离线', rejected: 3 } } as any)
  api.post.mockResolvedValue({ deleted: 1, deleted_results: 1, deleted_calls: 3, success: false, failed_media: ['tv:2'] })
  const { wrapper } = await mountHistory(api)
  expect(wrapper.text()).toContain('2 个资源尚未落库')
  expect(wrapper.text()).toContain('批量调度不可用')
  expect(wrapper.text()).toContain('最近刷写错误：数据库离线')
  expect(wrapper.text()).toContain('已拒收 3 次历史调用')
  await select(wrapper, '.ct-history-result-filter', 'failed')
  await select(wrapper, '.ct-cleanup input', 'filtered')
  await button(wrapper, '清理历史').trigger('click')
  expect(wrapper.text()).toContain('仅删除选中分类及该分类累计处理次数，保留其他分类')
  await button(wrapper, '确认清理').trigger('click'); await flushPromises()
  expect(wrapper.text()).toContain('部分清理失败：影响 1 个资源，删除 1 个分类，移除 3 次累计处理')
  expect(wrapper.text()).not.toContain('清理完成：')
 })
})
