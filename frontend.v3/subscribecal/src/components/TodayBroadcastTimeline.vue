<script setup lang="ts">
import { computed, ref, watch } from 'vue'
import { useElementSize } from '@vueuse/core'
import { buildBroadcastAxis } from '../utils/broadcastAxis'
import type { ScheduleEvent } from '../types'
import { compareEvents, episodeLabel, broadcastStatus, formatClock, imageProxyUrl } from '../utils/schedule'

const props = defineProps<{ events: ScheduleEvent[]; now: Date }>()
const currentTime = computed(() => formatClock(props.now))
const counts = computed(() => {
  const result = { aired: 0, pending: 0, unknown: 0 }
  props.events.forEach(event => {
    result[broadcastStatus(event, props.now)]++
  })
  return result
})
const timedEvents = computed(() => props.events.filter(event => event.hasTimeOfDay).sort(compareEvents))
const next = computed(() => timedEvents.value.find(event => event.dtstart.getTime() > props.now.getTime()))
const minutesLeft = computed(() =>
  next.value ? Math.max(1, Math.ceil((next.value.dtstart.getTime() - props.now.getTime()) / 60000)) : 0,
)
const countdown = computed(() =>
  minutesLeft.value >= 60
    ? `${Math.floor(minutesLeft.value / 60)} 小时${minutesLeft.value % 60 ? ` ${minutesLeft.value % 60} 分钟` : ''}后`
    : `${minutesLeft.value} 分钟后`,
)
const axisContainer = ref<HTMLElement>()
const { width: axisWidthPx } = useElementSize(axisContainer)
const axis = computed(() =>
  buildBroadcastAxis(
    timedEvents.value.map(event => +event.dtstart),
    props.now,
    axisWidthPx.value || undefined,
  ),
)
const phaseEvents = computed(() =>
  timedEvents.value.filter(event => +event.dtstart >= axis.value.startMs && +event.dtstart < axis.value.endMs),
)
const timeLabelMeasure = ref<HTMLElement>()
const { width: timeLabelWidthPx } = useElementSize(timeLabelMeasure)
const axisPaddingPx = 24
const timeLabels = computed(() => {
  const { timeSlotsMs, widthPx, positionPercent } = axis.value
  const labelWidthPx = timeLabelWidthPx.value || 32
  const gapPx = 8
  const spacingPx = labelWidthPx + gapPx
  // Use the canvas gutters for text, without changing the linear marker positions.
  const capacity = Math.max(1, Math.floor((widthPx + axisPaddingPx * 2 + gapPx) / spacingPx))
  const count = Math.min(timeSlotsMs.length, capacity)
  const labels = Array.from({ length: count }, (_, index) => {
    // Dense schedules keep evenly sampled labels; every marker still exposes its exact time.
    const timeMs = timeSlotsMs[count > 1 ? Math.round((index * (timeSlotsMs.length - 1)) / (count - 1)) : 0]!
    const anchorPx = (positionPercent(timeMs) / 100) * widthPx
    return { timeMs, anchorPx, xPx: anchorPx }
  })
  const minCenterPx = -axisPaddingPx + labelWidthPx / 2
  const maxCenterPx = widthPx + axisPaddingPx - labelWidthPx / 2
  // Separate neighbours forward, then bring any overflowing cluster back inside the canvas.
  for (let index = 0; index < labels.length; index++) {
    labels[index]!.xPx = Math.max(labels[index]!.xPx, index ? labels[index - 1]!.xPx + spacingPx : minCenterPx)
  }
  for (let index = labels.length - 1; index >= 0; index--) {
    labels[index]!.xPx = Math.min(
      labels[index]!.xPx,
      index < labels.length - 1 ? labels[index + 1]!.xPx - spacingPx : maxCenterPx,
    )
  }
  return labels
})
const markers = computed(() => {
  const eventsByTime = new Map<number, ScheduleEvent[]>()
  phaseEvents.value.forEach(event => {
    const timeMs = event.dtstart.getTime()
    const events = eventsByTime.get(timeMs) || []
    events.push(event)
    eventsByTime.set(timeMs, events)
  })
  return [...eventsByTime].flatMap(([timeMs, events]) =>
    [...events]
      .sort(
        (a, b) =>
          (b.episode ?? -Infinity) - (a.episode ?? -Infinity) ||
          (b.season ?? -Infinity) - (a.season ?? -Infinity) ||
          a.title.localeCompare(b.title) ||
          a.key.localeCompare(b.key),
      )
      .map((event, index) => ({
        event,
        timeMs,
        leftPercent: axis.value.positionPercent(timeMs),
        offsetPx: (index - (events.length - 1) / 2) * 4,
        tooltipAlignPercent:
          50 +
          (axis.value.positionPercent(timeMs) - 50) *
            Math.min(1, axis.value.widthPx / (axisWidthPx.value || axis.value.widthPx)),
        isNextSlot: next.value?.dtstart.getTime() === timeMs,
      })),
  )
})
const activeMarkerKey = ref<string | null>(null)
watch(
  () => axis.value.startMs,
  () => {
    activeMarkerKey.value = null
  },
)
function toggleMarker(key: string) {
  activeMarkerKey.value = activeMarkerKey.value === key ? null : key
}
const artworkFailed = ref(false)
const artwork = computed(() => next.value?.poster || next.value?.backdrop || '')
watch(artwork, () => {
  artworkFailed.value = false
})
</script>

<template>
  <section class="today-progress" aria-label="今日进度">
    <div class="current">
      <span class="muted">现在</span>
      <strong class="clock" :aria-label="currentTime"
        ><span aria-hidden="true"
          >{{ currentTime.slice(0, 2) }}<span class="clock-separator">:</span>{{ currentTime.slice(3) }}</span
        ></strong
      >
      <span class="statistics"
        >已播 {{ counts.aired }} · 待播 {{ counts.pending
        }}<template v-if="counts.unknown"> · 时间未定 {{ counts.unknown }}</template></span
      >
    </div>
    <div class="timeline">
      <div class="timeline-caption">
        <span>{{ axis.label }}</span>
      </div>
      <div
        ref="axisContainer"
        class="axis-canvas"
        :style="{ '--axis-width': `${axisWidthPx || axis.widthPx}px`, '--axis-padding': `${axisPaddingPx}px` }"
      >
        <div
          :key="axis.startMs"
          class="axis"
          :style="{ width: `${axis.widthPx}px` }"
          role="group"
          :aria-label="`今日放送第 ${axis.index + 1} 阶段，${axis.label}，当前 ${currentTime}`"
        >
          <span
            class="active-segment"
            role="progressbar"
            aria-label="本阶段时间进度"
            :aria-valuemin="0"
            :aria-valuemax="100"
            :aria-valuenow="Math.round(axis.positionPercent(+now))"
            :aria-valuetext="`${axis.label}，当前 ${currentTime}`"
            :style="{ '--elapsed': `${axis.positionPercent(+now)}%` }"
            ><span class="progress-scan" aria-hidden="true"></span
          ></span>
          <span ref="timeLabelMeasure" class="time-label-measure" aria-hidden="true">00:00</span>
          <svg class="label-guides" :viewBox="`0 0 ${axis.widthPx} 12`" aria-hidden="true">
            <template v-for="label in timeLabels" :key="label.timeMs">
              <line
                v-if="Math.abs(label.xPx - label.anchorPx) > 1"
                :x1="label.xPx"
                y1="0"
                :x2="label.anchorPx"
                y2="12"
              />
            </template>
          </svg>
          <span
            v-for="label in timeLabels"
            :key="label.timeMs"
            class="broadcast-time"
            :style="{ left: `${label.xPx}px` }"
            aria-hidden="true"
            >{{ formatClock(new Date(label.timeMs)) }}</span
          >
          <button
            v-for="marker in markers"
            :key="marker.event.key"
            type="button"
            class="marker"
            :class="{
              upcoming: marker.isNextSlot,
              aired: marker.timeMs <= +now,
              open: activeMarkerKey === marker.event.key,
            }"
            :style="{ left: `${marker.leftPercent}%`, '--marker-offset': `${marker.offsetPx}px` }"
            :title="`${formatClock(new Date(marker.timeMs))} · ${marker.event.title}${episodeLabel(marker.event) ? ` · ${episodeLabel(marker.event)}` : ''}`"
            :aria-label="`${formatClock(new Date(marker.timeMs))} 更新 ${marker.event.title}${episodeLabel(marker.event) ? `，${episodeLabel(marker.event)}` : ''}`"
            :aria-expanded="activeMarkerKey === marker.event.key"
            @click="toggleMarker(marker.event.key)"
          >
            <span class="marker-tooltip" :style="{ transform: `translateX(-${marker.tooltipAlignPercent}%)` }"
              ><strong>{{ formatClock(new Date(marker.timeMs)) }} · {{ marker.event.title }}</strong
              ><small v-if="episodeLabel(marker.event)">{{ episodeLabel(marker.event) }}</small></span
            >
          </button>
        </div>
      </div>
      <p v-if="!phaseEvents.length" class="phase-empty muted">
        {{
          !events.length ? '今日暂无订阅更新' : !timedEvents.length ? '今日更新的播出时间待定' : '本阶段暂无定时更新'
        }}
      </p>
    </div>
    <div v-if="next" class="next-show">
      <img v-if="artwork && !artworkFailed" :src="imageProxyUrl(artwork)" alt="" @error="artworkFailed = true" />
      <div class="next-copy">
        <span class="next-time">下一部 · {{ formatClock(next.dtstart) }} · {{ countdown }}</span
        ><strong :title="next.title">{{ next.title }}</strong
        ><span class="muted">{{ episodeLabel(next) }}</span>
      </div>
    </div>
    <div v-else class="next-show muted">
      {{ counts.unknown ? '其余更新的播出时间待定' : events.length ? '今日放送已结束' : '今日暂无订阅更新' }}
    </div>
  </section>
</template>

<style scoped>
.today-progress {
  display: grid;
  grid-template-columns: auto minmax(180px, 1fr) minmax(200px, 260px);
  align-items: center;
  gap: 28px;
  padding: 18px 20px;
  margin: 0 24px 24px;
  border: 1px solid rgba(var(--v-theme-primary), 0.15);
  border-radius: 16px;
  background: rgb(var(--v-theme-surface));
  font-size: 12px;
}
.current {
  display: flex;
  flex-direction: column;
  gap: 5px;
}
.muted,
.statistics,
.timeline-caption {
  color: rgba(var(--v-theme-on-surface), 0.6);
}
.clock {
  font-size: 24px;
  line-height: 1.2;
  color: rgb(var(--v-theme-primary));
  font-variant-numeric: tabular-nums;
}
.clock-separator {
  animation: clock-blink 2s steps(1, end) infinite;
}
.statistics {
  white-space: nowrap;
}
.timeline {
  min-width: 0;
}
.timeline-caption {
  display: flex;
  flex-wrap: wrap;
  gap: 4px 10px;
  justify-content: flex-end;
  margin-bottom: 4px;
}
.axis-canvas {
  min-width: 0;
  padding: 56px var(--axis-padding) 22px;
  box-sizing: border-box;
}
.axis {
  position: relative;
  max-width: 100%;
  height: 6px;
  margin-inline: auto;
  animation: phase-reveal 0.28s ease-out;
}
.active-segment {
  position: absolute;
  left: 0;
  width: 100%;
  height: 6px;
  border-radius: 3px;
  background: repeating-linear-gradient(to right, rgba(var(--v-theme-primary), 0.3) 0 5px, transparent 5px 10px)
    center / 100% 2px no-repeat;
}
.active-segment::after {
  content: '';
  position: absolute;
  width: var(--elapsed);
  height: 6px;
  border-radius: 3px;
  background: color-mix(in srgb, rgb(var(--v-theme-primary)) 60%, rgb(var(--v-theme-surface)));
  transition: width 0.8s ease-out;
}
.broadcast-time,
.time-label-measure {
  position: absolute;
  color: rgba(var(--v-theme-on-surface), 0.65);
  font-size: 11px;
  font-weight: 600;
  line-height: 14px;
  font-variant-numeric: tabular-nums;
  white-space: nowrap;
  pointer-events: none;
}
.broadcast-time {
  bottom: 22px;
  transform: translateX(-50%);
}
.time-label-measure {
  visibility: hidden;
  left: 0;
  top: 0;
}
.label-guides {
  position: absolute;
  top: -15px;
  left: 0;
  width: 100%;
  height: 12px;
  overflow: visible;
  stroke: rgba(var(--v-theme-on-surface), 0.2);
  stroke-width: 1;
  pointer-events: none;
}
.phase-empty {
  margin: 0;
  font-size: 11px;
}
.marker.aired {
  background: rgb(var(--v-theme-primary));
}
.marker {
  position: absolute;
  z-index: 2;
  width: 14px;
  height: 14px;
  top: -4px;
  padding: 0;
  transform: translateX(calc(-50% + var(--marker-offset, 0px)));
  border: 2px solid rgba(var(--v-theme-primary), 0.4);
  border-radius: 50%;
  background: rgb(var(--v-theme-surface));
  cursor: pointer;
  transition:
    border-color 0.18s ease,
    background-color 0.18s ease,
    box-shadow 0.22s ease;
}
.marker:hover,
.marker:focus-visible,
.marker.open {
  border-color: rgb(var(--v-theme-primary));
  box-shadow: 0 0 0 4px rgba(var(--v-theme-primary), 0.14);
}
.marker-tooltip {
  position: absolute;
  z-index: 6;
  bottom: 21px;
  left: 50%;
  display: block;
  opacity: 0;
  visibility: hidden;
  translate: 0 4px;
  transition:
    opacity 0.16s ease,
    translate 0.18s ease,
    visibility 0.16s ease;
  box-sizing: border-box;
  width: max-content;
  max-width: min(220px, var(--axis-width));
  padding: 6px 8px;
  border: 1px solid rgba(var(--v-theme-primary), 0.22);
  border-radius: 5px;
  background: rgb(var(--v-theme-surface));
  box-shadow: 0 3px 12px rgba(0, 0, 0, 0.14);
  color: rgb(var(--v-theme-on-surface));
  text-align: left;
  pointer-events: none;
}
.marker-tooltip strong,
.marker-tooltip small {
  display: block;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.marker-tooltip strong {
  font-size: 11px;
  font-weight: 500;
}
.marker-tooltip small {
  margin-top: 2px;
  color: rgba(var(--v-theme-on-surface), 0.6);
  font-size: 10px;
}
.marker:hover .marker-tooltip,
.marker:focus-visible .marker-tooltip,
.marker.open .marker-tooltip {
  opacity: 1;
  visibility: visible;
  translate: 0 0;
}
.marker:focus-visible {
  outline: 2px solid rgb(var(--v-theme-primary));
  outline-offset: 3px;
}
.marker.upcoming {
  width: 18px;
  height: 18px;
  top: -6px;
  border-color: rgb(var(--v-theme-primary));
  box-shadow: 0 0 0 3px rgba(var(--v-theme-primary), 0.12);
}
.marker.upcoming::after {
  content: '';
  position: absolute;
  inset: -4px;
  border: 1.5px solid rgba(var(--v-theme-primary), 0.65);
  border-radius: 50%;
  opacity: 0;
  pointer-events: none;
  animation: marker-ripple 2s ease-out infinite;
}
.progress-scan {
  position: absolute;
  z-index: 1;
  left: max(0px, calc(var(--elapsed) - 30px));
  top: 0;
  width: min(var(--elapsed), 30px);
  height: 6px;
  overflow: hidden;
  border-radius: 3px;
  pointer-events: none;
  transition:
    left 0.8s ease-out,
    width 0.8s ease-out;
}
.progress-scan::after {
  content: '';
  position: absolute;
  top: 0;
  left: 0;
  width: 12px;
  height: 6px;
  border-radius: 3px;
  background: linear-gradient(to right, transparent, rgba(255, 255, 255, 0.85), white);
  animation: progress-scan 1.8s linear infinite;
}
@keyframes clock-blink {
  0%,
  100% {
    opacity: 1;
  }
  50% {
    opacity: 0.35;
  }
}
@keyframes marker-ripple {
  from {
    opacity: 0.6;
    transform: scale(0.85);
  }
  to {
    opacity: 0;
    transform: scale(1.4);
  }
}
@keyframes progress-scan {
  0% {
    opacity: 0;
    transform: translateX(-12px);
  }
  20%,
  85% {
    opacity: 1;
  }
  100% {
    opacity: 0;
    transform: translateX(30px);
  }
}
@keyframes phase-reveal {
  from {
    opacity: 0.35;
  }
  to {
    opacity: 1;
  }
}
@media (prefers-reduced-motion: reduce) {
  .axis,
  .clock-separator,
  .marker.upcoming::after {
    animation: none;
  }
  .progress-scan {
    display: none;
  }
  .active-segment::after,
  .marker,
  .marker-tooltip {
    transition: none;
  }
}
.next-show {
  display: flex;
  align-items: center;
  gap: 12px;
  min-width: 0;
  min-height: 66px;
  border-left: 1px solid rgba(var(--v-theme-on-surface), 0.1);
  padding-left: 18px;
}
.next-show img {
  width: 44px;
  height: 66px;
  border-radius: 7px;
  object-fit: cover;
  flex: none;
}
.next-copy {
  display: flex;
  flex-direction: column;
  gap: 5px;
  min-width: 0;
}
.next-copy strong {
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  font-size: 13px;
}
.next-time {
  color: rgb(var(--v-theme-primary));
  font-size: 11px;
}
@container schedule-page (max-width: 1000px) {
  .today-progress {
    grid-template-columns: auto minmax(160px, 1fr);
    gap: 20px;
  }
  .next-show {
    grid-column: 1 / -1;
    border-left: 0;
    border-top: 1px solid rgba(var(--v-theme-on-surface), 0.1);
    padding: 12px 0 0;
    min-height: 0;
  }
}
@container schedule-page (max-width: 600px) {
  .today-progress {
    margin: 0 14px 18px;
    padding: 16px;
    grid-template-columns: minmax(0, 1fr);
    gap: 18px;
  }
  .current {
    display: grid;
    grid-template-columns: auto 1fr;
    align-items: center;
    gap: 4px 10px;
  }
  .clock {
    font-size: 22px;
  }
  .statistics {
    grid-column: 1 / -1;
  }
  .next-show {
    grid-column: auto;
  }
}
</style>
