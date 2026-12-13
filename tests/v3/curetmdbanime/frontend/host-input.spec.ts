import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { readFileSync } from 'node:fs'
import { flushPromises, mount } from '@vue/test-utils'
import { defineComponent, nextTick, ref } from 'vue'
import { TextDecoder, TextEncoder } from 'node:util'
import { ReadableStream } from 'node:stream/web'
import HistoryPanel from '../../../../frontend.v3/curetmdbanime/src/components/HistoryPanel.vue'
import LogPanel from '../../../../frontend.v3/curetmdbanime/src/components/LogPanel.vue'
import RuntimePanel from '../../../../frontend.v3/curetmdbanime/src/components/RuntimePanel.vue'
import { defaults } from '../../../../frontend.v3/curetmdbanime/src/api'
import { createHostPreviewVuetify } from './host-preview.vuetify'
import { createHostPreviewApi } from './host-preview.api'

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
  vi.spyOn(window, 'fetch').mockRejectedValue(new Error('集成测试禁止真实网络'))
})
afterEach(async () => {
  wrappers.splice(0).forEach(wrapper => wrapper.unmount())
  hosts.splice(0).forEach(host => host.remove())
  await flushPromises()
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
  vi.useRealTimers()
})

/** 使用真实 display 服务更新断点，不 mock  useDisplay 或原生输入组件。 */
async function renderPanel(panel: 'history' | 'logs', width: number, mobile: boolean, stream = false) {
  vi.stubGlobal('innerWidth', width)
  const host = document.createElement('div')
  document.body.append(host)
  hosts.push(host)
  const vuetify = createHostPreviewVuetify()
  vuetify.display.width.value = width
  const fixture = createHostPreviewApi({ stream })
  const wrapper = mount(panel === 'history' ? HistoryPanel : LogPanel, {
    attachTo: host,
    props: { api: fixture.api, mobile, busy: false, maxRecords: defaults.history_max_records, integer: () => () => true },
    global: { plugins: [vuetify] },
  })
  wrappers.push(wrapper)
  await flushPromises()
  expect(vuetify.display.width.value).toBe(width)
  return { wrapper, vuetify, ...fixture }
}
const debounce = async () => { await vi.advanceTimersByTimeAsync(300); await flushPromises() }

describe('card surface contract', () => {
  it('cure.css supplies the full host-token surface contract with standalone ct/Vuetify fallbacks and no local overrides', () => {
    const css = readFileSync('src/styles/cure.css', 'utf8')
    const surface = css.match(/\.ct-surface \{([^}]+)\}/)?.[1]
    expect(surface).toBeDefined()
    for (const declaration of [
      'border: var(--app-surface-border, var(--ct-border, 1px solid rgba(var(--v-theme-on-surface), 0.1)))',
      'border-radius: var(--app-surface-radius, var(--ct-radius, 14px))',
      'background: var(--app-grouped-list-background, var(--ct-surface, rgb(var(--v-theme-surface))))',
      'box-shadow: var(--app-surface-shadow, none)',
      '-webkit-backdrop-filter: var(--app-grouped-list-backdrop-filter, none)',
      'backdrop-filter: var(--app-grouped-list-backdrop-filter, none)',
    ]) expect(surface).toContain(declaration)
    expect(surface).not.toContain('!important')
    expect(css).not.toContain('.ct-shell .v-card.v-card--variant-outlined')
    for (const selector of ['ct-card', 'ct-record']) {
      const layout = css.match(new RegExp(`\\.${selector} \\{([^}]+)\\}`))?.[1]
      expect(layout).toBeDefined()
      expect(layout).not.toMatch(/(?:border(?:-radius)?|background|box-shadow|backdrop-filter)\s*:/)
    }
    for (const [component, selector] of [['RuntimePanel', 'ct-runtime-card'], ['UpstreamMonitor', 'ct-upstream-history']]) {
      const source = readFileSync(`src/components/${component}.vue`, 'utf8')
      const layout = source.match(new RegExp(`\\.${selector} \\{([^}]+)\\}`))?.[1]
      expect(layout).toBeDefined()
      expect(layout).not.toMatch(/(?:border(?:-radius)?|background|box-shadow|backdrop-filter)\s*:/)
    }
  })

  it('shares host-derived light depth only on business surfaces, without changing dark cards or controls', () => {
    const css = readFileSync('src/styles/cure.css', 'utf8')
    expect(css).toContain('--ct-surface-shadow: var(--app-surface-shadow, none)')
    const light = css.match(/\.ct-shell\.ct-shell--light \.ct-frame \.ct-surface \{([^}]+)\}/)?.[1]
    expect(light).toContain('box-shadow: var(--ct-surface-shadow) !important')
    expect(light).not.toMatch(/background|border|backdrop-filter|padding/)
    expect(css).toContain('--ct-surface-fill: var(--app-grouped-list-background, rgb(var(--v-theme-surface)))')
    expect(css).not.toContain('--ct-surface-fill: rgba(var(--v-theme-surface), 0.95)')
    expect(css).toContain('--ct-surface-filter: blur(8px)')
    const material = css.match(/\.ct-shell\.ct-shell--light \.ct-main \.ct-surface:not\(\.ct-surface--composite\),\s*\.ct-shell\.ct-shell--light \.ct-nav \.ct-service-source\.ct-surface \{([^}]+)\}/)?.[1]
    for (const declaration of [
      'border: var(--ct-border) !important',
      'background-color: var(--ct-surface-fill) !important',
      'background-image: none !important',
      '-webkit-backdrop-filter: var(--ct-surface-filter) !important',
      'backdrop-filter: var(--ct-surface-filter) !important',
    ]) expect(material).toContain(declaration)
    const nested = css.match(/\.ct-shell\.ct-shell--light \.ct-main \.ct-surface\.ct-surface--nested \{([^}]+)\}/)?.[1]
    expect(nested).toContain('backdrop-filter: none !important')
    const history = readFileSync('src/components/HistoryPanel.vue', 'utf8')
    expect(history).toContain('ct-surface ct-surface--composite')
    expect(history).toContain('ct-history-frozen-header ct-surface-header')
    expect(history).toContain('ct-history-list-body ct-surface-body')
  })

  it('runtime cards opt out of the host rounded-lg utility so CSS tokens and no-host fallbacks own their shape', async () => {
    const { api } = createHostPreviewApi()
    const wrapper = mount(RuntimePanel, {
      props: { api, dirty: false },
      global: { plugins: [createHostPreviewVuetify()] },
    })
    wrappers.push(wrapper)
    await flushPromises()
    const cards = wrapper.findAllComponents('.ct-runtime-card')
    expect(cards).toHaveLength(2)
    for (const card of cards) {
      expect(card.classes()).toContain('ct-surface')
      expect(card.classes()).toContain('v-card--rounded')
      expect(card.classes()).not.toContain('rounded-lg')
      expect(card.props('rounded')).toBe(true)
    }
  })

  it.each(['history', 'logs'] as const)('%s retains native VCards for filter sheets and marks only custom outer cards under real Vuetify', async panel => {
    const { wrapper } = await renderPanel(panel, 390, true)
    const cards = wrapper.findAll(panel === 'history' ? '.ct-history-retention, .ct-history-list, .ct-history-card' : '.ct-log-view')
    expect(cards.length).toBeGreaterThan(0)
    for (const card of cards) {
      expect(card.classes()).toEqual(expect.arrayContaining(['ct-card', 'ct-surface', 'app-surface', 'app-surface-static']))
    }
    const sheet = document.querySelector('.ct-filter-sheet')!
    expect(sheet).not.toBeNull()
    expect(sheet.classList.contains('v-card')).toBe(true)
    expect(sheet.classList.contains('app-surface')).toBe(false)
    expect(sheet.querySelectorAll('.app-surface')).toHaveLength(0)
    if (panel === 'logs') {
      expect(wrapper.get('.ct-log-viewport').classes()).not.toContain('app-surface')
      expect(wrapper.findAll('.ct-log')).toHaveLength(200)
      expect(wrapper.findAll('.ct-log').every(row => !row.classes().includes('app-surface'))).toBe(true)
      expect(wrapper.get('.ct-log-view').findAll('.app-surface')).toHaveLength(0)
    } else {
      expect(wrapper.get('.ct-history-frozen-header').classes()).not.toContain('app-surface')
    }
    expect(window.fetch).not.toHaveBeenCalled()
  })
})

describe('真实 AppInput 与搜索输入集成', () => {
  it.each(['history', 'logs'] as const)('%s 在真实注册下跨断点移动相同控件实例与 DOM，不增加查询', async panel => {
    const { wrapper, vuetify, calls } = await renderPanel(panel, 390, true)
    const selectors = panel === 'history'
      ? ['.ct-history-result-filter', '.ct-history-page-size']
      : ['.ct-log-filter-level', '.ct-log-auto']
    const controls = selectors.map(selector => ({
      selector, node: document.querySelector(selector), instance: wrapper.findComponent(selector).vm.$,
    }))
    const count = calls.length
    for (const width of [720, 1100, 390]) {
      vi.stubGlobal('innerWidth', width)
      vuetify.display.update()
      await wrapper.setProps({ mobile: width < 720 })
      await flushPromises()
      for (const { selector, node, instance } of controls) {
        expect(document.querySelectorAll(selector)).toHaveLength(1)
        expect(document.querySelector(selector)).toBe(node)
        expect(wrapper.findComponent(selector).vm.$).toBe(instance)
        expect(node?.closest(width < 720 ? '.ct-filter-sheet' : panel === 'logs' ? '.ct-log-toolbar' : '.ct-history-panel')).not.toBeNull()
      }
      expect(calls).toHaveLength(count)
    }
  })

  it.each([
    ['history', 'Enter'], ['history', ' '], ['logs', 'Enter'], ['logs', ' '],
  ] as const)('%s 搜索保留 label/ARIA、outlined、图标和键盘 %s 清空，不进入两栏', async (panel, key) => {
    const { wrapper, calls, vuetify } = await renderPanel(panel, 390, true)
    const selector = panel === 'history' ? '.ct-history-search' : '.ct-log-search'
    const label = panel === 'history' ? '搜索媒体名 / 原标题 / 副标题' : '搜索日志'
    const search = wrapper.get(selector)
    expect(search.classes()).not.toContain('app-responsive-input')
    expect(search.find('.app-responsive-input__meta').exists()).toBe(false)
    expect(search.find('.v-field--variant-outlined').exists()).toBe(true)
    expect(search.get('.v-field__prepend-inner [data-offline-icon]').attributes('data-offline-icon')).toBe('mdi-magnify')
    const input = search.get('input')
    // 退出适配器后原生 Vuetify label 关联仍然有效，不能仅检查包装层 aria。
    expect(search.findAll('label').some(item => item.attributes('for') === input.attributes('id') && item.text() === label)).toBe(true)
    if (input.attributes('aria-label')) expect(input.attributes('aria-label')).toBe(label)
    await input.setValue('胆大党')
    await debounce()
    const paramsKey = panel === 'history' ? 'query' : 'keyword'
    expect(calls.filter(call => call.path.endsWith(`/${panel === 'history' ? 'history' : 'logs'}`)).at(-1)?.params[paramsKey]).toBe('胆大党')
    const clear = search.get('.v-field__clearable [role="button"]')
    expect(clear.attributes('tabindex')).toBe('0')
    expect(clear.attributes('aria-label')).toBeTruthy()
    ;(clear.element as HTMLElement).focus()
    await clear.trigger('keydown', { key })
    await debounce()
    expect((input.element as HTMLInputElement).value).toBe('')
    expect(calls.filter(call => call.path.endsWith(`/${panel === 'history' ? 'history' : 'logs'}`)).at(-1)?.params[paramsKey]).toBe('')
    vi.stubGlobal('innerWidth', 1280)
    vuetify.display.update()
    await wrapper.setProps({ mobile: false })
    await nextTick()
    expect(wrapper.get(selector).classes()).not.toContain('app-responsive-input')
    expect(window.fetch).not.toHaveBeenCalled()
  })

  it('历史搜索与分类沿用主题卡片圆角，保留真实控件和桌面/抽屉单实例', async () => {
    const css = readFileSync('src/styles/cure.css', 'utf8')
    expect(css.match(/\.ct-history-search \.v-field,\s*\.ct-history-result-filter \.v-field \{[^}]+\}/)?.[0])
      .toContain('border-radius: var(--ct-radius)')
    expect(css.match(/\.ct-filter-sheet \.ct-history-result-filter \{[^}]+\}/)?.[0])
      .toContain('--ct-radius: var(--app-surface-radius, 14px)')
    const { wrapper, vuetify, calls } = await renderPanel('history', 719, true)
    const count = calls.length
    for (const width of [719, 720, 1100, 390]) {
      vi.stubGlobal('innerWidth', width)
      vuetify.display.update()
      await wrapper.setProps({ mobile: width < 720 }); await flushPromises()
      for (const selector of ['.ct-history-search', '.ct-history-result-filter']) {
        const field = wrapper.findComponent(selector)
        expect(field.props('mobileLayout')).toBe(false)
        expect(field.vm.$attrs.variant).toBe('outlined')
        expect(field.vm.$attrs.rounded).toBeUndefined()
        expect(field.get('.v-field').classes()).not.toContain('rounded-lg')
        expect(field.find('.v-field--variant-outlined').exists()).toBe(true)
        expect(field.classes()).not.toContain('app-responsive-input')
      }
      expect(document.querySelectorAll('.ct-history-counts')).toHaveLength(1)
    }
    expect(wrapper.findComponent('.ct-cleanup .app-responsive-input').vm.$attrs.rounded).toBeUndefined()
    expect(calls).toHaveLength(count)
  })

  it('搜索工具栏退出但普通带 label 设置仍适配，覆盖与插件断点不同的窗口', async () => {
    const { wrapper, vuetify } = await renderPanel('history', 820, false)
    expect(vuetify.display.smAndDown.value).toBe(true)
    expect(wrapper.get('.ct-history-search').classes()).not.toContain('app-responsive-input')
    expect(wrapper.get('.ct-history-result-filter').classes()).not.toContain('app-responsive-input')
    expect(wrapper.get('.ct-cleanup .app-responsive-input').exists()).toBe(true)
    const Harness = defineComponent({
      setup() { return { value: ref('普通值') } },
      template: '<v-text-field v-model="value" label="普通设置" class="ordinary-setting" />',
    })
    const setting = mount(Harness, { global: { plugins: [vuetify] } })
    wrappers.push(setting)
    await flushPromises()
    expect(setting.get('.ordinary-setting').classes()).toContain('app-responsive-input')
    expect(setting.get('input').attributes('aria-label')).toBe('普通设置')
    await setting.get('input').setValue('保留值')
    vi.stubGlobal('innerWidth', 1280)
    vuetify.display.update()
    await nextTick()
    expect(setting.get('.ordinary-setting').classes()).not.toContain('app-responsive-input')
    expect((setting.get('input').element as HTMLInputElement).value).toBe('保留值')
  })

  it('浏览器 mock 提供真实面板可读取的分页快照及可控离线 SSE', async () => {
    const { wrapper, api, emitLive, calls } = await renderPanel('logs', 390, true, true)
    expect(wrapper.findAll('.ct-log')).toHaveLength(200)
    expect(calls.some(call => call.path.endsWith('/logs/stream'))).toBe(true)
    expect(wrapper.find('[role="alert"]').exists()).toBe(false)
    emitLive('离线 SSE 验证记录')
    await flushPromises()
    expect(wrapper.findAll('.ct-log').at(-1)?.text()).toContain('离线 SSE 验证记录')
    expect(wrapper.find('[role="alert"]').exists()).toBe(false)
    expect(await api.get('history', { page: 2, page_size: 10 })).toMatchObject({ total: 63, items: expect.any(Array) })
    expect((await api.get('upstreams/history')).items.map((item: { samples: unknown[] }) => item.samples.length)).toEqual([48, 48, 48])
    expect(window.fetch).not.toHaveBeenCalled()
  })

  it('小屏且插件桌面工具栏的级别和自动刷新均退出两栏包装', async () => {
    const { wrapper, vuetify } = await renderPanel('logs', 820, false)
    expect(vuetify.display.smAndDown.value).toBe(true)
    for (const selector of ['.ct-log-search', '.ct-log-filter-level', '.ct-log-auto']) {
      expect(wrapper.get(selector).classes()).not.toContain('app-responsive-input')
    }
    expect(wrapper.get('.ct-log-auto input').attributes('type')).toBe('checkbox')
  })
})
