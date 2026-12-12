<script setup lang="ts">
import { computed } from 'vue'
import type { LibraryState } from '../types'
const props = defineProps<{ state?: LibraryState }>()
const status = computed(() => (props.state === 'complete' || props.state === 'none' ? props.state : 'unknown'))
const label = computed(() => ({ complete: '已入库', none: '未入库', unknown: '入库状态未知' })[status.value])
</script>

<template>
  <span class="library-status" :class="status">
    <svg
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      stroke-width="1.65"
      stroke-linecap="round"
      stroke-linejoin="round"
      aria-hidden="true"
    >
      <circle cx="12" cy="12" r="9" />
      <path v-if="status === 'complete'" d="m8 12 3 3 5-6" />
      <path v-else-if="status === 'none'" d="M8 12h8" />
      <path v-else d="M12 8v5m0 3h.01" />
    </svg>
    {{ label }}
  </span>
</template>

<style scoped>
.library-status {
  display: inline-flex;
  align-items: center;
  gap: 4px;
  font-size: 11px;
  color: rgba(var(--v-theme-on-surface), 0.55);
}
.library-status.complete {
  color: rgb(var(--v-theme-success));
}
svg {
  width: 14px;
  height: 14px;
  flex: none;
}
</style>
