import type { NormalizedEvent } from '../types'

/**
 * 把归一化事件编码为 SSE 文本（/api/chat 返回给浏览器的格式）。
 * @param id 可选的事件 ID（`runId:seq`）。带上后客户端可记录 Last-Event-ID，断线后从这个事件之后续传
 */
export function formatEvent(ev: NormalizedEvent, id?: string): string {
  let payload: unknown
  switch (ev.type) {
    case 'text':
    case 'reasoning':
      payload = { delta: ev.delta }
      break
    case 'usage':
      payload = ev.usage
      break
    case 'sources':
      payload = { sources: ev.sources }
      break
    case 'done':
      payload = ev.serverTtftMs != null ? { reason: ev.reason, serverTtftMs: ev.serverTtftMs } : { reason: ev.reason }
      break
    case 'error':
      payload = { message: ev.message }
      break
  }
  const idLine = id ? `id: ${id}\n` : ''
  return `${idLine}event: ${ev.type}\ndata: ${JSON.stringify(payload)}\n\n`
}

/** 把一组事件拼成一段 SSE 文本；ids 可选（与 events 一一对应） */
export function formatEvents(events: NormalizedEvent[], ids?: string[]): string {
  let out = ''
  for (let i = 0; i < events.length; i++) out += formatEvent(events[i]!, ids?.[i])
  return out
}
