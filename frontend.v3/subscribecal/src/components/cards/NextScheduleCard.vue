<script setup lang="ts">
import { computed, ref, watch } from 'vue'
import type { ScheduleEvent } from '../../types'
import { episodeLabel, formatBroadcastTime, imageProxyUrl } from '../../utils/schedule'

const props = defineProps<{ event: ScheduleEvent }>()
const artworkFailed = ref(false)
const artwork = computed(() => props.event.poster || props.event.backdrop)
watch(artwork, () => {
  artworkFailed.value = false
})
</script>

<template>
  <article class="next-card" :aria-label="`${event.title}，${episodeLabel(event)}`">
    <span class="next-artwork">
      <img
        v-if="artwork && !artworkFailed"
        :src="imageProxyUrl(artwork)"
        alt=""
        loading="lazy"
        @error="artworkFailed = true"
      />
      <span v-else aria-hidden="true">影</span>
    </span>
    <span class="next-copy">
      <strong>{{ event.title }}</strong>
      <small v-if="event.original_title">{{ event.original_title }}</small>
      <small
        >{{ episodeLabel(event) }}<template v-if="event.genres?.length"> · {{ event.genres.join(' / ') }}</template
        ><template v-if="event.durationMinutes"> · {{ event.durationMinutes }} 分钟</template></small
      >
    </span>
    <span class="next-time">{{ formatBroadcastTime(event) }}</span>
  </article>
</template>

<style scoped>
.next-card {
  display: flex;
  align-items: center;
  gap: 14px;
  min-width: 0;
  width: 100%;
  padding: 10px;
  border: 1px solid rgba(var(--v-theme-on-surface), 0.12);
  border-radius: 10px;
  background: rgba(var(--v-theme-on-surface), 0.025);
  color: inherit;
  text-align: left;
}
.next-artwork {
  display: grid;
  place-items: center;
  flex: 0 0 49px;
  width: 49px;
  aspect-ratio: 2 / 3;
  overflow: hidden;
  border-radius: 6px;
  background: rgba(var(--v-theme-primary), 0.1);
  color: rgb(var(--v-theme-primary));
}
.next-artwork img {
  display: block;
  width: 100%;
  height: 100%;
  object-fit: cover;
}
.next-copy {
  flex: 1;
  min-width: 0;
}
.next-copy strong {
  display: -webkit-box;
  -webkit-line-clamp: 2;
  line-clamp: 2;
  -webkit-box-orient: vertical;
  overflow: hidden;
  overflow-wrap: anywhere;
  font-size: 13px;
}
.next-copy small {
  display: block;
  margin-top: 3px;
  font-size: 11px;
  opacity: 0.65;
}
.next-time {
  flex: none;
  font-size: 14px;
  font-variant-numeric: tabular-nums;
  opacity: 0.75;
}
@container schedule-page (max-width: 560px) {
  .next-card {
    gap: 10px;
  }
  .next-time {
    font-size: 12px;
  }
}
</style>
