import { defineConfig } from 'vite'
import vue from '@vitejs/plugin-vue'
import { federation } from '@module-federation/vite'

export default defineConfig(({ command }) => ({
  // Plugin files may be served below any host/API prefix.
  base: './',
  plugins: [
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
