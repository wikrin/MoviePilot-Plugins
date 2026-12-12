<script setup lang="ts">
import {
  computed,
  nextTick,
  onActivated,
  onBeforeUnmount,
  onDeactivated,
  onMounted,
  ref,
  watch,
  type PropType,
} from 'vue'
import type { PluginAPI, ScheduleEvent } from '../types'
import { usePluginHost } from '../composables/usePluginHost'
import { useSchedule } from '../composables/useSchedule'
import { compareEvents, countSubscriptions, daysBetween, broadcastStatus } from '../utils/schedule'
import DashboardEventCard from './cards/DashboardEventCard.vue'

const props = defineProps({
  config: { type: Object, default: () => ({}) },
  api: Object as PropType<PluginAPI>,
  pluginId: String,
  sourcePluginId: String,
  hostSdk: Object,
  allowRefresh: { type: Boolean, default: true },
})
const host = usePluginHost(props)
const schedule = useSchedule(host, { allowRefresh: () => props.allowRefresh !== false })
const { today, now, loading, updating, error, range } = schedule
const todayEvents = computed(() => schedule.events.value.filter(event => event.date === today.value))
const displayDate = computed(() => (todayEvents.value.length ? today.value : schedule.upcoming.value?.date))
const candidates = computed(() =>
  schedule.events.value
    .filter(event => event.date === displayDate.value)
    .sort((a, b) => {
      const priority = (event: ScheduleEvent) =>
        ({ pending: 0, unknown: 1, aired: 2 })[broadcastStatus(event, now.value)]
      return priority(a) - priority(b) || compareEvents(a, b)
    }),
)
const countLabel = computed(() => `${countSubscriptions(candidates.value)} 部 · ${candidates.value.length} 个事件`)
const dateLabel = computed(() => {
  if (todayEvents.value.length) return `今天 · ${today.value}`
  if (displayDate.value) return `下一次 · ${displayDate.value} · ${daysBetween(today.value, displayDate.value)} 天后`
  if (error.value && !range.value) return '日程加载失败'
  if (!range.value)
    return loading.value ? '正在加载日程…' : props.allowRefresh === false ? '日程刷新已暂停' : '尚未加载日程'
  return updating.value ? '正在查找下一次更新…' : '查询范围内暂无未来更新'
})
const rangeLabel = computed(() =>
  range.value ? `已查询 ${range.value.start} 至 ${range.value.end}` : '尚未取得日程范围',
)
const capacity = ref(0)
const posterMode = ref(false)
const visible = computed(() => candidates.value.slice(0, capacity.value))
const remaining = computed(() => Math.max(0, candidates.value.length - visible.value.length))
const footerLabel = computed(() =>
  !schedule.upcoming.value
    ? rangeLabel.value
    : remaining.value
      ? `另有 ${remaining.value} 个事件`
      : todayEvents.value.length
        ? '今日全部更新'
        : '今天暂无更新',
)
const root = ref<HTMLElement | null>(null)
const header = ref<HTMLElement | null>(null)
const summary = ref<HTMLElement | null>(null)
const footer = ref<HTMLElement | null>(null)
const body = ref<HTMLElement | null>(null)
const listProbe = ref<HTMLElement | null>(null)
const posterProbe = ref<HTMLElement | null>(null)
let observer: ResizeObserver | undefined
let frame = 0
let active = false

function open(event: MouseEvent, date?: string) {
  if (event.button !== 0 || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return
  event.preventDefault()
  void host.openApp(date).catch(failure => {
    host.toast.value?.error?.(failure instanceof Error ? failure.message : '打开完整日程失败')
  })
}
function measure() {
  frame = 0
  if (!active || !root.value || !body.value) return
  const width = root.value.offsetWidth
  const height = root.value.clientHeight
  if (!width || !height) {
    capacity.value = 0
    return
  }
  // Header/footer and probes are independent of the visible count, so changing
  // capacity cannot resize the measured container or create observer feedback.
  // Layout sizes also stay consistent while the host animates with transforms.
  const available = Math.max(
    0,
    height - (header.value?.offsetHeight ?? 0) - (summary.value?.offsetHeight ?? 0) - (footer.value?.offsetHeight ?? 0),
  )
  const posterHeight = (posterProbe.value?.firstElementChild as HTMLElement | null)?.offsetHeight ?? 0
  const usePoster = width >= 560 && posterHeight > 0 && available >= posterHeight
  const probe = usePoster ? posterProbe.value : listProbe.value
  const itemHeight = (probe?.firstElementChild as HTMLElement | null)?.offsetHeight ?? 0
  const style = probe ? getComputedStyle(probe) : null
  const columns = style?.gridTemplateColumns.split(' ').filter(Boolean).length ?? 1
  const gap = Number.parseFloat(style?.rowGap ?? '0') || 0
  const rows = itemHeight > 0 ? Math.floor((available + gap) / (itemHeight + gap)) : 0
  posterMode.value = usePoster
  capacity.value = rows * columns
}
function scheduleMeasure() {
  if (active && !frame) frame = requestAnimationFrame(measure)
}
async function resume() {
  if (active) return
  active = true
  await nextTick()
  if (!active) return
  if (typeof ResizeObserver !== 'undefined') {
    observer = new ResizeObserver(scheduleMeasure)
    for (const element of [root.value, header.value, summary.value, footer.value, listProbe.value, posterProbe.value]) {
      if (element) observer.observe(element)
    }
  }
  window.addEventListener('resize', scheduleMeasure)
  scheduleMeasure()
}
function suspend() {
  active = false
  observer?.disconnect()
  observer = undefined
  cancelAnimationFrame(frame)
  frame = 0
  window.removeEventListener('resize', scheduleMeasure)
}
watch([candidates, error, loading, updating], async () => {
  await nextTick()
  scheduleMeasure()
})
onMounted(resume)
onActivated(resume)
onDeactivated(suspend)
onBeforeUnmount(suspend)
</script>

<template>
  <section ref="root" class="subscribe-dashboard dashboard-grid-fill" aria-label="追剧日历">
    <div class="dashboard-content">
      <header ref="header" class="dashboard-header">
        <span class="title-icon"><v-icon icon="mdi-calendar" size="18" /></span>
        <h2>追剧日历</h2>
        <a
          :href="host.appHref()"
          draggable="false"
          @pointerdown.stop
          @mousedown.stop
          @dragstart.prevent
          @click.stop="open($event)"
          >完整日程 <span aria-hidden="true">›</span></a
        >
      </header>
      <div ref="summary" class="dashboard-summary" aria-live="polite">
        <div class="date-line" :title="dateLabel">{{ dateLabel }}</div>
        <div class="count-line">
          <strong>{{ countLabel }}</strong>
          <span v-if="error" class="request-error" :title="error"
            >加载失败
            <button type="button" @pointerdown.stop @mousedown.stop @click.stop="schedule.retry()">重试</button></span
          >
          <span v-else-if="updating && candidates.length">更新中…</span>
        </div>
      </div>
      <div ref="body" class="dashboard-body">
        <div
          class="dashboard-collection"
          :class="posterMode ? 'poster-grid' : 'list-grid'"
          :data-layout="posterMode ? 'poster' : 'list'"
        >
          <DashboardEventCard
            v-for="event in visible"
            :key="event.key"
            :event="event"
            :now="now"
            :href="host.appHref(event.date)"
            :poster-mode="posterMode"
            @open="open($event, event.date)"
          />
        </div>
        <div class="measurement-probes" aria-hidden="true" inert>
          <div ref="listProbe" class="list-grid">
            <DashboardEventCard
              v-if="candidates[0]"
              :event="candidates[0]"
              :now="now"
              :href="host.appHref(candidates[0].date)"
            />
          </div>
          <div ref="posterProbe" class="poster-grid">
            <DashboardEventCard
              v-if="candidates[0]"
              :event="candidates[0]"
              :now="now"
              :href="host.appHref(candidates[0].date)"
              poster-mode
            />
          </div>
        </div>
      </div>
      <footer ref="footer" class="dashboard-footer">
        <span :title="footerLabel">{{ footerLabel }}</span
        ><span v-if="remaining">显示 {{ visible.length }}/{{ candidates.length }}</span>
      </footer>
    </div>
  </section>
</template>

<style scoped>
.subscribe-dashboard {
  position: relative;
  box-sizing: border-box;
  contain: size;
  contain-intrinsic-block-size: 340px;
  block-size: 100%;
  inline-size: 100%;
  min-block-size: 0;
  min-inline-size: 0;
  flex: 1 1 auto;
  overflow: hidden;
  border: 1px solid rgba(var(--v-border-color), var(--v-border-opacity));
  border-radius: 14px;
  color: rgb(var(--v-theme-on-surface));
  background: rgb(var(--v-theme-surface));
}
.dashboard-content {
  container: subscribe-dashboard / size;
  position: absolute;
  inset: 0;
  min-block-size: 0;
  display: flex;
  flex-direction: column;
  overflow: hidden;
}
.dashboard-header {
  display: flex;
  flex: 0 0 auto;
  align-items: center;
  gap: 9px;
  padding: 14px 18px 10px;
  min-inline-size: 0;
}
.title-icon {
  display: grid;
  place-items: center;
  inline-size: 29px;
  block-size: 29px;
  flex: 0 0 auto;
  color: rgb(var(--v-theme-primary));
  background: rgba(var(--v-theme-primary), 0.09);
  border-radius: 7px;
}
h2 {
  margin: 0;
  font-size: 14px;
  line-height: 20px;
  white-space: nowrap;
}
.dashboard-header a {
  margin-inline-start: auto;
  color: rgb(var(--v-theme-primary));
  text-decoration: none;
  font-size: 11px;
  white-space: nowrap;
}
.dashboard-header a:focus-visible,
button:focus-visible {
  outline: 2px solid rgb(var(--v-theme-primary));
  outline-offset: 2px;
}
.dashboard-summary {
  flex: 0 0 auto;
  padding: 0 18px 10px;
  font-size: 11px;
  line-height: 18px;
  min-inline-size: 0;
}
.date-line {
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}
.count-line {
  display: flex;
  align-items: center;
  gap: 10px;
  font-size: 10px;
}
.count-line strong {
  color: rgb(var(--v-theme-primary));
  font-weight: 550;
  white-space: nowrap;
}
.count-line span {
  opacity: 0.7;
}
button {
  color: rgb(var(--v-theme-primary));
  text-decoration: underline;
  margin-inline-start: 5px;
}
.dashboard-body {
  flex: 1 1 0;
  min-block-size: 0;
  min-inline-size: 0;
  padding-inline: 18px;
  position: relative;
  overflow: hidden;
}
.dashboard-collection,
.list-grid,
.poster-grid {
  display: grid;
  min-inline-size: 0;
  align-content: start;
}
.list-grid {
  grid-template-columns: minmax(0, 1fr);
  column-gap: 20px;
  row-gap: 0;
}
.poster-grid {
  grid-template-columns: repeat(auto-fill, minmax(120px, 1fr));
  gap: 20px;
}
.measurement-probes {
  position: absolute;
  inset-inline: 18px;
  inset-block-start: 0;
  visibility: hidden;
  pointer-events: none;
}
.dashboard-footer {
  flex: 0 0 auto;
  display: flex;
  justify-content: space-between;
  gap: 10px;
  padding: 9px 18px;
  border-block-start: 1px solid rgba(var(--v-border-color), var(--v-border-opacity));
  font-size: 10px;
  line-height: 16px;
  background: rgba(var(--v-theme-on-surface), 0.02);
}
.dashboard-footer span {
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
  opacity: 0.65;
}
.dashboard-footer span:last-child {
  flex-shrink: 0;
}
@container subscribe-dashboard (min-width: 720px) {
  .list-grid {
    grid-template-columns: repeat(2, minmax(0, 1fr));
  }
}
@container subscribe-dashboard (max-height: 220px) {
  .dashboard-header {
    padding-block: 8px 6px;
  }
  .dashboard-summary {
    padding-block-end: 6px;
  }
  .dashboard-footer {
    padding-block: 5px;
  }
}
@container subscribe-dashboard (max-height: 140px) {
  .dashboard-footer {
    display: none;
  }
  .dashboard-header {
    padding-block: 5px;
  }
  .title-icon {
    block-size: 22px;
    inline-size: 22px;
  }
}
@container subscribe-dashboard (max-height: 75px) {
  .date-line {
    display: none;
  }
  .dashboard-header {
    padding-block: 2px;
  }
  .dashboard-summary {
    padding-block-end: 0;
  }
}
</style>
