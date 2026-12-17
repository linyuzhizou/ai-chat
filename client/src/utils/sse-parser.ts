// ─────────────────────────── 浏览器端 SSE 解析 ───────────────────────────
// 解析 /api/chat 返回的归一化 SSE（event: text|reasoning|usage|done|error）。
// 与 shared/protocols/sse-parse.ts 同构，但只处理浏览器收到的这一种格式。
// 服务端给每个事件带 `id: <runId>:<seq>`，解析出来后用于：
//   - 去重（续传时服务端从 lastSeq 之后重放）
//   - 断线重连时作为 Last-Event-ID 发回服务端

import type { NormalizedEvent, Usage } from '@shared/types'

export interface ClientSseEvent {
  event: string
  data: string
  /** 事件 id（`<runId>:<seq>`），缺省为空串 */
  id?: string
}

export interface ClientSseParser {
  push(chunk: string): void
  flush(): void
}

export function createClientSseParser(onEvent: (ev: ClientSseEvent) => void): ClientSseParser {
  let buffer = ''
  let pendingCR = false

  const parseBlock = (block: string) => {
    let eventName = 'message'
    let id = ''
    const dataLines: string[] = []
    let hasData = false
    for (const rawLine of block.split('\n')) {
      if (rawLine === '' || rawLine.startsWith(':')) continue
      const colon = rawLine.indexOf(':')
      const field = colon === -1 ? rawLine : rawLine.slice(0, colon)
      let value = colon === -1 ? '' : rawLine.slice(colon + 1)
      if (value.startsWith(' ')) value = value.slice(1)
      if (field === 'event') eventName = value
      else if (field === 'id') id = value
      else if (field === 'data') {
        dataLines.push(value)
        hasData = true
      }
    }
    if (hasData) onEvent({ event: eventName, data: dataLines.join('\n'), id })
  }

  const drain = () => {
    let sep: number
    while ((sep = buffer.indexOf('\n\n')) !== -1) {
      const block = buffer.slice(0, sep)
      buffer = buffer.slice(sep + 2)
      parseBlock(block)
    }
  }

  return {
    push(chunk: string) {
      if (!chunk) return
      let text = chunk
      if (pendingCR) {
        if (text.startsWith('\n')) text = text.slice(1)
        buffer += '\n'
        pendingCR = false
      }
      if (text.endsWith('\r')) {
        pendingCR = true
        text = text.slice(0, -1)
      }
      buffer += text.replace(/\r\n?/g, '\n')
      drain()
    },
    flush() {
      if (pendingCR) {
        buffer += '\n'
        pendingCR = false
      }
      drain()
      const remaining = buffer.trim()
      buffer = ''
      if (remaining) parseBlock(remaining)
    },
  }
}

/** 把一条 SSE 消息解码为归一化事件；识别不了返回 null */
export function decodeNormalizedEvent(ev: ClientSseEvent): NormalizedEvent | null {
  let data: unknown
  try {
    data = JSON.parse(ev.data)
  } catch {
    return null
  }
  const d = data as Record<string, unknown>
  switch (ev.event) {
    case 'text':
      return typeof d.delta === 'string' ? { type: 'text', delta: d.delta } : null
    case 'reasoning':
      return typeof d.delta === 'string' ? { type: 'reasoning', delta: d.delta } : null
    case 'usage': {
      const usage = data as Usage
      return { type: 'usage', usage }
    }
    case 'sources': {
      const list = Array.isArray(d.sources) ? d.sources : []
      const sources = list
        .filter((x): x is { url: string; title?: string } => Boolean(x && typeof x === 'object' && typeof (x as { url?: unknown }).url === 'string'))
        .map(x => ({ url: x.url, title: typeof x.title === 'string' ? x.title : undefined }))
      return sources.length ? { type: 'sources', sources } : null
    }
    case 'done':
      return {
        type: 'done',
        reason: typeof d.reason === 'string' ? d.reason : 'stop',
        serverTtftMs: typeof d.serverTtftMs === 'number' ? d.serverTtftMs : undefined,
      }
    case 'error':
      return { type: 'error', message: typeof d.message === 'string' ? d.message : '未知错误' }
    default:
      return null
  }
}
