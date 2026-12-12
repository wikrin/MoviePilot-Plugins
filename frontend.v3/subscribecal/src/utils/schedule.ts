import type {
  SubscriptionEnrichmentRequest,
  SubscriptionEnrichmentResult,
  SubscriptionEnrichmentTarget,
  LibraryState,
  ScheduleDTO,
  ScheduleEvent,
  ScheduleRange,
  ScheduleDayGroup,
} from '../types'

function isTarget(value: unknown): value is SubscriptionEnrichmentTarget {
  return (
    typeof value === 'object' &&
    value !== null &&
    'id' in value &&
    typeof value.id === 'number' &&
    Number.isInteger(value.id) &&
    value.id > 0 &&
    'key' in value &&
    typeof value.key === 'string' &&
    value.key.length > 0
  )
}
function isLibraryState(value: unknown): value is LibraryState {
  return value === 'complete' || value === 'none' || value === 'unknown'
}
export function isEnrichmentRequest(value: unknown): value is SubscriptionEnrichmentRequest {
  if (
    typeof value !== 'object' ||
    value === null ||
    !('refresh_library' in value) ||
    typeof value.refresh_library !== 'boolean' ||
    !('subscriptions' in value) ||
    !Array.isArray(value.subscriptions)
  )
    return false
  const seen = new Set<string>()
  return value.subscriptions.every((target: unknown) => {
    if (!isTarget(target)) return false
    const key = JSON.stringify([target.id, target.key])
    if (seen.has(key)) return false
    seen.add(key)
    return true
  })
}
export function isEnrichmentResponse(value: unknown): value is SubscriptionEnrichmentResult[] {
  return (
    Array.isArray(value) &&
    value.every((item: unknown) => {
      if (!isTarget(item) || !('valid' in item) || !('library_pending' in item) || !('metadata_pending' in item))
        return false
      if (item.valid === false) return item.library_pending === false && item.metadata_pending === false
      return (
        item.valid === true &&
        'season' in item &&
        (item.season === null || (typeof item.season === 'number' && Number.isInteger(item.season))) &&
        'title' in item &&
        (item.title === null || typeof item.title === 'string') &&
        'original_title' in item &&
        (item.original_title === null || typeof item.original_title === 'string') &&
        'genres' in item &&
        Array.isArray(item.genres) &&
        item.genres.every((genre: unknown) => typeof genre === 'string') &&
        'library_states' in item &&
        typeof item.library_states === 'object' &&
        item.library_states !== null &&
        !Array.isArray(item.library_states) &&
        Object.entries(item.library_states).every(
          ([episode, state]) => /^\d+$/.test(episode) && isLibraryState(state),
        ) &&
        typeof item.library_pending === 'boolean' &&
        typeof item.metadata_pending === 'boolean'
      )
    })
  )
}
export function isScheduleResponse(value: unknown): value is ScheduleDTO[] {
  return (
    Array.isArray(value) &&
    value.every(
      (item: unknown) =>
        typeof item === 'object' &&
        item !== null &&
        'id' in item &&
        typeof item.id === 'number' &&
        Number.isInteger(item.id) &&
        'dtstart' in item &&
        typeof item.dtstart === 'string' &&
        'summary' in item &&
        typeof item.summary === 'string' &&
        (!('enrichment_key' in item) || typeof item.enrichment_key === 'string') &&
        (!('library_pending' in item) || typeof item.library_pending === 'boolean') &&
        (!('metadata_pending' in item) || typeof item.metadata_pending === 'boolean'),
    )
  )
}

/** Patch enrichment only; calendar identity, summary, dates, duration and artwork stay untouched. */
export function patchEnrichment(events: ScheduleEvent[], results: SubscriptionEnrichmentResult[]): void {
  const byId = new Map<number, Map<string, SubscriptionEnrichmentResult>>()
  for (const result of results) {
    let keys = byId.get(result.id)
    if (!keys) byId.set(result.id, (keys = new Map()))
    if (result.valid) result.genres = [...new Set(result.genres.map(genre => genre.trim()).filter(Boolean))]
    keys.set(result.key, result)
  }
  for (const event of events) {
    const result = event.enrichment_key ? byId.get(event.id)?.get(event.enrichment_key) : undefined
    if (!result) continue
    if (!result.valid) {
      event.library_pending = false
      event.metadata_pending = false
      continue
    }
    event.metadata_pending = result.metadata_pending
    if (result.title !== null && result.title.trim()) {
      event.title = result.title.trim()
    }
    if (result.original_title !== null || !result.metadata_pending)
      event.original_title = result.original_title?.trim() || undefined
    if (result.genres.length || !result.metadata_pending) event.genres = result.genres
    // Movies have no episode; TV history must not inherit the current season's state.
    const movie = event.type === '电影'
    const currentSeason = movie || (event.season ?? 1) === (result.season ?? 1)
    event.library_pending = currentSeason && result.library_pending
    if (!currentSeason) continue
    const episode = movie ? 0 : event.episode
    const state = episode == null ? undefined : result.library_states[String(episode)]
    if (state !== undefined || !result.library_pending) event.library_state = state ?? 'unknown'
  }
}

export function formatLocalDate(date = new Date()): string {
  return `${date.getFullYear().toString().padStart(4, '0')}-${String(date.getMonth() + 1).padStart(2, '0')}-${String(date.getDate()).padStart(2, '0')}`
}
export function formatClock(date: Date): string {
  return `${String(date.getHours()).padStart(2, '0')}:${String(date.getMinutes()).padStart(2, '0')}`
}
export function parseLocalDate(value: string): Date | null {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(value)) return null
  const [y, m, d] = value.split('-').map(Number)
  if (y < 1) return null
  const result = new Date(0)
  result.setFullYear(y, m - 1, d)
  result.setHours(0, 0, 0, 0)
  return formatLocalDate(result) === value ? result : null
}
export function addDays(value: string, amount: number): string {
  const date = parseLocalDate(value)
  if (!date) throw new Error('无效日期')
  date.setDate(date.getDate() + amount)
  return formatLocalDate(date)
}
/** Calendar day distance remains correct across DST transitions. */
export function daysBetween(from: string, to: string): number {
  const serial = (value: string) => {
    const date = parseLocalDate(value)
    if (!date) throw new Error('无效日期')
    const serialDate = new Date(0)
    serialDate.setUTCFullYear(date.getFullYear(), date.getMonth(), date.getDate())
    serialDate.setUTCHours(0, 0, 0, 0)
    return serialDate.getTime() / 86400000
  }
  return serial(to) - serial(from)
}
export function parseIcsUtcTime(value: unknown): Date | null {
  if (typeof value !== 'string' || !/^\d{8}T\d{6}Z$/.test(value)) return null
  const y = +value.slice(0, 4),
    m = +value.slice(4, 6),
    d = +value.slice(6, 8)
  const h = +value.slice(9, 11),
    min = +value.slice(11, 13),
    sec = +value.slice(13, 15)
  if (y < 1) return null
  const result = new Date(0)
  result.setUTCFullYear(y, m - 1, d)
  result.setUTCHours(h, min, sec, 0)
  return result.getUTCFullYear() === y &&
    result.getUTCMonth() === m - 1 &&
    result.getUTCDate() === d &&
    result.getUTCHours() === h &&
    result.getUTCMinutes() === min &&
    result.getUTCSeconds() === sec
    ? result
    : null
}
export function compareEvents(a: ScheduleEvent, b: ScheduleEvent): number {
  return (
    a.dtstart.getTime() - b.dtstart.getTime() ||
    a.id - b.id ||
    (a.season ?? Infinity) - (b.season ?? Infinity) ||
    (a.episode ?? Infinity) - (b.episode ?? Infinity) ||
    a.key.localeCompare(b.key)
  )
}
function displayTitle(item: ScheduleDTO): string {
  if (typeof item.title === 'string' && item.title.trim()) return item.title.trim()
  // Compatibility with older API responses; never modify an explicit TMDB title.
  let title = (item.summary || '').replace(/^\[\d+\/\d+\]\s*/, '').trim()
  const suffix = item.year ? ` (${item.year})` : ''
  if (suffix && title.endsWith(suffix)) title = title.slice(0, -suffix.length).trim()
  return title || '未命名节目'
}
export function normalizeEvents(items: ScheduleDTO[]): ScheduleEvent[] {
  const events: ScheduleEvent[] = []
  for (const item of items) {
    if (!item || typeof item !== 'object') continue
    const dtstart = parseIcsUtcTime(item.dtstart)
    if (!dtstart || !Number.isFinite(item.id)) continue
    const dtend = parseIcsUtcTime(item.dtend) ?? undefined
    const durationMs = dtend ? dtend.getTime() - dtstart.getTime() : 0
    const durationMinutes =
      durationMs > 0 && durationMs <= 4 * 60 * 60 * 1000 ? Math.max(1, Math.round(durationMs / 60000)) : undefined
    // Retain fixed-duration detection across viewer timezones and recognize
    // local all-day boundaries on 23/25-hour daylight-saving transition days.
    const allDay =
      !!dtend &&
      (dtend.getTime() - dtstart.getTime() === 86340000 ||
        (formatLocalDate(dtstart) === formatLocalDate(dtend) &&
          dtstart.getHours() === 0 &&
          dtstart.getMinutes() === 0 &&
          dtstart.getSeconds() === 0 &&
          dtend.getHours() === 23 &&
          dtend.getMinutes() === 59 &&
          dtend.getSeconds() === 0))
    // Older responses omitted dtend. A bare local midnight cannot establish
    // a broadcast time; an explicit short event can still start at midnight.
    const unknownMidnight =
      !dtend && dtstart.getHours() === 0 && dtstart.getMinutes() === 0 && dtstart.getSeconds() === 0
    const key = item.uid || `${item.id}:${item.dtstart}:${item.season ?? ''}:${item.episode ?? ''}`
    events.push({
      id: item.id,
      description: item.description,
      location: item.location,
      season: item.season,
      episode: item.episode,
      enrichment_key: item.enrichment_key,
      library_pending: item.library_pending,
      metadata_pending: item.metadata_pending,
      dtstart,
      dtend,
      key,
      uid: item.uid || key,
      date: formatLocalDate(dtstart),
      title: displayTitle(item),
      calendarSummary: item.summary,
      original_title: typeof item.original_title === 'string' ? item.original_title.trim() : undefined,
      genres: Array.isArray(item.genres)
        ? [
            ...new Set(
              item.genres
                .filter((value): value is string => typeof value === 'string' && !!value.trim())
                .map(value => value.trim()),
            ),
          ]
        : [],
      durationMinutes,
      year: item.year || '',
      type: item.type || '',
      poster: item.poster || '',
      backdrop: item.backdrop || '',
      state: item.state || '',
      library_state:
        item.library_state === 'complete' || item.library_state === 'none' ? item.library_state : 'unknown',
      vote: typeof item.vote === 'number' && Number.isFinite(item.vote) && item.vote > 0 ? item.vote : undefined,
      hasTimeOfDay: !allDay && !unknownMidnight,
    })
  }
  return mergeEvents([], events)
}
export function mergeEvents(previous: ScheduleEvent[], incoming: ScheduleEvent[]): ScheduleEvent[] {
  const unique = new Map(previous.map(item => [item.key, item]))
  incoming.forEach(item => unique.set(item.key, item))
  return [...unique.values()].sort(compareEvents)
}
export function groupEventsByDate(events: ScheduleEvent[]): ScheduleDayGroup[] {
  const groups = new Map<string, ScheduleEvent[]>()
  for (const event of [...events].sort(compareEvents)) {
    if (!groups.has(event.date)) groups.set(event.date, [])
    groups.get(event.date)!.push(event)
  }
  return [...groups].map(([date, items]) => ({ date, items })).sort((a, b) => a.date.localeCompare(b.date))
}
export function clipEvents(events: ScheduleEvent[], range: ScheduleRange): ScheduleEvent[] {
  return events.filter(item => item.date >= range.start && item.date <= range.end)
}
export function countSubscriptions(events: ScheduleEvent[]): number {
  return new Set(events.map(item => item.id)).size
}
export function broadcastStatus(event: ScheduleEvent, now = new Date()): 'pending' | 'aired' | 'unknown' {
  if (!event.hasTimeOfDay)
    return event.date < formatLocalDate(now) ? 'aired' : event.date > formatLocalDate(now) ? 'pending' : 'unknown'
  return event.dtstart.getTime() > now.getTime() ? 'pending' : 'aired'
}
export function nextEvent(events: ScheduleEvent[], now = new Date()): ScheduleEvent | undefined {
  return [...events]
    .sort(compareEvents)
    .find(event => broadcastStatus(event, now) === 'pending' || broadcastStatus(event, now) === 'unknown')
}
export function formatBroadcastTime(event: ScheduleEvent): string {
  // A displayed time of day may be inferred from download history; it does not
  // establish an exact broadcast time or a live status.
  return event.hasTimeOfDay ? `${formatClock(event.dtstart)}` : '时间待定'
}
export function episodeLabel(event: Pick<ScheduleEvent, 'season' | 'episode'>): string {
  return [
    event.season != null ? `S${String(event.season).padStart(2, '0')}` : '',
    event.episode != null ? `E${String(event.episode).padStart(2, '0')}` : '',
  ]
    .filter(Boolean)
    .join(' · ')
}
export function imageProxyUrl(value: string): string {
  return value ? `api/v1/system/cache/image?url=${encodeURIComponent(value)}` : ''
}
export function buildDateNav(
  range: ScheduleRange,
  dates: string[],
  selectedDate: string,
  showEmptyDates = false,
): Array<{ date?: string; gap?: number; start?: string; end?: string }> {
  const known = new Set(dates)
  const output: Array<{ date?: string; gap?: number; start?: string; end?: string }> = []
  let gapStart = '',
    gapEnd = '',
    gap = 0
  function flush() {
    if (gap) output.push({ gap, start: gapStart, end: gapEnd })
    gap = 0
  }
  for (let date = range.start; date <= range.end; date = addDays(date, 1)) {
    if (showEmptyDates || known.has(date) || date === selectedDate) {
      flush()
      output.push({ date })
    } else {
      if (!gap) gapStart = date
      gapEnd = date
      gap++
    }
  }
  flush()
  return output
}
