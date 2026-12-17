import Database from 'better-sqlite3'
import { mkdirSync } from 'node:fs'
import { dirname, resolve } from 'node:path'
import type {
  ChatMessage,
  Conversation,
  ConversationSummary,
  GenerationRecord,
  ModelConfig,
  ProviderConfig,
  ProviderPublic,
  Settings,
} from '../shared/types'

// ─────────────────────────── 连接单例 ───────────────────────────

interface DbHolder {
  __aiChatDb?: Database.Database
}
const holder = globalThis as unknown as DbHolder

function resolveDbPath(): string {
  const raw = process.env.DB_PATH || 'data/app.db'
  return resolve(process.cwd(), raw)
}

function openDb(): Database.Database {
  const path = resolveDbPath()
  mkdirSync(dirname(path), { recursive: true })
  const db = new Database(path)
  db.pragma('journal_mode = WAL')
  db.exec(`
    CREATE TABLE IF NOT EXISTS providers (
      id TEXT PRIMARY KEY,
      name TEXT NOT NULL,
      protocol TEXT NOT NULL,
      base_url TEXT NOT NULL,
      api_key TEXT NOT NULL DEFAULT '',
      models TEXT NOT NULL DEFAULT '[]',
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL
    );
    CREATE TABLE IF NOT EXISTS settings (
      key TEXT PRIMARY KEY,
      value TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS conversations (
      id TEXT PRIMARY KEY,
      title TEXT NOT NULL DEFAULT '',
      model TEXT NOT NULL DEFAULT '',
      provider TEXT NOT NULL DEFAULT '',
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL
    );
    CREATE TABLE IF NOT EXISTS messages (
      id TEXT PRIMARY KEY,
      conversation_id TEXT NOT NULL,
      seq INTEGER NOT NULL,
      role TEXT NOT NULL,
      content TEXT NOT NULL DEFAULT '',
      reasoning TEXT,
      attachments TEXT,
      status TEXT NOT NULL DEFAULT 'done',
      error TEXT,
      model TEXT,
      provider_id TEXT,
      usage TEXT,
      metrics TEXT,
      sources TEXT,
      created_at INTEGER NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_messages_conv_seq ON messages (conversation_id, seq);
    CREATE TABLE IF NOT EXISTS generations (
      id TEXT PRIMARY KEY,
      conversation_id TEXT,
      message_id TEXT,
      provider_id TEXT NOT NULL,
      provider_name TEXT NOT NULL,
      protocol TEXT NOT NULL,
      model TEXT NOT NULL,
      status TEXT NOT NULL,
      ttft_ms INTEGER,
      total_ms INTEGER,
      gen_ms INTEGER,
      prompt_tokens INTEGER,
      completion_tokens INTEGER,
      tokens_per_sec REAL,
      estimated INTEGER NOT NULL DEFAULT 0,
      error TEXT,
      server_ttft_ms INTEGER,
      created_at INTEGER NOT NULL
    );
  `)
  // 轻量迁移：旧库没有 sources 列（联网搜索引用来源）时补上
  const messageCols = db.prepare('PRAGMA table_info(messages)').all() as Array<{ name: string }>
  if (!messageCols.some(c => c.name === 'sources')) {
    db.exec('ALTER TABLE messages ADD COLUMN sources TEXT')
  }
  return db
}

export function useDb(): Database.Database {
  if (!holder.__aiChatDb) holder.__aiChatDb = openDb()
  return holder.__aiChatDb
}

// ─────────────────────────── providers ───────────────────────────

interface ProviderRow {
  id: string
  name: string
  protocol: 'openai' | 'anthropic'
  base_url: string
  api_key: string
  models: string
  created_at: number
  updated_at: number
}

export function providerKeyHint(apiKey: string): string {
  if (!apiKey) return ''
  if (apiKey.length <= 8) return '••••••'
  return `${apiKey.slice(0, 3)}…${apiKey.slice(-4)}`
}

export function toProviderPublic(row: ProviderConfig): ProviderPublic {
  return {
    id: row.id,
    name: row.name,
    protocol: row.protocol,
    baseURL: row.baseURL,
    keyHint: providerKeyHint(row.apiKey),
    hasKey: Boolean(row.apiKey),
    models: row.models,
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
  }
}

function fromProviderRow(row: ProviderRow): ProviderConfig {
  let models: ModelConfig[] = []
  try {
    models = JSON.parse(row.models) as ModelConfig[]
  } catch {
    models = []
  }
  return {
    id: row.id,
    name: row.name,
    protocol: row.protocol,
    baseURL: row.base_url,
    apiKey: row.api_key,
    models,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  }
}

export function listProviders(): ProviderConfig[] {
  const rows = useDb().prepare('SELECT * FROM providers ORDER BY created_at ASC').all() as ProviderRow[]
  return rows.map(fromProviderRow)
}

export function getProvider(id: string): ProviderConfig | null {
  const row = useDb().prepare('SELECT * FROM providers WHERE id = ?').get(id) as ProviderRow | undefined
  return row ? fromProviderRow(row) : null
}

export function insertProvider(p: ProviderConfig): void {
  useDb().prepare(
    `INSERT INTO providers (id, name, protocol, base_url, api_key, models, created_at, updated_at)
     VALUES (@id, @name, @protocol, @baseURL, @apiKey, @models, @createdAt, @updatedAt)`,
  ).run({
    id: p.id,
    name: p.name,
    protocol: p.protocol,
    baseURL: p.baseURL,
    apiKey: p.apiKey,
    models: JSON.stringify(p.models),
    createdAt: p.createdAt,
    updatedAt: p.updatedAt,
  })
}

export function updateProvider(p: ProviderConfig): void {
  useDb().prepare(
    `UPDATE providers SET name=@name, protocol=@protocol, base_url=@baseURL, api_key=@apiKey,
       models=@models, updated_at=@updatedAt WHERE id=@id`,
  ).run({
    id: p.id,
    name: p.name,
    protocol: p.protocol,
    baseURL: p.baseURL,
    apiKey: p.apiKey,
    models: JSON.stringify(p.models),
    updatedAt: p.updatedAt,
  })
}

export function deleteProvider(id: string): void {
  useDb().prepare('DELETE FROM providers WHERE id = ?').run(id)
}

// ─────────────────────────── settings ───────────────────────────

export const DEFAULT_SETTINGS: Settings = {
  activeProviderId: '',
  activeModelId: '',
  renderMode: 'smooth',
  webSearch: false,
  stt: { providerId: '', model: 'whisper-1', language: 'zh' },
  tts: { providerId: '', model: 'tts-1', voice: 'alloy', autoRead: false },
}

export function getSettings(): Settings {
  const rows = useDb().prepare('SELECT key, value FROM settings').all() as Array<{ key: string; value: string }>
  const stored: Record<string, unknown> = {}
  for (const r of rows) {
    try {
      stored[r.key] = JSON.parse(r.value)
    } catch {
      // ignore corrupt row
    }
  }
  return {
    ...DEFAULT_SETTINGS,
    ...stored,
    stt: { ...DEFAULT_SETTINGS.stt, ...(stored.stt as object | undefined) },
    tts: { ...DEFAULT_SETTINGS.tts, ...(stored.tts as object | undefined) },
  } as Settings
}

/** 白名单合并：只接受 Settings 的已知字段 */
export function saveSettings(patch: Partial<Settings>): Settings {
  const current = getSettings()
  const next: Settings = {
    ...current,
    ...(typeof patch.activeProviderId === 'string' ? { activeProviderId: patch.activeProviderId } : {}),
    ...(typeof patch.activeModelId === 'string' ? { activeModelId: patch.activeModelId } : {}),
    ...(patch.renderMode === 'raw' || patch.renderMode === 'smooth' ? { renderMode: patch.renderMode } : {}),
    ...(typeof patch.webSearch === 'boolean' ? { webSearch: patch.webSearch } : {}),
    ...(patch.stt ? { stt: { ...current.stt, ...patch.stt } } : {}),
    ...(patch.tts ? { tts: { ...current.tts, ...patch.tts } } : {}),
  }
  const stmt = useDb().prepare(
    'INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value',
  )
  const tx = useDb().transaction(() => {
    stmt.run('activeProviderId', JSON.stringify(next.activeProviderId))
    stmt.run('activeModelId', JSON.stringify(next.activeModelId))
    stmt.run('renderMode', JSON.stringify(next.renderMode))
    stmt.run('webSearch', JSON.stringify(next.webSearch))
    stmt.run('stt', JSON.stringify(next.stt))
    stmt.run('tts', JSON.stringify(next.tts))
  })
  tx()
  return next
}

// ─────────────────────────── conversations ───────────────────────────

interface ConversationRow {
  id: string
  title: string
  model: string
  provider: string
  created_at: number
  updated_at: number
}

interface MessageRow {
  id: string
  conversation_id: string
  seq: number
  role: 'user' | 'assistant'
  content: string
  reasoning: string | null
  attachments: string | null
  status: ChatMessage['status']
  error: string | null
  model: string | null
  provider_id: string | null
  usage: string | null
  metrics: string | null
  sources: string | null
  created_at: number
}

function fromMessageRow(r: MessageRow): ChatMessage {
  return {
    id: r.id,
    role: r.role,
    text: r.content,
    reasoning: r.reasoning ?? undefined,
    attachments: r.attachments ? (JSON.parse(r.attachments) as ChatMessage['attachments']) : undefined,
    status: r.status,
    error: r.error ?? undefined,
    model: r.model ?? undefined,
    providerId: r.provider_id ?? undefined,
    usage: r.usage ? (JSON.parse(r.usage) as ChatMessage['usage']) : undefined,
    metrics: r.metrics ? (JSON.parse(r.metrics) as ChatMessage['metrics']) : undefined,
    sources: r.sources ? (JSON.parse(r.sources) as ChatMessage['sources']) : undefined,
    createdAt: r.created_at,
  }
}

export function listConversations(q = ''): ConversationSummary[] {
  const db = useDb()
  const like = `%${q.replace(/[%_]/g, m => '\\' + m)}%`
  const rows = db
    .prepare(
      `SELECT c.id, c.title, c.model, c.provider, c.created_at, c.updated_at,
              (SELECT COUNT(*) FROM messages m WHERE m.conversation_id = c.id) AS message_count
       FROM conversations c
       ${q ? "WHERE c.title LIKE ? ESCAPE '\\'" : ''}
       ORDER BY c.updated_at DESC
       LIMIT 200`,
    )
    .all(...(q ? [like] : [])) as Array<ConversationRow & { message_count: number }>
  return rows.map(r => ({
    id: r.id,
    title: r.title,
    model: r.model,
    provider: r.provider,
    messageCount: r.message_count,
    createdAt: r.created_at,
    updatedAt: r.updated_at,
  }))
}

export function getConversation(id: string): Conversation | null {
  const db = useDb()
  const row = db.prepare('SELECT * FROM conversations WHERE id = ?').get(id) as ConversationRow | undefined
  if (!row) return null
  const msgs = db
    .prepare('SELECT * FROM messages WHERE conversation_id = ? ORDER BY seq ASC')
    .all(id) as MessageRow[]
  return {
    id: row.id,
    title: row.title,
    model: row.model,
    provider: row.provider,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    messages: msgs.map((m) => {
      const msg = fromMessageRow(m)
      // 上次页面关闭时仍在流式输出的消息，在加载时标记为 interrupted
      if (msg.status === 'streaming') msg.status = 'interrupted'
      return msg
    }),
  }
}

function deriveTitle(conv: Conversation): string {
  if (conv.title?.trim()) return conv.title.trim().slice(0, 80)
  const firstUser = conv.messages.find(m => m.role === 'user')
  const text = firstUser?.text?.trim() || firstUser?.attachments?.[0]?.name || '新对话'
  return text.replace(/\s+/g, ' ').slice(0, 30)
}

/** 整条会话 upsert（含消息列表）：前端在每次生成结束后调用 */
export function upsertConversation(conv: Conversation): Conversation {
  const db = useDb()
  const now = Date.now()
  const title = deriveTitle(conv)
  const tx = db.transaction(() => {
    db.prepare(
      `INSERT INTO conversations (id, title, model, provider, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?)
       ON CONFLICT(id) DO UPDATE SET title=excluded.title, model=excluded.model,
         provider=excluded.provider, updated_at=excluded.updated_at`,
    ).run(conv.id, title, conv.model, conv.provider, conv.createdAt || now, conv.updatedAt || now)

    db.prepare('DELETE FROM messages WHERE conversation_id = ?').run(conv.id)
    const ins = db.prepare(
      `INSERT INTO messages (id, conversation_id, seq, role, content, reasoning, attachments, status,
         error, model, provider_id, usage, metrics, sources, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    )
    conv.messages.forEach((m, i) => {
      ins.run(
        m.id,
        conv.id,
        i,
        m.role,
        m.text ?? '',
        m.reasoning ?? null,
        m.attachments?.length ? JSON.stringify(m.attachments) : null,
        m.status,
        m.error ?? null,
        m.model ?? null,
        m.providerId ?? null,
        m.usage ? JSON.stringify(m.usage) : null,
        m.metrics ? JSON.stringify(m.metrics) : null,
        m.sources?.length ? JSON.stringify(m.sources) : null,
        m.createdAt || now,
      )
    })
  })
  tx()
  return { ...conv, title }
}

export function deleteConversation(id: string): void {
  const db = useDb()
  db.transaction(() => {
    db.prepare('DELETE FROM messages WHERE conversation_id = ?').run(id)
    db.prepare('DELETE FROM conversations WHERE id = ?').run(id)
  })()
}

// ─────────────────────────── generations（埋点） ───────────────────────────

export function insertGeneration(r: GenerationRecord): void {
  useDb().prepare(
    `INSERT INTO generations (id, conversation_id, message_id, provider_id, provider_name, protocol, model,
       status, ttft_ms, total_ms, gen_ms, prompt_tokens, completion_tokens, tokens_per_sec, estimated, error,
       server_ttft_ms, created_at)
     VALUES (@id, @conversationId, @messageId, @providerId, @providerName, @protocol, @model,
       @status, @ttftMs, @totalMs, @genMs, @promptTokens, @completionTokens, @tokensPerSec, @estimated, @error,
       @serverTtftMs, @createdAt)`,
  ).run({
    id: r.id,
    conversationId: r.conversationId ?? null,
    messageId: r.messageId ?? null,
    providerId: r.providerId,
    providerName: r.providerName,
    protocol: r.protocol,
    model: r.model,
    status: r.status,
    ttftMs: r.ttftMs ?? null,
    totalMs: r.totalMs ?? null,
    genMs: r.genMs ?? null,
    promptTokens: r.promptTokens ?? null,
    completionTokens: r.completionTokens ?? null,
    tokensPerSec: r.tokensPerSec ?? null,
    estimated: r.estimated ? 1 : 0,
    error: r.error ?? null,
    serverTtftMs: r.serverTtftMs ?? null,
    createdAt: r.createdAt,
  })
}

interface GenerationRow {
  id: string
  conversation_id: string | null
  message_id: string | null
  provider_id: string
  provider_name: string
  protocol: 'openai' | 'anthropic'
  model: string
  status: GenerationRecord['status']
  ttft_ms: number | null
  total_ms: number | null
  gen_ms: number | null
  prompt_tokens: number | null
  completion_tokens: number | null
  tokens_per_sec: number | null
  estimated: number
  error: string | null
  server_ttft_ms: number | null
  created_at: number
}

function fromGenerationRow(r: GenerationRow): GenerationRecord {
  return {
    id: r.id,
    conversationId: r.conversation_id ?? undefined,
    messageId: r.message_id ?? undefined,
    providerId: r.provider_id,
    providerName: r.provider_name,
    protocol: r.protocol,
    model: r.model,
    status: r.status,
    ttftMs: r.ttft_ms,
    totalMs: r.total_ms,
    genMs: r.gen_ms,
    promptTokens: r.prompt_tokens,
    completionTokens: r.completion_tokens,
    tokensPerSec: r.tokens_per_sec,
    estimated: Boolean(r.estimated),
    error: r.error,
    serverTtftMs: r.server_ttft_ms,
    createdAt: r.created_at,
  }
}

export interface GenerationQuery {
  page?: number
  pageSize?: number
  status?: string
  providerId?: string
  model?: string
}

export function listGenerations(q: GenerationQuery = {}): { items: GenerationRecord[]; total: number } {
  const db = useDb()
  const where: string[] = []
  const params: unknown[] = []
  if (q.status) {
    where.push('status = ?')
    params.push(q.status)
  }
  if (q.providerId) {
    where.push('provider_id = ?')
    params.push(q.providerId)
  }
  if (q.model) {
    where.push('model LIKE ?')
    params.push(`%${q.model}%`)
  }
  const whereSql = where.length ? `WHERE ${where.join(' AND ')}` : ''
  const pageSize = Math.min(Math.max(q.pageSize ?? 20, 1), 100)
  const page = Math.max(q.page ?? 1, 1)
  const total = (db.prepare(`SELECT COUNT(*) AS c FROM generations ${whereSql}`).get(...params) as { c: number }).c
  const rows = db
    .prepare(`SELECT * FROM generations ${whereSql} ORDER BY created_at DESC LIMIT ? OFFSET ?`)
    .all(...params, pageSize, (page - 1) * pageSize) as GenerationRow[]
  return { items: rows.map(fromGenerationRow), total }
}

export function getOverview() {
  const db = useDb()
  const convCount = (db.prepare('SELECT COUNT(*) AS c FROM conversations').get() as { c: number }).c
  const msgCount = (db.prepare('SELECT COUNT(*) AS c FROM messages').get() as { c: number }).c
  const agg = db
    .prepare(
      `SELECT COUNT(*) AS total,
              COALESCE(SUM(prompt_tokens), 0) AS prompt_tokens,
              COALESCE(SUM(completion_tokens), 0) AS completion_tokens,
              SUM(CASE WHEN status = 'error' THEN 1 ELSE 0 END) AS errors,
              SUM(CASE WHEN status = 'aborted' THEN 1 ELSE 0 END) AS aborted,
              AVG(tokens_per_sec) AS avg_tps
       FROM generations`,
    )
    .get() as {
    total: number
    prompt_tokens: number
    completion_tokens: number
    errors: number
    aborted: number
    avg_tps: number | null
  }
  const ttfts = (
    db.prepare('SELECT ttft_ms FROM generations WHERE ttft_ms IS NOT NULL ORDER BY ttft_ms ASC').all() as Array<{
      ttft_ms: number
    }>
  ).map(r => r.ttft_ms)
  const percentile = (arr: number[], p: number): number | null => {
    if (!arr.length) return null
    const idx = Math.min(arr.length - 1, Math.max(0, Math.ceil((p / 100) * arr.length) - 1))
    return arr[idx] ?? null
  }
  const avgTtft = ttfts.length ? ttfts.reduce((a, b) => a + b, 0) / ttfts.length : null
  return {
    totals: {
      conversations: convCount,
      messages: msgCount,
      generations: agg.total,
      promptTokens: agg.prompt_tokens,
      completionTokens: agg.completion_tokens,
      errors: agg.errors,
      aborted: agg.aborted,
    },
    latency: {
      avgTtftMs: avgTtft != null ? Math.round(avgTtft) : null,
      p50TtftMs: percentile(ttfts, 50),
      p95TtftMs: percentile(ttfts, 95),
      avgTokensPerSec: agg.avg_tps != null ? Number(agg.avg_tps.toFixed(1)) : null,
      errorRate: agg.total ? Number((agg.errors / agg.total).toFixed(3)) : null,
    },
    recent: listGenerations({ page: 1, pageSize: 10 }).items,
  }
}
