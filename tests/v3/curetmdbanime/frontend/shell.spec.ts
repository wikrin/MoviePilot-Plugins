import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { flushPromises, mount } from '@vue/test-utils'
import { h } from 'vue'
import CureShell from '../../../../frontend.v3/curetmdbanime/src/components/CureShell.vue'

type Scope = { mobile: boolean; scrollElement: HTMLElement | null; paginationTarget: HTMLElement | null }
const wrappers: ReturnType<typeof mount>[] = []
const hosts: HTMLElement[] = []
const frames = new Map<number, FrameRequestCallback>()
const observers: { notify: () => void; disconnect: ReturnType<typeof vi.fn> }[] = []
let width = 360
let top = 0
let frameId = 0
let widthScale = 1
beforeEach(() => {
 width = 360; top = 0; frameId = 0; widthScale = 1
 vi.stubGlobal('innerHeight', 800)
 vi.stubGlobal('visualViewport', null)
 vi.stubGlobal('requestAnimationFrame', vi.fn((callback: FrameRequestCallback) => {
  frames.set(++frameId, callback)
  return frameId
 }))
 vi.stubGlobal('cancelAnimationFrame', vi.fn((id: number) => { frames.delete(id) }))
 vi.stubGlobal('ResizeObserver', class {
  disconnect = vi.fn()
  constructor(notify: () => void) { observers.push({ notify, disconnect: this.disconnect }) }
  observe() {}
 })
 vi.spyOn(HTMLElement.prototype, 'clientWidth', 'get').mockImplementation(function () { return this.matches('.ct-shell') ? width : 0 })
 vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(function () {
  return { width: this.matches('.ct-shell') ? width * widthScale : 0, top: this.matches('.ct-shell') ? top : 0 } as DOMRect
 })
})
afterEach(() => {
 wrappers.splice(0).forEach(wrapper => wrapper.unmount())
 hosts.splice(0).forEach(host => host.remove())
 frames.clear(); observers.length = 0
 vi.restoreAllMocks(); vi.unstubAllGlobals()
})
const groups = [
 { id: 'service', title: '服务管理', icon: 'mdi-server', overviewId: 'service-overview', children: [{ id: 'service-config', title: '部署配置' }] },
 { id: 'correction', title: '元数据修正', icon: 'mdi-history', overviewId: 'correction-rules', children: [{ id: 'correction-history', title: '修正历史' }] },
]
async function mountShell(fullscreen = false) {
 const host = document.createElement('div')
 if (fullscreen) host.className = 'v-dialog--fullscreen'
 document.body.append(host); hosts.push(host)
 const scopes: Scope[] = []
 const wrapper = mount(CureShell, {
  attachTo: host,
  props: { page: 'service-overview', groups, groupTitle: '服务管理', pageTitle: '服务概览' },
  slots: { default: (scope: Scope) => { scopes.push(scope); return h('div', { class: 'test-content' }, '正文') } },
  global: { stubs: { 'v-icon': true, 'v-btn': { template: '<button><slot /></button>' } } },
 })
 wrappers.push(wrapper)
 await flushPromises()
 return { wrapper, scopes }
}
const height = (wrapper: ReturnType<typeof mount>) => (wrapper.element as HTMLElement).style.getPropertyValue('--ct-available-height')
async function measure() {
 const callbacks = [...frames.values()]
 frames.clear()
 callbacks.forEach(callback => callback(0))
 await flushPromises()
}

describe('workbench viewport sizing and scroll ownership', () => {
 it.each([360, 820])('fills a fullscreen host at width %i, including tablet/landscape sidebar layouts', async value => {
  width = value
  const { wrapper } = await mountShell(true)
  expect(height(wrapper)).toBe('800px')
 })

 it('does not subtract a fullscreen dialog transition offset from the viewport height', async () => {
  top = 40
  const { wrapper } = await mountShell(true)
  expect(height(wrapper)).toBe('800px')
 })

 it('uses layout width rather than the fullscreen enter-animation scale for responsive pagination', async () => {
  width = 746; widthScale = .95
  const { scopes } = await mountShell(true)
  expect(scopes.at(-1)?.mobile).toBe(false)
 })

 it('uses all available embedded mobile height rather than the desktop 84% cap', async () => {
  top = 30
  const { wrapper } = await mountShell()
  expect(height(wrapper)).toBe('758px')
 })

 it.each([
  { offset: 80, expected: '672px' },
  { offset: 300, expected: '488px' },
 ])('preserves the desktop cap within the remaining host space at offset $offset', async ({ offset, expected }) => {
  width = 1000; top = offset
  const { wrapper } = await mountShell()
  expect(height(wrapper)).toBe(expected)
 })

 it('resizes with the visible viewport and releases viewport listeners, observers and animation frames', async () => {
  const viewport = Object.assign(new EventTarget(), { height: 620, offsetTop: 0 })
  vi.stubGlobal('visualViewport', viewport)
  const removeListener = vi.spyOn(viewport, 'removeEventListener')
  const removeWindowListener = vi.spyOn(window, 'removeEventListener')
  const { wrapper } = await mountShell(true)
  expect(height(wrapper)).toBe('620px')
  viewport.height = 260
  viewport.dispatchEvent(new Event('resize'))
  await measure()
  expect(height(wrapper)).toBe('260px')
  viewport.height = 740
  viewport.dispatchEvent(new Event('scroll'))
  await measure()
  expect(height(wrapper)).toBe('740px')
  viewport.dispatchEvent(new Event('resize'))
  const pendingFrame = frameId
  wrapper.unmount(); wrappers.splice(wrappers.indexOf(wrapper), 1)
  expect(removeListener).toHaveBeenCalledWith('resize', expect.any(Function))
  expect(removeListener).toHaveBeenCalledWith('scroll', expect.any(Function))
  expect(removeWindowListener).toHaveBeenCalledWith('resize', expect.any(Function))
  expect(observers[0].disconnect).toHaveBeenCalledOnce()
  expect(cancelAnimationFrame).toHaveBeenCalledWith(pendingFrame)
  expect(frames.size).toBe(0)
 })

  it.each(['service-overview', 'service-config', 'service-logs', 'correction-rules', 'correction-history'])('assigns the mobile scroller for %s and resets it on page changes', async page => {
  const { wrapper, scopes } = await mountShell(true)
  await wrapper.setProps({ page: page === 'service-overview' ? 'service-config' : 'service-overview' })
  const main = wrapper.find('.ct-main').element as HTMLElement
  const layout = wrapper.find('.ct-layout').element as HTMLElement
  const nav = wrapper.find('.ct-nav').element
  expect(scopes.at(-1)?.mobile).toBe(true)
   expect(scopes.at(-1)?.scrollElement).toBe(layout)
  expect(layout.contains(nav)).toBe(true)
  expect(layout.contains(main)).toBe(true)
  layout.scrollTop = 500
  main.scrollTop = 200
  await wrapper.setProps({ page })
  expect(layout.scrollTop).toBe(0)
   expect(main.scrollTop).toBe(0)
   expect(scopes.at(-1)?.scrollElement).toBe(layout)
  expect(scopes.at(-1)?.paginationTarget).toBe(wrapper.find('.ct-pagination-host').element)
  expect(wrapper.find('.ct-frame').classes().includes('ct-frame--history')).toBe(page === 'correction-history')
  expect(wrapper.find('.ct-frame').classes().includes('ct-frame--logs')).toBe(page === 'service-logs')
  })

  it.each([719, 720, 1099, 1100])('uses the shared mobile/desktop interaction breakpoint at %i', async value => {
   width = value
   const { wrapper, scopes } = await mountShell()
   expect(scopes.at(-1)?.mobile).toBe(value < 720)
   await wrapper.findAll('.ct-nav-parent')[1].trigger('click')
   expect(wrapper.emitted('update:page')?.at(-1)).toEqual(['correction-rules'])
   expect(wrapper.find('#ct-nav-children-correction').exists()).toBe(true)
   expect(wrapper.find('#ct-nav-children-service').exists()).toBe(value >= 720)
   await wrapper.findAll('.ct-nav-toggle')[1].trigger('click')
   expect(wrapper.find('#ct-nav-children-correction').exists()).toBe(false)
   expect(wrapper.findAll('.ct-nav-toggle')[1].attributes('aria-expanded')).toBe('false')
  })

  it('uses the same navigation tree across the mobile breakpoint and preserves desktop expansion and busy state', async () => {
   width = 720
   const { wrapper } = await mountShell()
   const nav = wrapper.find('.ct-nav').element
   await wrapper.setProps({ page: 'correction-history' })
   expect(wrapper.findAll('.ct-nav-children')).toHaveLength(2)
   width = 719; observers[0].notify(); await measure()
   expect(wrapper.findAll('.ct-nav-children')).toHaveLength(1)
   expect(wrapper.find('#ct-nav-children-correction').exists()).toBe(true)
   width = 720; observers[0].notify(); await measure()
   expect(wrapper.find('.ct-nav').element).toBe(nav)
   expect(wrapper.findAll('.ct-nav-children')).toHaveLength(2)
   await wrapper.setProps({ busy: true })
   expect(wrapper.findAll('.ct-nav .ct-nav-parent, .ct-nav .ct-nav-toggle, .ct-nav .ct-nav-child')
     .every(button => button.attributes('disabled') !== undefined)).toBe(true)
  })

 it('keeps desktop scrolling separate from the sidebar and switches to shared mobile scrolling on resize', async () => {
  width = 1000
  const { wrapper, scopes } = await mountShell(true)
  const main = wrapper.find('.ct-main').element
  const layout = wrapper.find('.ct-layout').element
  expect(scopes.at(-1)?.scrollElement).toBe(main)
  expect(main.contains(wrapper.find('.ct-nav').element)).toBe(false)
  width = 360
  observers[0].notify()
  await measure()
  expect(scopes.at(-1)?.mobile).toBe(true)
  expect(scopes.at(-1)?.scrollElement).toBe(layout)
  width = 1000
  observers[0].notify()
  await measure()
  expect(scopes.at(-1)?.mobile).toBe(false)
  expect(scopes.at(-1)?.scrollElement).toBe(main)
 })

 it('recalculates height and responsive slot context after window and container resizing', async () => {
  const { wrapper, scopes } = await mountShell()
  expect(height(wrapper)).toBe('788px')
  width = 1000
  vi.stubGlobal('innerHeight', 900)
  window.dispatchEvent(new Event('resize'))
  await measure()
  expect(height(wrapper)).toBe('756px')
  expect(scopes.at(-1)?.mobile).toBe(false)
  width = 480
  observers[0].notify()
  await measure()
  expect(height(wrapper)).toBe('888px')
  expect(scopes.at(-1)?.mobile).toBe(true)
 })
})
