// 依赖从各插件自己的 node_modules 导入，以保留独立安装和版本。
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const repositoryRoot = fileURLToPath(new URL('../', import.meta.url))

// 按开发、演示或发布模式生成独立页面或 V3 联邦配置。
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
        // 演示产物写入当前工作目录的 dist-demo；发布产物写入 plugins.v3/<插件名>/dist，并清空旧文件。
        outDir: standalone
          ? path.join(process.cwd(), 'dist-demo')
          : path.join(repositoryRoot, 'plugins.v3', name.toLowerCase(), 'dist'),
        emptyOutDir: true,
        // 联邦插件自行生成入口；发布构建不包含独立演示页面。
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
                      // 仅过滤 Vuetify 依赖样式，保留插件自身的 .v-* 定制。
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
