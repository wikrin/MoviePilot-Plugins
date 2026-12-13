import { afterEach, describe, expect, it, vi } from 'vitest'
import { mount, flushPromises } from '@vue/test-utils'
import { createVuetify } from 'vuetify'
import * as components from 'vuetify/components'
import * as directives from 'vuetify/directives'
import Config from '../../../../frontend.v3/curetmdbanime/src/components/Config.vue'
import RuntimePanel from '../../../../frontend.v3/curetmdbanime/src/components/RuntimePanel.vue'
import HistoryPanel from '../../../../frontend.v3/curetmdbanime/src/components/HistoryPanel.vue'
import LogPanel from '../../../../frontend.v3/curetmdbanime/src/components/LogPanel.vue'
import { TextDecoder, TextEncoder } from 'node:util'
import { ReadableStream } from 'node:stream/web'
import { defaults } from '../../../../frontend.v3/curetmdbanime/src/api'

vi.stubGlobal('TextDecoder', TextDecoder)
vi.stubGlobal('TextEncoder', TextEncoder)
vi.stubGlobal('ReadableStream', ReadableStream)
vi.stubGlobal('EventSource', vi.fn())
vi.stubGlobal('ResizeObserver', class { observe() { } unobserve() { } disconnect() { } })
vi.stubGlobal('IntersectionObserver', class { observe() { } unobserve() { } disconnect() { } })
window.matchMedia = vi.fn().mockImplementation(() => ({ matches: false, addEventListener() { }, removeEventListener() { } }))
const wrappers: any[] = []
const vuetify = () => createVuetify({ components, directives })
afterEach(() => { wrappers.forEach(wrapper => wrapper.unmount()); wrappers.length = 0; vi.useRealTimers() })
const integer = () => () => true
const button = (wrapper: any, label: string) => wrapper.findAll('button').find((item: any) => item.text() === label)!

function emptyHistory() {
    const end = Math.floor(Date.now() / 1800000) * 1800 + 1800
    return { items: [], interval_seconds: 1800, window_hours: 24, window_start: end - 86400, window_end: end, generated_at: Date.now() / 1000, checked_at: null, monitoring: false, message: '' }
}

const runtimeClient = (status: Record<string, unknown>) => ({
    get: vi.fn(async (path: string) => path === 'upstreams/history' ? emptyHistory() : status),
    post: vi.fn(),
})

function mockClient() {
    return {
        get: vi.fn(async (path: string) => {
            if (path.endsWith('/logs/stream')) return new ReadableStream({ start(controller) {
                controller.enqueue(new TextEncoder().encode('id: 0\nevent: cursor\ndata: {"after":0}\n\n'))
            } })
            if (path.endsWith('/status')) return {
                log_available: true, log_stream_available: true,
                state: 'stopped', error: '', mode: 'local', address: 'http://127.0.0.1:8632', pid: null,
                installed_version: '', required_version: '1.0.0', binary_exists: false,
                health: { version: 'dev', status: 'ok', capabilities: { logs: true, upstreams: true, persistent_logs: true, log_stream: true } },
                busy: false, controllable: true, enabled: true, patched: false,
            }
            if (path.endsWith('/upstreams/history')) return emptyHistory()
            if (path.endsWith('/upstreams')) return { checked_at: '2025-01-01T00:00:00Z', items: [] }
            if (path.endsWith('/logs')) return { items: [], next_after: 0, next_before: 0, has_more: false, has_older: false, max_limit: 2000, gap: false,
                retention: { oldest_id: 0, newest_id: 0, file_count: 1, max_files: 5, max_size_bytes: 10485760 } }
            if (path.endsWith('/history')) return { items: [], total: 0, counts: {} }
            return { state: 'stopped', mode: 'local', controllable: true }
        }),
        post: vi.fn(async () => ({ deleted: 1 })),
    }
}

describe('Config top actions', () => {
    it.each([false, true])('uses shared action geometry hooks with a flat save and subdued close for saved enabled=%s', async enabled => {
        const api = mockClient()
        const wrapper = mount(Config, { props: { initialConfig: { ...defaults, enabled }, api }, global: { plugins: [vuetify()] } })
        wrappers.push(wrapper)
        await flushPromises()
        const toggle = wrapper.find('.ct-plugin-enable')
        const save = wrapper.findComponent('.ct-save-config')
        const close = wrapper.findComponent('.ct-close-config')
        expect(wrapper.findAll('button.ct-config-action')).toHaveLength(3)
        expect(toggle.classes()).toContain('ct-config-action')
        expect(toggle.classes().includes('ct-plugin-enable--enabled')).toBe(enabled)
        expect(toggle.attributes('aria-pressed')).toBe(String(enabled))
        expect(save.classes()).toContain('ct-config-action')
        expect(save.props()).toMatchObject({ color: 'primary', variant: 'flat', size: 'small', disabled: true })
        expect(close.classes()).toContain('ct-config-action')
        expect(close.props()).toMatchObject({ color: 'default', variant: 'text', size: 'small', disabled: false })
        expect(close.attributes('aria-label')).toBe('关闭配置')
        await close.trigger('click')
        expect(wrapper.emitted('close')).toEqual([[]])
        expect(wrapper.emitted('save')).toBeUndefined()
        expect(api.post).not.toHaveBeenCalled()
    })

    it('changes enable emphasis with the draft without losing native focus or keyboard semantics', async () => {
        const host = document.createElement('div')
        document.body.append(host)
        const api = mockClient()
        const wrapper = mount(Config, { attachTo: host, props: { initialConfig: { ...defaults }, api }, global: { plugins: [vuetify()] } })
        wrappers.push(wrapper)
        try {
            await flushPromises()
            const toggle = wrapper.find('.ct-plugin-enable')
            const native = toggle.element as HTMLButtonElement
            expect(native.tagName).toBe('BUTTON')
            expect(native.type).toBe('button')
            expect(native.disabled).toBe(false)
            expect(native.tabIndex).toBe(0)
            expect(toggle.find('.v-icon').attributes('aria-hidden')).toBe('true')
            expect(toggle.classes()).not.toContain('ct-plugin-enable--enabled')
            native.focus()
            expect(document.activeElement).toBe(native)
            for (const key of ['Enter', ' ']) {
                for (const type of ['keydown', 'keyup']) {
                    const event = new KeyboardEvent(type, { key, bubbles: true, cancelable: true })
                    native.dispatchEvent(event)
                    expect(event.defaultPrevented).toBe(false)
                }
            }
            // jsdom does not implement keyboard default activation; exercise the native click separately.
            native.click()
            await flushPromises()
            expect(document.activeElement).toBe(native)
            expect(toggle.classes()).toContain('ct-plugin-enable--enabled')
            expect(toggle.attributes('aria-pressed')).toBe('true')
            expect(toggle.text()).toContain('插件：已启用')
            const pending = wrapper.find('.ct-enable-pending')
            expect(pending.text()).toBe('待保存')
            expect(toggle.attributes('aria-describedby')?.split(' ')).toContain(pending.attributes('id'))
            expect(button(wrapper, '保存配置').attributes('disabled')).toBeUndefined()
            expect(wrapper.emitted('save')).toBeUndefined()
            expect(api.post).not.toHaveBeenCalled()
            native.click()
            await flushPromises()
            expect(toggle.classes()).not.toContain('ct-plugin-enable--enabled')
            expect(toggle.attributes('aria-pressed')).toBe('false')
            expect(wrapper.find('.ct-enable-pending').exists()).toBe(false)
            expect(button(wrapper, '保存配置').attributes('disabled')).toBeDefined()
        } finally {
            wrapper.unmount()
            wrappers.splice(wrappers.indexOf(wrapper), 1)
            host.remove()
        }
    })
})

describe('Config card surfaces', () => {
    it('marks deployment and correction cards as static host surfaces without wrapping settings', async () => {
        const api = mockClient()
        const wrapper = mount(Config, { props: { initialConfig: { ...defaults }, api }, global: { plugins: [vuetify()] } })
        wrappers.push(wrapper)
        await flushPromises()
        await button(wrapper, '部署与运行配置').trigger('click'); await flushPromises()
        const deployment = wrapper.get('[aria-label="部署与运行配置"] > .ct-card')
        expect(deployment.classes()).toEqual(expect.arrayContaining(['ct-card', 'app-surface', 'app-surface-static']))
        expect(deployment.findAll('.app-surface')).toHaveLength(0)
        expect(deployment.find('.ct-settings-list').exists()).toBe(true)
        expect(wrapper.findAll('.ct-card')).toHaveLength(1)
        await wrapper.findAll('.ct-nav-parent')[1].trigger('click'); await flushPromises()
        const correction = wrapper.get('[aria-label="修正规则"] > .ct-card')
        expect(correction.classes()).toEqual(expect.arrayContaining(['ct-card', 'app-surface', 'app-surface-static']))
        expect(correction.findAll('.app-surface')).toHaveLength(0)
        expect(correction.find('.ct-settings-list').exists()).toBe(true)
        expect(wrapper.findAll('.ct-card')).toHaveLength(1)
        expect(api.post).not.toHaveBeenCalled()
        expect(wrapper.emitted('save')).toBeUndefined()
    })
})

describe('Config host workflow', () => {
    it('keeps page instances, draft fields, history expansion and log scroll nodes when the container crosses both breakpoints', async () => {
        let width = 390
        const widthSpy = vi.spyOn(HTMLElement.prototype, 'clientWidth', 'get').mockImplementation(function () {
            return this.matches('.ct-shell') ? width : 0
        })
        const frameSpy = vi.spyOn(window, 'requestAnimationFrame').mockImplementation(callback => { callback(0); return 1 })
        try {
            const api = mockClient()
            const originalGet = api.get.getMockImplementation()!
            api.get.mockImplementation(async path => path.endsWith('/history') ? {
                items: [{ media_key: 'tv:1', title: '响应式保留记录', latest: 1795341600, count: 1,
                    counts: { changed: 1 }, last: { reason: '保留原因' } }], total: 1, counts: { changed: 1 },
            } : path.endsWith('/history/records') ? { items: [], total: 0 } : originalGet(path))
            const wrapper = mount(Config, { props: { initialConfig: { ...defaults }, api }, global: { plugins: [vuetify()] } })
            wrappers.push(wrapper)
            await flushPromises()
            const saveNode = wrapper.find('.ct-save-config').element
            const saveInstance = wrapper.findComponent('.ct-save-config').vm.$
            expect(wrapper.findAll('.ct-save-config')).toHaveLength(1)
            expect(wrapper.find('.ct-dock').element.contains(saveNode)).toBe(true)
            await button(wrapper, '部署与运行配置').trigger('click'); await flushPromises()
            await wrapper.find('input[type="number"]').setValue('9001')
            await wrapper.findAll('.ct-nav-parent')[1].trigger('click'); await flushPromises()
            await button(wrapper, '修正历史').trigger('click'); await flushPromises()
            await wrapper.find('.ct-history-details-toggle').trigger('click'); await flushPromises()
            const history = wrapper.findComponent(HistoryPanel).vm.$
            expect(wrapper.find('.ct-header-actions').element.contains(saveNode)).toBe(true)
            let requests = api.get.mock.calls.length
            for (const value of [479, 480, 719, 720, 1099, 1100, 390]) {
                width = value; window.dispatchEvent(new Event('resize')); await flushPromises()
                expect(wrapper.findComponent(HistoryPanel).vm.$).toBe(history)
                expect(wrapper.find('.ct-save-config').element).toBe(saveNode)
                expect(wrapper.findComponent('.ct-save-config').vm.$).toBe(saveInstance)
                expect(wrapper.findAll('.ct-save-config')).toHaveLength(1)
                expect(wrapper.findAll('button.ct-config-action')).toHaveLength(3)
                expect(wrapper.find('.ct-plugin-enable').attributes('aria-label')).toBe('启用插件')
                expect(wrapper.find('.ct-history-details-toggle').attributes('aria-expanded')).toBe('true')
                expect(api.get).toHaveBeenCalledTimes(requests)
            }
            await wrapper.findAll('.ct-nav-parent')[0].trigger('click'); await flushPromises()
            await button(wrapper, '运行日志').trigger('click'); await flushPromises()
            const logs = wrapper.findComponent(LogPanel).vm.$
            const container = wrapper.find('.ct-logs').element as HTMLElement
            container.scrollTop = 42
            requests = api.get.mock.calls.length
            for (const value of [720, 1100, 390]) {
                width = value; window.dispatchEvent(new Event('resize')); await flushPromises()
                expect(wrapper.findComponent(LogPanel).vm.$).toBe(logs)
                expect(wrapper.find('.ct-save-config').element).toBe(saveNode)
                expect(wrapper.findAll('.ct-save-config')).toHaveLength(1)
                expect(wrapper.find(value < 720 ? '.ct-dock' : '.ct-header-actions').element.contains(saveNode)).toBe(true)
                expect(wrapper.find('.ct-logs').element).toBe(container)
                expect(container.scrollTop).toBe(42)
                expect(api.get).toHaveBeenCalledTimes(requests)
            }
            await button(wrapper, '部署与运行配置').trigger('click'); await flushPromises()
            expect(wrapper.find('input[type="number"]').element).toHaveProperty('value', '9001')
        } finally {
            widthSpy.mockRestore()
            frameSpy.mockRestore()
        }
    })

    it('uses a hierarchical service tree and keeps config drafts across service pages', async () => {
        const api = mockClient()
        const wrapper = mount(Config, { props: { initialConfig: { ...defaults }, api, pluginId: 'CloneA' }, global: { plugins: [vuetify()] } })
        wrappers.push(wrapper)
        await flushPromises()

        expect(wrapper.findAll('.ct-nav-parent').map(button => button.text())).toEqual(['服务管理', '元数据修正'])
        expect(wrapper.findAll('.ct-nav-child').map(button => button.text())).toEqual(['部署与运行配置', '运行日志'])
        await wrapper.findAll('.ct-nav-toggle')[1].trigger('click')
        expect(wrapper.findAll('.ct-nav-child').map(button => button.text())).toEqual(['修正规则', '修正历史'])
        await wrapper.findAll('.ct-nav-toggle')[0].trigger('click')
        expect(wrapper.findAll('.ct-nav-child').map(button => button.text())).toEqual(['部署与运行配置', '运行日志'])
        expect(wrapper.text()).not.toContain('插件服务开关')
        expect(wrapper.text()).toContain('运行状态')
        expect(wrapper.text()).toContain('立即检测')

        const enabled = wrapper.find('.ct-header-actions .ct-plugin-enable')
        expect(enabled.attributes('aria-pressed')).toBe('false')
        await enabled.trigger('click')
        await wrapper.findAll('.ct-nav-child').find(button => button.text() === '部署与运行配置')!.trigger('click')
        await flushPromises()
        expect(wrapper.text()).toContain('部署方式')
        expect(wrapper.text()).not.toContain('立即检测')
        expect(enabled.attributes('aria-pressed')).toBe('true')
        await wrapper.find('input[type="number"]').setValue('9001')

        await wrapper.findAll('.ct-nav-child').find(button => button.text() === '运行日志')!.trigger('click')
        await flushPromises()
        expect(wrapper.find('section[aria-label="运行日志"]').exists()).toBe(true)
        expect(wrapper.findComponent(LogPanel).props('mobile')).toBe(true)
        expect(wrapper.find('form').exists()).toBe(false)
        expect(wrapper.find('.ct-main > .ct-heading').exists()).toBe(false)
        expect(wrapper.find('.ct-log-toolbar .ct-log-filter-level').exists()).toBe(false)
        await wrapper.find('.ct-log-filter-button').trigger('click')
        await flushPromises()
        const sheet = document.querySelector('.ct-filter-sheet')!
        expect(sheet.textContent).toContain('仅显示应用日志')
        expect(sheet.textContent).toContain('日志级别')
        expect(api.get.mock.calls.some(([path]) => path.endsWith('/status'))).toBe(true)
        expect(api.get.mock.calls.some(([path]) => path.endsWith('/logs'))).toBe(true)
        expect(api.get.mock.calls.some(([path]) => path.endsWith('/logs/stream'))).toBe(true)
        expect(wrapper.text()).not.toContain('下载日志')
        ;(Array.from(sheet.querySelectorAll('button')).find(item => item.textContent?.trim() === '完成') as HTMLButtonElement).click()
        await flushPromises()

        await wrapper.findAll('.ct-nav-child').find(button => button.text() === '部署与运行配置')!.trigger('click')
        await flushPromises()
        expect((wrapper.find('input[type="number"]').element as HTMLInputElement).value).toBe('9001')
        await wrapper.find('.ct-nav-parent').trigger('click')
        await flushPromises()
        expect(enabled.attributes('aria-pressed')).toBe('true')
        const save = wrapper.findAll('button').find(button => button.text() === '保存配置')!
        await save.trigger('click')
        await flushPromises()
        expect(wrapper.emitted('save')?.[0]?.[0]).toMatchObject({ enabled: true, port: 9001, production_cycle_gap_days: 70, history_max_records: 10000 })
        expect(api.get.mock.calls.every(([path]) => path.startsWith('plugin/CloneA/'))).toBe(true)
    })

    it('keeps the log connection on draft edits but replaces it after the saved target changes', async () => {
        const api = mockClient()
        const wrapper = mount(Config, { props: { initialConfig: { ...defaults, enabled: true }, api, pluginId: 'CloneA' }, global: { plugins: [vuetify()] } })
        wrappers.push(wrapper)
        await flushPromises()
        await button(wrapper, '运行日志').trigger('click')
        await flushPromises()
        const streams = () => api.get.mock.calls.filter(([path]) => path.endsWith('/logs/stream'))
        const previous = streams()[0][1] as { signal: AbortSignal }
        await wrapper.find('.ct-plugin-enable').trigger('click')
        await flushPromises()
        expect(previous.signal.aborted).toBe(false)
        expect(streams()).toHaveLength(1)
        await wrapper.setProps({ initialConfig: { ...defaults, enabled: false, port: 9002 } })
        await flushPromises()
        expect(previous.signal.aborted).toBe(true)
        expect(streams()).toHaveLength(2)
    })

    it('uses an accessible enable button that edits only the draft until the host acknowledges saving', async () => {
        const api = mockClient()
        const wrapper = mount(Config, { props: { initialConfig: { ...defaults, enabled: true }, api }, global: { plugins: [vuetify()] } })
        wrappers.push(wrapper)
        await flushPromises()
        const enabled = wrapper.find('.ct-header-actions .ct-plugin-enable')
        expect(enabled.element.tagName).toBe('BUTTON')
        expect(enabled.attributes()).toMatchObject({ type: 'button', 'aria-label': '启用插件', 'aria-pressed': 'true' })
        expect(enabled.text()).toContain('插件：已启用')
        expect(wrapper.find('.ct-enable-hint').attributes('id')).toBe(enabled.attributes('aria-describedby'))
        expect(wrapper.find('.ct-enable-pending').exists()).toBe(false)
        expect(wrapper.find('input[type="checkbox"]').exists()).toBe(false)

        await enabled.trigger('click')
        expect(enabled.attributes('aria-pressed')).toBe('false')
        expect(enabled.text()).toContain('插件：未启用')
        expect(wrapper.find('.ct-enable-pending').text()).toBe('待保存')
        expect(api.post).not.toHaveBeenCalled()
        expect(wrapper.emitted('save')).toBeUndefined()
        await enabled.trigger('click')
        expect(wrapper.find('.ct-enable-pending').exists()).toBe(false)
        expect(button(wrapper, '保存配置').attributes('disabled')).toBeDefined()

        await enabled.trigger('click')
        await button(wrapper, '保存配置').trigger('click')
        await flushPromises()
        expect(wrapper.emitted('save')?.[0]?.[0]).toMatchObject({ enabled: false })
        expect(wrapper.find('.ct-enable-pending').exists()).toBe(true)
        await wrapper.setProps({ initialConfig: { ...defaults, enabled: false } })
        expect(enabled.attributes('aria-pressed')).toBe('false')
        expect(wrapper.find('.ct-enable-pending').exists()).toBe(false)
        expect(button(wrapper, '保存配置').attributes('disabled')).toBeDefined()
        expect(api.post).not.toHaveBeenCalled()
    })

    it('shows enable pending state only for enable changes, not other unsaved settings', async () => {
        const api = mockClient()
        const wrapper = mount(Config, { props: { initialConfig: { ...defaults }, api }, global: { plugins: [vuetify()] } })
        wrappers.push(wrapper)
        await flushPromises()
        await wrapper.findAll('.ct-nav-child').find(item => item.text() === '部署与运行配置')!.trigger('click')
        await flushPromises()
        await wrapper.find('input[type="number"]').setValue('9001')
        const enabled = wrapper.find('.ct-header-actions .ct-plugin-enable')
        expect(wrapper.text()).toContain('配置尚未保存')
        expect(wrapper.find('.ct-enable-pending').exists()).toBe(false)
        await enabled.trigger('click')
        expect(wrapper.find('.ct-enable-pending').exists()).toBe(true)
        await enabled.trigger('click')
        expect(wrapper.find('.ct-enable-pending').exists()).toBe(false)
        expect(button(wrapper, '保存配置').attributes('disabled')).toBeUndefined()
        expect(api.post).not.toHaveBeenCalled()
    })

    it.each(['control', 'probe'])('disables the global enable button during %s requests', async kind => {
        const client = mockClient()
        let finish!: (value: unknown) => void
        const waiting = new Promise(resolve => { finish = resolve })
        const api = { get: client.get, post: vi.fn(() => waiting) }
        const wrapper = mount(Config, { props: { initialConfig: { ...defaults, enabled: true }, api }, global: { plugins: [vuetify()] } })
        wrappers.push(wrapper)
        await flushPromises()
        const enabled = wrapper.find('.ct-header-actions .ct-plugin-enable')
        await button(wrapper, kind === 'probe' ? '立即检测' : '启动服务').trigger('click')
        await flushPromises()
        expect(enabled.attributes('disabled')).toBeDefined()
        expect(wrapper.find('.ct-save-config').attributes('disabled')).toBeDefined()
        expect(wrapper.find('.ct-close-config').attributes('disabled')).toBeDefined()
        expect(wrapper.findAll('.ct-nav-parent').every(item => item.attributes('disabled') !== undefined)).toBe(true)
        await enabled.trigger('click')
        await wrapper.find('.ct-save-config').trigger('click')
        await wrapper.find('.ct-close-config').trigger('click')
        expect(enabled.attributes('aria-pressed')).toBe('true')
        expect(wrapper.emitted('close')).toBeUndefined()
        const status = await client.get('plugin/CureTMDbAnime/status')
        finish(kind === 'probe' ? { health: status.health } : status)
        await flushPromises()
        expect(enabled.attributes('disabled')).toBeUndefined()
        expect(api.post).toHaveBeenCalledTimes(1)
        expect(wrapper.emitted('save')).toBeUndefined()
    })

    it('keeps correction rules and correction history as separate child pages', async () => {
        const api = mockClient()
        const wrapper = mount(Config, { props: { initialConfig: { ...defaults }, api }, global: { plugins: [vuetify()] } })
        wrappers.push(wrapper)
        await flushPromises()
        await wrapper.findAll('.ct-nav-toggle')[1].trigger('click')
        const children = wrapper.findAll('.ct-nav-child')
        await children.find(button => button.text() === '修正规则')!.trigger('click')
        await flushPromises()
        expect(wrapper.text()).toContain('启用元数据修正')
        expect(wrapper.find('.ct-header-actions .ct-plugin-enable').attributes('aria-pressed')).toBe('false')
        expect(wrapper.text()).not.toContain('搜索媒体名 / 原标题 / 副标题')
        await wrapper.findAll('.ct-nav-child').find(button => button.text() === '修正历史')!.trigger('click')
        await flushPromises()
        expect(wrapper.text()).toContain('搜索媒体名 / 原标题 / 副标题')
        expect(wrapper.text()).toContain('历史资源上限')
        const history = wrapper.findComponent(HistoryPanel)
        expect(history.props('mobile')).toBe(true)
        expect(history.props('scrollElement')).toBe(wrapper.find('.ct-layout').element)
        expect(history.props('scrollElement').contains(wrapper.find('.ct-nav').element)).toBe(true)
        expect(history.props('paginationTarget')).toBe(wrapper.find('.ct-pagination-host').element)
        expect(wrapper.find('.ct-header-actions .ct-plugin-enable').exists()).toBe(true)
        expect(wrapper.text()).not.toContain('启用元数据修正')
        await wrapper.find('input[type="number"]').setValue('12000')
        await wrapper.findAll('.ct-nav-child').find(button => button.text() === '修正规则')!.trigger('click')
        await flushPromises()
        expect(wrapper.text()).toContain('配置尚未保存')
        await wrapper.findAll('.ct-nav-child').find(button => button.text() === '修正历史')!.trigger('click')
        await flushPromises()
        expect((wrapper.find('input[type="number"]').element as HTMLInputElement).value).toBe('12000')
        expect(api.get.mock.calls.some(([path]) => path.endsWith('/history'))).toBe(true)
    })

    it('keeps saved service information separate from process resources and displays the pid only once', async () => {
        const address = `http://127.0.0.1:8632/${'long-reverse-proxy-prefix/'.repeat(8)}`
        const api = runtimeClient({
            state: 'running', mode: 'local', pid: 4242, controllable: true,
            address, installed_version: 'installed', required_version: '1.4.0', health: { version: 'dev' }, patched: true,
        })
        const wrapper = mount(RuntimePanel, { props: { api, dirty: false }, global: { plugins: [vuetify()] } })
        wrappers.push(wrapper)
        await flushPromises()
        const service = wrapper.find('.ct-runtime-card')
        const metrics = wrapper.find('.ct-process-metrics')
        expect(wrapper.findAll('.v-card.ct-runtime-card')).toHaveLength(2)
        expect(wrapper.findComponent('.ct-runtime-card').props('variant')).toBe('outlined')
        expect(wrapper.findComponent('.ct-process-metrics').props('variant')).toBe('outlined')
        for (const card of [service, metrics]) {
            expect(card.classes()).not.toContain('app-surface')
            expect(card.element.parentElement?.classList.contains('ct-runtime')).toBe(true)
            expect(card.findAll('.ct-runtime-card')).toHaveLength(0)
        }
        expect(service.find('.ct-runtime-address dd').text()).toBe(address)
        expect(service.find('.ct-runtime-facts').findAll('dt').map(item => item.text())).toEqual(['部署模式', '服务版本', '目标版本', 'TMDB 代理补丁'])
        expect(service.find('.ct-runtime-facts').findAll('dd').map(item => item.text())).toEqual(['插件托管', 'dev', '1.4.0', '已应用'])
        expect(service.find('.ct-process-metrics').exists()).toBe(false)
        expect(metrics.element.parentElement).toBe(service.element.parentElement)
        expect(wrapper.text().match(/PID 4242/g)).toHaveLength(1)
    })

    it('shows a loading message before status arrives without fabricating local information or controls', async () => {
        let finish!: (status: Record<string, unknown>) => void
        const status = new Promise<Record<string, unknown>>(resolve => { finish = resolve })
        const api = runtimeClient({})
        api.get.mockImplementation(async path => path === 'status' ? status : emptyHistory())
        const wrapper = mount(RuntimePanel, { props: { api, dirty: false }, global: { plugins: [vuetify()] } })
        wrappers.push(wrapper)
        await flushPromises()
        expect(wrapper.find('.ct-runtime-loading').text()).toBe('正在读取服务状态…')
        expect(wrapper.find('.ct-runtime-state').text()).toBe('读取中')
        expect(wrapper.find('.ct-runtime-actions').exists()).toBe(false)
        expect(wrapper.find('.ct-runtime-facts').exists()).toBe(false)
        expect(wrapper.find('.ct-process-metrics').exists()).toBe(false)
        expect(wrapper.find('.ct-runtime-note').exists()).toBe(false)
        finish({ state: 'stopped', mode: 'local', pid: null, binary_exists: false, controllable: true, enabled: true, required_version: '1.4.0' })
        await flushPromises()
        expect(wrapper.find('.ct-runtime-loading').exists()).toBe(false)
        expect(wrapper.find('.ct-runtime-state').text()).toBe('已停止')
        expect(wrapper.find('.ct-runtime-facts').text()).toContain('尚未检测')
        expect(button(wrapper, '下载目标版本').exists()).toBe(true)
        expect(wrapper.find('.ct-process-metrics').exists()).toBe(false)
    })

    it.each([
        { name: 'unsampled process', processMetrics: null, values: ['采集中', '采集中', '不可用', '不可用'] },
        { name: 'unsupported network', processMetrics: { pid: 4242, memory_bytes: 1024, cpu_percent: null, network_rx_bytes: null, network_tx_bytes: null, network_rx_rate: null, network_tx_rate: null }, values: ['不可用', '不可用', '不可用', '不可用'] },
    ])('keeps collecting and unavailable resource states for $name rather than displaying zeros', async ({ processMetrics, values }) => {
        const api = runtimeClient({ state: 'running', mode: 'local', pid: 4242, process_metrics: processMetrics })
        const wrapper = mount(RuntimePanel, { props: { api, dirty: false }, global: { plugins: [vuetify()] } })
        wrappers.push(wrapper)
        await flushPromises()
        const metrics = wrapper.find('.ct-process-metrics')
        expect(metrics.findAll('.ct-metric-value').map(item => item.text())).toEqual(values)
        expect(metrics.findAll('dd')[1].text()).toBe('采集中')
        expect(metrics.text()).not.toContain('0.0%')
        expect(metrics.text()).not.toContain('0 B/s')
    })

    it('renders resource metrics for the managed process pid only', async () => {
        const api = runtimeClient({
            state: 'running', mode: 'local', pid: 4242, controllable: true,
            process_metrics: {
                pid: 4242, memory_bytes: 50_331_648, cpu_percent: 12.5,
                network_rx_bytes: 2048, network_tx_bytes: 4096,
                network_rx_rate: 1024, network_tx_rate: 512,
            },
        })
        const wrapper = mount(RuntimePanel, { props: { api, dirty: false }, global: { plugins: [vuetify()] } })
        wrappers.push(wrapper)
        await flushPromises()
        const metrics = wrapper.find('.ct-process-metrics')
        expect(metrics.find('h3').text()).toBe('进程资源')
        expect(metrics.find('.ct-process-pid').text()).toBe('PID 4242')
        expect(metrics.findAll('dd').slice(0, 2).map(item => item.text())).toEqual(['48.0 MiB', '12.5%'])
        expect(metrics.findAll('.ct-metric-value').map(item => item.text())).toEqual(['1.0 KiB/s', '512 B/s', '2.0 KiB', '4.0 KiB'])
        expect(metrics.findAll('.ct-metric-direction').map(item => item.text())).toEqual(['接收', '发送', '接收', '发送'])
        expect(wrapper.text()).not.toContain('容器整体指标')
    })

    it('does not render local lifecycle controls for an external service', async () => {
        const api = runtimeClient({ state: 'running', mode: 'external', pid: 4242, controllable: false, required_version: 'local-only-target', health: { version: 'dev', capabilities: {} } })
        const wrapper = mount(RuntimePanel, { props: { api, dirty: false }, global: { plugins: [vuetify()] } })
        wrappers.push(wrapper)
        await flushPromises()
        const buttons = wrapper.findAll('button').map(button => button.text())
        for (const label of ['启动服务', '停止服务', '重启服务', '下载目标版本', '重装目标版本']) expect(buttons).not.toContain(label)
        expect(wrapper.find('.ct-runtime-actions').exists()).toBe(false)
        expect(wrapper.text()).toContain('无法从插件读取外部进程的资源数据')
        expect(wrapper.find('.ct-process-metrics').exists()).toBe(false)
        expect(wrapper.text()).not.toContain('local-only-target')
        expect(wrapper.find('.ct-runtime-facts').findAll('dt').map(item => item.text())).not.toContain('目标版本')
        expect(wrapper.text()).toContain('外部容器只读监测')
    })

    it('keeps only the primary lifecycle action inline on mobile and moves secondary actions into more', async () => {
        const api = runtimeClient({ state: 'running', mode: 'local', controllable: true, enabled: true, binary_exists: true })
        const wrapper = mount(RuntimePanel, { props: { api, dirty: false, mobile: true }, global: { plugins: [vuetify()] } })
        wrappers.push(wrapper)
        await flushPromises()
        const actions = wrapper.find('.ct-runtime-actions')
        expect(actions.findAll('button').map(item => item.text())).toEqual(['停止服务', ''])
        expect(actions.find('.ct-runtime-more').attributes('aria-label')).toBe('更多服务操作')
        expect(actions.text()).not.toContain('重启服务')
        expect(actions.text()).not.toContain('重装目标版本')
        await actions.find('.ct-runtime-more').trigger('click')
        await flushPromises()
        const menu = document.querySelector('.v-overlay--active [aria-label="更多服务操作"]')
        expect(menu?.textContent).toContain('重启服务')
        expect(menu?.textContent).toContain('重装目标版本')
    })

    it('shows only the lifecycle action matching the service state', async () => {
        for (const [state, expected] of [['stopped', '启动服务'], ['running', '停止服务'], ['starting', '停止服务']] as const) {
            const api = runtimeClient({ state, mode: 'local', controllable: true, enabled: true })
            const wrapper = mount(RuntimePanel, { props: { api, dirty: false }, global: { plugins: [vuetify()] } })
            wrappers.push(wrapper)
            await flushPromises()
            const header = wrapper.find('.ct-runtime-header')
            const buttons = header.findAll('button').map(button => button.text())
            expect(buttons).toContain(expected)
            expect(buttons).not.toContain(expected === '启动服务' ? '停止服务' : '启动服务')
            expect(header.find('.ct-runtime-title h3').text()).toBe('运行状态')
            expect(header.find('.ct-runtime-state').exists()).toBe(true)
            expect(buttons).not.toContain('立即检测')
        }
    })

    it.each([
        ['stopped', false, '启动服务', 'start'],
        ['running', true, '停止服务', 'stop'],
        ['running', true, '重启服务', 'restart'],
        ['stopped', false, '下载目标版本', 'download'],
        ['running', true, '重装目标版本', 'update'],
    ] as const)('maps %s / %s / %s to the original %s action with host confirmation', async (state, binaryExists, label, action) => {
        const status = { state, mode: 'local', controllable: true, enabled: true, binary_exists: binaryExists }
        const api = runtimeClient(status)
        api.post.mockResolvedValue(status)
        const confirm = vi.fn(async () => true)
        const wrapper = mount(RuntimePanel, { props: { api, dirty: false }, global: { plugins: [vuetify()], provide: { 'moviepilot:confirm': confirm } } })
        wrappers.push(wrapper)
        await flushPromises()
        await button(wrapper.find('.ct-runtime-header'), label).trigger('click')
        await flushPromises()
        expect(api.post).toHaveBeenCalledWith('control', { action })
        expect(confirm).toHaveBeenCalledTimes(action === 'start' ? 0 : 1)
        if (action === 'start' || action === 'restart') {
            expect(wrapper.text()).toContain('请在运行状态中核对实际状态')
            expect(wrapper.text()).not.toContain('下方检测结果')
        }
    })

    it.each(['dirty', 'busy'])('keeps lifecycle actions disabled while %s', async reason => {
        const api = runtimeClient({ state: 'running', mode: 'local', controllable: true, enabled: true, binary_exists: true, busy: reason === 'busy' })
        const wrapper = mount(RuntimePanel, { props: { api, dirty: reason === 'dirty' }, global: { plugins: [vuetify()] } })
        wrappers.push(wrapper)
        await flushPromises()
        expect(wrapper.find('.ct-runtime-actions').findAll('button').every(item => item.attributes('disabled') !== undefined)).toBe(true)
        expect(button(wrapper, '立即检测').attributes('disabled')).toBeDefined()
        expect(button(wrapper, '刷新图表').attributes('disabled')).toBeUndefined()
        await button(wrapper, '停止服务').trigger('click')
        expect(api.post).not.toHaveBeenCalled()
    })

    it('keeps start and restart disabled for a saved disabled plugin without blocking downloads', async () => {
        const api = runtimeClient({ state: 'stopped', mode: 'local', controllable: true, enabled: false, binary_exists: true })
        const wrapper = mount(RuntimePanel, { props: { api, dirty: false }, global: { plugins: [vuetify()] } })
        wrappers.push(wrapper)
        await flushPromises()
        expect(button(wrapper, '启动服务').attributes('disabled')).toBeDefined()
        expect(button(wrapper, '重启服务').attributes('disabled')).toBeDefined()
        expect(button(wrapper, '重装目标版本').attributes('disabled')).toBeUndefined()
    })

    it('keeps inline confirmation in the runtime card and rechecks unsaved config before executing', async () => {
        const api = runtimeClient({ state: 'running', mode: 'local', controllable: true, enabled: true })
        const wrapper = mount(RuntimePanel, { props: { api, dirty: false }, global: { plugins: [vuetify()] } })
        wrappers.push(wrapper)
        await flushPromises()
        await button(wrapper, '停止服务').trigger('click')
        expect(wrapper.find('.ct-runtime-card').text()).toContain('停止后将恢复原始 TMDB 连接')
        expect(api.post).not.toHaveBeenCalled()
        await wrapper.setProps({ dirty: true })
        expect(button(wrapper, '确认操作').attributes('disabled')).toBeDefined()
        await button(wrapper, '确认操作').trigger('click')
        expect(api.post).not.toHaveBeenCalled()
        await button(wrapper, '取消').trigger('click')
        expect(wrapper.findAll('button').some(item => item.text() === '确认操作')).toBe(false)
    })

    it('keeps cleanup scope and filters fixed during confirmation', async () => {
        let decide: (value: boolean) => void = () => { }
        const confirmation = new Promise<boolean>(resolve => { decide = resolve })
        const confirm = vi.fn(() => confirmation)
        const api = { get: vi.fn(async () => ({ items: [], total: 0, counts: {} })), post: vi.fn(async () => ({ deleted: 1 })) }
        const wrapper = mount(HistoryPanel, {
            props: { api, busy: false, maxRecords: defaults.history_max_records, integer },
            global: { plugins: [vuetify()], provide: { 'moviepilot:confirm': confirm } },
        })
        wrappers.push(wrapper)
        await flushPromises()
        expect(wrapper.text()).toContain('标题与副标题相同视为一个资源。')
        expect(wrapper.text()).not.toContain('30 天')
        const cleanup = wrapper.findAll('button').find(button => button.text() === '清理历史')!
        await cleanup.trigger('click')
        expect(confirm).toHaveBeenCalledWith(expect.objectContaining({ content: '将删除最后一次剩余分类处理后超过 21 天的资源及其分类和累计处理次数。' }))
        expect(api.post).not.toHaveBeenCalled()
        await wrapper.find('input').setValue('new query')
        decide(true)
        await flushPromises()
        expect(api.post).toHaveBeenCalledWith('history/cleanup', { scope: 'expired', query: '', result: '', confirmed: true })
    })
})
