import type { SseEvent } from './types'

/**
 * 增量 SSE 解析器（与协议无关）。
 *
 * 处理的边界情况：
 *  - 一条事件被拆在多个 chunk 中（按 \n\n 切分，残余留到下次）
 *  - 一个多字节 UTF-8 字符被拆在两个 chunk 之间（由调用方 TextDecoder stream:true 处理）
 *  - CRLF / CR 行尾（含 \r 与 \n 分属两个 chunk 的情况，用 pendingCR 处理）
 *  - 多行 data: 拼接为 \n
 *  - 注释行（以 : 开头）
 *  - event: / id: / retry: 字段
 *  - 兼容不规范的网关：每个 data 行后只有一个 \n（事件之间没有空行），
 *    只要该行内容本身就是完整 JSON 或 [DONE] 就立即派发
 */
export interface SSEParser {
  push(chunk: string): void
  flush(): void
}

/** 一行 data 的内容是否是完整可派发的（完整 JSON 或 [DONE]） */
function isCompleteDataValue(val: string): boolean {
  if (val === '[DONE]') return true
  if (!val) return false
  const first = val[0]
  if (first !== '{' && first !== '[' && first !== '"') return false
  try {
    JSON.parse(val)
    return true
  } catch {
    return false
  }
}

export function createSSEParser(onEvent: (event: SseEvent) => void): SSEParser {
  let buffer = ''
  let pendingCR = false

  const parseBlock = (block: string) => {
    let eventName: string | undefined
    let id: string | undefined
    const dataLines: string[] = []
    let hasField = false

    for (const rawLine of block.split('\n')) {
      if (rawLine === '' || rawLine.startsWith(':')) continue
      const colon = rawLine.indexOf(':')
      const field = colon === -1 ? rawLine : rawLine.slice(0, colon)
      let value = colon === -1 ? '' : rawLine.slice(colon + 1)
      // SSE 规范：冒号后紧跟的一个空格要去掉
      if (value.startsWith(' ')) value = value.slice(1)

      switch (field) {
        case 'event':
          eventName = value
          hasField = true
          break
        case 'data':
          dataLines.push(value)
          hasField = true
          break
        case 'id':
          id = value
          hasField = true
          break
        default:
          break
      }
    }

    if (!hasField) return
    onEvent({ event: eventName, data: dataLines.join('\n'), id })
  }

  /** 标准事件：按空行切分 */
  const drain = () => {
    let sep: number
    while ((sep = buffer.indexOf('\n\n')) !== -1) {
      const block = buffer.slice(0, sep)
      buffer = buffer.slice(sep + 2)
      parseBlock(block)
    }
  }

  /**
   * 宽松模式：缓冲区里若有"以单换行结尾的完整 data 行"，直接派发到该行为止。
   * 用于兼容忽略 SSE 空行规范、每个增量只发 `data: {...}\n` 的网关。
   */
  const drainLoose = () => {
    for (;;) {
      const lines = buffer.split('\n')
      // 最后一段没有换行结尾（可能是不完整行），不参与判断
      const complete = lines.slice(0, -1)
      if (!complete.length) return
      let cut = -1
      for (let i = 0; i < complete.length; i++) {
        const line = complete[i]!
        if (!line.startsWith('data:')) continue
        const val = line.slice(5).trimStart().trimEnd()
        if (isCompleteDataValue(val)) cut = i
      }
      if (cut === -1) return
      const consumedLines = complete.slice(0, cut + 1)
      parseBlock(consumedLines.join('\n'))
      // 去掉已消费的行和紧随其后的空行
      const consumedChars = consumedLines.join('\n').length + 1
      let rest = buffer.slice(consumedChars)
      while (rest.startsWith('\n')) rest = rest.slice(1)
      buffer = rest
    }
  }

  return {
    push(chunk: string) {
      if (!chunk) return
      let text = chunk

      if (pendingCR) {
        // 上一块末尾的 \r 与这一块开头的 \n 属于同一个 CRLF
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
      drainLoose()
    },

    flush() {
      if (pendingCR) {
        buffer += '\n'
        pendingCR = false
      }
      drain()
      drainLoose()
      const remaining = buffer.trim()
      buffer = ''
      if (remaining) parseBlock(remaining)
    },
  }
}
