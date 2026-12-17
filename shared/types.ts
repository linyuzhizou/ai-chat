// ─────────────────────────── 模型配置 ───────────────────────────

export type Protocol = 'openai' | 'anthropic'

export interface ModelCapabilities {
  vision: boolean
  reasoning: boolean
  /** 允许模型联网搜索（不同协议/网关的传递方式见 shared/protocols） */
  webSearch?: boolean
}

export interface ModelConfig {
  /** 发送给网关的模型名（如 gpt-4o、deepseek-chat） */
  id: string
  /** 界面显示名 */
  label: string
  capabilities: ModelCapabilities
  isDefault?: boolean
}

/** 服务端存储形态（含 Key，绝不直接返回给浏览器） */
export interface ProviderConfig {
  id: string
  name: string
  protocol: Protocol
  baseURL: string
  apiKey: string
  models: ModelConfig[]
  createdAt: number
  updatedAt: number
}

/** 浏览器可见形态：永远不含 apiKey */
export interface ProviderPublic {
  id: string
  name: string
  protocol: Protocol
  baseURL: string
  /** 掩码提示，如 sk-…abcd；没配 Key 时为空串 */
  keyHint: string
  hasKey: boolean
  models: ModelConfig[]
  createdAt: number
  updatedAt: number
}

export interface TtsSettings {
  /** 留空则复用当前对话的 Provider */
  providerId: string
  model: string
  voice: string
  autoRead: boolean
}

export interface SttSettings {
  providerId: string
  model: string
  language: string
}

export interface Settings {
  activeProviderId: string
  activeModelId: string
  renderMode: 'raw' | 'smooth'
  /** 「联网搜索」开关（对话级；需要当前模型具备 webSearch 能力） */
  webSearch: boolean
  stt: SttSettings
  tts: TtsSettings
}

// ─────────────────────────── 消息与附件 ───────────────────────────

export type Role = 'user' | 'assistant'

export interface ImageAttachment {
  kind: 'image'
  dataUrl: string
  mediaType: string
  name: string
  width: number
  height: number
}

export interface FileAttachment {
  kind: 'file'
  name: string
  text: string
  pages?: number
  truncated?: boolean
}

export type Attachment = ImageAttachment | FileAttachment

export type MessageStatus = 'done' | 'streaming' | 'aborted' | 'error' | 'interrupted'

/** 联网搜索引用到的来源（来自上游的 annotations / citations） */
export interface WebSource {
  url: string
  title?: string
}

export interface Usage {
  promptTokens: number
  completionTokens: number
  totalTokens: number
}

export interface MessageMetrics {
  /** 请求发出 → 首个内容事件到达（毫秒） */
  ttftMs?: number
  /** 请求发出 → 流结束（毫秒） */
  totalMs?: number
  /** 首个内容事件 → 流结束（毫秒） */
  genMs?: number
  /** 生成阶段吞吐（token/s） */
  tokensPerSec?: number
  /** 是否有服务端返回的 usage；false 表示 tokensPerSec 为估算 */
  estimated?: boolean
  /** 服务端观测到的上游首块耗时（与前端 TTFT 对照） */
  serverTtftMs?: number
}

export interface ChatMessage {
  id: string
  role: Role
  text: string
  reasoning?: string
  attachments?: Attachment[]
  /** 本次回答的联网搜索来源（仅助手消息） */
  sources?: WebSource[]
  status: MessageStatus
  error?: string
  model?: string
  providerId?: string
  usage?: Usage
  metrics?: MessageMetrics
  createdAt: number
}

export interface Conversation {
  id: string
  title: string
  model: string
  provider: string
  messages: ChatMessage[]
  createdAt: number
  updatedAt: number
}

export interface ConversationSummary {
  id: string
  title: string
  model: string
  provider: string
  messageCount: number
  createdAt: number
  updatedAt: number
}

// ─────────────────────────── 流式归一化事件 ───────────────────────────

export type NormalizedEvent =
  | { type: 'text'; delta: string }
  | { type: 'reasoning'; delta: string }
  | { type: 'usage'; usage: Usage }
  | { type: 'sources'; sources: WebSource[] }
  | { type: 'done'; reason: string; serverTtftMs?: number }
  | { type: 'error'; message: string }

export type NormalizedEventType = NormalizedEvent['type']

// ─────────────────────────── 埋点记录 ───────────────────────────

export interface GenerationRecord {
  id: string
  conversationId?: string
  messageId?: string
  providerId: string
  providerName: string
  protocol: Protocol
  model: string
  status: 'done' | 'aborted' | 'error'
  ttftMs?: number | null
  totalMs?: number | null
  genMs?: number | null
  promptTokens?: number | null
  completionTokens?: number | null
  tokensPerSec?: number | null
  estimated?: boolean
  error?: string | null
  /** 服务端观测到的上游首块事件耗时（与前端 TTFT 对照） */
  serverTtftMs?: number | null
  createdAt: number
}

// ─────────────────────────── API 形状 ───────────────────────────

export interface ApiError {
  error: { code: string; message: string; status?: number }
}

export interface AdminOverview {
  totals: {
    conversations: number
    messages: number
    generations: number
    promptTokens: number
    completionTokens: number
    errors: number
    aborted: number
  }
  latency: {
    avgTtftMs: number | null
    p50TtftMs: number | null
    p95TtftMs: number | null
    avgTokensPerSec: number | null
    errorRate: number | null
  }
  recent: GenerationRecord[]
}
