<script setup lang="ts">
import { computed, ref, watch } from 'vue'
import LibraryStatusBadge from '../LibraryStatusBadge.vue'
import type { ScheduleEvent } from '../../types'
import { episodeLabel, broadcastStatus, formatBroadcastTime, imageProxyUrl } from '../../utils/schedule'

const props = defineProps<{ event: ScheduleEvent; now: Date; horizontal?: boolean; showDate?: boolean }>()
const artworkFailed = ref(false)
const artwork = computed(() => props.event.poster || props.event.backdrop)
watch(artwork, () => {
  artworkFailed.value = false
})
const status = computed(() => broadcastStatus(props.event, props.now))
const statusLabel = computed(() => ({ pending: '待播出', aired: '已播出', unknown: '时间待定' })[status.value])
</script>

<template>
  <article class="schedule-card" :class="{ horizontal }" :aria-label="`${event.title}，${episodeLabel(event)}`">
    <span v-if="showDate" class="airdate">{{ event.date }}</span>
    <span class="poster" :class="{ 'no-artwork': !artwork || artworkFailed }">
      <img
        v-if="artwork && !artworkFailed"
        :src="imageProxyUrl(artwork)"
        alt=""
        loading="lazy"
        @error="artworkFailed = true"
      />
      <span v-else class="artwork-fallback" aria-hidden="true">影</span>
      <span class="poster-top">
        <span class="time">{{ formatBroadcastTime(event) }}</span>
        <span v-if="event.vote != null" class="score">★ {{ event.vote.toFixed(1) }}</span>
      </span>
      <span class="poster-bottom">
        <span v-if="episodeLabel(event)" class="episode">{{ episodeLabel(event) }}</span>
        <span class="status" :class="status">{{ statusLabel }}</span>
      </span>
    </span>
    <span class="copy">
      <strong class="title">{{ event.title }}</strong>
      <span v-if="event.original_title" class="original-title">{{ event.original_title }}</span>
      <span class="metadata">
        <span class="media-info">
          <span v-if="event.genres?.length" class="genres" :title="event.genres.join(' / ')">{{
            event.genres.join(' / ')
          }}</span>
          <span v-if="event.durationMinutes" class="duration">{{ event.durationMinutes }} 分钟</span>
        </span>
        <LibraryStatusBadge
          v-if="status === 'aired' || event.library_state === 'complete'"
          :state="event.library_state"
        />
      </span>
      <span v-if="horizontal && event.description" class="description">{{ event.description }}</span>
    </span>
  </article>
</template>

<style scoped>
.schedule-card {
  display: flex;
  flex-direction: column;
  align-self: start;
  width: 100%;
  min-width: 0;
  padding: 0;
  color: rgb(var(--v-theme-on-surface));
  border: 0;
  border-radius: 14px;
  text-align: left;
  font: inherit;
}
.airdate {
  display: block;
  width: 100%;
  padding-bottom: 10px;
  font-size: 12px;
  color: rgb(var(--v-theme-primary));
}
.poster {
  display: block;
  position: relative;
  width: 100%;
  aspect-ratio: 2 / 3;
  overflow: hidden;
  border-radius: 14px;
  background: rgba(var(--v-theme-primary), 0.1);
}
.poster img {
  width: 100%;
  height: 100%;
  object-fit: cover;
  object-position: center 32%;
}
.poster::after {
  content: '';
  position: absolute;
  inset: 0;
  background: linear-gradient(180deg, rgba(0, 0, 0, 0.22), transparent 35%, rgba(0, 0, 0, 0.8));
}
.no-artwork::after {
  background: linear-gradient(150deg, rgba(var(--v-theme-primary), 0.16), transparent);
}
.artwork-fallback {
  position: absolute;
  inset: 0;
  display: grid;
  place-items: center;
  font-size: 48px;
  color: rgba(var(--v-theme-primary), 0.4);
}
.poster-top,
.poster-bottom {
  position: absolute;
  z-index: 1;
  font-size: 12px;
}
.poster-top {
  top: 10px;
  left: 10px;
  right: 10px;
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 4px;
}
.time {
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  padding: 4px 7px;
  background: rgba(var(--v-theme-surface), 0.94);
  color: rgb(var(--v-theme-on-surface));
  border-radius: 6px;
  font-variant-numeric: tabular-nums;
}
.score {
  flex: none;
  white-space: nowrap;
  padding: 2px 5px;
  border-radius: 5px;
  color: rgb(var(--v-theme-on-surface));
  background: rgba(var(--v-theme-surface), 0.94);
}
.poster-bottom {
  bottom: 12px;
  left: 10px;
  right: 10px;
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 7px;
  color: white;
}
.no-artwork .poster-bottom {
  color: rgb(var(--v-theme-on-surface));
}
.episode {
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  padding: 2px 5px;
  border: 1px solid currentColor;
  border-radius: 5px;
}
.status {
  display: flex;
  flex: none;
  align-items: center;
  gap: 5px;
  margin-left: auto;
  padding: 3px 0;
  font-size: 10px;
}
.status::before {
  content: '';
  width: 5px;
  height: 5px;
  border-radius: 50%;
  background: currentColor;
}
.status.aired {
  color: #90d7b1;
}
.copy {
  display: block;
  min-width: 0;
  width: 100%;
  padding: 12px 2px 0;
}
.title {
  display: -webkit-box;
  -webkit-line-clamp: 2;
  -webkit-box-orient: vertical;
  overflow: hidden;
  overflow-wrap: anywhere;
  font-size: 15px;
  font-weight: 700;
  line-height: 1.6;
}
.original-title {
  display: block;
  margin-top: 3px;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  font-size: 10px;
  opacity: 0.6;
}
.metadata {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  justify-content: space-between;
  gap: 4px 8px;
  font-size: 11px;
  margin-top: 8px;
}
.media-info {
  display: inline-flex;
  flex: 1;
  min-width: 0;
  align-items: center;
  gap: 7px;
  opacity: 0.7;
}
.genres {
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.duration {
  flex: none;
  white-space: nowrap;
}
.genres + .duration::before {
  content: '·';
  margin-right: 7px;
}
.metadata :deep(.library-status) {
  margin-left: auto;
}
.description {
  display: -webkit-box;
  -webkit-line-clamp: 3;
  -webkit-box-orient: vertical;
  overflow: hidden;
  overflow-wrap: anywhere;
  font-size: 13px;
  line-height: 1.8;
  opacity: 0.75;
  margin-top: 12px;
  white-space: pre-line;
}
.horizontal {
  display: grid;
  grid-template-columns: 160px minmax(0, 1fr);
  align-items: center;
  border: 1px solid rgba(var(--v-theme-on-surface), 0.12);
  overflow: hidden;
  background: rgba(var(--v-theme-primary), 0.025);
}
.horizontal .airdate {
  grid-column: 1 / -1;
  padding: 10px 15px;
  background: rgba(var(--v-theme-primary), 0.06);
}
.horizontal .poster {
  height: 210px;
  aspect-ratio: auto;
  border-radius: 0;
}
.horizontal .copy {
  padding: 20px 24px;
}
.horizontal .title {
  font-size: 22px;
}
@media (max-width: 600px) {
  .horizontal {
    grid-template-columns: 105px minmax(0, 1fr);
  }
  .horizontal .poster {
    height: 210px;
  }
  .horizontal .copy {
    padding: 14px;
  }
  .horizontal .title {
    font-size: 17px;
  }
  .description {
    font-size: 12px;
    -webkit-line-clamp: 2;
  }
  .poster-bottom {
    left: 7px;
    right: 7px;
    gap: 4px;
    font-size: 10px;
  }
  .title {
    font-size: 14px;
  }
  .poster-top {
    left: 7px;
    right: 7px;
    font-size: 11px;
  }
  .time {
    padding: 4px;
  }
}
</style>
