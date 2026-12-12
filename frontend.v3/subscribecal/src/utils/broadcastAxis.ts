const PHASES = [
  { startHour: 0, endHour: 14, label: '00:00—14:00' },
  { startHour: 10, endHour: 24, label: '10:00—24:00' },
] as const

/** Switch only when the current phase ends; overlap retains recently aired updates. */
export function buildBroadcastAxis(timesMs: number[], now: Date, availableWidthPx = 560) {
  const index = now.getHours() >= 14 ? 1 : 0
  const phase = PHASES[index]
  const startMs = new Date(now).setHours(phase.startHour, 0, 0, 0)
  const endMs = new Date(now).setHours(phase.endHour, 0, 0, 0)
  const widthPx = Number.isFinite(availableWidthPx) && availableWidthPx > 0 ? availableWidthPx : 560
  const positionPercent = (timeMs: number) => Math.max(0, Math.min(100, ((timeMs - startMs) / (endMs - startMs)) * 100))
  const timeSlotsMs = [...new Set(timesMs.filter(timeMs => timeMs >= startMs && timeMs < endMs))].sort((a, b) => a - b)
  return { index, startMs, endMs, label: phase.label, timeSlotsMs, widthPx, positionPercent }
}
