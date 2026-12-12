import vue from '@vitejs/plugin-vue'
import { federation } from '@module-federation/vite'
import { readFile } from 'node:fs/promises'
import { createPluginConfig } from '../vite.shared.mjs'

// Local posters for the development preview's simulated image-proxy endpoint.
// This middleware is never included in federated components or production assets.
const previewPosters = new Set([
  'severance',
  'silo',
  'slow-horses',
  'bear',
  'andor',
  'last-of-us',
  'dark',
  'stranger-things',
])
function configurePreviewImages(server) {
  server.middlewares.use(async (request, response, next) => {
    const url = new URL(request.url || '/', 'http://localhost')
    const image = url.searchParams.get('url') || ''
    if (!url.pathname.endsWith('/system/cache/image') || !image.startsWith('preview://')) return next()
    const name = image.slice('preview://'.length)
    if (!previewPosters.has(name)) {
      response.statusCode = 404
      response.end()
      return
    }
    try {
      const data = await readFile(new URL(`../../design/broadcast-multi-show/assets/${name}.jpg`, import.meta.url))
      response.setHeader('Content-Type', 'image/jpeg')
      response.end(data)
    } catch {
      response.statusCode = 404
      response.end()
    }
  })
}
const previewImages = {
  name: 'subscribecal-preview-images',
  configureServer: configurePreviewImages,
  configurePreviewServer: configurePreviewImages,
}

export default createPluginConfig({
  vue,
  federation,
  name: 'SubscribeCal',
  exposes: {
    './Config': './src/components/Config.vue',
    './Dashboard': './src/components/Dashboard.vue',
    './AppPage': './src/components/AppPage.vue',
  },
  standalonePlugins: [previewImages],
})
