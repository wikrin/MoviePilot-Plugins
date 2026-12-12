<script setup lang="ts">
import { computed, ref, watch, type PropType } from 'vue'
import type { ScheduleEvent } from '../../types'
import { episodeLabel, broadcastStatus, formatBroadcastTime, imageProxyUrl } from '../../utils/schedule'

const props = defineProps({
  event: { type: Object as PropType<ScheduleEvent>, required: true },
  now: { type: Date, required: true },
  href: { type: String, required: true },
  posterMode: Boolean,
})
const emit = defineEmits<{ open: [event: MouseEvent] }>()
const artworkFailed = ref(false)
watch(
  () => props.event.poster,
  () => {
    artworkFailed.value = false
  },
)
const status = computed(() => broadcastStatus(props.event, props.now))
const statusLabel = computed(() => ({ pending: '待播出', aired: '已播出', unknown: '时间待定' })[status.value])
</script>

<template>
  <a
    class="dashboard-event"
    :class="[{ 'is-poster': posterMode }, `is-${status}`]"
    :href="href"
    :aria-label="`${event.title}，${event.date}，${formatBroadcastTime(event)}，${episodeLabel(event)}，${statusLabel}，打开当天日程`"
    draggable="false"
    @pointerdown.stop
    @mousedown.stop
    @dragstart.prevent
    @click.stop="emit('open', $event)"
  >
    <div class="event-image">
      <img
        v-if="event.poster && !artworkFailed"
        :src="imageProxyUrl(event.poster)"
        alt=""
        draggable="false"
        @error="artworkFailed = true"
      />
      <v-icon v-else icon="mdi-television-play" aria-hidden="true" size="22" />
      <template v-if="posterMode">
        <time>{{ formatBroadcastTime(event) }}</time>
        <span class="poster-episode">{{ episodeLabel(event) }}</span>
      </template>
    </div>
    <div class="event-copy">
      <h3 :title="event.title">{{ event.title }}</h3>
      <p>{{ posterMode ? statusLabel : episodeLabel(event) || event.type || '日程更新' }}</p>
    </div>
    <aside v-if="!posterMode">
      <time>{{ formatBroadcastTime(event) }}</time>
      <span class="event-status">{{ statusLabel }}</span>
    </aside>
  </a>
</template>

<style scoped>
.dashboard-event {
  box-sizing: border-box;
  display: flex;
  align-items: center;
  gap: 12px;
  block-size: 66px;
  min-inline-size: 0;
  overflow: hidden;
  border-block-start: 1px solid rgba(var(--v-border-color), var(--v-border-opacity));
  color: inherit;
  text-decoration: none;
}
.dashboard-event:focus-visible {
  outline: 2px solid rgb(var(--v-theme-primary));
  outline-offset: -2px;
  border-radius: 6px;
}
.event-image {
  display: grid;
  place-items: center;
  flex: 0 0 36px;
  block-size: 48px;
  border-radius: 6px;
  overflow: hidden;
  background: rgba(var(--v-theme-primary), 0.09);
  color: rgb(var(--v-theme-primary));
}
.event-image img {
  inline-size: 100%;
  block-size: 100%;
  object-fit: cover;
  object-position: center 30%;
}
.event-copy {
  flex: 1;
  min-inline-size: 0;
}
h3 {
  margin: 0 0 4px;
  font-size: 12px;
  font-weight: 650;
  line-height: 18px;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
p {
  margin: 0;
  font-size: 10px;
  line-height: 16px;
  opacity: 0.65;
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}
aside {
  flex: 0 0 auto;
  text-align: end;
  font-size: 10px;
  display: grid;
  gap: 3px;
  padding-inline-end: 2px;
}
time {
  font-size: 11px;
  white-space: nowrap;
  font-variant-numeric: tabular-nums;
}
.event-status {
  opacity: 0.65;
}
.is-pending .event-status,
.is-pending.is-poster p {
  color: rgb(var(--v-theme-primary));
  opacity: 1;
}
.is-poster {
  display: block;
  block-size: 180px;
  border: 0;
}
.is-poster .event-image {
  position: relative;
  inline-size: 100%;
  block-size: 132px;
  border-radius: 8px;
}
.is-poster .event-image::after {
  content: '';
  position: absolute;
  inset: 0;
  background: linear-gradient(transparent 50%, rgba(0, 0, 0, 0.65));
  pointer-events: none;
}
.is-poster time {
  position: absolute;
  inset-block-start: 7px;
  inset-inline-start: 7px;
  z-index: 1;
  border-radius: 4px;
  padding: 2px 5px;
  color: white;
  background: rgba(0, 0, 0, 0.7);
  font-size: 10px;
}
.poster-episode {
  position: absolute;
  inset-block-end: 7px;
  inset-inline-start: 8px;
  z-index: 1;
  color: white;
  font-size: 10px;
}
.is-poster h3 {
  margin-block: 8px 2px;
}
@media (prefers-reduced-motion: no-preference) {
  .event-image img {
    transition: transform 0.2s;
  }
  .dashboard-event:hover img {
    transform: scale(1.035);
  }
}
</style>
