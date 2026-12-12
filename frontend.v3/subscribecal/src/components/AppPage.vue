<script setup lang="ts">
import { computed, nextTick, onActivated, onBeforeUnmount, onMounted, ref, watch } from 'vue'
import type { PropType } from 'vue'
import type { PluginAPI } from '../types'
import { usePluginHost } from '../composables/usePluginHost'
import { useSchedule } from '../composables/useSchedule'
import {
  addDays,
  countSubscriptions,
  buildDateNav,
  daysBetween,
  broadcastStatus,
  parseLocalDate,
} from '../utils/schedule'
import ScheduleCard from './cards/ScheduleCard.vue'
import NextScheduleCard from './cards/NextScheduleCard.vue'
import TodayBroadcastTimeline from './TodayBroadcastTimeline.vue'

const props = defineProps({
  api: Object as PropType<PluginAPI>,
  pluginId: String,
  sourcePluginId: String,
  hostSdk: Object,
  allowRefresh: { type: Boolean, default: true },
})
const host = usePluginHost(props)
const schedule = useSchedule(host, { allowRefresh: () => props.allowRefresh !== false })
const { events, groups, range, today, now, loading, updating, error } = schedule
const pageElement = ref<HTMLElement>()
const availableHeight = ref<number>()
let pageObserver: ResizeObserver | undefined
function updateAvailableHeight() {
  if (!pageElement.value) return
  // Keep the host's header and page gutters; fill the remaining viewport.
  availableHeight.value = Math.max(0, window.innerHeight - Math.max(0, pageElement.value.getBoundingClientRect().top))
}
onMounted(() => {
  updateAvailableHeight()
  window.addEventListener('resize', updateAvailableHeight)
  pageObserver = new ResizeObserver(updateAvailableHeight)
  pageObserver.observe(pageElement.value!)
})
onActivated(updateAvailableHeight)
onBeforeUnmount(() => {
  window.removeEventListener('resize', updateAvailableHeight)
  pageObserver?.disconnect()
})
const searchQuery = ref('')
const broadcastFilter = ref<'all' | 'pending' | 'aired'>('all')
const broadcastFilters = [
  { value: 'all', label: '全部' },
  { value: 'pending', label: '待播出' },
  { value: 'aired', label: '已播出' },
] as const
const showEmptyDates = ref(false)
const route = computed(() => {
  const { date, view } = host.routeQuery.value
  return view === 'overview'
    ? { view: 'overview' as const, date: today.value }
    : { view: 'day' as const, date: typeof date === 'string' && parseLocalDate(date) ? date : today.value }
})
const selectedDate = computed(() => route.value.date)
const isDay = computed(() => route.value.view === 'day')
const busy = computed(() => loading.value || updating.value)
const dateReady = computed(
  () => !!range.value && selectedDate.value >= range.value.start && selectedDate.value <= range.value.end,
)
let attemptedDate = ''
watch([selectedDate, host.pluginId, host.api], () => {
  attemptedDate = ''
})
// Wait for the shared initial request. ensureDate would otherwise refresh and
// abort that request before its confirmed range becomes available.
watch(
  [selectedDate, isDay, range, busy],
  () => {
    if (
      !isDay.value ||
      !range.value ||
      busy.value ||
      error.value ||
      dateReady.value ||
      attemptedDate === selectedDate.value
    )
      return
    attemptedDate = selectedDate.value
    void schedule.ensureDate(selectedDate.value)
  },
  { flush: 'post' },
)

const dateCounts = computed(() => new Map(groups.value.map(group => [group.date, group.items.length])))
const navigation = computed(() =>
  range.value
    ? buildDateNav(
        range.value,
        groups.value.map(group => group.date),
        selectedDate.value,
        showEmptyDates.value,
      )
    : [],
)
const overviewDates = computed(() => Array.from({ length: 8 }, (_, index) => addDays(today.value, index - 1)))
const baseEvents = computed(() =>
  events.value.filter(event =>
    isDay.value
      ? event.date === selectedDate.value
      : event.date >= overviewDates.value[0] && event.date <= overviewDates.value[7],
  ),
)
const visibleEvents = computed(() => {
  const keyword = searchQuery.value.trim().toLocaleLowerCase()
  return baseEvents.value.filter(
    event =>
      (!keyword || event.title.toLocaleLowerCase().includes(keyword)) &&
      (broadcastFilter.value === 'all' || broadcastStatus(event, now.value) === broadcastFilter.value),
  )
})
const overviewGroups = computed(() =>
  overviewDates.value.map(date => ({
    date,
    items: visibleEvents.value.filter(event => event.date === date),
    total: dateCounts.value.get(date) || 0,
  })),
)
const hasFilters = computed(() => !!searchQuery.value.trim() || broadcastFilter.value !== 'all')
const nextScheduledDay = computed(() =>
  groups.value.find(group => group.date > selectedDate.value && group.date >= today.value),
)
const heading = computed(() =>
  !isDay.value ? '近期总览' : selectedDate.value === today.value ? '今日放送' : `${dateLabel(selectedDate.value)} 放送`,
)
const content = ref<HTMLElement>()
const navigationElement = ref<HTMLElement>()
const navigationError = ref('')

function dateLabel(date: string) {
  return parseLocalDate(date)?.toLocaleDateString('zh-CN', { month: 'long', day: 'numeric', weekday: 'short' }) || date
}
async function navigate(date?: string) {
  navigationError.value = ''
  try {
    await host.navigate(date ? { date, view: 'day' } : { view: 'overview' })
  } catch {
    navigationError.value = '切换日程失败，请重试。'
  }
}
function follow(event: MouseEvent, date?: string) {
  if (event.button !== 0 || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return
  event.preventDefault()
  void navigate(date)
}
function clearFilters() {
  searchQuery.value = ''
  broadcastFilter.value = 'all'
}
function overviewLabel(date: string) {
  const distance = daysBetween(today.value, date)
  return distance === -1 ? '昨天' : distance === 0 ? '今天' : distance === 1 ? '明天' : ''
}
function scrollOverviewToday() {
  const target = pageElement.value?.querySelector<HTMLElement>('[data-overview-today]')
  target?.focus({ preventScroll: true })
  target?.scrollIntoView({ block: 'start', behavior: 'instant' })
}
watch(
  [isDay, today, () => !!range.value],
  async () => {
    if (isDay.value || !range.value) return
    await nextTick()
    scrollOverviewToday()
  },
  { immediate: true, flush: 'post' },
)
async function focusToday() {
  clearFilters()
  if (!isDay.value) {
    await nextTick()
    scrollOverviewToday()
    return
  }
  await navigate(today.value)
  await nextTick()
  scrollSelectedDate()
  content.value?.focus({ preventScroll: true })
  content.value?.scrollIntoView({ block: 'start', behavior: 'instant' })
}
function scrollSelectedDate() {
  const navigation = navigationElement.value
  const target = navigation?.querySelector('[aria-current="date"]')
  if (!navigation || !target) return
  const targetRect = target.getBoundingClientRect()
  navigation.scrollTo({
    left:
      navigation.scrollLeft +
      targetRect.left -
      navigation.getBoundingClientRect().left -
      (navigation.clientWidth - targetRect.width) / 2,
    behavior: 'instant',
  })
}
watch(
  [selectedDate, showEmptyDates, range],
  async () => {
    await nextTick()
    scrollSelectedDate()
  },
  { flush: 'post' },
)
async function refreshSchedule() {
  if (await schedule.refresh()) await schedule.loadUntilUpcoming()
}
</script>

<template>
  <main
    ref="pageElement"
    class="schedule-page"
    :style="{ minHeight: availableHeight === undefined ? undefined : `${availableHeight}px` }"
  >
    <section class="schedule-panel" aria-label="订阅播出日程" :aria-busy="busy">
      <div class="date-toolbar">
        <nav class="view-switch" aria-label="日程视图">
          <a
            :href="host.appHref(selectedDate)"
            :aria-current="isDay ? 'page' : undefined"
            @click="follow($event, selectedDate)"
            >按日查看</a
          >
          <a
            :href="`${host.appHref()}?view=overview`"
            :aria-current="!isDay ? 'page' : undefined"
            @click="follow($event)"
            >近期总览</a
          >
        </nav>
        <div class="head-actions">
          <button
            v-if="isDay"
            type="button"
            class="compact-toggle"
            :aria-pressed="showEmptyDates"
            @click="showEmptyDates = !showEmptyDates"
          >
            {{ showEmptyDates ? '收起无更新日期' : '展开无更新日期' }}
          </button>
          <button type="button" class="button" @click="focusToday">今天</button>
          <button
            type="button"
            class="button refresh-button"
            :disabled="busy || props.allowRefresh === false"
            aria-label="刷新日程"
            title="刷新日程"
            @click="refreshSchedule"
          >
            <svg
              viewBox="0 0 24 24"
              fill="none"
              stroke="currentColor"
              stroke-width="1.8"
              stroke-linecap="round"
              stroke-linejoin="round"
              aria-hidden="true"
            >
              <path d="M20 7v5h-5M4 17v-5h5" />
              <path d="M6.1 7a7 7 0 0 1 11.6-1L20 9M4 15l2.3 3A7 7 0 0 0 17.9 17" />
            </svg>
          </button>
        </div>
      </div>
      <nav v-if="range && isDay" ref="navigationElement" class="dates" aria-label="按更新日期浏览">
        <template v-for="item in navigation" :key="item.date || item.start">
          <a
            v-if="item.date"
            :href="host.appHref(item.date)"
            class="date-tab"
            :class="{ empty: !dateCounts.get(item.date) }"
            :aria-current="item.date === selectedDate ? 'date' : undefined"
            @click="follow($event, item.date)"
          >
            <strong>{{ item.date.slice(5).replace('-', '/') }}</strong>
            <span>{{ item.date === today ? '今天' : dateLabel(item.date) }}</span>
            <small>{{ dateCounts.get(item.date) ? `${dateCounts.get(item.date)} 项更新` : '无更新' }}</small>
          </a>
          <button
            v-else
            type="button"
            class="gap"
            :aria-label="`${item.start} 至 ${item.end}，空档 ${item.gap} 天，展开日期`"
            @click="showEmptyDates = true"
          >
            <span aria-hidden="true">···</span>空档 {{ item.gap }} 天
          </button>
        </template>
      </nav>

      <div v-if="navigationError" class="error-message" role="alert">{{ navigationError }}</div>
      <div v-if="error" class="error-message" role="alert">
        <div>
          <strong>{{ range ? '未能更新日程，已有内容已保留' : '日程加载失败' }}</strong>
          <p>{{ error }}</p>
        </div>
        <button type="button" class="button" :disabled="busy" @click="schedule.retry()">重试</button>
      </div>
      <div v-if="loading || (isDay && !dateReady && !error)" class="empty-state" role="status">
        <span class="loading-mark" aria-hidden="true">◌</span><strong>正在加载日程…</strong>
      </div>

      <template v-if="range && (!isDay || dateReady)">
        <div v-if="!isDay" class="overview-summary">
          <div class="summary-count">
            <strong>{{ countSubscriptions(baseEvents) }}</strong
            ><span>部剧集 · {{ baseEvents.length }} 项更新</span>
          </div>
          <p class="overview-range">{{ overviewDates[0] }} — {{ overviewDates[7] }}</p>
        </div>

        <div class="content-toolbar">
          <h2 ref="content" tabindex="-1">{{ heading }}</h2>
          <span class="count">{{ countSubscriptions(visibleEvents) }} 部 / {{ visibleEvents.length }} 项更新</span>
          <label class="search"
            ><span class="sr-only">搜索我的剧集</span
            ><input v-model="searchQuery" type="search" placeholder="搜索我的剧集…"
          /></label>
          <div class="filters" role="group" aria-label="播出状态筛选">
            <button
              v-for="option in broadcastFilters"
              :key="option.value"
              type="button"
              :aria-pressed="broadcastFilter === option.value"
              @click="broadcastFilter = option.value"
            >
              {{ option.label }}
            </button>
          </div>
        </div>
        <TodayBroadcastTimeline v-if="isDay && selectedDate === today" :events="baseEvents" :now="now" />
        <div v-if="!isDay" class="overview-list">
          <section
            v-for="group in overviewGroups"
            :key="group.date"
            class="overview-day"
            :class="{ 'is-today': group.date === today, 'is-empty': !group.items.length }"
            :data-date="group.date"
            :aria-labelledby="`overview-${group.date}`"
          >
            <h3
              :id="`overview-${group.date}`"
              :data-overview-today="group.date === today ? '' : undefined"
              tabindex="-1"
            >
              <strong v-if="overviewLabel(group.date)">{{ overviewLabel(group.date) }}</strong>
              <span>{{ dateLabel(group.date) }}</span>
              <small>{{
                group.items.length
                  ? `${group.items.length} 项更新`
                  : group.total && hasFilters
                    ? '无匹配更新'
                    : '暂无更新'
              }}</small>
            </h3>
            <div v-if="group.items.length" class="episode-grid overview-grid">
              <ScheduleCard v-for="event in group.items" :key="event.key" :event="event" :now="now" />
            </div>
          </section>
          <div v-if="hasFilters && !visibleEvents.length" class="overview-no-results" role="status">
            <p>没有符合条件的剧集，试试其他关键词或播出状态。</p>
            <button type="button" class="button" @click="clearFilters">清除筛选</button>
          </div>
        </div>
        <div
          v-else-if="visibleEvents.length"
          class="episode-grid"
          :class="{ sparse: visibleEvents.length <= 2, daily: isDay }"
        >
          <ScheduleCard
            v-for="event in visibleEvents"
            :key="event.key"
            :event="event"
            :now="now"
            :horizontal="visibleEvents.length <= 2"
            :show-date="!isDay"
          />
        </div>
        <div v-else class="empty-state" role="status">
          <strong>{{
            hasFilters ? '没有符合条件的剧集' : isDay ? '当天暂无订阅更新' : '当前日程中暂无近期更新'
          }}</strong>
          <p>
            {{
              hasFilters
                ? '试试其他关键词或播出状态。'
                : isDay
                  ? '可切换上方日期查看其他安排。'
                  : '暂未找到近期更新，可稍后刷新日程。'
            }}
          </p>
          <button v-if="hasFilters" type="button" class="button" @click="clearFilters">清除筛选</button>
          <a
            v-if="isDay && nextScheduledDay"
            :href="host.appHref(nextScheduledDay.date)"
            class="button"
            @click="follow($event, nextScheduledDay.date)"
            >下一次更新 · {{ dateLabel(nextScheduledDay.date) }}</a
          >
        </div>

        <section v-if="isDay && nextScheduledDay" class="next-section" aria-label="后续日程">
          <div class="next-header">
            <div>
              <h3>
                {{
                  daysBetween(selectedDate, nextScheduledDay.date) === 1
                    ? selectedDate === today
                      ? '明天接着看'
                      : '下一天接着看'
                    : '下一次更新'
                }}
              </h3>
              <p>
                {{ dateLabel(nextScheduledDay.date) }} · {{ countSubscriptions(nextScheduledDay.items) }} 部剧集 ·
                {{ nextScheduledDay.items.length }} 项更新
                <span v-if="daysBetween(selectedDate, nextScheduledDay.date) > 1">
                  · 间隔 {{ daysBetween(selectedDate, nextScheduledDay.date) }} 天</span
                >
              </p>
            </div>
            <a :href="host.appHref(nextScheduledDay.date)" class="button" @click="follow($event, nextScheduledDay.date)"
              >查看当天 →</a
            >
          </div>
          <div class="next-grid">
            <NextScheduleCard v-for="event in nextScheduledDay.items" :key="event.key" :event="event" />
          </div>
        </section>
      </template>
    </section>
  </main>
</template>

<style scoped>
.schedule-page {
  --schedule-border: rgba(var(--v-theme-on-surface), 0.12);
  --schedule-scroll-offset: calc(var(--layout-navbar-block-size, 0px) + 20px);
  width: 100%;
  min-width: 0;
  margin: 0;
  padding: 0;
  box-sizing: border-box;
  display: flex;
  flex-direction: column;
  color: rgb(var(--v-theme-on-surface));
  container: schedule-page / inline-size;
}

.schedule-page :where(button, input, a) {
  font: inherit;
}

.schedule-page :where(button, a) {
  touch-action: manipulation;
}

.schedule-page :where(button, input, a):focus-visible {
  outline: 3px solid rgb(var(--v-theme-primary));
  outline-offset: 3px;
}

.schedule-page a {
  color: inherit;
  text-decoration: none;
}

.head-actions,
.date-toolbar,
.content-toolbar,
.overview-summary,
.next-section {
  display: flex;
  align-items: center;
  gap: 20px;
}

.eyebrow {
  margin: 0 0 5px;
  font-size: 10px;
  letter-spacing: 2px;
  font-weight: 650;
  color: rgb(var(--v-theme-primary));
}

.head-actions {
  flex-wrap: wrap;
  justify-content: flex-end;
  gap: 10px;
  margin-left: auto;
}

.view-switch {
  display: flex;
  gap: 3px;
  padding: 4px;
  border: 1px solid var(--schedule-border);
  border-radius: 10px;
  background: rgba(var(--v-theme-on-surface), 0.035);
}

.view-switch a {
  display: block;
  padding: 8px 12px;
  font-size: 13px;
  border-radius: 7px;
}

.view-switch a[aria-current] {
  color: rgb(var(--v-theme-primary));
  background: rgb(var(--v-theme-surface));
  font-weight: 700;
}

.button {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  min-height: 40px;
  padding: 8px 13px;
  border: 1px solid var(--schedule-border);
  border-radius: 9px;
  background: rgb(var(--v-theme-surface));
  color: rgb(var(--v-theme-on-surface));
  font-size: 12px !important;
  line-height: 1.6;
  cursor: pointer;
  text-align: center;
}

.button:disabled {
  opacity: 0.5;
  cursor: wait;
}

.schedule-panel {
  flex: 1;
  display: flex;
  flex-direction: column;
  min-width: 0;
  overflow: hidden;
  background: rgb(var(--v-theme-surface));
  border: 1px solid var(--schedule-border);
  border-radius: 14px;
}

.date-toolbar {
  padding: 22px 24px 18px;
  justify-content: space-between;
  flex-wrap: wrap;
  gap: 10px;
}

.refresh-button {
  width: 40px;
  padding: 8px;
}

.refresh-button svg {
  width: 20px;
  height: 20px;
}

.compact-toggle {
  padding: 9px 10px;
  border-radius: 8px;
  background: rgba(var(--v-theme-primary), 0.07);
  color: rgb(var(--v-theme-primary));
  font-size: 12px !important;
  cursor: pointer;
}

.dates {
  display: flex;
  gap: 10px;
  align-items: center;
  overflow-x: auto;
  padding: 2px 24px 22px;
  scrollbar-width: thin;
}

.date-tab {
  flex: 0 0 140px;
  min-width: 0;
  display: flex;
  flex-direction: column;
  gap: 3px;
  padding: 12px 14px;
  border: 1px solid var(--schedule-border);
  border-radius: 10px;
}

.date-tab strong {
  font-size: 23px;
  line-height: 1.3;
  font-variant-numeric: tabular-nums;
}

.date-tab span,
.date-tab small {
  font-size: 11px;
  opacity: 0.75;
}

.date-tab[aria-current] {
  border-color: rgb(var(--v-theme-primary));
  background: rgba(var(--v-theme-primary), 0.08);
  color: rgb(var(--v-theme-primary));
}

.date-tab.empty {
  border-style: dashed;
}

.gap {
  flex: 0 0 90px;
  padding: 10px 5px;
  font-size: 11px !important;
  opacity: 0.7;
  cursor: pointer;
  background: transparent;
  color: inherit;
  border-radius: 8px;
}

.gap span {
  display: block;
  font-size: 24px;
  letter-spacing: 5px;
}

.overview-summary {
  margin: 0 24px;
  border-top: 1px solid var(--schedule-border);
  padding: 22px 0;
  flex-wrap: wrap;
}

.overview-range {
  margin-left: auto;
}

.overview-list {
  padding: 0 24px 24px;
}

.overview-day + .overview-day {
  margin-top: 24px;
}

.overview-day h3 {
  display: flex;
  align-items: baseline;
  flex-wrap: wrap;
  gap: 8px;
  margin: 0 0 10px;
  font-size: 14px;
  scroll-margin-top: var(--schedule-scroll-offset);
}

.overview-day h3:focus {
  outline: none;
}

.overview-day h3 > span {
  font-weight: 500;
}

.overview-day h3 small {
  margin-left: auto;
  font-size: 12px;
  font-weight: 400;
  opacity: 0.65;
}

.overview-day.is-today h3 {
  color: rgb(var(--v-theme-primary));
}

.overview-day.is-empty h3 {
  margin-bottom: 0;
  padding-block: 12px;
  border-bottom: 1px dashed var(--schedule-border);
  font-size: 13px;
  opacity: 0.7;
}

.episode-grid.overview-grid {
  padding: 0;
}

.overview-no-results {
  padding: 20px 0;
  text-align: center;
  font-size: 13px;
}

@container schedule-page (max-width: 560px) {
  .overview-list {
    padding: 0 16px 20px;
  }

  .overview-range {
    margin-left: 0;
  }
}

.summary-count {
  display: flex;
  align-items: baseline;
  gap: 10px;
}

.summary-count > strong {
  color: rgb(var(--v-theme-primary));
  font-size: 38px;
  line-height: 1;
}

.summary-count > span,
.overview-summary > p {
  font-size: 12px;
  opacity: 0.75;
}

.next-link {
  display: flex;
  flex-direction: column;
  min-width: 0;
  max-width: 100%;
  margin-left: auto;
  padding: 10px 12px;
  border-radius: 9px;
  background: rgba(var(--v-theme-primary), 0.06);
  overflow-wrap: anywhere;
}

.next-link small {
  font-size: 11px;
  color: rgb(var(--v-theme-primary));
}

.next-link strong {
  font-size: 13px;
  margin-top: 4px;
}

.next-link strong span {
  font-weight: 400;
}

.content-toolbar {
  border-top: 1px solid var(--schedule-border);
  padding: 20px 24px;
  flex-wrap: wrap;
  gap: 10px;
}

h2 {
  font-size: 20px;
  line-height: 1.5;
  margin: 0;
  overflow-wrap: anywhere;
  scroll-margin-top: var(--schedule-scroll-offset);
}

h2:focus {
  outline: none;
}

.count {
  font-size: 12px;
  padding: 4px 8px;
  color: rgb(var(--v-theme-primary));
  background: rgba(var(--v-theme-primary), 0.08);
  border-radius: 6px;
}

.search {
  display: flex;
  min-width: 130px;
  flex: 1 1 170px;
  max-width: 260px;
  margin-left: auto;
}

.search input {
  min-width: 0;
  width: 100%;
  padding: 9px 12px;
  border: 1px solid var(--schedule-border);
  border-radius: 8px;
  font-size: 13px;
  background: rgba(var(--v-theme-on-surface), 0.025);
  color: inherit;
}

.filters {
  display: flex;
  gap: 3px;
}

.filters button {
  padding: 9px 10px;
  border-radius: 7px;
  font-size: 12px !important;
  background: transparent;
  color: inherit;
  cursor: pointer;
}

.filters button[aria-pressed='true'] {
  background: rgba(var(--v-theme-primary), 0.09);
  color: rgb(var(--v-theme-primary));
  font-weight: 700;
}

.episode-grid {
  display: grid;
  grid-template-columns: repeat(6, minmax(0, 1fr));
  gap: 20px;
  padding: 0 24px 24px;
}

.episode-grid.sparse {
  grid-template-columns: minmax(0, 1fr);
}

.empty-state {
  flex: 1;
  min-height: 220px;
  padding: 32px 24px;
  text-align: center;
  display: flex;
  flex-direction: column;
  align-items: center;
  justify-content: center;
  gap: 12px;
}

.empty-state > p {
  margin: 0;
  font-size: 13px;
  opacity: 0.7;
  overflow-wrap: anywhere;
}

.empty-state > strong {
  font-size: 16px;
}

.loading-mark {
  color: rgb(var(--v-theme-primary));
  font-size: 40px;
}

.error-message {
  display: flex;
  justify-content: space-between;
  align-items: center;
  gap: 15px;
  margin: 0 24px 20px;
  padding: 16px;
  border: 1px solid rgba(var(--v-theme-error), 0.4);
  border-radius: 10px;
  background: rgba(var(--v-theme-error), 0.06);
  font-size: 13px;
  overflow-wrap: anywhere;
}

.error-message p {
  margin: 4px 0 0;
}

.next-section {
  display: block;
  border-top: 1px dashed var(--schedule-border);
  padding: 22px 24px;
}

.next-header {
  display: flex;
  align-items: center;
  justify-content: space-between;
  flex-wrap: wrap;
  gap: 12px;
  margin-bottom: 15px;
}

.next-grid {
  display: grid;
  grid-template-columns: repeat(2, minmax(0, 1fr));
  gap: 16px;
}

.next-grid > :only-child {
  grid-column: 1 / -1;
}

.next-section h3 {
  font-size: 16px;
}

.next-section h3 small {
  font-size: 12px;
  font-weight: 400;
  opacity: 0.65;
}

.next-section p:not(.eyebrow) {
  margin: 6px 0 0;
  font-size: 12px;
  opacity: 0.7;
}

.sr-only {
  position: absolute;
  width: 1px;
  height: 1px;
  padding: 0;
  margin: -1px;
  overflow: hidden;
  clip: rect(0, 0, 0, 0);
  white-space: nowrap;
  border: 0;
}

@container schedule-page (max-width: 1100px) {
  .episode-grid {
    grid-template-columns: repeat(4, minmax(0, 1fr));
  }

  .overview-summary {
    gap: 14px;
  }

  .next-link {
    margin-left: 0;
  }
}

@container schedule-page (max-width: 760px) {
  .episode-grid {
    grid-template-columns: repeat(3, minmax(0, 1fr));
  }

  .episode-grid.sparse {
    grid-template-columns: minmax(0, 1fr);
  }

  .search {
    max-width: none;
  }
}

@media (max-width: 600px) {
  .head-actions {
    width: 100%;
    justify-content: flex-end;
  }

  .view-switch a {
    padding: 8px 9px;
    font-size: 12px;
  }
}

@container schedule-page (max-width: 560px) {
  .head-actions {
    width: 100%;
    margin-left: 0;
    justify-content: flex-end;
    gap: 8px;
  }

  .view-switch {
    margin-right: auto;
  }

  .view-switch a {
    padding: 8px 9px;
    font-size: 12px;
  }

  .date-toolbar,
  .content-toolbar,
  .next-section {
    padding: 18px 16px;
  }

  .dates {
    padding-inline: 16px;
  }

  .date-tab {
    flex-basis: 125px;
  }

  .overview-summary {
    margin-inline: 16px;
  }

  .episode-grid {
    grid-template-columns: repeat(2, minmax(0, 1fr));
    padding: 0 16px 20px;
  }

  .episode-grid.sparse {
    grid-template-columns: minmax(0, 1fr);
  }

  .content-toolbar .search {
    order: 2;
    flex-basis: 100%;
    margin-left: 0;
  }

  .filters {
    order: 3;
    width: 100%;
  }

  .error-message {
    margin-inline: 16px;
  }

  .next-grid {
    grid-template-columns: minmax(0, 1fr);
  }
}

@media (prefers-reduced-motion: reduce) {
  *,
  *::before,
  *::after {
    scroll-behavior: auto !important;
    transition: none !important;
    animation: none !important;
  }
}
</style>
