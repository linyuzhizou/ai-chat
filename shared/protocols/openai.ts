import type { Attachment, NormalizedEvent, Usage } from '../types'
import type {
  ChatMessageInput,
  EventParser,
  HttpRequestSpec,
  ProtocolAdapter,
  ProviderAuth,
  SseEvent,
  TtsOptions,
} from './types'
import { trimBase } from './types'

// ─────────────────────────── 请求构造 ───────────────────────────

function authHeaders(apiKey: string): Record<string, string> {
  const h: Record<string, string> = { 'content-type': 'application/json' }
  if (apiKey) h.authorization = `Bearer ${apiKey}`
  return h
}

/** 把附件/文件文本编码为 OpenAI content parts */
function buildUserContent(msg: ChatMessageInput): string | unknown[] {
  const images = (msg.attachments ?? []).filter((a): a is Extract<Attachment, { kind: 'image' }> => a.kind === 'image')
  const files = (msg.attachments ?? []).filter((a): a is Extract<Attachment, { kind: 'file' }> => a.kind === 'file')

  let text = msg.text
  if (files.length) {
    const blocks = files.map(f => `<file name="${f.name}">\n${f.text}\n</file>`)
    text = `${blocks.join('\n\n')}\n\n${text}`.trim()
  }

  if (!images.length) return text
  const parts: unknown[] = [{ type: 'text', text }]
  for (const img of images) {
    parts.push({ type: 'image_url', image_url: { url: img.dataUrl } })
  }
  return parts
}

function buildMessages(messages: ChatMessageInput[]): unknown[] {
  return messages.map((m) => {
    if (m.role === 'user') {
      return { role: 'user', content: buildUserContent(m) }
    }
    // assistant：附带 reasoning 的网关（如 DeepSeek）要求历史里回传 reasoning_content
    const out: Record<string, unknown> = { role: 'assistant', content: m.text }
    if (m.reasoning) out.reasoning_content = m.reasoning
    return out
  })
}

// ─────────────────────────── 流解析 ───────────────────────────

interface OpenAIUsage {
  prompt_tokens?: number
  completion_tokens?: number
  total_tokens?: number
}

interface OpenAIAnnotation {
  type?: string
  url_citation?: { url?: string; title?: string; start_index?: number; end_index?: number }
}

interface OpenAIChunk {
  type?: string
  delta?: string | { text?: string }
  choices?: Array<{
    delta?: {
      content?: string | null
      reasoning_content?: string | null
      reasoning?: string | null
      /** 联网搜索的引用来源（OpenAI Chat Completions 的 annotations） */
      annotations?: OpenAIAnnotation[] | null
    }
    message?: {
      content?: string | Array<{ type?: string; text?: string }> | null
      reasoning_content?: string | null
      annotations?: OpenAIAnnotation[] | null
    }
    finish_reason?: string | null
  }>
  /** Responses API 非流式兜底字段 */
  output_text?: string
  usage?: OpenAIUsage | null
  error?: { message?: string; type?: string } | string
}

/** 把 OpenAI 的 annotations 转成统一的 WebSource 列表（去重由调用方负责） */
function annotationsToSources(annotations: OpenAIAnnotation[] | null | undefined): { url: string; title?: string }[] {
  const out: { url: string; title?: string }[] = []
  for (const a of annotations || []) {
    if (a?.type === 'url_citation' && a.url_citation?.url) {
      out.push({ url: a.url_citation.url, title: a.url_citation.title || undefined })
    }
  }
  return out
}

function contentToText(content: unknown): string {
  if (typeof content === 'string') return content
  if (Array.isArray(content)) {
    return content.map(p => (typeof p === 'string' ? p : ((p as { text?: string })?.text || ''))).join('')
  }
  return ''
}

function parseUsage(u: OpenAIUsage): Usage {
  const promptTokens = u.prompt_tokens ?? 0
  const completionTokens = u.completion_tokens ?? 0
  return {
    promptTokens,
    completionTokens,
    totalTokens: u.total_tokens ?? promptTokens + completionTokens,
  }
}

function createOpenAIParser(): EventParser {
  let done = false
  let finished = false
  let emittedContent = false
  /** 解析失败的原始 data 片段（用于在"整条流毫无产出"时给出可读错误） */
  let unparsed: string[] = []
  /** 已上报过的引用来源 url（跨 chunk 去重） */
  const seenSources = new Set<string>()

  /** 把本 chunk 的 annotations 转成 sources 事件（只发新增的） */
  const pushAnnotations = (annotations: OpenAIAnnotation[] | null | undefined, out: NormalizedEvent[]) => {
    const fresh: { url: string; title?: string }[] = []
    for (const s of annotationsToSources(annotations)) {
      if (seenSources.has(s.url)) continue
      seenSources.add(s.url)
      fresh.push(s)
    }
    if (fresh.length) out.push({ type: 'sources', sources: fresh })
  }

  const pushChunk = (json: OpenAIChunk, out: NormalizedEvent[]) => {
    if (json.error) {
      const msg = typeof json.error === 'string' ? json.error : (json.error.message || 'upstream stream error')
      out.push({ type: 'error', message: msg })
      return
    }

    // Responses API 的流式事件：response.output_text.delta { delta: "..." }
    if (typeof json.delta === 'string' && (!json.type || json.type.includes('output_text.delta'))) {
      if (json.delta) {
        emittedContent = true
        out.push({ type: 'text', delta: json.delta })
      }
      return
    }

    // 非流式兼容：网关忽略 stream:true 直接返回完整 JSON
    const choice = json.choices?.[0]
    if (choice?.message && !choice.delta) {
      const reason = choice.message.reasoning_content
      if (reason) {
        emittedContent = true
        out.push({ type: 'reasoning', delta: reason })
      }
      const text = contentToText(choice.message.content)
      if (text) {
        emittedContent = true
        out.push({ type: 'text', delta: text })
      }
      pushAnnotations(choice.message.annotations, out)
      if (json.usage) out.push({ type: 'usage', usage: parseUsage(json.usage) })
      finished = true
      if (!done) {
        done = true
        out.push({ type: 'done', reason: 'stop' })
      }
      return
    }

    if (typeof json.output_text === 'string' && json.output_text) {
      emittedContent = true
      out.push({ type: 'text', delta: json.output_text })
      finished = true
      if (!done) {
        done = true
        out.push({ type: 'done', reason: 'stop' })
      }
      return
    }

    const delta = choice?.delta

    // 联网搜索的引用来源：可能在任意 delta 里出现（流式 annotations）
    pushAnnotations(delta?.annotations, out)

    if (delta?.reasoning_content) {
      emittedContent = true
      out.push({ type: 'reasoning', delta: delta.reasoning_content })
    }
    if (delta?.reasoning) {
      emittedContent = true
      out.push({ type: 'reasoning', delta: delta.reasoning })
    }
    if (delta?.content) {
      emittedContent = true
      out.push({ type: 'text', delta: delta.content })
    }

    // usage 通常是最后一条 choices 为空的 chunk 上带出来的
    if (json.usage) out.push({ type: 'usage', usage: parseUsage(json.usage) })

    if (choice?.finish_reason) {
      finished = true
      // 有些网关在 finish_reason 后不再发 usage/[DONE]；不提前发 done，等 [DONE] 或流结束由 finish() 兜底。
    }
  }

  return {
    push(ev: SseEvent): NormalizedEvent[] {
      const out: NormalizedEvent[] = []
      const data = ev.data.trim()
      if (!data) return out

      // [DONE] 不是 JSON
      if (data === '[DONE]') {
        if (!done) {
          done = true
          out.push({ type: 'done', reason: 'stop' })
        }
        return out
      }

      let json: OpenAIChunk
      try {
        json = JSON.parse(data) as OpenAIChunk
      } catch {
        // 记录无法解析的片段（用于最终没有任何产出时报错），但不中断整个流
        if (unparsed.length < 5) unparsed.push(data.slice(0, 200))
        return out
      }

      pushChunk(json, out)
      return out
    },

    finish(): NormalizedEvent[] {
      if (done) return []
      done = true
      // 上游 200 但整条流没有任何可识别内容（例如网关返回了非预期的 JSON / 纯文本）
      if (!emittedContent && unparsed.length) {
        return [{ type: 'error', message: `上游返回了无法识别的内容：${unparsed.join(' | ').slice(0, 400)}` }]
      }
      return [{ type: 'done', reason: finished ? 'stop' : 'eof' }]
    },
  }
}

// ─────────────────────────── 错误解析 ───────────────────────────

function parseError(status: number, bodyText: string): string {
  try {
    const j = JSON.parse(bodyText) as { error?: { message?: string } | string; message?: string }
    if (typeof j.error === 'string') return j.error
    if (j.error?.message) return j.error.message
    if (j.message) return j.message
  } catch {
    // 不是 JSON
  }
  const text = bodyText.trim().slice(0, 300)
  return text || `HTTP ${status}`
}

// ─────────────────────────── 适配器 ───────────────────────────

export const openaiAdapter: ProtocolAdapter = {
  protocol: 'openai',

  chatRequest(auth: ProviderAuth, model: string, messages: ChatMessageInput[], opts): HttpRequestSpec {
    const base = trimBase(auth.baseURL)
    const body = {
      model,
      messages: buildMessages(messages),
      stream: true,
      stream_options: { include_usage: true },
      ...(opts?.webSearch ? { web_search_options: {} } : {}),
      ...(opts?.maxTokens ? { max_tokens: opts.maxTokens } : {}),
      ...(opts?.temperature !== undefined ? { temperature: opts.temperature } : {}),
    }
    return {
      url: `${base}/chat/completions`,
      headers: authHeaders(auth.apiKey),
      body: JSON.stringify(body),
    }
  },

  createEventParser: createOpenAIParser,

  parseError,

  sttRequest(auth: ProviderAuth, model: string, audio: Blob, filename: string, language?: string): HttpRequestSpec {
    const base = trimBase(auth.baseURL)
    const form = new FormData()
    form.append('file', audio, filename)
    form.append('model', model)
    if (language) form.append('language', language)
    const headers: Record<string, string> = {}
    if (auth.apiKey) headers.authorization = `Bearer ${auth.apiKey}`
    // 注意：不要手动设置 content-type，fetch 会自动带 multipart boundary
    return {
      url: `${base}/audio/transcriptions`,
      headers,
      body: form,
    }
  },

  ttsRequest(auth: ProviderAuth, opts: TtsOptions): HttpRequestSpec {
    const base = trimBase(auth.baseURL)
    const body = {
      model: opts.model,
      voice: opts.voice,
      input: opts.input,
      response_format: opts.format || 'mp3',
    }
    return {
      url: `${base}/audio/speech`,
      headers: authHeaders(auth.apiKey),
      body: JSON.stringify(body),
    }
  },

  modelsRequest(auth: ProviderAuth): HttpRequestSpec {
    const base = trimBase(auth.baseURL)
    return {
      url: `${base}/models`,
      headers: auth.apiKey ? { authorization: `Bearer ${auth.apiKey}` } : {},
      body: undefined as unknown as string,
    }
  },

  parseModels(json: unknown): string[] {
    const data = (json as { data?: Array<{ id?: string }> })?.data
    if (!Array.isArray(data)) return []
    return data.map(m => m?.id).filter((id): id is string => typeof id === 'string')
  },
}
