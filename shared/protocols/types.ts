import type { Attachment, NormalizedEvent, Role } from '../types'

/** 解析后的单条 SSE 事件（上游格式） */
export interface SseEvent {
  event?: string
  data: string
  id?: string
}

export interface ChatMessageInput {
  role: Role
  text: string
  reasoning?: string
  attachments?: Attachment[]
}

export interface ProviderAuth {
  baseURL: string
  apiKey: string
}

export interface ChatRequestOptions {
  maxTokens?: number
  temperature?: number
  /** 是否启用联网搜索（由模型配置的能力 + 会话开关共同决定） */
  webSearch?: boolean
}

export interface HttpRequestSpec {
  url: string
  headers: Record<string, string>
  body: BodyInit | string
}

export interface EventParser {
  /** 喂入一条 SSE 事件，返回 0..n 个归一化事件 */
  push(event: SseEvent): NormalizedEvent[]
  /** 流结束时调用，可补充残余事件（如 done） */
  finish(): NormalizedEvent[]
}

export interface TtsOptions {
  model: string
  voice: string
  input: string
  format?: string
}

export interface ProtocolAdapter {
  protocol: 'openai' | 'anthropic'

  chatRequest(
    auth: ProviderAuth,
    model: string,
    messages: ChatMessageInput[],
    opts?: ChatRequestOptions,
  ): HttpRequestSpec

  createEventParser(): EventParser

  /** 从非 2xx 响应体里提取可读错误信息 */
  parseError(status: number, bodyText: string): string

  /** 语音转写；不支持的协议返回 null */
  sttRequest?(
    auth: ProviderAuth,
    model: string,
    audio: Blob,
    filename: string,
    language?: string,
  ): HttpRequestSpec | Promise<HttpRequestSpec>

  /** 语音合成；不支持的协议返回 null */
  ttsRequest?(auth: ProviderAuth, opts: TtsOptions): HttpRequestSpec

  /** 连通性测试：列出模型；不支持则返回 null（由调用方退化为最小 chat 请求） */
  modelsRequest?(auth: ProviderAuth): HttpRequestSpec

  parseModels?(json: unknown): string[]
}

/**
 * 去掉 baseURL 末尾斜杠，便于拼接端点路径。
 * 例: "https://api.openai.com/v1/" → "https://api.openai.com/v1"
 */
export function trimBase(baseURL: string): string {
  return baseURL.trim().replace(/\/+$/, '')
}
