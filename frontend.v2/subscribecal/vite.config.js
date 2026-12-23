import { defineConfig } from 'vite'
import vue from '@vitejs/plugin-vue'
import federation from '@originjs/vite-plugin-federation'
import { createPluginConfig } from '../vite.shared.mjs'

export default defineConfig(createPluginConfig({
  vue,
  federation,
  name: 'SubscribeCal',
  exposes: {
    './Config': './src/components/Config.vue',
    './Dashboard': './src/components/Dashboard.vue',
  },
}))
