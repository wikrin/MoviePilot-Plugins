import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { flushPromises, mount } from '@vue/test-utils'
import { TextDecoder, TextEncoder } from 'node:util'
import { ReadableStream } from 'node:stream/web'
import HostPreview from './host-preview.vue'
import Config from '../../../../frontend.v3/curetmdbanime/src/components/Config.vue'
import CureShell from '../../../../frontend.v3/curetmdbanime/src/components/CureShell.vue'
import { VDialog } from 'vuetify/components'
import { createHostPreviewVuetify } from './host-preview.vuetify'
import { createHostPreviewApi } from './host-preview.api'

const wrappers: ReturnType<typeof mount>[] = []
const hosts: HTMLElement[] = []
let documentAttributes: { element: HTMLElement; attributes: [string, string][] }[] = []
beforeEach(() => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval'] })
  vi.stubGlobal('TextDecoder', TextDecoder)
  vi.stubGlobal('TextEncoder', TextEncoder)
  vi.stubGlobal('ReadableStream', ReadableStream)
  vi.stubGlobal('ResizeObserver', class { observe() {} unobserve() {} disconnect() {} })
  vi.stubGlobal('IntersectionObserver', class { observe() {} unobserve() {} disconnect() {} })
  vi.spyOn(window, 'matchMedia').mockImplementation(() => ({ matches: false, addEventListener() {}, removeEventListener() {} }) as MediaQueryList)
  vi.spyOn(window, 'fetch').mockRejectedValue(new Error('离线预览禁止真实网络'))
  documentAttributes = [document.documentElement, document.body].map(element => ({
    element, attributes: Array.from(element.attributes, attribute => [attribute.name, attribute.value]),
  }))
})
afterEach(async () => {
  wrappers.splice(0).forEach(wrapper => wrapper.unmount())
  hosts.splice(0).forEach(host => host.remove())
  await flushPromises()
  for (const { element, attributes } of documentAttributes) {
    Array.from(element.attributes).forEach(attribute => element.removeAttribute(attribute.name))
    attributes.forEach(([name, value]) => element.setAttribute(name, value))
  }
  window.history.replaceState({}, '', '/')
  delete (window as any).hostInputPreview
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
  vi.useRealTimers()
})
async function renderPreview(query: string) {
  window.history.replaceState({}, '', `/?${query}`)
  const host = document.createElement('div')
  document.body.append(host)
  hosts.push(host)
  const vuetify = createHostPreviewVuetify({
    defaultTheme: 'previewLight',
    themes: { previewLight: { dark: false }, previewDark: { dark: true } },
  })
  const wrapper = mount(HostPreview, { attachTo: host, global: { plugins: [vuetify] } })
  wrappers.push(wrapper)
  await flushPromises()
  return { wrapper, vuetify, preview: (window as any).hostInputPreview }
}

describe('HostPreview real host CSS selectors and legacy Config integration', () => {
  it('long-text preview changes only resource title/subtitle fixtures, preserving response summaries and counts', async () => {
    const ordinary = createHostPreviewApi()
    const long = createHostPreviewApi({ longText: true })
    const params = { media_key: 'tv:240411', page: 1, page_size: 10, query: '', result: '' }
    const before = await ordinary.api.get('history/records', params)
    const after = await long.api.get('history/records', params)
    expect(after.total).toBe(before.total)
    expect(after.items[0].resource_title.length).toBeGreaterThan(250)
    expect(after.items[1].resource_subtitle!.length).toBeGreaterThan(250)
    const summaries = (items: typeof before.items) => items.map(({ resource_title, resource_subtitle, ...summary }) => summary)
    expect(summaries(after.items)).toEqual(summaries(before.items))
    const groupedBefore = await ordinary.api.get('history', { query: '', result: '' })
    const groupedAfter = await long.api.get('history', { query: '', result: '' })
    for (const key of ['resource_count', 'call_count', 'counts', 'call_counts', 'total'] as const) {
      expect(groupedAfter[key]).toEqual(groupedBefore[key])
    }
  })

  it('initializes actual host material, color and radius selectors from query parameters without an SDK', async () => {
    const { wrapper, vuetify, preview } = await renderPreview('material=frosted&dark=true&radius=large&embedded=true&enabled=false')
    expect(document.documentElement.dataset).toMatchObject({
      theme: 'glass', glassAppearance: 'frosted', glassColorScheme: 'dark', themeRadius: 'large', glassQuality: 'css',
    })
    expect(document.body.dataset).toMatchObject({ theme: 'glass', glassAppearance: 'frosted', glassQuality: 'css' })
    expect(vuetify.theme.global.current.value.dark).toBe(true)
    expect(preview.embedded.value).toBe(true)
    expect(wrapper.findComponent(Config).props('hostSdk')).toBeUndefined()
    expect(document.querySelector('.ct-plugin-enable')?.getAttribute('aria-pressed')).toBe('false')
    expect(preview.calls.every((call: any) => call.path.startsWith('plugin/HostInputPreview/'))).toBe(true)
    expect(window.fetch).not.toHaveBeenCalled()
  })

  it('uses the actual Vuetify theme to gate shared light card depth without remounting or issuing requests', async () => {
    const { wrapper, preview } = await renderPreview('material=frosted&dark=false')
    const instance = wrapper.findComponent(Config).vm.$
    const shell = document.querySelector('.ct-shell')!
    const surfaces = Array.from(shell.querySelectorAll('.ct-surface'))
    expect(surfaces).toHaveLength(6)
    const requests = preview.calls.length
    for (const dark of [true, false, true, false]) {
      preview.dark.value = dark
      await flushPromises()
      expect(wrapper.findComponent(CureShell).props('themeMode')).toBe(dark ? 'dark' : 'light')
      expect(shell.classList.contains('ct-shell--light')).toBe(!dark)
      expect(document.querySelector('.ct-shell')).toBe(shell)
      expect(Array.from(shell.querySelectorAll('.ct-surface'))).toEqual(surfaces)
      expect(wrapper.findComponent(Config).vm.$).toBe(instance)
      expect(preview.calls).toHaveLength(requests)
    }
  })

  it('changes explicit light/dark and container width controls using the host CSS mechanism while retaining the same Config and draft', async () => {
    const { wrapper, preview } = await renderPreview('width=719&enabled=false')
    const config = wrapper.findComponent(Config)
    const instance = config.vm.$
    const toggle = document.querySelector('.ct-plugin-enable') as HTMLButtonElement
    toggle.click()
    await flushPromises()
    expect(toggle.getAttribute('aria-pressed')).toBe('true')
    const requests = preview.calls.length
    for (const width of [390, 719, 720, 1100]) {
      await wrapper.get('[aria-label="预览容器宽度"]').setValue(String(width))
      expect(preview.width.value).toBe(width)
      expect(wrapper.findComponent(VDialog).props('width')).toBe(width)
      expect(wrapper.findComponent(VDialog).props('maxWidth')).toBe(width)
      for (const dark of [true, false]) {
        await wrapper.get('[aria-label="宿主明暗"]').setValue(String(dark))
        expect(preview.dark.value).toBe(dark)
        expect(document.documentElement.dataset.glassColorScheme).toBe(dark ? 'dark' : 'light')
        expect(document.body.dataset.themePreference).toBe(dark ? 'dark' : 'light')
        expect(wrapper.findComponent(Config).vm.$).toBe(instance)
        expect(document.querySelector('.ct-plugin-enable')).toBe(toggle)
        expect(toggle.getAttribute('aria-pressed')).toBe('true')
        expect(document.querySelectorAll('.ct-save-config')).toHaveLength(1)
        expect(preview.calls).toHaveLength(requests)
      }
    }
    preview.embedded.value = true
    await flushPromises()
    expect(wrapper.findComponent(VDialog).props('width')).toBe(390)
    preview.fullscreen.value = true
    await flushPromises()
    expect(wrapper.findComponent(VDialog).props('fullscreen')).toBe(true)
    expect(wrapper.findComponent(VDialog).props('width')).toBeUndefined()
    expect(wrapper.findComponent(Config).vm.$).toBe(instance)
    expect(window.fetch).not.toHaveBeenCalled()
  })

  it('switches default/glass/frosted light/dark and all host radius presets without remounting Config, losing draft or adding requests', async () => {
    const { wrapper, vuetify, preview } = await renderPreview('material=invalid&radius=invalid&fullscreen=true')
    expect(document.documentElement.dataset).toMatchObject({ theme: 'plain', themeRadius: 'default', glassColorScheme: 'light' })
    const config = wrapper.findComponent(Config)
    const instance = config.vm.$
    const toggle = document.querySelector('.ct-plugin-enable') as HTMLButtonElement
    const save = document.querySelector('.ct-save-config') as HTMLButtonElement
    toggle.click()
    await flushPromises()
    expect(toggle.getAttribute('aria-pressed')).toBe('false')
    expect(save.disabled).toBe(false)
    const requests = preview.calls.length
    for (const material of ['default', 'glass', 'frosted']) {
      await wrapper.get('[aria-label="宿主材质"]').setValue(material)
      for (const radius of ['none', 'small', 'default', 'large', 'extra']) {
        await wrapper.get('[aria-label="宿主圆角"]').setValue(radius)
        preview.dark.value = !preview.dark.value
        await flushPromises()
        expect(document.documentElement.dataset).toMatchObject({
          theme: material === 'default' ? 'plain' : 'glass',
          glassAppearance: material === 'frosted' ? 'frosted' : 'clear',
          themeRadius: radius, glassColorScheme: preview.dark.value ? 'dark' : 'light',
        })
        expect(vuetify.theme.global.current.value.dark).toBe(preview.dark.value)
        expect(wrapper.findComponent(Config).vm.$).toBe(instance)
        expect(document.querySelector('.ct-plugin-enable')).toBe(toggle)
        expect(toggle.getAttribute('aria-pressed')).toBe('false')
        expect(document.querySelectorAll('.ct-save-config')).toHaveLength(1)
        expect(document.querySelector('.ct-save-config')).toBe(save)
        expect(save.disabled).toBe(false)
        expect(preview.calls).toHaveLength(requests)
      }
    }
    save.click()
    await flushPromises()
    expect(config.emitted('save')?.[0]?.[0]).toMatchObject({ enabled: false })
    expect(preview.calls).toHaveLength(requests)
    expect(window.fetch).not.toHaveBeenCalled()
  })
})
