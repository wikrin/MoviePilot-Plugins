import { fileURLToPath } from 'node:url'
import { defineConfig } from 'vitest/config'
import vue from '@vitejs/plugin-vue'

const root = fileURLToPath(new URL('./', import.meta.url))
const host = fileURLToPath(new URL('../../../MoviePilot-Frontend/', import.meta.url))
const tests = fileURLToPath(new URL('../../tests/v3/curetmdbanime/frontend/', import.meta.url))

export default defineConfig({
  root,
  plugins: [vue()],
  resolve: {
    alias: [
      { find: '../src', replacement: `${root}/src` },
      { find: '@', replacement: `${root}/src` },
      {
        find: /^@vue\/test-utils$/,
        replacement: `${root}/node_modules/@vue/test-utils/dist/vue-test-utils.esm-bundler.mjs`,
      },
      { find: /^vuetify$/, replacement: `${root}/node_modules/vuetify/lib/framework.mjs` },
      { find: /^vuetify\/components$/, replacement: `${root}/node_modules/vuetify/lib/components/index.mjs` },
      { find: /^vuetify\/directives$/, replacement: `${root}/node_modules/vuetify/lib/directives/index.mjs` },
      { find: /^vuetify\/iconsets\/mdi$/, replacement: `${root}/node_modules/vuetify/lib/iconsets/mdi.mjs` },
    ],
    dedupe: ['vue', 'vuetify'],
  },
  server: { fs: { allow: [root, host, tests] } },
  test: {
    environment: 'jsdom',
    include: ['../../tests/v3/curetmdbanime/frontend/*.spec.ts'],
    server: { deps: { inline: ['vuetify'] } },
  },
})
