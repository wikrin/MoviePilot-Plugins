// 依赖由各插件从自己的 node_modules 导入，保留独立安装和版本。
export function createPluginConfig({ vue, federation, name, exposes, shareVuetifyStyles = false, standalonePlugins = [] }) {
  return ({ command, mode }) => {
    const standalone = command === 'serve' || mode === 'demo'

    return {
      base: './',
      plugins: [
        ...(standalone ? standalonePlugins : []),
        vue(),
        ...(!standalone
          ? [
              federation({
                name,
                filename: 'assets/remoteEntry.js',
                dts: false,
                bundleAllCSS: false,
                exposes,
                shared: Object.fromEntries(
                  ['vue', 'vuetify', ...(shareVuetifyStyles ? ['vuetify/styles'] : [])].map(dependency => [
                    dependency,
                    { requiredVersion: false, import: false, singleton: true },
                  ]),
                ),
              }),
            ]
          : []),
      ],
      build: {
        target: 'esnext',
        minify: 'esbuild',
        cssCodeSplit: true,
        outDir: standalone ? 'dist-demo' : 'dist',
        // 联邦插件自行生成入口，发布构建不引入独立演示壳。
        rollupOptions: { input: standalone ? 'index.html' : [] },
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
                  if (atRule.name === 'charset') atRule.remove()
                },
              },
            },
            ...(!standalone
              ? [
                  {
                    postcssPlugin: 'vuetify-filter',
                    Root(root) {
                      // 只过滤依赖级样式，保留插件自己的 .v-* 深度定制。
                      const source = (root.source?.input?.file || '').replaceAll('\\', '/')
                      if (!source.includes('node_modules/vuetify/')) return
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
        port: 5001,
        cors: true,
        origin: 'http://localhost:5001',
      },
    }
  }
}
