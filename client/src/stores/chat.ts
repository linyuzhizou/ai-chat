import { defineStore } from 'pinia'
import { computed, shallowRef } from 'vue'
import type {
  ChatMessage,
  Conversation,
  ConversationSummary,
  ProviderPublic,
  Settings,
} from '@shared/types'
import { api } from '@/utils/api'

/**
 * 聊天状态。
 *
 * 性能要点：消息列表用 shallowRef + 整体替换，**不用** deep reactive：
 *   - 流式期间文本高频变化，若每个 token 都对深层响应式对象赋值，会触发整棵组件树依赖追踪；
 *   - 我们只希望"目标消息的 MessageContent 重渲染"，所以流式更新直接改普通对象后
 *     用 `version` 计数器（也会触发依赖它的 computed 失效）或浅层替换触发。
 * 这里采用：messages 是 shallowRef 数组，流式更新时替换数组引用（O(n) 很便宜，消息数不大）。
 */

export type StreamStatus = 'idle' | 'streaming'

export const useChatStore = defineStore('chat', () => {
  const messages = shallowRef<ChatMessage[]>([])
  const conversationId = shallowRef<string>('')
  const conversationTitle = shallowRef('')
  const conversationCreatedAt = shallowRef<number>(0)

  const providers = shallowRef<ProviderPublic[]>([])
  const settings = shallowRef<Settings | null>(null)
  const providersLoaded = shallowRef(false)

  const status = shallowRef<StreamStatus>('idle')
  /** 正在流式输出的 assistant 消息 id */
  const streamingMessageId = shallowRef<string>('')

  const conversations = shallowRef<ConversationSummary[]>([])
  const isNewConversation = computed(() => !conversations.value.some(c => c.id === conversationId.value))

  // ───────── 模型配置 ─────────

  const activeProvider = computed(() => providers.value.find(p => p.id === settings.value?.activeProviderId) || null)
  const activeModel = computed(() => {
    const p = activeProvider.value
    if (!p) return null
    return p.models.find(m => m.id === settings.value?.activeModelId) || p.models[0] || null
  })
  const modelOptions = computed(() =>
    providers.value.flatMap(p =>
      p.models.map(m => ({
        providerId: p.id,
        providerName: p.name,
        modelId: m.id,
        label: m.label || m.id,
        capabilities: m.capabilities,
      })),
    ),
  )

  async function loadProvidersAndSettings(): Promise<void> {
    try {
      const [p, s] = await Promise.all([
        api.get<ProviderPublic[]>('/api/providers'),
        api.get<Settings>('/api/settings'),
      ])
      providers.value = p
      settings.value = s
      providersLoaded.value = true
    } catch (e) {
      console.warn('[chat] 加载模型配置失败', e)
    }
  }

  async function saveSettings(patch: Partial<Settings>): Promise<void> {
    try {
      const next = await api.put<Settings>('/api/settings', patch)
      settings.value = next
    } catch (e) {
      console.warn('[chat] 保存设置失败', e)
    }
  }

  async function selectModel(providerId: string, modelId: string): Promise<void> {
    await saveSettings({ activeProviderId: providerId, activeModelId: modelId })
  }

  // ───────── 会话 ─────────

  function resetConversation(): void {
    messages.value = []
    conversationId.value = ''
    conversationTitle.value = ''
    conversationCreatedAt.value = 0
    streamCtx = null
  }

  function loadConversation(conv: Conversation): void {
    conversationId.value = conv.id
    conversationTitle.value = conv.title
    conversationCreatedAt.value = conv.createdAt
    // 服务端返回时已把残留的 streaming 标记为 interrupted
    messages.value = conv.messages.map(m => ({ ...m }))
  }

  function bumpMessages(next: ChatMessage[]): void {
    messages.value = next
  }

  function appendMessage(msg: ChatMessage): void {
    bumpMessages([...messages.value, msg])
  }

  /** 替换某条消息（浅拷贝），用于流式更新 */
  function patchMessage(id: string, patch: Partial<ChatMessage>): void {
    const idx = messages.value.findIndex(m => m.id === id)
    if (idx === -1) return
    const next = messages.value.slice()
    next[idx] = { ...next[idx]!, ...patch }
    messages.value = next
  }

  function removeMessage(id: string): void {
    bumpMessages(messages.value.filter(m => m.id !== id))
  }

  /** 截断到指定消息（含）为止，用于"重新生成" */
  function truncateTo(id: string): void {
    const idx = messages.value.findIndex(m => m.id === id)
    if (idx === -1) return
    bumpMessages(messages.value.slice(0, idx + 1))
  }

  function toConversation(): Conversation {
    const now = Date.now()
    return {
      id: conversationId.value,
      title: conversationTitle.value,
      model: activeModel.value?.id || '',
      provider: activeProvider.value?.name || '',
      messages: messages.value.map(m => ({ ...m })),
      createdAt: conversationCreatedAt.value || now,
      updatedAt: now,
    }
  }

  async function persistConversation(): Promise<void> {
    if (!conversationId.value) return
    const conv = toConversation()
    try {
      const res = await api.put<{ title: string }>(`/api/conversations/${conversationId.value}`, conv)
      if (res.title) conversationTitle.value = res.title
    } catch (e) {
      console.warn('[chat] 保存会话失败', e)
    }
  }

  async function refreshConversationList(): Promise<void> {
    try {
      conversations.value = await api.get<ConversationSummary[]>('/api/conversations')
    } catch (e) {
      console.warn('[chat] 加载会话列表失败', e)
    }
  }

  async function deleteConversation(id: string): Promise<void> {
    await api.del(`/api/conversations/${id}`)
    conversations.value = conversations.value.filter(c => c.id !== id)
    if (conversationId.value === id) resetConversation()
  }

  // ───────── 流式上下文（非响应式，避免触发渲染） ─────────

  let streamCtx: {
    abort: AbortController
    messageId: string
    startedAt: number
    firstContentAt?: number
    serverTtftMs?: number
    /** 服务端 runId（响应头 x-run-id）：用于主动停止（/api/chat/abort）与断线续传 */
    runId?: string
    /** 最近一次收到的完整事件 id（<runId>:<seq>），续传时作为 Last-Event-ID */
    lastEventId?: string
    /** 已收到的最大序号（去重：续传重放时序号 <= 该值的事件直接忽略） */
    lastSeq?: number
  } | null = null

  function beginStream(messageId: string, abort: AbortController): void {
    streamCtx = { abort, messageId, startedAt: performance.now() }
    status.value = 'streaming'
    streamingMessageId.value = messageId
  }

  /** 记录服务端 runId（首次请求响应头 / 续传响应头里都会带） */
  function setRunId(runId: string | undefined): void {
    if (streamCtx && runId) streamCtx.runId = runId
  }

  /** 记录已收到的事件 id 与序号（用于续传的 Last-Event-ID 与去重） */
  function setLastEventId(id: string | undefined, seq: number | undefined): void {
    if (!streamCtx) return
    if (id) streamCtx.lastEventId = id
    if (seq != null) streamCtx.lastSeq = seq
  }

  function markFirstContent(): void {
    if (streamCtx && streamCtx.firstContentAt == null) {
      streamCtx.firstContentAt = performance.now()
    }
  }

  function setServerTtft(ms: number | undefined): void {
    if (streamCtx && ms != null) streamCtx.serverTtftMs = ms
  }

  function getStreamCtx() {
    return streamCtx
  }

  function clearStreamCtx(): void {
    streamCtx = null
    status.value = 'idle'
    streamingMessageId.value = ''
  }

  return {
    messages,
    conversationId,
    conversationTitle,
    conversationCreatedAt,
    providers,
    settings,
    providersLoaded,
    status,
    streamingMessageId,
    conversations,
    isNewConversation,
    activeProvider,
    activeModel,
    modelOptions,

    loadProvidersAndSettings,
    saveSettings,
    selectModel,

    resetConversation,
    loadConversation,
    appendMessage,
    patchMessage,
    removeMessage,
    truncateTo,
    persistConversation,
    refreshConversationList,
    deleteConversation,

    beginStream,
    setRunId,
    setLastEventId,
    markFirstContent,
    setServerTtft,
    getStreamCtx,
    clearStreamCtx,
  }
})
