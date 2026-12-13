import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { TextDecoder, TextEncoder } from 'node:util'
import { ReadableStream } from 'node:stream/web'
import { SseParser, readStreamText, type SseEvent } from '../../../../frontend.v3/curetmdbanime/src/sse'
import { createApi, errorMessage } from '../../../../frontend.v3/curetmdbanime/src/api'

beforeEach(() => {
 vi.stubGlobal('TextDecoder', TextDecoder)
 vi.stubGlobal('TextEncoder', TextEncoder)
 vi.stubGlobal('ReadableStream', ReadableStream)
})
afterEach(() => { vi.unstubAllGlobals() })
const encode = (text: string) => new TextEncoder().encode(text)
function body(text: string, close = true) {
 return new ReadableStream<Uint8Array>({ start(controller) { controller.enqueue(encode(text)); if (close) controller.close() } })
}

describe('bounded SSE decoder', () => {
 it('handles byte-split UTF-8, CRLF/LF/CR, multiple data lines and heartbeat comments', () => {
  const events: SseEvent[] = []
  const parser = new SseParser(event => events.push(event))
  const text = ': heartbeat\r\n\r\nid: 42\r\nevent: log\r\ndata: {"message":\r\ndata: "中文😀"}\r\n\r\nid: 50\revent: cursor\rdata: {"after":50}\r\r'
  for (const byte of encode(text)) parser.feed(new Uint8Array([byte]))
  expect(events).toHaveLength(2)
  expect(events[0].event).toBe('log')
  expect(events[0].id).toBe('42')
  expect(JSON.parse(events[0].data)).toEqual({ message: '中文😀' })
  expect(events[1]).toEqual({ event: 'cursor', id: '50', data: '{"after":50}' })
  expect(parser.bufferedBytes).toBe(0)
 })

 it('ignores unknown fields and invalid ID fields, and dispatches default events only with data', () => {
  const events: SseEvent[] = []
  const parser = new SseParser(event => events.push(event))
  parser.feed(encode('id: 3\n\nretry: 1000\nx-extra: ignored\nid: invalid\0id\ndata: message\n\n'))
  expect(events).toEqual([{ event: 'message', id: undefined, data: 'message' }])
 })

 it('does not commit EOF half-frames or discard the last committed cursor', () => {
  const events: SseEvent[] = []
  const parser = new SseParser(event => events.push(event))
  parser.feed(encode('id: 7\nevent: cursor\ndata: {"after":7}\n\nid: 8\nevent: log\ndata: {"id":8}'))
  parser.finish()
  expect(events).toHaveLength(1)
  expect(events[0].id).toBe('7')
  expect(parser.bufferedBytes).toBe(0)
 })

 it('bounds unfinished bytes, not the total size of a healthy connection or chunk', () => {
  let count = 0
  const parser = new SseParser(() => { count++ })
  parser.feed(encode('event: cursor\ndata: {"after":1}\n\n'.repeat(3000)))
  expect(count).toBe(3000)
  expect(parser.bufferedBytes).toBe(0)
  expect(() => parser.feed(encode('data: ' + '番'.repeat(22000)))).toThrow('大小限制')
 })

 it('rejects corrupt/incomplete UTF-8 without producing a log', () => {
  const callback = vi.fn()
  const parser = new SseParser(callback)
  parser.feed(new Uint8Array([0xe4]))
  expect(() => parser.finish()).toThrow()
  expect(callback).not.toHaveBeenCalled()
 })

 it('reads finite JSON errors, cancels oversized bodies and releases readers', async () => {
  const stream = body('{"detail":"服务存储不可用"}')
  await expect(readStreamText(stream as any)).resolves.toContain('服务存储不可用')
  expect(stream.locked).toBe(false)
  const cancel = vi.fn()
  const oversized = new ReadableStream({ start(controller) { controller.enqueue(encode('x'.repeat(16385))) }, cancel })
  await expect(readStreamText(oversized as any)).rejects.toThrow('大小限制')
  expect(cancel).toHaveBeenCalledOnce()
  expect(oversized.locked).toBe(false)
 })
})

describe('injected authenticated stream client', () => {
 it('uses fetch adapter and the instance API without handling either bearer token itself', async () => {
  const stream = body(': heartbeat\n\n')
  const client = { get: vi.fn(async () => stream), post: vi.fn() }
  const controller = new AbortController()
  const api = createApi(client, 'Clone / A')
  expect(await api.openLogStream({ after: 50, keyword: '番剧 & test' }, controller.signal)).toBe(stream)
  expect(client.get).toHaveBeenCalledWith('plugin/Clone%20%2F%20A/logs/stream', expect.objectContaining({
   params: { after: 50, keyword: '番剧 & test' }, signal: controller.signal,
   adapter: 'fetch', responseType: 'stream', timeout: 0, feedback: 'silent', skipConnectionTracking: true,
  }))
  expect(client.get.mock.calls[0][1]).not.toHaveProperty('headers')
  expect(api).not.toHaveProperty('systemUrl')
 })

 it('normalizes JSON error streams without losing the HTTP status', async () => {
  const err = Object.assign(new Error('HTTP 503'), { response: { status: 503, data: body('{"detail":"存储不可用"}') } })
  const client = { get: vi.fn(async () => { throw err }), post: vi.fn() }
  const api = createApi(client, 'Clone')
  await expect(api.openLogStream({}, new AbortController().signal)).rejects.toBe(err)
  expect(err.response.status).toBe(503)
  expect(errorMessage(err)).toBe('存储不可用')
 })
})
