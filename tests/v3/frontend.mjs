import { createRequire } from 'node:module'
import { fileURLToPath, pathToFileURL } from 'node:url'

// 从各自的前端包解析 Vite 和 Vue，确保组件、组合函数和测试宿主共用一个 Vue 实例。
export async function loadFrontend(plugin) {
  const root = new URL(`../../frontend.v3/${plugin}/`, import.meta.url)
  const require = createRequire(new URL('package.json', root))
  const vitePackage = require.resolve('vite/package.json')
  const { createServer } = await import(new URL(require(vitePackage).main, pathToFileURL(vitePackage)))
  const server = await createServer({
    root: fileURLToPath(root),
    mode: 'test',
    server: { middlewareMode: true, hmr: false, ws: false, watch: null },
    optimizeDeps: { noDiscovery: true },
    ssr: { noExternal: ['vuetify'] },
  })
  return {
    vue: require('vue'),
    renderToString: require('vue/server-renderer').renderToString,
    load: path => server.ssrLoadModule(path),
    close: () => server.close(),
  }
}
