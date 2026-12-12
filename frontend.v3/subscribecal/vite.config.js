import { defineConfig } from 'vite'
import vue from '@vitejs/plugin-vue'
import { federation } from '@module-federation/vite'
import { readFile } from 'node:fs/promises'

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
const previewImages = {
  name: 'subscribecal-preview-images',
  configureServer(server) {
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
  },
}

export default defineConfig(({ command }) => ({
  // Plugin files may be served below any host/API prefix.
  base: './',
  plugins: [
    previewImages,
    vue(),
    federation({
      name: 'SubscribeCal',
      filename: 'assets/remoteEntry.js',
      dts: false,
      // Vite preloads each exposed component's own CSS; exclude preview/global CSS.
      bundleAllCSS: false,
      exposes: {
        './Config': './src/components/Config.vue',
        './Dashboard': './src/components/Dashboard.vue',
        './AppPage': './src/components/AppPage.vue',
      },
      shared: {
        vue: {
          requiredVersion: false,
          import: command === 'build' ? false : undefined,
          singleton: true,
        },
        vuetify: {
          requiredVersion: false,
          import: command === 'build' ? false : undefined,
          singleton: true,
        },
      },
    }),
  ],
  build: {
    target: 'esnext', // 必须设置为esnext以支持顶层await
    minify: 'terser', // 开发阶段建议关闭混淆
    cssCodeSplit: true, // 改为true以便能分离样式文件
  },
  css: {
    preprocessorOptions: {
      scss: {
        additionalData: '/* 覆盖vuetify样式 */',
      },
    },
    postcss: {
      plugins: [
        {
          postcssPlugin: 'internal:charset-removal',
          AtRule: {
            charset: atRule => {
              if (atRule.name === 'charset') {
                atRule.remove()
              }
            },
          },
        },
        // 只在非开发环境下启用 vuetify 样式过滤
        ...(process.env.NODE_ENV !== 'development'
          ? [
              {
                postcssPlugin: 'vuetify-filter',
                Root(root) {
                  // 过滤掉所有vuetify相关的CSS
                  root.walkRules(rule => {
                    if (rule.selector && (rule.selector.includes('.v-') || rule.selector.includes('.mdi-'))) {
                      rule.remove()
                    }
                  })
                },
              },
            ]
          : []),
      ],
    },
  },
  server: {
    port: 5001, // 使用不同于主应用的端口
    cors: true, // 启用CORS
    origin: 'http://localhost:5001',
  },
}))
