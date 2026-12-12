import { computed, onActivated, onBeforeUnmount, onDeactivated, onMounted, ref, watch } from 'vue'
import type { ComputedRef, Ref } from 'vue'
import type {
  SubscriptionEnrichmentRequest,
  SubscriptionEnrichmentTarget,
  ScheduleEvent,
  ScheduleRange,
  ScheduleDayGroup,
} from '../types'
import type { PluginHost } from './usePluginHost'
import {
  addDays,
  clipEvents,
  daysBetween,
  groupEventsByDate,
  isEnrichmentRequest,
  isEnrichmentResponse,
  isScheduleResponse,
  formatLocalDate,
  mergeEvents,
  nextEvent,
  normalizeEvents,
  parseLocalDate,
  patchEnrichment,
} from '../utils/schedule'

export interface Schedule {
  events: Ref<ScheduleEvent[]>
  groups: ComputedRef<ScheduleDayGroup[]>
  range: Ref<ScheduleRange | null>
  now: Ref<Date>
  today: ComputedRef<string>
  loading: Ref<boolean>
  updating: Ref<boolean>
  error: Ref<string>
  upcoming: ComputedRef<ScheduleEvent | undefined>
  refresh(): Promise<boolean>
  loadMore(direction?: 'future' | 'past'): Promise<boolean>
  ensureDate(date: string): Promise<boolean>
  loadUntilUpcoming(): Promise<void>
  retry(): Promise<boolean>
}

/** Per-component state: no account / instance data is shared globally. */
export function useSchedule(
  host: Pick<PluginHost, 'api' | 'pluginId'>,
  options: { allowRefresh?: () => boolean } = {},
): Schedule {
  const events = ref<ScheduleEvent[]>([])
  const range = ref<ScheduleRange | null>(null)
  const now = ref(new Date())
  const today = computed(() => formatLocalDate(now.value))
  const loading = ref(false)
  const updating = ref(false)
  const error = ref('')
  const groups = computed(() => groupEventsByDate(events.value))
  const upcoming = computed(() => nextEvent(events.value, now.value))
  let controller: AbortController | undefined
  let generation = 0
  let active = false
  let mounted = false
  let timer: ReturnType<typeof setInterval> | undefined
  let lastSuccess = 0
  let failedRange: ScheduleRange | null = null
  let failedReplace = false
  let failedRefresh = false
  let enrichmentTimer: number | undefined
  let enrichmentController: AbortController | undefined
  let enrichmentDelay = 1000
  let enrichmentFailed = false
  const libraryRefreshTargets = new Map<string, SubscriptionEnrichmentTarget>()
  const allowed = () => options.allowRefresh?.() !== false

  function requestOptions(target: ScheduleRange, signal: AbortSignal) {
    // UTC date slices need a buffer around the browser's local date range.
    const base = formatLocalDate()
    return {
      params: {
        before_days: Math.max(0, daysBetween(target.start, base)) + 2,
        after_days: Math.max(0, daysBetween(base, target.end)) + 2,
      },
      signal,
    }
  }
  const targetKey = (target: SubscriptionEnrichmentTarget) => JSON.stringify([target.id, target.key])
  function getEnrichmentTargets(pendingOnly = true): SubscriptionEnrichmentTarget[] {
    const unique = new Map<string, SubscriptionEnrichmentTarget>()
    for (const event of events.value) {
      if (!event.enrichment_key || (pendingOnly && !event.library_pending && !event.metadata_pending)) continue
      const target = { id: event.id, key: event.enrichment_key }
      unique.set(targetKey(target), target)
    }
    return [...unique.values()]
  }
  function stopEnrichment() {
    window.clearTimeout(enrichmentTimer)
    enrichmentTimer = undefined
    enrichmentController?.abort()
    enrichmentController = undefined
  }
  function canEnrich() {
    return active && allowed() && !document.hidden && !!range.value && !enrichmentFailed
  }
  function startEnrichment() {
    if (!canEnrich() || enrichmentController || enrichmentTimer !== undefined) return
    void enrich()
  }
  function queueEnrichment() {
    if (
      !canEnrich() ||
      enrichmentController ||
      enrichmentTimer !== undefined ||
      (!libraryRefreshTargets.size && !getEnrichmentTargets().length)
    )
      return
    enrichmentTimer = window.setTimeout(() => {
      enrichmentTimer = undefined
      void enrich()
    }, enrichmentDelay)
    enrichmentDelay = Math.min(enrichmentDelay * 2, 5000)
  }
  async function enrich() {
    const client = host.api.value
    if (!canEnrich() || !client || enrichmentController) return
    const refreshLibrary = libraryRefreshTargets.size > 0
    const subscriptions = refreshLibrary ? [...libraryRefreshTargets.values()] : getEnrichmentTargets()
    if (!subscriptions.length) return
    const body: SubscriptionEnrichmentRequest = { subscriptions, refresh_library: refreshLibrary }
    const currentGeneration = generation
    const identity = host.pluginId.value
    const pollController = new AbortController()
    enrichmentController = pollController
    const current = () =>
      currentGeneration === generation &&
      !pollController.signal.aborted &&
      identity === host.pluginId.value &&
      client === host.api.value &&
      active &&
      allowed() &&
      !document.hidden
    try {
      if (!isEnrichmentRequest(body)) throw new Error('日程补充请求格式无效')
      // Once dispatched, even an aborted refresh must never invalidate the same jobs again.
      libraryRefreshTargets.clear()
      if (refreshLibrary) {
        const refreshed = new Set(subscriptions.map(targetKey))
        for (const event of events.value)
          if (event.enrichment_key && refreshed.has(targetKey({ id: event.id, key: event.enrichment_key })))
            event.library_pending = true
      }
      const response: unknown = await client.post(
        `plugin/${encodeURIComponent(identity)}/subscriptions/enrichment`,
        body,
        { signal: pollController.signal },
      )
      if (!current()) return
      if (!isEnrichmentResponse(response)) throw new Error('日程补充响应格式无效')
      const requested = new Set(subscriptions.map(targetKey))
      if (response.length !== requested.size || response.some(item => !requested.delete(targetKey(item))))
        throw new Error('日程补充响应与请求不匹配')
      patchEnrichment(events.value, response)
    } catch (failure) {
      if (current()) {
        enrichmentFailed = true
        error.value = failure instanceof Error ? failure.message : '日程补充失败，请刷新重试'
      }
      return
    } finally {
      if (enrichmentController === pollController) enrichmentController = undefined
    }
    if (current()) queueEnrichment()
  }
  async function loadRange(target: ScheduleRange, replace = false, refreshLibrary = false): Promise<boolean> {
    if (!active || !allowed() || document.hidden) return false
    const known = refreshLibrary ? getEnrichmentTargets(false) : []
    const currentGeneration = ++generation
    stopEnrichment()
    enrichmentDelay = 1000
    controller?.abort()
    controller = new AbortController()
    const signal = controller.signal
    const client = host.api.value
    const identity = host.pluginId.value
    loading.value = !range.value
    updating.value = !!range.value
    error.value = ''
    failedRange = target
    failedReplace = replace
    failedRefresh = refreshLibrary
    try {
      if (!client) throw new Error('当前宿主未提供日程 API')
      const response: unknown = await client.get(
        `plugin/${encodeURIComponent(identity)}/events`,
        requestOptions(target, signal),
      )
      if (
        currentGeneration !== generation ||
        signal.aborted ||
        identity !== host.pluginId.value ||
        client !== host.api.value
      )
        return false
      if (!isScheduleResponse(response)) throw new Error('日程响应格式无效')
      const incoming = normalizeEvents(response)
      events.value = clipEvents(replace ? incoming : mergeEvents(events.value, incoming), target)
      range.value = { ...target }
      failedRange = null
      lastSuccess = Date.now()
      enrichmentFailed = false
      if (refreshLibrary)
        for (const item of [...known, ...getEnrichmentTargets(false)]) libraryRefreshTargets.set(targetKey(item), item)
      startEnrichment()
      return true
    } catch (failure) {
      if (currentGeneration !== generation || signal.aborted) return false
      error.value = failure instanceof Error ? failure.message : '加载日程失败，请重试'
      return false
    } finally {
      if (currentGeneration === generation) {
        loading.value = false
        updating.value = false
      }
    }
  }
  function refresh() {
    return refreshSnapshot(true)
  }
  function refreshSnapshot(refreshLibrary: boolean) {
    now.value = new Date()
    const initial = { start: addDays(today.value, -7), end: addDays(today.value, 14) }
    return loadRange(
      range.value
        ? {
            start: range.value.start < initial.start ? range.value.start : initial.start,
            end: range.value.end > initial.end ? range.value.end : initial.end,
          }
        : initial,
      true,
      refreshLibrary,
    )
  }
  function loadMore(direction: 'future' | 'past' = 'future') {
    if (loading.value || updating.value) return Promise.resolve(false)
    if (!range.value) return refreshSnapshot(false)
    return loadRange({
      start: direction === 'past' ? addDays(range.value.start, -14) : range.value.start,
      end: direction === 'future' ? addDays(range.value.end, 14) : range.value.end,
    })
  }
  async function ensureDate(date: string) {
    if (!parseLocalDate(date)) return false
    if (!range.value && !(await refreshSnapshot(false))) return false
    if (date >= range.value!.start && date <= range.value!.end) return true
    return loadRange({
      start: date < range.value!.start ? date : range.value!.start,
      end: date > range.value!.end ? date : range.value!.end,
    })
  }
  async function loadUntilUpcoming() {
    if (loading.value || updating.value) return
    if (!range.value && !(await refreshSnapshot(false))) return
    let expected = generation
    const limit = addDays(today.value, 90)
    while (!upcoming.value && range.value && range.value.end < limit) {
      if (!active || generation !== expected || !allowed()) return
      const end = addDays(range.value.end, 14)
      const extension = loadRange({ start: range.value.start, end: end > limit ? limit : end })
      const requestedGeneration = generation
      if (!(await extension) || generation !== requestedGeneration) return
      expected = requestedGeneration
    }
  }
  async function retry() {
    const success = await (failedRange ? loadRange(failedRange, failedReplace, failedRefresh) : refresh())
    if (success) await loadUntilUpcoming()
    return success
  }
  function invalidate() {
    generation++
    stopEnrichment()
    controller?.abort()
    loading.value = false
    updating.value = false
  }
  async function resume() {
    if (active) return
    active = true
    const oldToday = today.value
    now.value = new Date()
    timer = setInterval(tick, 30000)
    document.addEventListener('visibilitychange', onVisibility)
    if (
      !document.hidden &&
      allowed() &&
      (!range.value || oldToday !== today.value || Date.now() - lastSuccess >= 1800000)
    ) {
      if (await refreshSnapshot(false)) await loadUntilUpcoming()
    }
    if (active) startEnrichment()
  }
  function suspend() {
    active = false
    invalidate()
    clearInterval(timer)
    document.removeEventListener('visibilitychange', onVisibility)
  }
  function tick() {
    const oldToday = today.value
    now.value = new Date()
    if (
      active &&
      !document.hidden &&
      allowed() &&
      !loading.value &&
      !updating.value &&
      (!range.value || oldToday !== today.value || Date.now() - lastSuccess >= 1800000)
    )
      void refreshSnapshot(false).then(success => {
        if (success) void loadUntilUpcoming()
      })
  }
  function onVisibility() {
    if (document.hidden) invalidate()
    else {
      tick()
      if (!loading.value && !updating.value) startEnrichment()
    }
  }
  watch(
    [host.pluginId, host.api],
    () => {
      invalidate()
      events.value = []
      range.value = null
      error.value = ''
      failedRange = null
      libraryRefreshTargets.clear()
      enrichmentFailed = false
      if (mounted && active && allowed())
        void refreshSnapshot(false).then(success => {
          if (success) void loadUntilUpcoming()
        })
    },
    { flush: 'sync' },
  )
  watch(
    allowed,
    value => {
      if (!value) invalidate()
      else if (active)
        void refreshSnapshot(false).then(success => {
          if (success) void loadUntilUpcoming()
        })
    },
    { flush: 'sync' },
  )
  onMounted(() => {
    mounted = true
    void resume()
  })
  onActivated(() => {
    if (mounted) void resume()
  })
  onDeactivated(suspend)
  onBeforeUnmount(() => {
    mounted = false
    suspend()
  })
  return {
    events,
    groups,
    range,
    now,
    today,
    loading,
    updating,
    error,
    upcoming,
    refresh,
    loadMore,
    ensureDate,
    loadUntilUpcoming,
    retry,
  }
}
