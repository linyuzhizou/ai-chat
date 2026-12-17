// ─────────────────────────── 流式 Markdown 渲染 ───────────────────────────
// 低延迟渲染的三个关键手段：
//   1. markdown-it 关闭 raw HTML（防 XSS）
//   2. 稳定段 / 尾部拆分：最后一个空行之前的"稳定段"内容不再变化 → 缓存其 HTML，
//      每次只重新渲染尾部，避免整篇重解析
//   3. 代码高亮用 shiki 懒加载；**流式过程中未闭合的代码块不高亮**（直接转义），
//      等围栏闭合或消息结束再高亮——否则每个 token 都要跑一次语法分析，非常卡

import MarkdownIt from 'markdown-it'
import { ref } from 'vue'

const md = new MarkdownIt({
  html: false, // 禁止原始 HTML，防 XSS
  linkify: true,
  breaks: true,
})

// ── shiki 懒加载 + 缓存 ──

type Highlighter = import('shiki').Highlighter

let highlighter: Highlighter | null = null
let loading: Promise<Highlighter> | null = null

/** 高亮器加载完成后自增，组件 watch 它触发一次重渲染 */
export const highlightVersion = ref(0)

const LANG_ALIAS: Record<string, string> = {
  js: 'javascript',
  ts: 'typescript',
  py: 'python',
  sh: 'bash',
  shell: 'bash',
  yml: 'yaml',
  md: 'markdown',
  vue: 'vue',
  html: 'html',
  json: 'json',
  text: 'text',
  txt: 'text',
}

export function getHighlighter(): Promise<Highlighter> {
  if (highlighter) return Promise.resolve(highlighter)
  if (!loading) {
    loading = import('shiki')
      .then(m => m.createHighlighter({ themes: ['github-light'], langs: [] }))
      .then((h) => {
        highlighter = h
        highlightVersion.value++
        return h
      })
      .catch((e) => {
        loading = null
        console.warn('[markdown] shiki 加载失败，代码块将不高亮：', e)
        throw e
      })
  }
  return loading
}

const hlCache = new Map<string, string>()
const HL_CACHE_MAX = 80

function highlightSync(code: string, lang: string): string | null {
  if (!highlighter) {
    getHighlighter().catch(() => {})
    return null
  }
  const normalized = LANG_ALIAS[lang] || lang
  if (!normalized || normalized === 'text') return null
  const key = `${normalized}\u0000${code}`
  const cached = hlCache.get(key)
  if (cached) return cached

  if (!highlighter.getLoadedLanguages().includes(normalized)) {
    // 动态加载语言（异步），加载完成后 bump 版本触发重渲
    highlighter
      .loadLanguage(normalized as never)
      .then(() => {
        highlightVersion.value++
      })
      .catch(() => {
        // 未知语言：保持转义文本
      })
    return null
  }
  try {
    const html = highlighter.codeToHtml(code, {
      lang: normalized,
      themes: { light: 'github-light', dark: 'github-dark' },
      defaultColor: 'light',
    })
    if (hlCache.size >= HL_CACHE_MAX) {
      const first = hlCache.keys().next().value
      if (first !== undefined) hlCache.delete(first)
    }
    hlCache.set(key, html)
    return html
  } catch {
    return null
  }
}

// ── 稳定段 / 尾部拆分 ──

export interface MarkdownSplit {
  stable: string
  tail: string
}

/** 找最后一个围栏是否闭合：统计 ``` 出现次数 */
function fenceEven(text: string): boolean {
  return (text.match(/```/g) || []).length % 2 === 0
}

/**
 * 流式拆分：找到最后一个"安全切点"（空行，且切点前围栏闭合），之前为 stable、之后为 tail。
 * 没有任何安全切点时 stable 为空，全部放 tail。
 */
export function splitStableTail(text: string): MarkdownSplit {
  // 先定位末尾未闭合围栏的起点；切点不能越过它
  const fences: number[] = []
  let idx = 0
  while ((idx = text.indexOf('```', idx)) !== -1) {
    fences.push(idx)
    idx += 3
  }
  const openFenceStart = fences.length % 2 === 1 ? fences[fences.length - 1]! : Infinity

  // 从后往前找 "\n\n"，且位置在 openFenceStart 之前
  let searchFrom = Math.min(text.length, openFenceStart)
  let cut = text.lastIndexOf('\n\n', searchFrom)
  while (cut !== -1) {
    // 切点落在行内代码里？简单起见空行不会在行内代码里
    if (cut > 0) break
    cut = text.lastIndexOf('\n\n', cut - 1)
  }
  if (cut <= 0) return { stable: '', tail: text }
  return { stable: text.slice(0, cut + 2), tail: text.slice(cut + 2) }
}

// ── 渲染 ──

export interface RenderOptions {
  /** 是否已经结束生成（结束后允许对全部代码块高亮） */
  done?: boolean
}

// markdown-it 的 highlight 选项签名
type HighlightFn = (str: string, lang: string, attrs: string) => string

/**
 * 把 Markdown 渲染为 HTML。
 * 流式过程中：若围栏未闭合，则所有代码块先不高亮（返回空字符串走默认转义），
 * 等闭合/结束再高亮（highlightVersion 变化触发重渲）。
 */
export function renderMarkdown(text: string, opts: RenderOptions = {}): string {
  if (!text) return ''
  const allowHighlight = Boolean(opts.done) || fenceEven(text)

  const highlight: HighlightFn = (str, lang) => {
    if (!allowHighlight || !lang) return ''
    const html = highlightSync(str, lang)
    return html ?? ''
  }
  // markdown-it 的 options.highlight 是实例级配置，这里临时设置再恢复（浏览器单线程，安全）
  const prev = md.options.highlight as HighlightFn | null | undefined
  md.options.highlight = highlight
  try {
    return md.render(text)
  } finally {
    md.options.highlight = prev ?? null
  }
}

// 稳定段 HTML 缓存（单条目）
let stableCacheKey = ''
let stableCacheHtml = ''

/**
 * 流式渲染入口：
 *  - streaming=true：stable 段用缓存，只重渲 tail
 *  - streaming=false：整体渲染（最终态）
 */
export function renderStreamingMarkdown(text: string, streaming: boolean): string {
  if (!streaming) {
    stableCacheKey = ''
    stableCacheHtml = ''
    return renderMarkdown(text, { done: true })
  }
  const { stable, tail } = splitStableTail(text)
  if (!stable) return renderMarkdown(tail, { done: false })
  if (stable !== stableCacheKey) {
    stableCacheKey = stable
    stableCacheHtml = renderMarkdown(stable, { done: false })
  }
  return stableCacheHtml + renderMarkdown(tail, { done: false })
}
