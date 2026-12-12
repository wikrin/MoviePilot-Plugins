<script setup lang="ts">
import { computed, markRaw, onBeforeUnmount, reactive, ref, shallowRef, triggerRef, watch } from 'vue'
import type { Component } from 'vue'
import { useTheme } from 'vuetify'
import AppPage from './components/AppPage.vue'
import Dashboard from './components/Dashboard.vue'
import Config from './components/Config.vue'
import type {
  SubscriptionEnrichmentItem,
  SubscriptionEnrichmentResult,
  HostDialog,
  HostSDK,
  LibraryState,
  PluginAPI,
  ScheduleDTO,
} from './types'
import { addDays, isEnrichmentRequest, formatLocalDate, parseLocalDate } from './utils/schedule'

const theme = useTheme()
const initialQuery = new URLSearchParams(location.search)
const state = reactive({
  surface: initialQuery.get('surface') || 'app',
  scenario: 'many',
  width: 720,
  height: 340,
  automaticHeight: false,
  hidden: false,
  sdk: true,
  dark: false,
  fail: false,
  enrichmentFail: false,
  delay: 80,
  pluginId: 'SubscribeCal-preview',
  allowRefresh: true,
  generation: 0,
})
const calls = reactive<
  Array<{ method: 'GET' | 'POST'; path: string; params?: unknown; body?: unknown; aborted?: boolean }>
>([])
const message = ref('')
const dialog = shallowRef<{
  component: Component
  props: Record<string, unknown>
  events: NonNullable<Parameters<HostDialog>[2]>
  close(): void
} | null>(null)
const component = computed(() =>
  state.surface === 'dashboard' ? Dashboard : state.surface === 'config' ? Config : AppPage,
)
const legacyConfigFixture = {
  enabled: true,
  calc_time: 0,
  interval_minutes: 15,
  calname: '追剧日历',
  cron: '',
  gist_enabled: true,
  dashboard_size: 8,
}
const formatIcsUtcTime = (date: Date) =>
  date
    .toISOString()
    .replace(/[-:]/g, '')
    .replace(/\.\d{3}/, '')
const shows = ['人生切割术', '末日地堡', '流人', '熊家餐馆', '安多', '最后生还者', '暗黑', '怪奇物语']
const posters = ['severance', 'silo', 'slow-horses', 'bear', 'andor', 'last-of-us', 'dark', 'stranger-things']
function buildPreviewEvents(): ScheduleDTO[] {
  if (state.scenario === 'empty') return []
  const make = (offset: number, index: number, unknown = false): ScheduleDTO => {
    const start = parseLocalDate(formatLocalDate())!
    start.setDate(start.getDate() + offset)
    if (!unknown)
      start.setHours(
        state.scenario === 'overlap' ? 20 : state.scenario === 'split' && index === 6 ? 11 : index < 6 ? 1 : 18,
        state.scenario === 'overlap' || state.scenario === 'split' ? 0 : (index % 6) * 10,
      )
    return {
      id: index + 1,
      uid: `${offset}:${index}`,
      season: 2,
      episode: index + 1,
      summary: `[${index + 1}/12]${shows[index % shows.length]} (2026)`,
      title: shows[index % shows.length],
      original_title: [
        'Severance',
        'Silo',
        'Slow Horses',
        'The Bear',
        'Andor',
        'The Last of Us',
        'Dark',
        'Stranger Things',
      ][index % shows.length],
      genres: index % 2 ? ['剧情', '悬疑'] : ['科幻'],
      description: '这是一条用于真实组件交互检查的模拟订阅日程。播出时间可能来自推算，请以实际更新为准。',
      library_state: (['complete', 'none', 'unknown'] as const)[index % 3],
      enrichment_key: `preview:${state.scenario}:${index + 1}`,
      metadata_pending: false,
      library_pending: false,
      type: '电视剧',
      year: '2026',
      dtstart: formatIcsUtcTime(start),
      dtend: formatIcsUtcTime(new Date(+start + (unknown ? 86340000 : (45 + index) * 60000))),
      poster: index === 2 ? 'preview://broken' : index === 3 ? '' : `preview://${posters[index % posters.length]}`,
      vote: index % 3 ? 8.4 : undefined,
    }
  }
  if (state.scenario === 'overlap') return [make(0, 6), make(0, 7), make(0, 9)]
  if (state.scenario === 'split') return [make(0, 0), make(0, 6), make(0, 7)]
  if (state.scenario === 'phases')
    return [
      '01:00',
      '09:00',
      '09:30',
      '10:00',
      '11:00',
      '13:30',
      '14:00',
      '16:30',
      '17:30',
      '18:00',
      '20:00',
      '23:30',
    ].map((clock, index) => {
      const event = make(0, index)
      const start = parseLocalDate(formatLocalDate())!
      const [hours, minutes] = clock.split(':').map(Number)
      start.setHours(hours, minutes, 0, 0)
      return {
        ...event,
        dtstart: formatIcsUtcTime(start),
        dtend: formatIcsUtcTime(new Date(+start + (45 + index) * 60000)),
      }
    })
  if (state.scenario === 'overview')
    return [
      make(-2, 4),
      make(-1, 0),
      make(-1, 1),
      make(-1, 2),
      make(0, 0, true),
      make(0, 6),
      make(0, 7),
      make(1, 4),
      make(1, 5),
      make(6, 6),
      make(7, 7),
    ]
  if (state.scenario === 'sparse') return [make(0, 6), make(0, 7), make(7, 8)]
  if (state.scenario === 'single') return [make(0, 6)]
  if (state.scenario === 'future') return [make(7, 6), make(28, 7)]
  return [
    ...Array.from({ length: 12 }, (_, i) => make(0, i, i === 0)),
    make(-2, 1),
    make(1, 6),
    make(7, 7),
    make(14, 8),
    make(28, 9),
  ]
}
// Local cache is read by GET, but work starts only through POST, like the plugin.
const enrichmentCache = new Map<string, { metadataReadyAt: number; libraryReadyAt: number }>()
let metadataSlot = 0
let librarySlot = 0
const previewTargetKey = (id: number, key: string) => JSON.stringify([id, key])
function previewResult(item: ScheduleDTO): SubscriptionEnrichmentItem {
  const key = item.enrichment_key!
  const cached = enrichmentCache.get(previewTargetKey(item.id, key))
  const slow = state.scenario === 'slow'
  const metadataPending = slow && (!cached || Date.now() < cached.metadataReadyAt)
  const libraryPending = slow && (!cached || Date.now() < cached.libraryReadyAt)
  const states: Record<string, LibraryState> = {}
  for (const event of buildPreviewEvents())
    if (event.id === item.id && event.episode !== undefined)
      states[String(event.episode)] = event.library_state ?? 'unknown'
  return {
    id: item.id,
    key,
    valid: true,
    season: item.season ?? null,
    title: metadataPending ? null : (item.title ?? null),
    original_title: metadataPending ? null : (item.original_title ?? null),
    genres: metadataPending ? [] : (item.genres ?? []),
    library_states: libraryPending ? {} : states,
    metadata_pending: metadataPending,
    library_pending: libraryPending,
  }
}
async function previewDelay(signal: unknown, call: { aborted?: boolean }) {
  const { promise, resolve, reject } = Promise.withResolvers<void>()
  const abort = () => {
    clearTimeout(timer)
    call.aborted = true
    reject(new DOMException('Aborted', 'AbortError'))
  }
  const timer = setTimeout(() => {
    if (signal instanceof AbortSignal) signal.removeEventListener('abort', abort)
    resolve()
  }, state.delay)
  if (signal instanceof AbortSignal) {
    if (signal.aborted) abort()
    else signal.addEventListener('abort', abort, { once: true })
  }
  await promise
}
const api: PluginAPI = {
  async get(path, options) {
    const call = reactive({ method: 'GET' as const, path, params: options?.params, aborted: false })
    calls.push(call)
    await previewDelay(options?.signal, call)
    if (state.fail) throw new Error('模拟请求失败：取消“请求失败”后可点击重试')
    if (path.endsWith('/config/status'))
      return (
        [
          {
            type: 'config',
            data: {
              public_domain: location.origin,
              public_url: `${location.origin}/preview/calendar.ics`,
              gist_url: 'https://gist.example/preview/calendar.ics',
            },
          },
          { type: 'gist', data: { available: true, message: '模拟 Gist 可用' } },
        ]
          .map(value => JSON.stringify(value))
          .join('\n') + '\n'
      )
    if (path.endsWith('.ics')) return 'BEGIN:VCALENDAR\nVERSION:2.0\nEND:VCALENDAR'
    const base = formatLocalDate()
    return buildPreviewEvents()
      .filter(item => {
        const date = formatLocalDate(
          new Date(item.dtstart.replace(/(\d{4})(\d{2})(\d{2})T(\d{2})(\d{2})(\d{2})Z/, '$1-$2-$3T$4:$5:$6Z')),
        )
        return (
          date >= addDays(base, -(options?.params?.before_days || 0)) &&
          date <= addDays(base, options?.params?.after_days || 0)
        )
      })
      .map(item => {
        const result = previewResult(item)
        return {
          ...item,
          title: result.title ?? `订阅节目 ${item.id}`,
          original_title: result.original_title ?? undefined,
          genres: result.genres,
          library_state: result.library_pending ? 'unknown' : item.library_state,
          metadata_pending: result.metadata_pending,
          library_pending: result.library_pending,
        }
      })
  },
  async post(path, body, options) {
    const call = reactive({ method: 'POST' as const, path, body, aborted: false })
    calls.push(call)
    await previewDelay(options?.signal, call)
    if (state.fail || (path.endsWith('/subscriptions/enrichment') && state.enrichmentFail))
      throw new Error('模拟补充请求失败：日程快照仍然保留，可取消失败后刷新')
    if (path.endsWith('/subscriptions/enrichment')) {
      if (!isEnrichmentRequest(body)) throw new Error('无效的预览补充请求')
      const source = buildPreviewEvents()
      if (body.refresh_library) librarySlot = 0
      return body.subscriptions.map((target): SubscriptionEnrichmentResult => {
        const item = source.find(event => event.id === target.id && event.enrichment_key === target.key)
        if (!item) return { ...target, valid: false, metadata_pending: false, library_pending: false }
        const cacheKey = previewTargetKey(target.id, target.key)
        if (body.refresh_library || !enrichmentCache.has(cacheKey)) {
          const previous = enrichmentCache.get(cacheKey)
          const slow = state.scenario === 'slow'
          const metadataReadyAt =
            previous?.metadataReadyAt ?? Date.now() + (slow ? 2200 * (1 + Math.floor(metadataSlot++ / 2)) : 0)
          const libraryReadyAt = Date.now() + (slow ? 3200 * (1 + Math.floor(librarySlot++ / 4)) : 0)
          enrichmentCache.set(cacheKey, { metadataReadyAt, libraryReadyAt })
        }
        return previewResult(item)
      })
    }
    return { success: true, data: 'https://gist.example/preview/calendar.ics', message: '模拟同步成功' }
  },
}
const openDialog: HostDialog = (component, props = {}, events = {}) => {
  const entry = {
    component: markRaw(component),
    props,
    events,
    close() {
      if (dialog.value === entry) dialog.value = null
    },
  }
  dialog.value = entry
  return {
    close: entry.close,
    updateProps(value) {
      entry.props = { ...entry.props, ...value }
      triggerRef(dialog)
    },
  }
}
function navigate(target: { path: string; query?: Record<string, string> }) {
  state.surface = 'app'
  location.hash = `${target.path}${Object.keys(target.query || {}).length ? `?${new URLSearchParams(target.query)}` : ''}`
  return Promise.resolve({ success: true })
}
const hostSdk: HostSDK = {
  apiVersion: 1,
  hostVersion: 'preview',
  capabilities: ['navigation', 'ui.dialog', 'ui.toast'],
  get context() {
    return { pluginId: state.pluginId }
  },
  api,
  supports: capability => ['navigation', 'ui.dialog', 'ui.toast'].includes(capability),
  navigation: { push: navigate, replace: navigate },
  ui: {
    dialog: openDialog,
    toast: Object.fromEntries(
      ['success', 'error', 'warning', 'info'].map(key => [
        key,
        (text: string) => {
          message.value = text
        },
      ]),
    ),
  },
}
function syncSurfaceFromHash() {
  if (location.hash.startsWith('#/plugin-app/')) state.surface = 'app'
}
window.addEventListener('hashchange', syncSurfaceFromHash)
onBeforeUnmount(() => window.removeEventListener('hashchange', syncSurfaceFromHash))
watch(
  () => state.dark,
  value => {
    theme.global.name.value = value ? 'dark' : 'light'
  },
)
watch(
  () => state.scenario,
  () => {
    enrichmentCache.clear()
    metadataSlot = 0
    librarySlot = 0
    state.generation++
    calls.splice(0)
  },
)
function closeDialog() {
  dialog.value?.events.close?.()
  dialog.value = null
}
// Development preview controls; no real credentials or subscription writes.
Object.assign(window, { __SUBCAL_PREVIEW__: { state, calls, buildPreviewEvents } })
</script>

<template>
  <v-app>
    <header class="preview-controls">
      <strong>追剧日历 · 真实组件预览</strong>
      <label
        >组件
        <select v-model="state.surface">
          <option value="app">AppPage</option>
          <option value="dashboard">Dashboard</option>
          <option value="config">Config</option>
        </select></label
      >
      <label
        >日程
        <select v-model="state.scenario">
          <option value="overview">近期总览／昨天回看</option>
          <option value="many">同日多剧多集</option>
          <option value="slow">慢速补充／先显示快照</option>
          <option value="split">凌晨／11点／晚间</option>
          <option value="phases">两阶段边界／回看</option>
          <option value="overlap">同刻多集</option>
          <option value="sparse">两项更新</option>
          <option value="single">单项更新</option>
          <option value="future">今天无更新</option>
          <option value="empty">无未来更新</option>
        </select></label
      >
      <label><input v-model="state.dark" type="checkbox" /> 深色</label>
      <label><input v-model="state.sdk" type="checkbox" /> 宿主 SDK</label>
      <label><input v-model="state.fail" type="checkbox" /> 请求失败</label>
      <label><input v-model="state.enrichmentFail" type="checkbox" /> 补充失败</label>
      <label><input v-model="state.allowRefresh" type="checkbox" /> 允许刷新</label>
      <label>延迟 ms <input v-model.number="state.delay" type="number" min="0" /></label>
      <button type="button" @click="state.generation++">重新挂载</button>
      <template v-if="state.surface === 'dashboard'">
        <label>宽 <input v-model.number="state.width" type="number" min="180" /></label>
        <label>高 <input v-model.number="state.height" type="number" min="40" /></label>
        <label><input v-model="state.automaticHeight" type="checkbox" /> 无约束高度</label>
        <label><input v-model="state.hidden" type="checkbox" /> 暂时隐藏</label>
      </template>
      <span v-if="message" role="status">{{ message }}</span>
    </header>
    <v-main>
      <div
        id="preview-host"
        :class="{ 'widget-host': state.surface === 'dashboard' }"
        :style="
          state.surface === 'dashboard'
            ? {
                width: `${state.width}px`,
                height: state.automaticHeight ? 'auto' : `${state.height}px`,
                display: state.hidden ? 'none' : 'flex',
              }
            : undefined
        "
      >
        <component
          :is="component"
          :key="`${state.surface}:${state.generation}`"
          :api="api"
          :plugin-id="state.pluginId"
          :host-sdk="state.sdk ? hostSdk : undefined"
          :allow-refresh="state.allowRefresh"
          :initial-config="legacyConfigFixture"
          @save="message = '已接收模拟配置保存'"
          @close="message = '已关闭模拟配置'"
        />
      </div>
      <component v-if="dialog" :is="dialog.component" v-bind="dialog.props" :model-value="true" @close="closeDialog" />
      <details class="preview-requests">
        <summary>模拟 API 请求（{{ calls.length }}）</summary>
        <pre>{{ calls }}</pre>
      </details>
    </v-main>
  </v-app>
</template>

<style>
body {
  margin: 0;
}
.preview-controls {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 12px;
  padding: 14px 20px;
  color: rgb(var(--v-theme-on-surface));
  background: rgb(var(--v-theme-surface));
  border-bottom: 1px solid rgba(var(--v-theme-on-surface), 0.12);
  font-size: 12px;
}
.preview-controls label {
  display: inline-flex;
  gap: 5px;
  align-items: center;
}
.preview-controls select,
.preview-controls input[type='number'],
.preview-controls button {
  border: 1px solid rgba(var(--v-theme-on-surface), 0.2);
  border-radius: 5px;
  padding: 4px 6px;
  color: inherit;
  background: rgb(var(--v-theme-surface));
}
.preview-controls input[type='number'] {
  width: 75px;
}
.widget-host {
  flex-direction: column;
  max-width: calc(100% - 40px);
  margin: 20px;
  resize: both;
  overflow: hidden;
}
.preview-requests {
  margin: 20px;
  font-size: 12px;
}
.preview-requests pre {
  max-height: 200px;
  overflow: auto;
  white-space: pre-wrap;
  overflow-wrap: anywhere;
}
</style>
