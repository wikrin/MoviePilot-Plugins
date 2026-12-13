<script setup lang="ts">
import { ref, watchEffect } from 'vue'
import { useDisplay, useTheme } from 'vuetify'
import Config from '../../../../frontend.v3/curetmdbanime/src/components/Config.vue'
import { defaults } from '../../../../frontend.v3/curetmdbanime/src/api'
import { createHostPreviewApi } from './host-preview.api'

const mock = createHostPreviewApi({ stream: true, longText: true })
const display = useDisplay()
const theme = useTheme()
const query = new URLSearchParams(location.search)
const embedded = ref(query.get('embedded') === 'true')
const fullscreen = ref(query.get('fullscreen') === 'true')
const width = ref([390, 719, 720, 1100].includes(Number(query.get('width'))) ? Number(query.get('width')) : 1100)
const open = ref(true)
const ordinarySetting = ref('普通设置值')
const initialConfig = { ...defaults, enabled: query.get('enabled') !== 'false' }
const dark = ref(query.get('dark') === 'true')
const material = ref(['glass', 'frosted'].includes(query.get('material') || '') ? query.get('material')! : 'default')
const radius = ref(['none', 'small', 'large', 'extra'].includes(query.get('radius') || '') ? query.get('radius')! : 'default')
watchEffect(() => {
  theme.global.name.value = dark.value ? 'previewDark' : 'previewLight'
  document.documentElement.dataset.themeRadius = radius.value
  document.documentElement.dataset.glassColorScheme = dark.value ? 'dark' : 'light'
  for (const element of [document.documentElement, document.body]) {
    // 与宿主 themePalette/useThemeCustomizer 使用相同的 CSS 选择器；不启动宿主 Store/原生桥。
    element.dataset.theme = material.value === 'default' ? 'plain' : 'glass'
    element.dataset.themePreference = dark.value ? 'dark' : 'light'
    element.style.colorScheme = dark.value ? 'dark' : 'light'
    element.style.backgroundColor = theme.global.current.value.colors.background
    element.dataset.glassAppearance = material.value === 'frosted' ? 'frosted' : 'clear'
    element.dataset.glassQuality = 'css'
    element.dataset.glassUiStyle = 'clear'
  }
})
// 浏览器核验读取调用或注入 SSE，所有操作仍仅在内存中进行；没有 hostSdk。
Object.assign(window, { hostInputPreview: { ...mock, embedded, fullscreen, width, open, dark, material, radius } })
</script>

<template>
  <v-app>
    <details class="host-preview-controls">
      <summary>离线预览设置</summary>
      <div class="host-preview-options">
        <label>材质 <select v-model="material" aria-label="宿主材质">
          <option value="default">默认（平面）</option><option value="glass">玻璃（清透）</option><option value="frosted">玻璃（磨砂）</option>
        </select></label>
        <label>圆角 <select v-model="radius" aria-label="宿主圆角">
          <option value="none">最小</option><option value="small">小</option><option value="default">默认</option><option value="large">大</option><option value="extra">最大</option>
        </select></label>
        <label>明暗 <select v-model="dark" aria-label="宿主明暗">
          <option :value="false">浅色</option><option :value="true">深色</option>
        </select></label>
        <label>容器宽度 <select v-model.number="width" aria-label="预览容器宽度">
          <option :value="390">390px</option><option :value="719">719px</option><option :value="720">720px</option><option :value="1100">1100px</option>
        </select></label>
        <button type="button" @click="embedded = !embedded">{{ embedded ? '正常宽度' : '嵌入 390px' }}</button>
        <button type="button" @click="fullscreen = !fullscreen">{{ fullscreen ? '退出全屏' : '全屏' }}</button>
        <button type="button" @click="dark = !dark">{{ dark ? '浅色主题' : '深色主题' }}</button>
        <button type="button" @click="mock.emitLive()">注入实时日志</button>
        <span>{{ display.smAndDown.value ? '小屏' : '桌面' }} · 无 SDK / 无真实写入</span>
      </div>
    </details>
    <div class="host-preview-setting">
      <v-text-field v-model="ordinarySetting" label="普通设置（仍应响应式适配）" hide-details variant="outlined" />
    </div>
    <v-dialog
      v-model="open"
      :fullscreen="fullscreen"
      :width="fullscreen ? undefined : embedded ? 390 : width"
      :max-width="fullscreen ? undefined : embedded ? 390 : width"
      persistent
      scrollable
    >
      <v-card class="host-preview">
        <Config :api="mock.client" plugin-id="HostInputPreview" :initial-config="initialConfig" />
      </v-card>
    </v-dialog>
  </v-app>
</template>

<style scoped>
.host-preview {
  inline-size: 100%;
}
.host-preview-controls {
  position: fixed;
  z-index: 3000;
  inset-block-start: 4px;
  inset-inline-start: 4px;
  max-inline-size: min(360px, calc(100vw - 8px));
  padding: 4px 8px;
  border: 1px solid currentColor;
  border-radius: 8px;
  background: rgb(var(--v-theme-surface));
  font-size: 12px;
}
.host-preview-options {
  display: flex;
  flex-wrap: wrap;
  gap: 12px;
  align-items: center;
  padding-block: 8px;
}
.host-preview-controls select {
  border: 1px solid currentColor;
  padding: 4px;
}
.host-preview-controls button {
  padding: 8px 12px;
  border: 1px solid currentColor;
  border-radius: 8px;
}
.host-preview-setting {
  margin-block-end: 16px;
}
</style>
