import { defineComponent, h } from 'vue'
import { createVuetify, type VuetifyOptions } from 'vuetify'
import * as components from 'vuetify/components'
import * as directives from 'vuetify/directives'
import { aliases } from 'vuetify/iconsets/mdi'
import { createResponsiveInputAdapter } from '../../../../../MoviePilot-Frontend/src/plugins/vuetify/AppInput'
import defaults from '../../../../../MoviePilot-Frontend/src/plugins/vuetify/defaults'

// 不使用 Iconify 网络查询；图标仅提供本地占位，不验证图形保真度。
const OfflineIcon = defineComponent({
  name: 'HostPreviewOfflineIcon',
  props: ['icon', 'tag'],
  setup(props) {
    return () => h(props.tag || 'span', { 'aria-hidden': 'true', 'data-offline-icon': String(props.icon) }, '\u25c7')
  },
})

/** 复用真实输入适配器及注册名；弹层仍用原生 Vuetify，避免启动原生桥。 */
export function createHostPreviewVuetify(theme?: VuetifyOptions['theme']) {
  return createVuetify({
    defaults,
    theme,
    directives,
    icons: { defaultSet: 'offline', aliases, sets: { offline: { component: OfflineIcon } } },
    components: {
      ...components,
      VTextField: createResponsiveInputAdapter(components.VTextField, { name: 'TextField', kind: 'field' }),
      VSelect: createResponsiveInputAdapter(components.VSelect, { name: 'Select', kind: 'field' }),
      VSwitch: createResponsiveInputAdapter(components.VSwitch, { name: 'Switch', kind: 'choice' }),
    },
  })
}
