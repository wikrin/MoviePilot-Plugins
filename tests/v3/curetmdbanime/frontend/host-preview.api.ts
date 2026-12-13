import { createApi, type Client, type LogEntry, type LogPage, type RecordItem, type Status, type UpstreamHistory } from '../../../../frontend.v3/curetmdbanime/src/api'

/** 预览请求记录，仅在内存中保留，不包含真实网络或持久化副作用。 */
export interface PreviewCall {
  /** 插件实例作用域的内存端点。 */
  path: string
  /** 本次读取条件，不含令牌或真实连接信息。 */
  params: Record<string, unknown>
}

/** 只实现预览涉及的内存端点；除手动探测外，写入操作明确失败。 */
export function createHostPreviewApi(options: { stream?: boolean; longText?: boolean } = {}) {
  const calls: PreviewCall[] = []
  const streamEnabled = Boolean(options.stream)
  const now = 1795341600
  const logs: LogEntry[] = Array.from({ length: 240 }, (_, index) => ({
    id: index + 1, level: 'info', timestamp: new Date((now + index) * 1000).toISOString(),
    message: `预览日志 ${index + 1}：胆大党修正完成，无真实网络`,
  }))
  const streams = new Set<{ controller: ReadableStreamDefaultController<Uint8Array>; params: Record<string, unknown> }>()
  const status: Status = {
    state: 'running', error: '', mode: 'local', address: 'http://preview.invalid:8632', pid: 1234,
    installed_version: 'preview', required_version: 'preview', binary_exists: true, busy: false,
    controllable: false, enabled: true, patched: true, log_available: true, log_stream_available: Boolean(options.stream),
    health: { version: 'preview', status: 'healthy', uptime_seconds: 7200, capabilities: { upstreams: true, logs: true, persistent_logs: true, log_stream: Boolean(options.stream) } },
    process_metrics: { pid: 1234, memory_bytes: 64000000, cpu_percent: 2.5, network_rx_bytes: 120000, network_tx_bytes: 240000, network_rx_rate: 120, network_tx_rate: 240 },
  }
  const history: UpstreamHistory = {
    interval_seconds: 1800, window_hours: 24, window_start: now - 47 * 1800, window_end: now + 1800,
    generated_at: now + 40, checked_at: now + 30, monitoring: true, message: '',
    items: ['tmdb', 'tvdb', 'bangumi'].map(name => {
      const samples = Array.from({ length: 48 }, (_, index) => ({
        name, state: index === 46 ? 'failed' as const : 'available' as const,
        slot_start: now - (47 - index) * 1800, slot_end: now - (46 - index) * 1800,
        checked_at: now - (47 - index) * 1800 + 30, reachable: index !== 46, available: index !== 46,
        status_code: index === 46 ? 0 : 200, latency_ms: index === 46 ? 5000 : index === 45 ? 2000 : 120,
        message: index === 46 ? '离线样本：连接超时' : '离线样本',
      }))
      return { name, latest: samples[47], samples, stats: { sample_count: 48, reachable_count: 47,
        reachability_percent: 97.92, latency_sample_count: 47, avg_latency_ms: 160, p90_latency_ms: 120 } }
    }),
  }
  const records: RecordItem[] = Array.from({ length: 12 }, (_, index) => ({
    id: `preview-attempt-${index}`, created_at: now + index, title: '胆大党', resource_title: `DAN DA DAN S01E${index + 1}${options.longText && index === 0 ? '.Long.Resource.非常长的原标题'.repeat(12) : ''}`,
    result: index % 3 === 0 ? 'skipped' : 'changed', original_range: `S1E${index + 1}`, final_range: `S1E${index + 2}`,
    reason: '预览修正记录，无真实请求', strategy: 'mapping', source: 'recognition',
    resource_subtitle: index % 2 ? `原始副标题${options.longText && index === 1 ? ' / 长副标题 Long subtitle'.repeat(14) : ''}` : index % 4 ? '' : null, subtitle_known: index % 4 !== 0,
    count: 3, selected_count: 3, counts: { [index % 3 === 0 ? 'skipped' : 'changed']: 3 },
    results: { [index % 3 === 0 ? 'skipped' : 'changed']: { count: 3, latest_at: now + index, latest_order: index,
      original_range: `S1E${index + 1}`, final_range: `S1E${index + 2}`, reason: '预览修正记录，无真实请求', strategy: 'mapping', source: 'recognition' } },
  }))
  const paginate = <T>(items: T[], params: Record<string, unknown>, fallback: number) => {
    const size = Number(params.page_size || fallback)
    const start = (Number(params.page || 1) - 1) * size
    return { items: items.slice(start, start + size), total: items.length }
  }
  const media = Array.from({ length: 63 }, (_, index) => ({
    media_key: `tv:${240411 + index}`, title: index === 0 ? '胆大党' : `预览媒体 ${index + 1}`,
    tmdb_id: String(240411 + index),
  }))
  const matchingRecords = (title: string, params: Record<string, unknown>) => records
    .map(item => ({ ...item, title }))
    .filter(item => !params.query || [item.title, item.resource_title, item.resource_subtitle]
      .some(text => text?.toLowerCase().includes(String(params.query).toLowerCase())))
  const counters = (items: RecordItem[], calls = false) => Object.fromEntries(['changed', 'unchanged', 'skipped', 'failed']
    .map(result => [result, items.reduce((total, item) => total + (calls ? item.counts[result] || 0 : Number((item.counts[result] || 0) > 0)), 0)]))
  const client: Client = {
    async get(path, options: { params?: Record<string, unknown>; signal?: AbortSignal } = {}) {
      const params = options.params || {}
      calls.push({ path, params: { ...params } })
      if (path.endsWith('/status')) return status
      if (path.endsWith('/upstreams/history')) return history
      if (path.endsWith('/upstreams')) return { checked_at: new Date(now * 1000).toISOString(), items: ['tmdb', 'tvdb', 'bangumi'].map(name => ({
        name, reachable: true, available: true, status_code: 200, latency_ms: 120, message: '仅内存模拟手动探测',
      })) }
      if (path.endsWith('/history/records')) {
        const group = media.find(item => item.media_key === params.media_key)
        return paginate(group ? matchingRecords(group.title, params)
          .filter(item => !params.result || item.counts[String(params.result)] > 0) : [], params, 10)
      }
      if (path.endsWith('/history')) {
        const queried = media.map(group => ({ group, items: matchingRecords(group.title, params) }))
        const groups = queried.flatMap(({ group, items }) => {
          const selected = items.filter(item => !params.result || item.counts[String(params.result)] > 0)
          const last = selected.at(-1)
          return last ? [{ ...group, latest: last.created_at, count: selected.length, counts: counters(selected),
            call_count: selected.reduce((total, item) => total + item.count, 0), call_counts: counters(selected, true), last }] : []
        })
        const queryItems = queried.flatMap(({ items }) => items)
        return {
          ...paginate(groups, params, 10), counts: counters(queryItems), call_counts: counters(queryItems, true),
          resource_count: groups.reduce((total, group) => total + group.count, 0),
          call_count: groups.reduce((total, group) => total + group.call_count, 0),
          status: { pending_objects: 0, pending_bytes: 0, last_error: '', rejected: 0, scheduler_available: true },
        }
      }
      if (path.endsWith('/logs/stream') && options.signal && streamEnabled) {
        return new ReadableStream<Uint8Array>({
          start(controller) {
            const active = { controller, params }
            streams.add(active)
            controller.enqueue(new TextEncoder().encode(`id: ${logs.at(-1)!.id}\nevent: cursor\ndata: {"after":${logs.at(-1)!.id}}\n\n`))
            options.signal!.addEventListener('abort', () => { streams.delete(active); try { controller.close() } catch { /* 已取消的读端无需再次关闭。 */ } }, { once: true })
          },
          cancel() { for (const active of streams) if (active.params === params) streams.delete(active) },
        })
      }
      if (path.endsWith('/logs')) {
        const filtered = logs.filter(entry => (!params.level || entry.level === params.level) && (!params.keyword || entry.message.includes(String(params.keyword))))
        const items = filtered.filter(entry => params.before === undefined || entry.id < Number(params.before)).slice(-Number(params.limit || 200))
        const page: LogPage = {
          items, next_after: params.before === undefined ? logs.at(-1)!.id : items.at(-1)?.id || 0,
          next_before: items[0]?.id || 0, has_more: false, has_older: Boolean(items.length && filtered.some(entry => entry.id < items[0].id)), max_limit: 2000, gap: false,
          retention: { oldest_id: 1, newest_id: logs.at(-1)!.id, file_count: 1, max_files: 5, max_size_bytes: 1048576 },
        }
        return page
      }
      throw new Error(`预览不支持读取：${path}`)
    },
    async post(path) {
      calls.push({ path, params: {} })
      if (path.endsWith('/probe')) return { health: status.health }
      throw new Error(`预览禁止写入：${path}`)
    },
  }
  const emitLive = (message = '浏览器注入的离线实时日志') => {
    const entry: LogEntry = { id: logs.at(-1)!.id + 1, timestamp: new Date().toISOString(), level: 'info', message }
    logs.push(entry)
    for (const active of streams) {
      const matches = (!active.params.level || active.params.level === entry.level) && (!active.params.keyword || message.includes(String(active.params.keyword)))
      active.controller.enqueue(new TextEncoder().encode(matches
        ? `id: ${entry.id}\nevent: log\ndata: ${JSON.stringify(entry)}\n\n`
        : `id: ${entry.id}\nevent: cursor\ndata: {"after":${entry.id}}\n\n`))
    }
  }
  return { api: createApi(client, 'HostInputPreview'), client, calls, emitLive }
}
