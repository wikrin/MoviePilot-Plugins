"""Chromium host fixture for the checked-in V3 Module Federation artifacts."""

from __future__ import annotations

import json
import threading
from http.server import SimpleHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path

import pytest
from playwright.sync_api import Browser, Page, sync_playwright

_REPO_ROOT = Path(__file__).resolve().parents[2]


class _FederationPage:
    def __init__(self, plugin_id: str):
        node_modules = f"/frontend.v3/{plugin_id}/node_modules"
        html = """<!doctype html>
<html><head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <link rel="stylesheet" href="__NODE_MODULES__/vuetify/dist/vuetify.min.css">
  <script type="importmap">{"imports":{"vue":"__NODE_MODULES__/vue/dist/vue.runtime.esm-browser.js"}}</script>
</head><body><div id="app" style="width:960px;min-height:800px"></div></body></html>""".replace(
            "__NODE_MODULES__", node_modules
        )

        class Handler(SimpleHTTPRequestHandler):
            def __init__(self, *args, **kwargs):
                super().__init__(*args, directory=str(_REPO_ROOT), **kwargs)

            def do_GET(self):
                if self.path == "/__federation_test__":
                    body = html.encode()
                    self.send_response(200)
                    self.send_header("Content-Type", "text/html; charset=utf-8")
                    self.send_header("Content-Length", str(len(body)))
                    self.end_headers()
                    self.wfile.write(body)
                    return
                super().do_GET()

            def log_message(self, _format, *_args):
                pass

        self.server = ThreadingHTTPServer(("127.0.0.1", 0), Handler)
        self.thread = threading.Thread(target=self.server.serve_forever, daemon=True)
        self.thread.start()
        self.port = self.server.server_address[1]
        self.playwright = sync_playwright().start()
        self.browser: Browser = self.playwright.chromium.launch(headless=True, args=["--no-sandbox"])
        self.page: Page = self.browser.new_page(viewport={"width": 1200, "height": 900})
        self.page.goto(f"http://127.0.0.1:{self.port}/__federation_test__")

    def close(self):
        self.browser.close()
        self.playwright.stop()
        self.server.shutdown()
        self.server.server_close()
        self.thread.join(timeout=2)

    def evaluate(self, script: str):
        return self.page.evaluate(script)

    def exposed(self, plugin_id: str, component_names: list[str]):
        script = """async () => {
          const Vue = await import('vue')
          const Vuetify = await import('/frontend.v3/__PLUGIN__/node_modules/vuetify/dist/vuetify.esm.js')
          const VuetifyStyles = {}
          const share = (module, version) => ({
            [version]: {
              get: () => Promise.resolve(() => module),
              loaded: 1,
              from: 'moviepilot-browser-test-host',
              scope: 'default',
            },
          })
          const entry = await import('/plugins.v3/__PLUGIN__/dist/assets/remoteEntry.js')
          await entry.init({
            vue: share(Vue, Vue.version),
            vuetify: share(Vuetify, Vuetify.version),
            'vuetify/styles': share(VuetifyStyles, '3.7.3'),
          })
          const modules = {}
          for (const name of __COMPONENTS__) {
            const factory = await entry.get(`./${name}`)
            modules[name] = (await factory()).default
          }
          window.__federation = { Vue, Vuetify, entry, modules }
          return {
            names: Object.fromEntries(Object.entries(modules).map(([key, component]) => [key, component.__name])),
            setups: Object.fromEntries(Object.entries(modules).map(([key, component]) => [key, typeof component.setup])),
            styles: [...document.querySelectorAll('link[rel="stylesheet"]')].map(link => link.href),
            moduleCount: Object.keys(modules).length,
          }
        }""".replace("__PLUGIN__", plugin_id).replace(
            "__COMPONENTS__", json.dumps(component_names)
        )
        return self.evaluate(script)

    def install_vue_and_stubs(self, component: str, props: dict, event_fixture: list[dict] | None = None):
        plugin_id = "subscribecal" if component in {"Dashboard", "AppPage", "Config"} else "torrentformatter"
        script = r"""async () => {
          let host = window.__federation
          if (!host) {
            const Vue = await import('vue')
            const Vuetify = await import('/frontend.v3/__PLUGIN__/node_modules/vuetify/dist/vuetify.esm.js')
            const entry = await import('/plugins.v3/__PLUGIN__/dist/assets/remoteEntry.js')
            await entry.init({
              vue: {[Vue.version]:{get:()=>Promise.resolve(()=>Vue),loaded:1,from:'browser-host',scope:'default'}},
              vuetify: {[Vuetify.version]:{get:()=>Promise.resolve(()=>Vuetify),loaded:1,from:'browser-host',scope:'default'}},
              'vuetify/styles': {'3.7.3':{get:()=>Promise.resolve(()=>({})),loaded:1,from:'browser-host',scope:'default'}},
            })
            const factory = await entry.get('./__COMPONENT__')
            host = window.__federation = {Vue,Vuetify,entry,modules:{'__COMPONENT__':(await factory()).default}}
          }
          const Vue = host.Vue
          const pluginId = __PLUGIN_ID__
          const saved = []
          const calls = []
          const eventFixture = __EVENT_FIXTURE__
          const defaultRules = {
            rename_torrent: false,
            rename_file: false,
            format_torrent_name: '{{ title }}{{ year }}',
            format_save_path: '{{title}}',
            format_movie_path: '{{title}}',
            format_tv_path: '{{title}}',
          }
          const config = {...defaultRules, event_enabled: false, cron_enabled: false, downloader: [], cron: '', exclude_dirs: '', exclude_tags: ''}
          const client = {
            async get(path, options = {}) {
              calls.push(['get', path, options])
              if (path.endsWith('/events')) return eventFixture
              if (path.endsWith('/config/status')) return JSON.stringify({type:'config',data:{public_domain:'calendar.test',public_url:'https://calendar.test/calendar.ics',gist_url:''}}) + String.fromCharCode(10) + JSON.stringify({type:'gist',data:{available:false,message:'未启用'}})
              if (path === 'download/clients') return [{name:'演示下载器', type:'qbittorrent'}]
              if (path.endsWith('/rules')) return {effective:defaultRules,defaults:defaultRules,exclude_dirs:'',exclude_tags:'',exclude_words:[]}
              if (path === 'plugin/TorrentFormatter' || path === `plugin/${encodeURIComponent(pluginId)}`) return config
              if (path.endsWith('/torrents')) return {items:[], total:0, capabilities:{}}
              if (path.endsWith('/history')) return {items:[], total:0}
              throw new Error(`unexpected GET ${path}`)
            },
            async post(path, body) { calls.push(['post', path, body]); return {success:true,data:[]} },
            async put(path, body) { calls.push(['put', path, body]); saved.push([path, body]); return {success:true,message:'saved'} },
          }
          const component = host.modules['__COMPONENT__']
          const simple = ['VApp','VMain','VCard','VCardTitle','VCardText','VCardActions','VForm','VRow','VCol','VDivider','VAlert','VSnackbar','VSpacer','VTooltip','VBtnToggle','VProgressLinear','VProgressCircular','VChip','VIcon','VMenu','VList','VListItem','VDialog','VTextarea','VTable','VCheckboxBtn','VExpansionPanels','VExpansionPanel','VExpansionPanelTitle','VExpansionPanelText','VRadioGroup','VRadio','VSlider','VCronField']
          const passthrough = name => Vue.defineComponent({
            inheritAttrs: false,
            props: ['modelValue','items','label','value','disabled','loading','placeholder','type','multiple','clearable'],
            emits: ['update:modelValue'],
            setup(props, {attrs, slots, emit}) {
              return () => {
                const children = slots.default ? slots.default() : []
                const label = attrs['aria-label'] || props.label || name
                if (name === 'VSwitch' || name === 'VCheckbox' || name === 'VCheckboxBtn') return Vue.h('label',{class:'test-switch'},[
                  Vue.h('span',label), Vue.h('input',{type:'checkbox',checked:!!props.modelValue,disabled:props.disabled,'aria-label':label,onChange:e=>emit('update:modelValue',e.target.checked)}), ...children,
                ])
                if (name === 'VSelect') return Vue.h('label',{class:'test-select'},[
                  Vue.h('span',label), Vue.h('select',{value:props.modelValue ?? '',disabled:props.disabled,'aria-label':label,onChange:e=>emit('update:modelValue',e.target.value)},[
                    ...(props.multiple ? [] : [Vue.h('option',{value:''},'请选择')]), ...((props.items || []).map(item=>{
                      const title = typeof item === 'object' ? item.title ?? item.name ?? item.value : item
                      const value = typeof item === 'object' ? item.value ?? item.name ?? item.title : item
                      return Vue.h('option',{value:String(value)},String(title))
                    })),
                  ]), ...children,
                ])
                if (name === 'VTextField' || name === 'VTextarea') return Vue.h('label',{class:'test-text-field'},[
                  Vue.h('span',label), Vue.h('input',{type:props.type || 'text',value:props.modelValue ?? '',disabled:props.disabled,placeholder:props.placeholder,'aria-label':label,onInput:e=>emit('update:modelValue',e.target.value)}), ...children,
                ])
                if (name === 'VBtn') return Vue.h('button',Vue.mergeProps(attrs,{type:attrs.type || 'button'}),children)
                if (name === 'VForm') return Vue.h('form',Vue.mergeProps(attrs,{onSubmit:e=>{e.preventDefault();attrs.onSubmit?.(e)}}),children)
                return Vue.h(name === 'VIcon' ? 'span' : 'div',Vue.mergeProps(attrs,{'data-vuetify-stub':name}),children)
              }
            },
          })
          const app = Vue.createApp(component, {...__PROPS__, api:client, onSave:value=>saved.push(['emit',value])})
          for (const name of simple) app.component(name,passthrough(name))
          for (const name of ['VBtn','VSwitch','VCheckbox','VCheckboxBtn','VSelect','VTextField','VTextarea','VForm']) app.component(name,passthrough(name))
          app.mount(document.querySelector('#app'))
          window.__federationTest = {Vue, app, client, saved, calls, component}
          return {name:component.__name,setup:typeof component.setup}
        }""".replace("__PLUGIN__", plugin_id).replace(
            "__COMPONENT__", component
        ).replace("__PLUGIN_ID__", json.dumps(props.get("pluginId", ""))).replace(
            "__EVENT_FIXTURE__", json.dumps(event_fixture or [])
        ).replace("__PROPS__", json.dumps(props))
        return self.evaluate(script)


@pytest.fixture
def federation_host(request):
    if not request.config.getoption("--federation"):
        pytest.skip("use --federation to run Chromium against the published remoteEntry.js")
    host = _FederationPage("subscribecal")
    yield host
    host.close()


@pytest.fixture
def torrent_federation_host(request):
    if not request.config.getoption("--federation"):
        pytest.skip("use --federation to run Chromium against the published remoteEntry.js")
    host = _FederationPage("torrentformatter")
    yield host
    host.close()
