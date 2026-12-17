// ─────────────────────────── 文本平滑器 ───────────────────────────
// 移植自 lobehub/packages/fetch-sse/src/fetchSSE.ts 的 createSmoothMessage 思路：
//   - 上游 chunk 并不均匀（可能 30 个 token 一下子到、然后卡 2 秒），直接写进响应式状态会让
//     UI 一顿一顿，并且每个 token 都触发 Markdown 重渲染。
//   - 字符队列 + requestAnimationFrame：每帧按"当前速度"吐出若干字符；
//     速度随积压长度指数逼近 targetSpeed = max(minSpeed, queue.length)，
//     积压越多吐得越快，保证延迟有界、视觉上匀速。
//   - raw 模式不排队，但调用方仍应至少按帧合并（本模块在 raw 下逐次 flush 调用 onText）。
//
// 不依赖 DOM：rAF 可注入，方便在 Node 里跑纯逻辑。

export interface SmoothTextOptions {
  /** 每次有字符输出时回调：delta 为本次新增，text 为累计全文 */
  onTextUpdate: (delta: string, text: string) => void
  /**
   * smooth（默认）：字符队列 + rAF 匀速吐出，速度随积压自适应
   * raw：不排队，每次 push 立刻整体吐出（作为"原始"对照，页面仍会由渲染层按帧节流）
   */
  mode?: 'smooth' | 'raw'
  /** 初始/最小速度（字符/秒） */
  minSpeed?: number
  /** 注入的 rAF（测试/SSR 用），默认使用 requestAnimationFrame */
  raf?: (cb: (timestamp: number) => void) => number
  cancelRaf?: (id: number) => void
  now?: () => number
}

export interface SmoothText {
  /** 推入新到达的增量文本 */
  push(text: string): void
  /** 立即把队列里剩下的全部输出（用于流结束/停止） */
  flush(): void
  /** 停止动画并丢弃队列（用于取消） */
  stop(): void
  /** 是否还有积压未输出 */
  isPending(): boolean
  /** 当前累计输出全文 */
  getText(): string
  /** 是否正在动画 */
  isActive(): boolean
}

const DEFAULT_MIN_SPEED = 10 // 字符/秒

export function createSmoothText(options: SmoothTextOptions): SmoothText {
  const minSpeed = options.minSpeed ?? DEFAULT_MIN_SPEED
  const rawMode = options.mode === 'raw'
  const raf =
    options.raf ??
    ((cb: (ts: number) => void) =>
      typeof requestAnimationFrame !== 'undefined' ? requestAnimationFrame(cb) : (setTimeout(() => cb(performance.now()), 16) as unknown as number))
  const cancelRaf =
    options.cancelRaf ??
    ((id: number) => {
      if (typeof cancelAnimationFrame !== 'undefined') cancelAnimationFrame(id)
      else clearTimeout(id as unknown as ReturnType<typeof setTimeout>)
    })
  const now = options.now ?? (() => (typeof performance !== 'undefined' ? performance.now() : Date.now()))

  // 用数组做队列（push 批量、splice 批量取出），避免不断 slice 字符串
  const queue: string[] = []
  let buffer = ''
  let active = false
  let rafId: number | null = null
  let lastFrameTime = 0
  let accumulatedTime = 0
  let currentSpeed = minSpeed
  let lastQueueLength = 0

  const emit = (chars: string) => {
    buffer += chars
    options.onTextUpdate(chars, buffer)
  }

  const stop = () => {
    active = false
    if (rafId !== null) {
      cancelRaf(rafId)
      rafId = null
    }
  }

  const tick = (timestamp: number) => {
    if (!active) return
    const frameDuration = Math.min(timestamp - lastFrameTime, 100) // 切后台回来时防止一次吐一大堆
    lastFrameTime = timestamp
    accumulatedTime += frameDuration

    let charsToProcess = 0
    if (queue.length > 0) {
      // 速度随积压平滑逼近：目标速度 = max(最小速度, 队列长度)，每秒至少把当前积压吐完
      const targetSpeed = Math.max(minSpeed, queue.length)
      const speedChangeRate = Math.min(0.5, Math.abs(queue.length - lastQueueLength) * 0.0008 + 0.005)
      currentSpeed += (targetSpeed - currentSpeed) * speedChangeRate
      charsToProcess = Math.floor((accumulatedTime * currentSpeed) / 1000)
    }

    if (charsToProcess > 0) {
      accumulatedTime -= (charsToProcess * 1000) / currentSpeed
      const actual = Math.min(charsToProcess, queue.length)
      const chars = queue.splice(0, actual).join('')
      emit(chars)
    }

    lastQueueLength = queue.length

    if (queue.length > 0 && active) {
      rafId = raf(tick)
    } else {
      active = false
      rafId = null
    }
  }

  const start = () => {
    if (active) return
    active = true
    lastFrameTime = now()
    accumulatedTime = 0
    currentSpeed = minSpeed
    lastQueueLength = 0
    rafId = raf(tick)
  }

  return {
    push(text: string) {
      if (!text) return
      if (rawMode) {
        // 原始模式：收到即吐出，不做排队与调速
        emit(text)
        return
      }
      // 按码点拆分（代理对不拆散），一次 push 进队列
      for (const ch of text) queue.push(ch)
      if (!active) start()
    },
    flush() {
      stop()
      if (queue.length) {
        const rest = queue.splice(0).join('')
        emit(rest)
      }
    },
    stop() {
      stop()
      queue.length = 0
    },
    isPending: () => queue.length > 0,
    getText: () => buffer,
    isActive: () => active,
  }
}
