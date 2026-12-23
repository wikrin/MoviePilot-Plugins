import { rm } from 'node:fs/promises'
import path from 'node:path'

// V2 发布包只保留宿主加载联邦组件所需的文件。
const publishedFilePatterns = [
  /^__federation_.*\.js$/,
  /^__federation_.*\.css$/,
  /^_plugin-vue_export-helper-.*\.js$/,
  /^remoteEntry\.js$/,
]

function federationArtifactFilter() {
  return {
    name: 'moviepilot-v2-federation-artifact-filter',
    apply: 'build',
    generateBundle(_options, bundle) {
      for (const fileName of Object.keys(bundle)) {
        const name = path.basename(fileName)
        if (!publishedFilePatterns.some(pattern => pattern.test(name))) {
          delete bundle[fileName]
        }
      }
    },
    async writeBundle(options) {
      await rm(path.join(options.dir, 'index.html'), { force: true })
    },
  }
}

// 为 V2 插件生成共享联邦发布配置，并清理宿主不会加载的构建产物。
export function createPluginConfig({ vue, federation, name, exposes }) {
  const pluginName = name.toLowerCase()

  return ({ command }) => ({
    plugins: [
      vue(),
      federation({
        name,
        filename: 'remoteEntry.js',
        exposes,
        shared: {
          vue: { requiredVersion: false, generate: false },
          vuetify: { requiredVersion: false, generate: false, singleton: true },
          'vuetify/styles': { requiredVersion: false, generate: false, singleton: true },
        },
        format: 'esm',
      }),
      federationArtifactFilter(),
    ],
    build: {
      target: 'esnext',
      minify: 'terser',
      cssCodeSplit: true,
      outDir: path.resolve(process.cwd(), '..', '..', 'plugins.v2', pluginName, 'dist'),
      emptyOutDir: true,
    },
    css: {
      preprocessorOptions: { scss: { additionalData: '/* 覆盖vuetify样式 */' } },
      postcss: {
        plugins: [
          {
            postcssPlugin: 'internal:charset-removal',
            AtRule: { charset: atRule => { if (atRule.name === 'charset') atRule.remove() } },
          },
          ...(command === 'build'
            ? [
                {
                  postcssPlugin: 'vuetify-filter',
                  Root(root) {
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
    server: { port: 5001, cors: true, origin: 'http://localhost:5001' },
  })
}
