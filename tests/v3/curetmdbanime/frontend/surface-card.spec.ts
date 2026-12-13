import { describe, expect, it } from 'vitest'
import { mount } from '@vue/test-utils'
import SurfaceCard from '../../../../frontend.v3/curetmdbanime/src/components/SurfaceCard.vue'

const Icon = { props: ['icon', 'color'], template: '<i class="test-icon" :data-icon="icon" />' }
const VCard = {
  props: ['variant', 'rounded'],
  template: '<section class="test-v-card" v-bind="$attrs" :data-variant="variant" :data-rounded="rounded"><slot /></section>',
}
const VCardTitle = { template: '<header class="test-v-card-title"><slot /></header>' }
const VCardText = { template: '<div class="test-v-card-text"><slot /></div>' }
const VCardActions = { template: '<footer class="test-v-card-actions"><slot /></footer>' }
const stubs = {
  'v-icon': Icon,
  'v-card': VCard,
  'v-card-title': VCardTitle,
  'v-card-text': VCardText,
  'v-card-actions': VCardActions,
}

const mountCard = (props: Record<string, unknown> = {}, slots: Record<string, unknown> = {}) =>
  mount(SurfaceCard, {
    props,
    attrs: { class: 'custom-card', 'aria-label': '测试卡片' },
    slots,
    global: { stubs },
  })

describe('SurfaceCard', () => {
  it('renders the custom themed surface and leaves its body layout to the caller', () => {
    const wrapper = mountCard({}, { default: '<article class="custom-content">正文</article>' })

    expect(wrapper.element.tagName).toBe('DIV')
    expect(wrapper.classes()).toEqual(
      expect.arrayContaining(['ct-card', 'ct-surface', 'app-surface', 'app-surface-static', 'custom-card']),
    )
    expect(wrapper.attributes('aria-label')).toBe('测试卡片')
    expect(wrapper.findAll('.ct-surface')).toHaveLength(1)
    expect(wrapper.find('.ct-card-body > .custom-content').element.tagName).toBe('ARTICLE')
    expect(wrapper.find('.ct-card-header').exists()).toBe(false)
  })

  it('renders the shared kicker/title/icon row while leaving card content in the caller slot', () => {
    const wrapper = mountCard(
      { kicker: 'DEPLOYMENT', title: '部署与服务连接', icon: 'mdi-connection', headerClass: 'deployment-header' },
      { default: '<p class="deployment-content">自定义字段布局</p>' },
    )

    expect(wrapper.find('h3').text()).toBe('部署与服务连接')
    expect(wrapper.find('.ct-card-kicker').text()).toBe('DEPLOYMENT')
    expect(wrapper.find('.test-icon').attributes('data-icon')).toBe('mdi-connection')
    expect(wrapper.find('.ct-card-header').classes()).toContain('deployment-header')
    expect(wrapper.find('.ct-card-body .deployment-content').text()).toBe('自定义字段布局')
  })

  it('uses native Vuetify card sections and forwards native props for runtime and sheet shells', () => {
    const wrapper = mountCard(
      { vuetify: true, title: '历史筛选', variant: 'outlined', rounded: true },
      {
        default: '<div class="sheet-controls">筛选控件</div>',
        actions: '<button class="sheet-action">完成</button>',
      },
    )

    expect(wrapper.find('.test-v-card').exists()).toBe(true)
    expect(wrapper.find('.test-v-card').classes()).toEqual(expect.arrayContaining(['ct-surface', 'custom-card']))
    expect(wrapper.find('.test-v-card').classes()).not.toContain('ct-card')
    expect(wrapper.find('.test-v-card').classes()).not.toContain('app-surface')
    expect(wrapper.find('.test-v-card').attributes()).toMatchObject({
      'aria-label': '测试卡片',
      'data-variant': 'outlined',
      'data-rounded': 'true',
    })
    expect(wrapper.find('.test-v-card-title').text()).toBe('历史筛选')
    expect(wrapper.find('.test-v-card-text .sheet-controls').text()).toBe('筛选控件')
    expect(wrapper.find('.test-v-card-actions .sheet-action').text()).toBe('完成')
    expect(wrapper.find('.ct-card-header').exists()).toBe(false)
    expect(wrapper.find('.ct-card-body').exists()).toBe(false)
    expect(wrapper.findAll('.test-v-card')).toHaveLength(1)
  })

  it('allows a custom header with a stable shared wrapper', () => {
    const wrapper = mountCard(
      {},
      { header: '<h3 class="custom-heading">运行状态</h3>', default: '<p>独立内容</p>' },
    )

    expect(wrapper.find('.custom-heading').element.parentElement).toBe(wrapper.find('.ct-card-header').element)
    expect(wrapper.find('.ct-card-body').text()).toBe('独立内容')
  })
})
