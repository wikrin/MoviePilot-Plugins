import vue from '@vitejs/plugin-vue'
import { federation } from '@module-federation/vite'
import { createPluginConfig } from '../vite.shared.mjs'

export default createPluginConfig({
  vue,
  federation,
  name: 'CureTMDbAnime',
  exposes: {
    './Config': './src/components/Config.vue',
  },
  shareVuetifyStyles: true,
})
