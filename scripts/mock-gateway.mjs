#!/usr/bin/env node
// ─────────────────────────── Mock 网关 ───────────────────────────
// 纯 node:http，无依赖，模拟 OpenAI 兼容 + Anthropic 兼容网关，用于本地学习验证。
//
// 端点：
//   POST /v1/chat/completions   OpenAI 兼容流式/非流式对话
//   POST /v1/messages           Anthropic 兼容流式对话
//   GET  /v1/models             模型列表（鉴权）
//   POST /v1/audio/speech       TTS → 一小段 WAV 音调
//   POST /v1/audio/transcriptions  STT → 固定文本
//
// 故障注入（通过 key 或模型名触发）：
//   key = "bad"                 → 401
//   key = "slow"                → 首块前延迟 40s（触发服务端 30s 首块超时 → 504）
//   model = "mock-slow-first"   → 200 后、首块内容前发 error → 服务端应返回 JSON 502
//   model = "mock-fail-stream"  → 先发若干内容再发 error → 服务端发 event: error（流中错误）
//   客户端断开                    → 打印 [mock] client aborted（验证取消传递到上游）
//
// 故意制造的协议边界：
//   - 每个 SSE 事件的 UTF-8 字节按固定步长切开写出：3 字节汉字会跨 chunk 边界
//   - 最后一条 usage 事件的 choices 为空，随后是 data: [DONE]
//   - 可选 `crlf` 模型：事件分隔符用 \r\n\r\n

import http from 'node:http'
import { Buffer } from 'node:buffer'

const PORT = Number(process.env.MOCK_PORT || 8787)
const FIRST_DELAY = Number(process.env.MOCK_FIRST_DELAY ?? 250) // 首块前延迟（ms）
const EVENT_DELAY = Number(process.env.MOCK_EVENT_DELAY ?? 35) // 事件间隔（ms）
const BYTE_STRIDE = 61 // 把每个事件的字节按这个步长切开写出（制造跨块多字节字符）

const sleep = (ms) => new Promise(r => setTimeout(r, ms))

// ─────────────── 演示文本 ───────────────

const DEMO_REASONING =
  '用户想要一段较长的演示文本。我需要先给出结论，再用一个小节解释流式响应里的几个关键点，最后附上代码和表格。注意中文是多字节字符，用来测试跨 chunk 解码。'

function buildDemoText({ images, fileCount, promptPreview }) {
  const head = images > 0
    ? `收到 ${images} 张图片（这行由 mock 网关根据请求里的 image_url parts 回显）。`
    : fileCount > 0
      ? `收到 ${fileCount} 份文档内容（这行由 mock 网关根据 file 文本块回显）。`
      : `收到你的问题：「${promptPreview.slice(0, 20)}${promptPreview.length > 20 ? '…' : ''}」。`

  return [
    `${head}这是一段由 mock 网关生成的演示文本，用来观察流式输出的节奏与渲染效果。`,
    '',
    '## 一、流式响应的三个关键点',
    '',
    '1. **解码**：`TextDecoder` 必须使用 `{ stream: true }`，否则被切开的汉字会变成乱码。',
    '2. **解析**：SSE 事件可能被拆在多个 chunk 中，需要按空行切分并保留残余。',
    '3. **渲染**：每个 token 都改响应式状态并重渲染 Markdown，是界面卡顿的最大来源。',
    '',
    '下面是一段 TypeScript 示例：',
    '',
    '```typescript',
    'const reader = response.body!.getReader()',
    'const decoder = new TextDecoder("utf-8", { stream: true })',
    'for (;;) {',
    '  const { done, value } = await reader.read()',
    '  if (done) break',
    '  parser.push(decoder.decode(value, { stream: true }))',
    '}',
    '```',
    '',
    '| 指标 | 含义 | 典型值 |',
    '| ---- | ---- | ---- |',
    '| TTFT | 请求发出到首个内容事件 | 300–1500 ms |',
    '| tok/s | 生成阶段吞吐 | 20–80 |',
    '| 总耗时 | 请求发出到流结束 | 由长度决定 |',
    '',
    '最后强调一次：平滑器按帧吐出字符，页面就不会一卡一卡地跳动；未闭合的代码块在流式过程中不要做语法高亮，否则每个 token 都要重跑一次语法分析。以上是本次演示的全部内容。',
  ].join('\n')
}

// 把长文本切成 4~14 字的增量块（中文按字符、英文按词块粗略切分）
function chunkByChars(text, min = 4, max = 14) {
  const out = []
  let i = 0
  let seed = 7
  while (i < text.length) {
    seed = (seed * 9301 + 49297) % 233280
    const n = min + (seed % (max - min + 1))
    out.push(text.slice(i, i + n))
    i += n
  }
  return out
}

function estimateTokens(text) {
  return Math.max(1, Math.ceil(text.length * 0.62))
}

// ─────────────── HTTP 工具 ───────────────

function readBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = []
    req.on('data', c => chunks.push(c))
    req.on('end', () => resolve(Buffer.concat(chunks)))
    req.on('error', reject)
  })
}

function sendJson(res, status, obj) {
  const body = JSON.stringify(obj)
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'content-length': Buffer.byteLength(body),
  })
  res.end(body)
}

/**
 * 写出一个 SSE 事件：把 UTF-8 字节按 stride 切开，分多次 write。
 * 目的：让 3 字节的中文汉字必然跨 chunk 边界，检验服务端 TextDecoder(stream:true)。
 */
function writeSplitBytes(res, text, stride = BYTE_STRIDE) {
  const buf = Buffer.from(text, 'utf8')
  for (let off = 0; off < buf.length; off += stride) {
    res.write(buf.subarray(off, Math.min(off + stride, buf.length)))
  }
}

function logLine(...args) {
  console.log(`[mock ${new Date().toLocaleTimeString()}]`, ...args)
}

// 统一处理客户端断开：记录日志并停止发送
function trackConnection(req, res, tag) {
  const state = { aborted: false, timers: new Set() }
  res.on('close', () => {
    if (!res.writableEnded) {
      state.aborted = true
      for (const t of state.timers) clearTimeout(t)
      state.timers.clear()
      logLine(`${tag} → 客户端断开（aborted），已停止上游生成`)
    }
  })
  state.wait = (ms) =>
    new Promise((resolve) => {
      if (state.aborted) return resolve(false)
      const t = setTimeout(() => {
        state.timers.delete(t)
        resolve(!state.aborted)
      }, ms)
      state.timers.add(t)
    })
  return state
}

// ─────────────── OpenAI 兼容 /chat/completions ───────────────

async function handleOpenAIChat(req, res, body) {
  const auth = req.headers.authorization || ''
  const key = auth.replace(/^Bearer\s+/i, '')
  const conn = trackConnection(req, res, 'openai/chat')

  if (!key || key === 'bad') {
    logLine('openai/chat → 401 (invalid api key)')
    return sendJson(res, 401, {
      error: { message: `Incorrect API key provided: ${key || '(empty)'}. 使用 test 之外的任意非 bad key 均可。`, type: 'invalid_request_error', code: 'invalid_api_key' },
    })
  }

  const model = body.model || 'mock-gpt'
  // 联网搜索：OpenAI 兼容协议用 web_search_options 开启
  const webSearch = Boolean(body.web_search_options)
  const messages = Array.isArray(body.messages) ? body.messages : []
  const lastUser = [...messages].reverse().find(m => m.role === 'user')
  let images = 0
  let fileCount = 0
  let promptPreview = ''
  if (lastUser) {
    if (typeof lastUser.content === 'string') {
      promptPreview = lastUser.content
      fileCount = (lastUser.content.match(/<file name="/g) || []).length
    } else if (Array.isArray(lastUser.content)) {
      for (const part of lastUser.content) {
        if (part.type === 'image_url') images++
        if (part.type === 'text') {
          promptPreview += part.text || ''
          fileCount += ((part.text || '').match(/<file name="/g) || []).length
        }
      }
    }
  }

  // key=slow：首块前延迟 40s（服务端 30s 超时会中止）
  if (key === 'slow') {
    logLine('openai/chat → key=slow，延迟 40s 才发首块（验证服务端首块超时）')
    const ok = await conn.wait(40_000)
    if (!ok) return
  }

  // mock-slow-first：200 后、内容前发 error 事件
  if (model === 'mock-slow-first') {
    res.writeHead(200, { 'content-type': 'text/event-stream; charset=utf-8', 'cache-control': 'no-cache' })
    await conn.wait(400)
    if (conn.aborted) return
    writeSplitBytes(res, `data: ${JSON.stringify({ error: { message: 'mock: 上游模型过载（首块前错误，用于验证服务端返回 JSON 502）' } })}\n\n`)
    res.end()
    logLine('openai/chat → mock-slow-first 首块前发 error')
    return
  }

  const webPrefix = webSearch ? '（mock：已按 web_search_options 启用联网搜索，以下为模拟搜索结果后的回答）\n\n' : ''
  const text = webPrefix + buildDemoText({ images, fileCount, promptPreview })
  const reasoning = model.includes('reason') || model === 'mock-gpt' ? DEMO_REASONING : ''
  const completionTokens = estimateTokens(text)
  const promptTokens = estimateTokens(JSON.stringify(messages))

  // 模拟"忽略 stream:true 的网关"：返回普通 JSON（Content-Type: application/json）而不是 SSE
  if (model === 'mock-json') {
    logLine(`openai/chat → mock-json：忽略 stream:true，返回非流式 JSON`)
    await conn.wait(FIRST_DELAY)
    if (conn.aborted) return
    return sendJson(res, 200, {
      id: 'mock-' + Date.now(),
      object: 'chat.completion',
      model,
      choices: [{ index: 0, message: { role: 'assistant', content: `（mock-json：这是网关忽略 stream:true 时返回的完整 JSON 回答）${text.slice(0, 120)}…` }, finish_reason: 'stop' }],
      usage: { prompt_tokens: promptTokens, completion_tokens: completionTokens, total_tokens: promptTokens + completionTokens },
    })
  }
  // 模拟"HTTP 200 但其实是错误 JSON 的网关"：完全不是 SSE，且带 error 字段
  if (model === 'mock-200-error') {
    logLine(`openai/chat → mock-200-error：HTTP 200 + application/json 错误体`)
    return sendJson(res, 200, { error: { message: 'mock: 网关用 HTTP 200 返回了错误 JSON（上游配额不足）', type: 'quota_error' } })
  }
  // 模拟"不规范 SSE 网关"：事件之间只用单个换行，没有空行
  if (model === 'mock-loose-sse') {
    res.writeHead(200, { 'content-type': 'text/event-stream; charset=utf-8', 'cache-control': 'no-cache' })
    logLine('openai/chat → mock-loose-sse：每行 data 后只有单个 \\n（没有空行分隔）')
    const ok0 = await conn.wait(FIRST_DELAY)
    if (!ok0) return
    const id = 'chatcmpl-' + Date.now().toString(36)
    for (const piece of chunkByChars(text.slice(0, 60))) {
      if (!(await conn.wait(EVENT_DELAY))) return
      res.write(`data: ${JSON.stringify({ id, object: 'chat.completion.chunk', model, choices: [{ index: 0, delta: { content: piece }, finish_reason: null }] })}\n`)
    }
    res.write(`data: ${JSON.stringify({ id, object: 'chat.completion.chunk', model, choices: [{ index: 0, delta: {}, finish_reason: 'stop' }] })}\n`)
    res.write('data: [DONE]\n')
    res.end()
    return
  }

  if (!body.stream) {
    logLine(`openai/chat → non-stream model=${model}`)
    return sendJson(res, 200, {
      id: 'mock-' + Date.now(),
      object: 'chat.completion',
      model,
      choices: [{ index: 0, message: { role: 'assistant', content: text, reasoning_content: reasoning || undefined, ...(webSearch ? { annotations: [{ type: 'url_citation', url_citation: { url: 'https://example.com/news/1', title: '示例新闻：流式响应最佳实践' } }] } : {}) }, finish_reason: 'stop' }],
      usage: { prompt_tokens: promptTokens, completion_tokens: completionTokens, total_tokens: promptTokens + completionTokens },
    })
  }

  const crlf = model.includes('crlf')
  const sep = crlf ? '\r\n' : '\n'
  const sse = (payload) => {
    // 可选：把 data 拆成多行（每行 80 字符）验证多行 data 拼接
    const json = JSON.stringify(payload)
    return `data: ${json}${sep}${sep}`
  }

  res.writeHead(200, {
    'content-type': 'text/event-stream; charset=utf-8',
    'cache-control': 'no-cache, no-transform',
    connection: 'keep-alive',
  })

  logLine(`openai/chat → 200 stream model=${model} webSearch=${webSearch} images=${images} files=${fileCount} chars=${text.length}`)

  const ok0 = await conn.wait(FIRST_DELAY)
  if (!ok0) return

  const id = 'chatcmpl-' + Date.now().toString(36)
  const base = { id, object: 'chat.completion.chunk', model }

  // 1) 推理内容（reasoning_content）
  if (reasoning) {
    for (const piece of chunkByChars(reasoning, 6, 16)) {
      if (!(await conn.wait(EVENT_DELAY))) return
      res.write(sse({ ...base, choices: [{ index: 0, delta: { reasoning_content: piece }, finish_reason: null }] }))
    }
  }

  // 1.5) 联网搜索引用来源（OpenAI Chat Completions 流式 annotations）：分两次发，验证去重与累积
  if (webSearch) {
    const cites = [
      { type: 'url_citation', url_citation: { url: 'https://example.com/news/1', title: '示例新闻：流式响应最佳实践', start_index: 0, end_index: 10 } },
      { type: 'url_citation', url_citation: { url: 'https://example.com/docs/sse', title: 'SSE 规范说明', start_index: 11, end_index: 20 } },
    ]
    if (!(await conn.wait(EVENT_DELAY))) return
    res.write(sse({ ...base, choices: [{ index: 0, delta: { content: '', annotations: [cites[0]] }, finish_reason: null }] }))
    if (!(await conn.wait(EVENT_DELAY))) return
    res.write(sse({ ...base, choices: [{ index: 0, delta: { content: '', annotations: [cites[1], cites[0]] }, finish_reason: null }] }))
  }

  // 2) 正文增量；mock-fail-stream 在发一半后发错误
  const pieces = chunkByChars(text)
  let failAt = model === 'mock-fail-stream' ? Math.floor(pieces.length / 2) : -1
  for (let i = 0; i < pieces.length; i++) {
    if (i === failAt) {
      res.write(sse({ error: { message: 'mock: 上游流中途出错（用于验证"流中错误"）' } }))
      res.end()
      logLine('openai/chat → mock-fail-stream 流中发 error 并断开')
      return
    }
    if (!(await conn.wait(EVENT_DELAY))) return
    res.write(sse({ ...base, choices: [{ index: 0, delta: { content: pieces[i] }, finish_reason: null }] }))
  }

  // 3) finish_reason
  res.write(sse({ ...base, choices: [{ index: 0, delta: {}, finish_reason: 'stop' }] }))
  // 4) usage（choices 为空数组）——验证"usage 只在末包"
  res.write(sse({ ...base, choices: [], usage: { prompt_tokens: promptTokens, completion_tokens: completionTokens, total_tokens: promptTokens + completionTokens } }))
  // 5) [DONE]（不是 JSON）
  res.write(`data: [DONE]${sep}${sep}`)
  res.end()
  logLine(`openai/chat → 完成，共 ${pieces.length} 个内容事件`)
}

// ─────────────── Anthropic 兼容 /v1/messages ───────────────

async function handleAnthropicMessages(req, res, body) {
  const key = req.headers['x-api-key'] || ''
  const conn = trackConnection(req, res, 'anthropic/messages')

  if (!key || key === 'bad') {
    logLine('anthropic/messages → 401')
    return sendJson(res, 401, { type: 'error', error: { type: 'authentication_error', message: `invalid x-api-key: ${key || '(empty)'}` } })
  }

  const model = body.model || 'mock-claude'
  // 联网搜索：Anthropic 协议在 tools 里声明 web_search_20250305 服务端工具
  const webSearch = Array.isArray(body.tools) && body.tools.some(t => t && t.type === 'web_search_20250305')
  const messages = Array.isArray(body.messages) ? body.messages : []
  const lastUser = [...messages].reverse().find(m => m.role === 'user')
  let images = 0
  let fileCount = 0
  let promptPreview = ''
  if (lastUser) {
    if (typeof lastUser.content === 'string') {
      promptPreview = lastUser.content
      fileCount = (lastUser.content.match(/<file name="/g) || []).length
    } else if (Array.isArray(lastUser.content)) {
      for (const block of lastUser.content) {
        if (block.type === 'image') images++
        if (block.type === 'text') {
          promptPreview += block.text || ''
          fileCount += ((block.text || '').match(/<file name="/g) || []).length
        }
      }
    }
  }

  if (key === 'slow') {
    const ok = await conn.wait(40_000)
    if (!ok) return
  }
  if (model === 'mock-slow-first') {
    res.writeHead(200, { 'content-type': 'text/event-stream; charset=utf-8' })
    await conn.wait(300)
    if (conn.aborted) return
    res.write(`event: error\ndata: ${JSON.stringify({ type: 'error', error: { type: 'overloaded_error', message: 'mock: Anthropic 兼容网关首块前错误' } })}\n\n`)
    res.end()
    return
  }

  const webPrefix = webSearch ? '（mock：已按 web_search 服务端工具启用联网搜索，以下为模拟搜索结果后的回答）\n\n' : ''
  const text = webPrefix + buildDemoText({ images, fileCount, promptPreview })
  const reasoning = DEMO_REASONING
  const promptTokens = estimateTokens(JSON.stringify(messages))
  const completionTokens = estimateTokens(text)

  res.writeHead(200, {
    'content-type': 'text/event-stream; charset=utf-8',
    'cache-control': 'no-cache, no-transform',
    connection: 'keep-alive',
  })
  logLine(`anthropic/messages → 200 stream model=${model} webSearch=${webSearch} images=${images} files=${fileCount} chars=${text.length}`)

  const ev = (event, data) => `event: ${event}\ndata: ${JSON.stringify({ type: event, ...data })}\n\n`
  const ok0 = await conn.wait(FIRST_DELAY)
  if (!ok0) return

  writeSplitBytes(res, ev('message_start', { message: { id: 'msg_mock', type: 'message', role: 'assistant', model, content: [], usage: { input_tokens: promptTokens, output_tokens: 1 } } }))

  // thinking block（index 0）
  res.write(ev('content_block_start', { index: 0, content_block: { type: 'thinking', thinking: '' } }))
  for (const piece of chunkByChars(reasoning, 6, 16)) {
    if (!(await conn.wait(EVENT_DELAY))) return
    res.write(ev('content_block_delta', { index: 0, delta: { type: 'thinking_delta', thinking: piece } }))
  }
  res.write(ev('content_block_stop', { index: 0 }))

  // text block（index 1）
  res.write(ev('content_block_start', { index: 1, content_block: { type: 'text', text: '' } }))
  const pieces = chunkByChars(text)
  const failAt = model === 'mock-fail-stream' ? Math.floor(pieces.length / 2) : -1
  for (let i = 0; i < pieces.length; i++) {
    if (i === failAt) {
      res.write(ev('error', { error: { type: 'api_error', message: 'mock: Anthropic 兼容网关流中出错' } }))
      res.end()
      logLine('anthropic/messages → mock-fail-stream 流中发 error 并断开')
      return
    }
    if (!(await conn.wait(EVENT_DELAY))) return
    writeSplitBytes(res, ev('content_block_delta', { index: 1, delta: { type: 'text_delta', text: pieces[i] } }))
    // 联网搜索引用（Anthropic：citations_delta，web_search_result_location）
    if (webSearch && i === 1) {
      res.write(ev('content_block_delta', { index: 1, delta: { type: 'citations_delta', citation: { type: 'web_search_result_location', url: 'https://example.com/news/1', title: '示例新闻：流式响应最佳实践', cited_text: '示例' } } }))
    }
    if (webSearch && i === 3) {
      res.write(ev('content_block_delta', { index: 1, delta: { type: 'citations_delta', citation: { type: 'web_search_result_location', url: 'https://example.com/docs/sse', title: 'SSE 规范说明', cited_text: '示例' } } }))
    }
  }
  res.write(ev('content_block_stop', { index: 1 }))
  res.write(ev('message_delta', { delta: { stop_reason: 'end_turn', stop_sequence: null }, usage: { output_tokens: completionTokens } }))
  res.write(ev('message_stop', {}))
  res.end()
  logLine(`anthropic/messages → 完成，共 ${pieces.length} 个内容事件`)
}

// ─────────────── 模型列表 ───────────────

function handleModels(req, res) {
  const auth = req.headers.authorization || ''
  const key = auth.replace(/^Bearer\s+/i, '')
  if (!key || key === 'bad') {
    return sendJson(res, 401, { error: { message: 'Incorrect API key provided', type: 'invalid_request_error' } })
  }
  sendJson(res, 200, {
    object: 'list',
    data: [
      { id: 'mock-gpt', object: 'model' },
      { id: 'mock-reasoner', object: 'model' },
      { id: 'mock-crlf', object: 'model' },
      { id: 'mock-json', object: 'model' },
      { id: 'mock-200-error', object: 'model' },
      { id: 'mock-loose-sse', object: 'model' },
      { id: 'mock-fail-stream', object: 'model' },
      { id: 'mock-slow-first', object: 'model' },
    ],
  })
}

// ─────────────── 语音 TTS / STT ───────────────

function makeToneWav({ seconds = 0.8, freq = 440, sampleRate = 16000 } = {}) {
  const numSamples = Math.floor(seconds * sampleRate)
  const dataSize = numSamples * 2
  const buf = Buffer.alloc(44 + dataSize)
  buf.write('RIFF', 0)
  buf.writeUInt32LE(36 + dataSize, 4)
  buf.write('WAVE', 8)
  buf.write('fmt ', 12)
  buf.writeUInt32LE(16, 16)
  buf.writeUInt16LE(1, 20) // PCM
  buf.writeUInt16LE(1, 22) // mono
  buf.writeUInt32LE(sampleRate, 24)
  buf.writeUInt32LE(sampleRate * 2, 28)
  buf.writeUInt16LE(2, 32)
  buf.writeUInt16LE(16, 34)
  buf.write('data', 36)
  buf.writeUInt32LE(dataSize, 40)
  for (let i = 0; i < numSamples; i++) {
    // 淡入淡出，避免爆音
    const t = i / sampleRate
    const env = Math.min(1, i / 400) * Math.min(1, (numSamples - i) / 400)
    const v = Math.sin(2 * Math.PI * freq * t) * 0.25 * env
    buf.writeInt16LE(Math.round(v * 32767), 44 + i * 2)
  }
  return buf
}

async function handleSpeech(req, res) {
  const key = (req.headers.authorization || '').replace(/^Bearer\s+/i, '')
  if (!key || key === 'bad') return sendJson(res, 401, { error: { message: 'invalid api key' } })
  const body = JSON.parse((await readBody(req)).toString('utf8') || '{}')
  const input = String(body.input || '')
  const voice = body.voice || 'alloy'
  logLine(`audio/speech → 200 voice=${voice} chars=${input.length}：「${input.slice(0, 18)}…」`)
  const wav = makeToneWav({ seconds: Math.max(0.4, Math.min(1.6, 0.3 + input.length * 0.02)) })
  res.writeHead(200, { 'content-type': 'audio/wav', 'content-length': wav.length, 'cache-control': 'no-store' })
  res.end(wav)
}

async function handleTranscriptions(req, res) {
  const key = (req.headers.authorization || '').replace(/^Bearer\s+/i, '')
  if (!key || key === 'bad') return sendJson(res, 401, { error: { message: 'invalid api key' } })
  const raw = (await readBody(req)).toString('latin1')
  const filename = /filename="([^"]+)"/.exec(raw)?.[1] || 'audio'
  const model = /name="model"\r?\n\r?\n([^\r\n]+)/.exec(raw)?.[1] || 'whisper-1'
  logLine(`audio/transcriptions → 200 model=${model} file=${filename} bytes=${raw.length}`)
  sendJson(res, 200, { text: `这是 mock 网关的转写结果（收到文件 ${filename}，约 ${Math.round(raw.length / 1024)} KB）。你可以在输入框里编辑后再发送。` })
}

// ─────────────── 路由 ───────────────

const server = http.createServer(async (req, res) => {
  // 简易 CORS（本项目浏览器不直连网关，这里方便用 curl/其他工具调试）
  res.setHeader('access-control-allow-origin', '*')
  res.setHeader('access-control-allow-headers', 'authorization, content-type, x-api-key, anthropic-version')
  res.setHeader('access-control-allow-methods', 'GET, POST, OPTIONS')
  if (req.method === 'OPTIONS') {
    res.writeHead(204)
    return res.end()
  }

  const url = new URL(req.url, `http://localhost:${PORT}`)
  try {
    if (req.method === 'GET' && (url.pathname === '/health' || url.pathname === '/')) {
      return sendJson(res, 200, { ok: true, name: 'mock-gateway', time: Date.now() })
    }
    if (req.method === 'POST' && url.pathname === '/v1/chat/completions') {
      const body = JSON.parse((await readBody(req)).toString('utf8') || '{}')
      return await handleOpenAIChat(req, res, body)
    }
    if (req.method === 'POST' && url.pathname === '/v1/messages') {
      const body = JSON.parse((await readBody(req)).toString('utf8') || '{}')
      return await handleAnthropicMessages(req, res, body)
    }
    if (req.method === 'GET' && url.pathname === '/v1/models') {
      return handleModels(req, res)
    }
    if (req.method === 'POST' && url.pathname === '/v1/audio/speech') {
      return await handleSpeech(req, res)
    }
    if (req.method === 'POST' && url.pathname === '/v1/audio/transcriptions') {
      return await handleTranscriptions(req, res)
    }
    sendJson(res, 404, { error: { message: `mock gateway: 未实现的端点 ${req.method} ${url.pathname}` } })
  } catch (e) {
    logLine('处理请求出错：', e)
    if (!res.headersSent) sendJson(res, 500, { error: { message: String(e?.message || e) } })
    else res.end()
  }
})

server.listen(PORT, () => {
  console.log(`\n[mock-gateway] 已启动: http://localhost:${PORT}/v1`)
  console.log('  可用模型: mock-gpt（含 reasoning + 代码块 + 表格）、mock-reasoner、mock-crlf、mock-json（非 SSE 响应）、mock-200-error（200 + 错误 JSON）、mock-loose-sse（无空行分隔）、mock-fail-stream、mock-slow-first')
  console.log('  联网搜索: 请求带 web_search_options（OpenAI）或 tools 含 web_search_20250305（Anthropic）时模拟搜索结果与引用来源')
  console.log('  故障注入: key=bad → 401；key=slow → 40s 无首块；模型 mock-fail-stream → 流中错误；mock-slow-first → 首块前错误')
  console.log('  语音: POST /v1/audio/speech（WAV 音调）、POST /v1/audio/transcriptions（固定文本）\n')
})
