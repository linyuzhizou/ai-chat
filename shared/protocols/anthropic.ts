import type { Attachment, NormalizedEvent, Usage } from '../types'
import type {
  ChatMessageInput,
  EventParser,
  HttpRequestSpec,
  ProtocolAdapter,
  ProviderAuth,
  SseEvent,
} from './types'
import { trimBase } from './types'

const ANTHROPIC_VERSION = '2023-06-01'
const DEFAULT_MAX_TOKENS = 4096

// ─────────────────────────── 请求构造 ───────────────────────────

function headers(apiKey: string): Record<string, string> {
  return {
    'content-type': 'application/json',
    'x-api-key': apiKey,
    'anthropic-version': ANTHROPIC_VERSION,
  }
}

/** 从 dataUrl 中拆出 mediaType 与 base64 数据 */
function splitDataUrl(dataUrl: string): { mediaType: string; data: string } {
  const m = /^data:([^;,]+)?(?:;base64)?,(.*)$/s.exec(dataUrl)
  if (!m) return { mediaType: 'image/png', data: dataUrl }
  return { mediaType: m[1] || 'image/png', data: m[2] || '' }
}

function buildContent(msg: ChatMessageInput): unknown {
  const images = (msg.attachments ?? []).filter((a): a is Extract<Attachment, { kind: 'image' }> => a.kind === 'image')
  const files = (msg.attachments ?? []).filter((a): a is Extract<Attachment, { kind: 'file' }> => a.kind === 'file')

  let text = msg.text
  if (files.length) {
    const blocks = files.map(f => `<file name="${f.name}">\n${f.text}\n</file>`)
    text = `${blocks.join('\n\n')}\n\n${text}`.trim()
  }

  if (!images.length) return text
  const blocks: unknown[] = []
  for (const img of images) {
    const { mediaType, data } = splitDataUrl(img.dataUrl)
    blocks.push({ type: 'image', source: { type: 'base64', media_type: mediaType, data } })
  }
  if (text) blocks.push({ type: 'text', text })
  return blocks
}

/**
 * Anthropic 要求：
 *  - messages 不以 assistant 开头、连续同角色要合并（这里做最简单的合并）
 *  - system 单独作为顶层字段，不放在 messages 里
 *  - 最后一条必须是 user
 */
function buildMessages(messages: ChatMessageInput[]): { system?: string; messages: unknown[] } {
  const systemParts: string[] = []
  const out: Array<{ role: 'user' | 'assistant'; content: unknown }> = []

  for (const m of messages) {
    if (m.role === 'user') {
      const content = buildContent(m)
      const last = out[out.length - 1]
      if (last && last.role === 'user') {
        last.content = mergeContent(last.content, content)
      } else {
        out.push({ role: 'user', content })
      }
    } else {
      // assistant 文本为空（例如上次被中断且没产生内容）时跳过
      if (!m.text && !m.reasoning) continue
      const content = m.text
      if (!content) continue
      const last = out[out.length - 1]
      if (last && last.role === 'assistant') {
        last.content = mergeContent(last.content, content)
      } else {
        out.push({ role: 'assistant', content })
      }
    }
  }

  // 去掉开头的 assistant
  while (out.length && out[0]!.role === 'assistant') out.shift()
  return { system: systemParts.length ? systemParts.join('\n\n') : undefined, messages: out }
}

function toBlocks(content: unknown): unknown[] {
  if (typeof content === 'string') return content ? [{ type: 'text', text: content }] : []
  return Array.isArray(content) ? content : []
}

function mergeContent(a: unknown, b: unknown): unknown[] {
  return [...toBlocks(a), ...toBlocks(b)]
}

// ─────────────────────────── 流解析 ───────────────────────────

interface AnthropicMessageStart {
  message?: { usage?: { input_tokens?: number; output_tokens?: number } }
}
interface AnthropicContentBlockDelta {
  delta?: {
    type?: string
    text?: string
    thinking?: string
    signature?: string
  }
}
interface AnthropicMessageDelta {
  delta?: { stop_reason?: string | null }
  usage?: { output_tokens?: number; input_tokens?: number }
}
interface AnthropicError {
  error?: { type?: string; message?: string }
}

/** Anthropic web search 结果/引用的最小结构（合并处理 server_tool_use 和 citations） */
interface AnthropicCitation {
  type?: string
  url?: string
  title?: string
  [k: string]: unknown
}

interface AnthropicContentBlock {
  type?: string
  text?: string
  thinking?: string
  citations?: AnthropicCitation[] | null
  /** web_search_tool_result 的 content：可能是结果数组，也可能是错误对象 */
  content?: Array<{ type?: string; url?: string; title?: string }> | { type?: string; error_code?: string } | null
}

interface AnthropicJsonMessage {
  type?: string
  content?: Array<{ type?: string; text?: string; thinking?: string }>
  usage?: { input_tokens?: number; output_tokens?: number }
  stop_reason?: string
}

function createAnthropicParser(): EventParser {
  let promptTokens = 0
  let completionTokens = 0
  let sawUsage = false
  let done = false
  let stopReason = 'stop'
  let emittedContent = false
  let sawAnyEvent = false
  let unparsed: string[] = []
  /** 已上报过的引用来源 url（跨事件去重） */
  const seenSources = new Set<string>()

  /** 从 citation / web_search_result 列表里提取 url + title，只发新增的 */
  const pushSources = (candidates: AnthropicCitation[] | null | undefined, out: NormalizedEvent[]) => {
    const fresh: { url: string; title?: string }[] = []
    for (const c of candidates || []) {
      if (!c?.url || seenSources.has(c.url)) continue
      seenSources.add(c.url)
      fresh.push({ url: c.url, title: c.title || undefined })
    }
    if (fresh.length) out.push({ type: 'sources', sources: fresh })
  }

  /** 处理 content_block_start 里可能直接带出来的引用/搜索结果 */
  const pushBlockSources = (block: AnthropicContentBlock | null | undefined, out: NormalizedEvent[]) => {
    if (!block) return
    // 新版：content_block_start 的 text/thinking block 可以带 citations 数组
    pushSources(block.citations, out)
    // web_search_tool_result block：content 是结果数组
    if (block.type === 'web_search_tool_result' && Array.isArray(block.content)) {
      pushSources(
        block.content.filter(r => r?.type === 'web_search_result') as AnthropicCitation[],
        out,
      )
    }
  }

  const emitUsage = (): NormalizedEvent | null => {
    if (!sawUsage) return null
    return {
      type: 'usage',
      usage: {
        promptTokens,
        completionTokens,
        totalTokens: promptTokens + completionTokens,
      } satisfies Usage,
    }
  }

  return {
    push(ev: SseEvent): NormalizedEvent[] {
      const out: NormalizedEvent[] = []
      const raw = ev.data.trim()
      if (!raw) return out
      let json: unknown
      try {
        json = JSON.parse(raw)
      } catch {
        if (unparsed.length < 5) unparsed.push(raw.slice(0, 200))
        return out
      }
      sawAnyEvent = true

      const type = ev.event || (json as { type?: string })?.type

      switch (type) {
        case 'message_start': {
          const j = json as AnthropicMessageStart
          const u = j.message?.usage
          if (u?.input_tokens != null) {
            promptTokens = u.input_tokens
            sawUsage = true
          }
          if (u?.output_tokens != null) {
            completionTokens = u.output_tokens
            sawUsage = true
          }
          break
        }
        case 'content_block_start': {
          const j = json as { content_block?: AnthropicContentBlock }
          pushBlockSources(j.content_block, out)
          break
        }
        case 'content_block_delta': {
          const d = (json as AnthropicContentBlockDelta).delta as
            | { type?: string; text?: string; thinking?: string; signature?: string; citation?: AnthropicCitation }
            | undefined
          if (d?.type === 'text_delta' && d.text) {
            emittedContent = true
            out.push({ type: 'text', delta: d.text })
          } else if (d?.type === 'thinking_delta' && d.thinking) {
            emittedContent = true
            out.push({ type: 'reasoning', delta: d.thinking })
          } else if (d?.type === 'citations_delta' && d.citation) {
            // 联网搜索的引用（Anthropic：web_search_result_location，含 url/title/cited_text）
            pushSources([d.citation], out)
          }
          // signature_delta / input_json_delta 等暂不处理
          break
        }
        case 'message_delta': {
          const j = json as AnthropicMessageDelta
          if (j.delta?.stop_reason) stopReason = j.delta.stop_reason
          if (j.usage?.output_tokens != null) {
            completionTokens = j.usage.output_tokens
            sawUsage = true
          }
          if (j.usage?.input_tokens != null) {
            promptTokens = j.usage.input_tokens
            sawUsage = true
          }
          break
        }
        case 'message_stop': {
          const u = emitUsage()
          if (u) out.push(u)
          if (!done) {
            done = true
            out.push({ type: 'done', reason: stopReason })
          }
          break
        }
        case 'error': {
          const j = json as AnthropicError
          out.push({ type: 'error', message: j.error?.message || 'upstream error' })
          break
        }
        case 'content_block_stop':
        case 'ping':
          break
        default: {
          // 没有事件类型（网关忽略了 SSE 的 event: 行）或非流式完整响应：按 JSON 结构兜底
          const j = json as AnthropicJsonMessage
          if (Array.isArray(j.content)) {
            for (const block of j.content as AnthropicContentBlock[]) {
              if (block.type === 'thinking' && block.thinking) {
                emittedContent = true
                out.push({ type: 'reasoning', delta: block.thinking })
              } else if (block.type === 'text' && block.text) {
                emittedContent = true
                out.push({ type: 'text', delta: block.text })
                pushSources(block.citations, out)
              } else if (block.type === 'web_search_tool_result') {
                pushBlockSources(block, out)
              } else if (block.type === 'server_tool_use') {
                // 服务端工具调用（web_search 等）：不是给用户看的正文，忽略
              }
            }
            if (j.usage?.input_tokens != null) {
              promptTokens = j.usage.input_tokens
              sawUsage = true
            }
            if (j.usage?.output_tokens != null) {
              completionTokens = j.usage.output_tokens
              sawUsage = true
            }
            if (j.stop_reason) stopReason = j.stop_reason
            const u = emitUsage()
            if (u) out.push(u)
            if (!done) {
              done = true
              out.push({ type: 'done', reason: stopReason })
            }
          } else if (unparsed.length < 5) {
            unparsed.push(raw.slice(0, 200))
          }
          break
        }
      }

      return out
    },

    finish(): NormalizedEvent[] {
      const out: NormalizedEvent[] = []
      if (!done) {
        if (!sawAnyEvent && !emittedContent && unparsed.length) {
          done = true
          return [{ type: 'error', message: `上游返回了无法识别的内容：${unparsed.join(' | ').slice(0, 400)}` }]
        }
        const u = emitUsage()
        if (u) out.push(u)
        done = true
        out.push({ type: 'done', reason: stopReason || 'stop' })
      }
      return out
    },
  }
}

function parseError(status: number, bodyText: string): string {
  try {
    const j = JSON.parse(bodyText) as AnthropicError
    if (j.error?.message) return j.error.message
  } catch {
    // ignore
  }
  const text = bodyText.trim().slice(0, 300)
  return text || `HTTP ${status}`
}

// ─────────────────────────── 适配器 ───────────────────────────

export const anthropicAdapter: ProtocolAdapter = {
  protocol: 'anthropic',

  chatRequest(auth: ProviderAuth, model: string, messages: ChatMessageInput[], opts): HttpRequestSpec {
    let base = trimBase(auth.baseURL)
    // base 可能已经是 .../v1，也可能只有域名
    if (!/\/v1$/.test(base)) base += '/v1'
    const { system, messages: msgs } = buildMessages(messages)
    const body: Record<string, unknown> = {
      model,
      max_tokens: opts?.maxTokens ?? DEFAULT_MAX_TOKENS,
      stream: true,
      messages: msgs,
    }
    if (system) body.system = system
    if (opts?.temperature !== undefined) body.temperature = opts.temperature
    // 联网搜索：Anthropic 是「服务端工具」，把 web_search 工具声明进 tools 即可（模型自行决定是否调用）
    if (opts?.webSearch) {
      body.tools = [{ type: 'web_search_20250305', name: 'web_search' }]
    }
    return {
      url: `${base}/messages`,
      headers: headers(auth.apiKey),
      body: JSON.stringify(body),
    }
  },

  createEventParser: createAnthropicParser,

  parseError,

  // Anthropic 原生不支持 STT / TTS / 模型列表；调用方拿不到方法时给出明确的"不支持"错误
}
