import assert from 'node:assert/strict'
import { after, test } from 'node:test'
import { loadFrontend } from '../../frontend.mjs'

const { load, vue, renderToString, close } = await loadFrontend('subscribecal')
after(close)
const schedule = await load('/src/utils/schedule.ts')
const { buildBroadcastAxis } = await load('/src/utils/broadcastAxis.ts')
const { default: Timeline } = await load('/src/components/TodayBroadcastTimeline.vue')

function timezone(t, zone) {
  const previous = process.env.TZ
  process.env.TZ = zone
  t.after(() => {
    if (previous === undefined) delete process.env.TZ
    else process.env.TZ = previous
  })
}

function entry(overrides) {
  return { id: 7, summary: '[1/12] 星海 (2024)', year: '2024', dtstart: '20241231T160000Z', ...overrides }
}

test('日历日期和 UTC 时间拒绝自动进位，保留低年份、闰日与跨年运算', () => {
  for (const date of ['2023-02-29', '2024-4-01', '0000-01-01', '2024-04-31']) {
    assert.equal(schedule.parseLocalDate(date), null)
    assert.throws(() => schedule.addDays(date, 1), /无效日期/)
  }
  for (const stamp of ['20230229T120000Z', '20241301T120000Z', '20240101T240000Z', '20240101T120060Z',
    '20240229T120000', '00000101T000000Z', null]) {
    assert.equal(schedule.parseIcsUtcTime(stamp), null)
  }
  assert.equal(schedule.parseIcsUtcTime('20240229T120000Z').toISOString(), '2024-02-29T12:00:00.000Z')
  assert.equal(schedule.daysBetween('0099-12-31', '0100-01-01'), 1)
  assert.equal(schedule.addDays('2024-03-01', -1), '2024-02-29')
  assert.equal(schedule.addDays('2024-12-31', 1), '2025-01-01')
})

test('夏令时切换日依本地自然日识别全天节目、日差和时间轴边界', t => {
  timezone(t, 'America/New_York')
  for (const [day, tomorrow, start, end, hours] of [
    ['2025-03-09', '2025-03-10', '20250309T050000Z', '20250310T035900Z', 13],
    ['2025-11-02', '2025-11-03', '20251102T040000Z', '20251103T045900Z', 15],
  ]) {
    const [event] = schedule.normalizeEvents([entry({ dtstart: start, dtend: end })])
    const noon = new Date(`${day}T12:00:00`)
    assert.equal(event.date, day)
    assert.equal(schedule.formatBroadcastTime(event), '时间待定')
    assert.equal(schedule.broadcastStatus(event, noon), 'unknown')
    assert.equal(schedule.broadcastStatus(event, new Date(`${tomorrow}T00:00:00`)), 'aired')
    assert.equal(schedule.daysBetween(day, tomorrow), 1)
    assert.equal(schedule.addDays(day, 1), tomorrow)
    const morning = buildBroadcastAxis([], noon)
    assert.equal((morning.endMs - morning.startMs) / 3600000, hours)
    const evening = buildBroadcastAxis([], new Date(`${day}T18:00:00`))
    assert.equal(evening.endMs, +new Date(`${tomorrow}T00:00:00`))
  }
})

test('UTC 跨年后按本地日期归组，区分未定时间、零点首播与跨时区全天事件', t => {
  timezone(t, 'Asia/Shanghai')
  const [unknown, premiere, allDay] = schedule.normalizeEvents([
    entry({ episode: 1 }),
    entry({ episode: 2, dtend: '20241231T163000Z' }),
    entry({ episode: 3, dtstart: '20250101T000000Z', dtend: '20250101T235900Z' }),
  ])
  assert.equal(premiere.date, '2025-01-01')
  assert.equal(schedule.formatBroadcastTime(premiere), '00:00')
  assert.equal(premiere.durationMinutes, 30)
  assert.equal(schedule.formatBroadcastTime(unknown), '时间待定')
  assert.equal(schedule.formatBroadcastTime(allDay), '时间待定')
  const before = new Date('2024-12-31T23:59:59+08:00')
  assert.equal(schedule.broadcastStatus(unknown, before), 'pending')
  assert.equal(schedule.broadcastStatus(premiere, before), 'pending')
  assert.equal(schedule.broadcastStatus(premiere, premiere.dtstart), 'aired')
  assert.equal(schedule.nextEvent([premiere, unknown], premiere.dtstart), unknown)
  assert.equal(schedule.nextEvent([premiere, unknown], new Date('2025-01-02T00:00:00+08:00')), undefined)
})

test('正式片名保留进度和年份，旧摘要去掉装饰，时长只取有效起止时间', () => {
  const events = schedule.normalizeEvents([
    entry({ title: ' [3/8] 星海 (2024) ', original_title: ' Cosmos ', genres: [' 科幻 ', '科幻', null, ''],
      dtstart: '20241231T233000Z', dtend: '20250101T003000Z', runtime: 999 }),
    entry({ dtstart: '20240230T080000Z' }),
  ])
  assert.equal(events.length, 1)
  const [event] = events
  assert.equal(event.title, '[3/8] 星海 (2024)')
  assert.equal(event.calendarSummary, '[1/12] 星海 (2024)')
  assert.equal(event.original_title, 'Cosmos')
  assert.deepEqual(event.genres, ['科幻'])
  assert.equal(event.durationMinutes, 60)
  for (const [dtend, duration] of [['20241231T200000Z', 240], ['20241231T200001Z', undefined],
    ['20241231T155900Z', undefined], ['20241231T160000Z', undefined], ['无效时间', undefined]]) {
    const [legacy] = schedule.normalizeEvents([entry({ dtend, runtime: 45 })])
    assert.equal(legacy.title, '星海')
    assert.equal(legacy.durationMinutes, duration)
  }
})

test('重叠窗口按 UID 更新，缺 UID 的同刻多集仍分开，按本地日期裁剪并统计订阅', t => {
  timezone(t, 'America/Los_Angeles')
  const first = schedule.normalizeEvents([
    entry({ episode: 2 }), entry({ episode: 1 }), entry({ episode: 2 }),
    entry({ id: 8, uid: 'moved', dtstart: '20250101T180000Z' }),
    entry({ dtstart: '20230229T080000Z' }),
  ])
  const merged = schedule.mergeEvents(first, schedule.normalizeEvents([
    entry({ id: 8, uid: 'moved', dtstart: '20250101T003000Z', library_state: 'complete' }),
    entry({ id: 9, uid: 'tomorrow', dtstart: '20250101T080000Z' }),
  ]))
  const groups = schedule.groupEventsByDate(merged.toReversed())
  assert.deepEqual(groups.map(g => [g.date, g.items.map(e => e.id)]), [
    ['2024-12-31', [7, 7, 8]], ['2025-01-01', [9]],
  ])
  const day = schedule.clipEvents(merged, { start: '2024-12-31', end: '2024-12-31' })
  assert.deepEqual(day.map(e => e.episode), [1, 2, undefined])
  assert.equal(day[2].library_state, 'complete')
  assert.equal(schedule.countSubscriptions(day), 2)
})

test('折叠空档保留选中的无更新日期，并可还原跨年的完整导航', () => {
  const range = { start: '2024-12-30', end: '2025-01-04' }
  const dates = ['2025-01-03']
  assert.deepEqual(schedule.buildDateNav(range, dates, '2024-12-31'), [
    { gap: 1, start: '2024-12-30', end: '2024-12-30' }, { date: '2024-12-31' },
    { gap: 2, start: '2025-01-01', end: '2025-01-02' }, { date: '2025-01-03' },
    { gap: 1, start: '2025-01-04', end: '2025-01-04' },
  ])
  assert.deepEqual(schedule.buildDateNav(range, dates, '2024-12-31', true).map(item => item.date),
    ['2024-12-30', '2024-12-31', '2025-01-01', '2025-01-02', '2025-01-03', '2025-01-04'])
})

test('富化按订阅和身份共同匹配，电影取第零集，缺季号按首季处理且旧季不继承入库状态', () => {
  const events = schedule.normalizeEvents([
    entry({ uid: 'movie', type: '电影', enrichment_key: 'film' }),
    entry({ uid: 'first', episode: 1, enrichment_key: 'tv' }),
    entry({ uid: 'other-season', episode: 1, season: 2, enrichment_key: 'tv', library_state: 'none' }),
    entry({ uid: 'other-id', id: 8, episode: 1, enrichment_key: 'tv' }),
  ])
  const metadata = { id: 7, valid: true, title: null, original_title: null, genres: [],
    library_pending: false, metadata_pending: false }
  schedule.patchEnrichment(events, [
    { ...metadata, key: 'film', season: null, title: '电影', library_states: { 0: 'complete' } },
    { ...metadata, key: 'tv', season: 1, title: '剧集', library_states: { 1: 'complete' } },
  ])
  assert.deepEqual(Object.fromEntries(events.map(e => [e.uid, [e.title, e.library_state]])), {
    movie: ['电影', 'complete'], first: ['剧集', 'complete'], 'other-season': ['剧集', 'none'],
    'other-id': ['星海', 'unknown'],
  })
})

test('时间轴在 14 点切换，保留重叠时段并排除次日零点，同刻插槽去重且进度线性', t => {
  timezone(t, 'Asia/Kathmandu')
  const at = (hour, minute = 0) => new Date(2025, 0, 1, hour, minute)
  const slots = [24, 14, 13, 10, 10, 9, 0].map(hour => +at(hour))
  const first = buildBroadcastAxis(slots, at(13, 59), 700)
  const second = buildBroadcastAxis(slots, at(14), 700)
  assert.deepEqual(first.timeSlotsMs, [0, 9, 10, 13].map(hour => +at(hour)))
  assert.deepEqual(second.timeSlotsMs, [10, 13, 14].map(hour => +at(hour)))
  assert.equal(first.positionPercent(+at(7)), 50)
  assert.equal(second.positionPercent(+at(17)), 50)
  assert.equal(second.positionPercent(+at(9)), 0)
  assert.equal(first.positionPercent(+at(15)), 100)
  assert.equal(second.positionPercent(+at(14)), buildBroadcastAxis([], at(14)).positionPercent(+at(14)))
  assert.equal(buildBroadcastAxis(slots, at(24)).startMs, +at(24))
})

test('今日时间轴展示各状态数量、同刻多集和向上取整的倒计时，未定时间不占用标记', async t => {
  timezone(t, 'UTC')
  const events = schedule.normalizeEvents([
    entry({ dtstart: '20250101T000000Z', title: '未定节目' }),
    entry({ dtstart: '20250101T110000Z', title: '已播节目' }),
    ...[2, 3].map(episode => entry({ dtstart: '20250101T130100Z', title: '连播', season: 1, episode })),
  ])
  const render = time => renderToString(vue.h(Timeline, { events, now: new Date(`2025-01-01T${time}Z`) }))
  const html = await render('12:00:30')
  assert.match(html, /已播 1 · 待播 2.*时间未定 1/)
  assert.match(html, /下一部 · 13:01 · 1 小时 1 分钟后/)
  assert.match(html, /13:01 更新 连播，S01 · E02/)
  assert.match(html, /13:01 更新 连播，S01 · E03/)
  assert.doesNotMatch(html, /00:00 更新 未定节目/)
  assert.match(await render('14:00:00'), /其余更新的播出时间待定/)
})
