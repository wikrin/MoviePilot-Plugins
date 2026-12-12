import type { Component } from 'vue'

export interface TimeLineItem {
  // 订阅表ID
  id: number
  // 起始时间
  dtstart: Date
  // 结束时间
  dtend: Date
  // 标题
  summary: string
  // 描述
  description?: string
  // 地点
  location?: string
  // 唯一标识
  uid: string
  // 年份
  year: string
  // 类型
  type: string
  // 季号
  season?: number
  // 集号
  episode?: number
  // 海报
  poster: string
  // 背景图
  backdrop: string
  // 评分，float
  vote: GLfloat
  // 状态：N-新建 R-订阅中 P-待定 S-暂停
  state: string
}

// 日历事件组
export interface TimeLineGroup {
    // 日期
    date: string
    // 事件列表
    items: TimeLineItem[]
}

export interface PluginAPI {
  get(path: string, options?: Record<string, any>): Promise<any>
  post(path: string, body?: unknown, options?: Record<string, any>): Promise<any>
}
export type HostDialog = (
  component: Component,
  props?: Record<string, unknown>,
  events?: Record<string, (...args: any[]) => unknown>,
  options?: { closeOn?: string[] | false; replace?: boolean },
) => { close(): void; updateProps?(props: Record<string, unknown>): void }
export interface HostSDK {
  apiVersion: 1
  hostVersion: string
  capabilities: readonly string[]
  context: { pluginId: string; sourcePluginId?: string }
  api: PluginAPI
  supports(name: string): boolean
  navigation?: {
    push(target: { path: string; query?: Record<string, string> }): Promise<unknown>
    replace(target: { path: string; query?: Record<string, string> }): Promise<unknown>
  }
  ui?: { dialog?: HostDialog; toast?: Record<string, (message: string) => unknown> }
}
export interface PluginHostProps {
  api?: PluginAPI
  pluginId?: string
  sourcePluginId?: string
  hostSdk?: unknown
  allowRefresh?: boolean
}
