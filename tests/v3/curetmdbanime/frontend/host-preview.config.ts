import { createRequire } from 'node:module'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { defineConfig } from 'vitest/config'
import vue from '@vitejs/plugin-vue'

const root = fileURLToPath(new URL('../../../../frontend.v3/curetmdbanime/', import.meta.url))
const host = fileURLToPath(new URL('../../../../../MoviePilot-Frontend/', import.meta.url))
const hostRequire = createRequire(`${host}/package.json`)

export default defineConfig({
  root,
  plugins: [vue(), {
    name: 'read-only-host-theme-styles',
    resolveId(id) {
      if (id === 'virtual:host-common.css') return '\0host-common.css'
      if (id === 'virtual:host-theme.css') return '\0host-theme.css'
    },
    async load(id) {
      const sources = id === '\0host-common.css' ? ['common.scss']
        : id === '\0host-theme.css' ? ['tokens.scss', 'themes/glass.scss'] : []
      if (!sources.length) return
      // 使用已安装的 Sass，直接编译只读源码及宿主别名，不生成文件或修改依赖。
      const sass = hostRequire('sass')
      const styles = await Promise.all(sources.map(source => sass.compileAsync(`${host}/src/styles/${source}`, {
        loadPaths: [`${host}/node_modules`], logger: sass.Logger.silent,
        importers: [{
          findFileUrl(url: string) {
            if (url === '@configured-variables') return pathToFileURL(`${host}/src/styles/variables/_template.scss`)
            if (url.startsWith('@layouts/') || url.startsWith('@core/')) return pathToFileURL(`${host}/src/${url}`)
            return null
          },
        }],
      })))
      return styles.map(style => style.css).join('\n')
    },
  }],
  resolve: {
    alias: { '@': `${host}/src` },
    // 跨仓库读取适配器时必须共享同一份 Vue/Vuetify 注入上下文。
    dedupe: ['vue', 'vuetify'],
  },
  server: { host: '127.0.0.1', port: 5013, strictPort: true, fs: { allow: [root, host] } },
  test: {
    environment: 'jsdom',
    include: ['../../tests/v3/curetmdbanime/frontend/*.spec.ts'],
    server: { deps: { inline: ['vuetify'] } },
  },
})
