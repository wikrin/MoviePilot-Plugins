// 检查发布产物而非 Vue 源组件；本地替代网络入口，不验证 HTTP 鉴权/CORS。
// 用法：node checks/federation-smoke.mjs [dist/assets 目录]
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { createRequire } from 'node:module'
import { fileURLToPath, pathToFileURL } from 'node:url'
const repository = fileURLToPath(new URL('../../../../', import.meta.url))
const frontend = path.join(repository, 'frontend.v3', 'curetmdbanime')
const require = createRequire(path.join(frontend, 'package.json'))
const { JSDOM } = require('jsdom')
const root = path.resolve(process.argv[2] || fileURLToPath(new URL('../../../../plugins.v3/curetmdbanime/dist/assets/', import.meta.url)))
const files = fs.readdirSync(root)
const base = pathToFileURL(root + path.sep).href
const dom = new JSDOM('<!DOCTYPE html><head></head><body></body>', { url: 'http://localhost/' })
for (const name of ['window', 'document', 'HTMLElement', 'HTMLScriptElement', 'HTMLLinkElement', 'Event']) {
  globalThis[name] = dom.window[name]
}

try {
  for (const file of files) {
    if (file.endsWith('.css')) {
      // jsdom 不下载 CSS；标记为已加载，由浏览器部署验证真实 CSS 请求。
      const link = document.createElement('link')
      link.rel = 'stylesheet'
      link.href = base + file
      document.head.appendChild(link)
    }
    if (!file.endsWith('.js')) continue
    const content = fs.readFileSync(path.join(root, file), 'utf8')
    for (const match of content.matchAll(/["'](\.\/[^"']+\.(?:js|css))["']/g)) {
      assert.ok(fs.existsSync(path.resolve(root, match[1])), `${file} 缺少依赖 ${match[1]}`)
    }
  }
  const vue = await import(pathToFileURL(require.resolve('vue/dist/vue.runtime.esm-bundler.js')).href)
  const { createInstance } = await import(pathToFileURL(require.resolve('@module-federation/runtime')).href)
  const entry = await import(base + 'remoteEntry.js')
  assert.equal(typeof entry.init, 'function')
  assert.equal(typeof entry.get, 'function')
  const host = createInstance({
    name: 'MoviePilotSmokeTest',
    remotes: [{ name: 'CureTMDbAnime', entry: base + 'remoteEntry.js', type: 'module' }],
    shared: {
      vue: { version: vue.version, lib: () => vue, shareConfig: { singleton: true } },
      // 构建只共享 vue 和 vuetify，不单独共享 vuetify/styles。
      // 当前插件未直接 import Vuetify，组件在渲染时由全局注册。
      vuetify: { version: '3.7.3', lib: () => ({}), shareConfig: { singleton: true } },
    },
    plugins: [{ name: 'local-artifact-entry', loadEntry: () => entry }],
  })
  const module = await host.loadRemote('CureTMDbAnime/Config')
  assert.equal(module?.default?.__name, 'Config')
  assert.equal(typeof module.default.setup, 'function')
  console.log(`联邦产物加载通过：${files.length} 个资源，运行时成功获取 Config。`)
} finally {
  dom.window.close()
}
