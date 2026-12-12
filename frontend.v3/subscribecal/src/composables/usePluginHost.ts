import {
  computed,
  getCurrentInstance,
  inject,
  onActivated,
  onBeforeUnmount,
  onDeactivated,
  onMounted,
  ref,
  watch,
} from 'vue'
import type { HostDialog, HostSDK, PluginAPI, PluginHostProps } from '../types'

export function usePluginHost(props: PluginHostProps) {
  const injected = inject<unknown>('moviepilot:sdk', null)
  const legacyDialog = inject<HostDialog | null>('moviepilot:dialog', null)
  const legacyToast = inject<Record<string, (message: string) => unknown> | null>('moviepilot:toast', null)
  const instance = getCurrentInstance()
  const sdk = computed<HostSDK | null>(() => {
    const value = (props.hostSdk ?? injected) as HostSDK | null
    return value?.apiVersion === 1 &&
      typeof value.supports === 'function' &&
      typeof value.context?.pluginId === 'string' &&
      typeof value.api?.get === 'function'
      ? value
      : null
  })
  const pluginId = computed(() => props.pluginId || sdk.value?.context.pluginId || 'SubscribeCal')
  const api = computed<PluginAPI | undefined>(() => props.api || sdk.value?.api)
  const appPath = computed(() => `/plugin-app/${encodeURIComponent(pluginId.value)}/main`)
  const dialog = computed(() =>
    sdk.value?.supports('ui.dialog') ? (sdk.value.ui?.dialog ?? legacyDialog) : legacyDialog,
  )
  const toast = computed(() => (sdk.value?.supports('ui.toast') ? (sdk.value.ui?.toast ?? legacyToast) : legacyToast))
  const routeQuery = ref<Record<string, string>>({})
  function syncRoute() {
    if (typeof window === 'undefined') return
    const query = window.location.hash.includes('?')
      ? window.location.hash.split('?').slice(1).join('?')
      : window.location.search.slice(1)
    routeQuery.value = Object.fromEntries(new URLSearchParams(query))
  }
  // Vue Router pushState does not emit popstate/hashchange. Its reactive $route
  // is available through the shared Vue app without bundling a second router.
  watch(() => (instance?.proxy as any)?.$route?.fullPath, syncRoute)
  function appHref(date?: string): string {
    return `#${appPath.value}${date ? `?${new URLSearchParams({ date, view: 'day' })}` : ''}`
  }
  async function navigate(query: Record<string, string> = {}, replace = false) {
    const target = { path: appPath.value, query }
    if (sdk.value?.supports('navigation') && sdk.value.navigation) {
      const result = (await sdk.value.navigation[replace ? 'replace' : 'push'](target)) as
        | { success?: boolean; code?: string; message?: string; cancelled?: boolean }
        | undefined
      if (result?.success === false) {
        if (result.cancelled || result.code === 'CANCELLED') return
        throw new Error(result.message || '打开追剧日历失败，请重试')
      }
    } else if (typeof window !== 'undefined') {
      const hash = `#${target.path}${Object.keys(query).length ? `?${new URLSearchParams(query)}` : ''}`
      if (replace) window.location.replace(hash)
      else window.location.hash = hash
    }
    syncRoute()
  }
  function openApp(date?: string) {
    return navigate(date ? { date, view: 'day' } : {})
  }
  function attach() {
    syncRoute()
    window.addEventListener('hashchange', syncRoute)
    window.addEventListener('popstate', syncRoute)
  }
  function detach() {
    window.removeEventListener('hashchange', syncRoute)
    window.removeEventListener('popstate', syncRoute)
  }
  onMounted(attach)
  onActivated(attach)
  onDeactivated(detach)
  onBeforeUnmount(detach)
  return { sdk, pluginId, api, appPath, dialog, toast, routeQuery, appHref, navigate, openApp }
}
export type PluginHost = ReturnType<typeof usePluginHost>
