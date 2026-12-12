import type { Component } from 'vue'

export type LibraryState = 'complete' | 'none' | 'unknown'

export interface SubscriptionEnrichmentTarget {
  id: number
  key: string
}
export interface SubscriptionEnrichmentRequest {
  subscriptions: SubscriptionEnrichmentTarget[]
  refresh_library: boolean
}
export interface SubscriptionEnrichmentItem extends SubscriptionEnrichmentTarget {
  valid: true
  season: number | null
  title: string | null
  original_title: string | null
  genres: string[]
  library_states: Record<string, LibraryState>
  library_pending: boolean
  metadata_pending: boolean
}
export interface InvalidSubscriptionEnrichmentItem extends SubscriptionEnrichmentTarget {
  valid: false
  library_pending: false
  metadata_pending: false
}
export type SubscriptionEnrichmentResult = SubscriptionEnrichmentItem | InvalidSubscriptionEnrichmentItem

/** Wire format returned by the calendar events API; compact timestamps are UTC. */
export interface ScheduleDTO {
  id: number
  dtstart: string
  dtend?: string
  uid?: string
  title?: string
  original_title?: string
  genres?: string[]
  runtime?: number
  summary: string
  description?: string
  location?: string
  year?: string
  type?: string
  season?: number
  episode?: number
  poster?: string
  backdrop?: string
  vote?: number
  state?: string
  library_state?: LibraryState
  enrichment_key?: string
  library_pending?: boolean
  metadata_pending?: boolean
}

export interface ScheduleEvent {
  id: number
  dtstart: Date
  dtend?: Date
  title: string
  original_title?: string
  genres?: string[]
  durationMinutes?: number
  calendarSummary: string
  description?: string
  location?: string
  uid: string
  year: string
  type: string
  season?: number
  episode?: number
  poster: string
  backdrop: string
  vote?: number
  state: string
  library_state?: LibraryState
  enrichment_key?: string
  library_pending?: boolean
  metadata_pending?: boolean
  key: string
  date: string
  /** A time of day is available; it may be inferred rather than exact. */
  hasTimeOfDay: boolean
}
export interface ScheduleDayGroup {
  date: string
  items: ScheduleEvent[]
}
export interface ScheduleRange {
  start: string
  end: string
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
