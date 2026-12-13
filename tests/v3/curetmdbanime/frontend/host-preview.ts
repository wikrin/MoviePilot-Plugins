import { createApp } from 'vue'
import 'vuetify/styles'
import 'virtual:host-common.css'
import 'virtual:host-theme.css'
import '../../../../frontend.v3/curetmdbanime/src/styles/cure.css'
import { getGlassThemePalette } from '../../../../../MoviePilot-Frontend/src/utils/themePalette'
import { createHostPreviewVuetify } from './host-preview.vuetify'
import HostPreview from './host-preview.vue'

createApp(HostPreview).use(createHostPreviewVuetify({
  defaultTheme: 'previewLight',
  themes: { previewLight: getGlassThemePalette('light'), previewDark: getGlassThemePalette('dark') },
})).mount('#app')
