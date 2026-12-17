import { randomUUID } from 'node:crypto'
import type { Response } from 'express'
import { formatEvent } from '../../shared/protocols/sse-format'
import type { NormalizedEvent } from '../../shared/types'

/**
 * 一次生成（run）的服务端状态：事件缓冲 + 当前订阅者 + 续传/心跳/宽限期定时器。
 *
 * 目的：支持 `Last-Event-ID` 断点续传。
 *   - 每个发给浏览器的事件都带 `id: <runId>:<seq>`；
 *   - 事件同时写进 run.events 缓冲（内存）；
 *   - 客户端网络断开时先不中止上游，给 RUN_GRACE_MS 的宽限期等它重连；
 *   - 客户端带 Last-Event-ID 重连 → 从该序号之后重放 + 接着推实时事件；
 *   - 用户主动点「停止」走 /api/chat/abort，立即中止上游（不等宽限期）。
 *
 * 注意：缓冲只在内存里，进程重启即丢失；生成结束后保留 RUN_TTL_MS 供迟到的续传。
 */

// 三个时间参数可用环境变量覆盖（便于测试/按部署环境调优），默认值即推荐值
export const RUN_GRACE_MS = Number(process.env.CHAT_RUN_GRACE_MS) || 20_000 // 断线后等待重连的宽限期（期间继续生成、消耗 token）
export const RUN_TTL_MS = Number(process.env.CHAT_RUN_TTL_MS) || 120_000 // 生成结束后事件缓冲的保留时间
export const HEARTBEAT_INTERVAL_MS = Number(process.env.CHAT_HEARTBEAT_MS) || 15_000 // 空闲时发送注释心跳的间隔

export interface RunSubscriber {
  /** 串行写入一段 SSE 文本（内部排队 + 处理背压），返回写完的 Promise */
  send(chunk: string): Promise<void>
  /** 队列写完后关闭响应 */
  end(): void
  /** 立刻丢弃（旧连接被新连接顶替时用） */
  destroy(): void
  isClosed(): boolean
}

export interface ChatRun {
  id: string
  /** 已产生的事件（下标 i 的序号是 i + 1） */
  events: NormalizedEvent[]
  nextSeq: number
  done: boolean
  aborted: boolean
  createdAt: number
  finishedAt?: number
  /** 当前连接的订阅者（同一时刻只允许一个） */
  subscriber: RunSubscriber | null
  /** 最近一次向订阅者写数据的时间（心跳据它判断是否空闲） */
  lastSentAt: number
  /** 用来中止上游 fetch 的 controller（由 chat handler 创建并传入） */
  abortUpstream: AbortController
  graceTimer: ReturnType<typeof setTimeout> | null
  cleanupTimer: ReturnType<typeof setTimeout> | null
  heartbeatTimer: ReturnType<typeof setInterval> | null
}

const runs = new Map<string, ChatRun>()

// ─────────────────────────── run 生命周期 ───────────────────────────

export function createRun(abortUpstream: AbortController): ChatRun {
  const run: ChatRun = {
    id: `run_${randomUUID().slice(0, 8)}`,
    events: [],
    nextSeq: 1,
    done: false,
    aborted: false,
    createdAt: Date.now(),
    subscriber: null,
    lastSentAt: 0,
    abortUpstream,
    graceTimer: null,
    cleanupTimer: null,
    heartbeatTimer: null,
  }
  runs.set(run.id, run)
  return run
}

export function getRun(id: string): ChatRun | undefined {
  return runs.get(id)
}

export function eventId(run: ChatRun, seq: number): string {
  return `${run.id}:${seq}`
}

/** 解析 Last-Event-ID 头里的序号；不属于该 run 时返回 0（从头重放） */
export function parseLastEventSeq(runId: string, lastEventId: string | undefined): number {
  const m = /^(.+):(\d+)$/.exec(lastEventId || '')
  if (!m || m[1] !== runId) return 0
  return Number(m[2])
}

/**
 * 把一批事件写入 run 缓冲并推给当前订阅者（如有）。
 * 返回的 Promise 在订阅者写完（或有背压时等到 drain）后 resolve —— 用于反压上游。
 */
export async function emitEvents(run: ChatRun, events: NormalizedEvent[]): Promise<void> {
  if (!events.length) return
  let chunk = ''
  for (const ev of events) {
    const seq = run.nextSeq++
    run.events.push(ev)
    chunk += formatEvent(ev, eventId(run, seq))
  }
  const sub = run.subscriber
  if (sub) {
    run.lastSentAt = Date.now()
    await sub.send(chunk)
  }
}

// ─────────────────────────── 订阅者（基于 Express 响应） ───────────────────────────

/**
 * 把 Express 的 res 包装成串行写入的订阅者：
 *   - 所有写入（重放、实时事件、心跳）都经过同一条 Promise 链，保证测试顺序不乱；
 *   - res.write 返回 false（缓冲区满）时等 drain，实现背压；
 *   - 客户端断开（res close）时把正在等待 drain 的写入立即释放。
 */
export function createSubscriber(res: Response): RunSubscriber {
  let chain: Promise<void> = Promise.resolve()
  let closed = false
  let releasePending: (() => void) | null = null

  res.on('close', () => {
    // 客户端断开：标记关闭，并释放卡在 drain 上的 Promise
    if (!res.writableEnded) {
      closed = true
      releasePending?.()
      releasePending = null
    }
  })

  const send = (chunk: string): Promise<void> => {
    chain = chain.then(
      () =>
        new Promise<void>((resolve) => {
          if (closed || res.writableEnded || res.destroyed) return resolve()
          const ok = res.write(chunk)
          if (ok) return resolve()
          releasePending = resolve
          res.once('drain', () => {
            releasePending = null
            resolve()
          })
        }),
    )
    return chain
  }

  const end = (): void => {
    chain = chain.then(() => {
      if (closed) return
      closed = true
      if (!res.writableEnded) res.end()
    })
  }

  const destroy = (): void => {
    if (closed) return
    closed = true
    releasePending?.()
    releasePending = null
    try {
      if (!res.writableEnded) res.end()
    } catch {
      // ignore
    }
  }

  return { send, end, destroy, isClosed: () => closed }
}

// ─────────────────────────── 心跳 / 宽限期 / 清理 ───────────────────────────

function stopHeartbeat(run: ChatRun): void {
  if (run.heartbeatTimer) {
    clearInterval(run.heartbeatTimer)
    run.heartbeatTimer = null
  }
}

function startHeartbeat(run: ChatRun): void {
  stopHeartbeat(run)
  if (run.done) return
  run.heartbeatTimer = setInterval(() => {
    const sub = run.subscriber
    if (!sub || run.done) return
    // 只有真的空闲（距离上次发送超过间隔的 80%）才发心跳，避免无意义刷数据
    if (Date.now() - run.lastSentAt >= HEARTBEAT_INTERVAL_MS * 0.8) {
      run.lastSentAt = Date.now()
      void sub.send(': ping\n\n')
    }
  }, HEARTBEAT_INTERVAL_MS)
}

function clearGraceTimer(run: ChatRun): void {
  if (run.graceTimer) {
    clearTimeout(run.graceTimer)
    run.graceTimer = null
  }
}

/**
 * 客户端连接断开：断开订阅，但暂不中止上游——开始宽限期等待客户端带 Last-Event-ID 重连。
 * 宽限期结束仍无人重连 → 中止上游（避免白烧 token）。
 */
export function detachSubscriber(run: ChatRun, subscriber?: RunSubscriber): void {
  // 只有当前订阅者（或未指定）才处理；旧连接被顶替后触发 close 不应影响新连接
  if (subscriber && run.subscriber !== subscriber) return
  run.subscriber = null
  stopHeartbeat(run)
  if (run.done) return
  clearGraceTimer(run)
  run.graceTimer = setTimeout(() => {
    run.graceTimer = null
    if (run.subscriber || run.done) return // 期间重连上了
    run.aborted = true
    run.abortUpstream.abort()
  }, RUN_GRACE_MS)
}

/**
 * 绑定一个新订阅者：
 *   - 顶替旧订阅者（如有）；
 *   - 从 fromSeq 之后重放缓冲事件；
 *   - 若 run 已结束，重放完就收尾；
 *   - 否则启动心跳，后续实时事件由 emitEvents 推给它。
 */
export function attachSubscriber(run: ChatRun, fromSeq: number, subscriber: RunSubscriber): void {
  clearGraceTimer(run)
  if (run.subscriber) run.subscriber.destroy() // 同一时刻只保留最新连接
  run.subscriber = subscriber
  run.lastSentAt = Date.now()

  // 重放：seq > fromSeq 的事件，即下标 fromSeq 开始
  const missing = fromSeq > 0 ? run.events.slice(fromSeq) : run.events
  if (missing.length) {
    let chunk = ''
    for (let i = 0; i < missing.length; i++) {
      const seq = fromSeq + i + 1
      chunk += formatEvent(missing[i]!, eventId(run, seq))
    }
    void subscriber.send(chunk)
  }

  if (run.done) {
    subscriber.end()
    return
  }
  startHeartbeat(run)
}

/** 生成正常结束/出错结束后的收尾：标记 done、关闭订阅者、安排到期清理 */
export function finishRun(run: ChatRun): void {
  if (run.done) return
  run.done = true
  run.finishedAt = Date.now()
  clearGraceTimer(run)
  stopHeartbeat(run)
  run.subscriber?.end()
  run.subscriber = null
  if (run.cleanupTimer) clearTimeout(run.cleanupTimer)
  run.cleanupTimer = setTimeout(() => {
    runs.delete(run.id)
  }, RUN_TTL_MS)
}

/** 用户主动停止（POST /api/chat/abort）：立即中止上游 */
export function abortRun(runId: string): boolean {
  const run = runs.get(runId)
  if (!run || run.done) return false
  run.aborted = true
  run.abortUpstream.abort()
  return true
}
