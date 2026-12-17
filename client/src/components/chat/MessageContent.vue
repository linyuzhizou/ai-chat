<script setup lang="ts">
import { computed, shallowRef, watch, onBeforeUnmount } from 'vue'
import { highlightVersion, renderStreamingMarkdown } from '@/utils/markdown'

/**
 * 流式 Markdown 渲染。
 *
 * 性能策略：
 *  - 入参 text 已由平滑器按 rAF 合帧更新（frames ≈ 60/s 上限），这里再用 rAF 节流一次，
 *    保证不会出现"同一帧内因多个依赖变化导致多次 renderMarkdown"
 *  - renderStreamingMarkdown 对"稳定段"缓存 HTML，只重渲尾部
 *  - shiki 高亮完成后 highlightVersion 自增，触发一次补渲染（未闭合代码块此时可能仍不高亮）
 */
const props = defineProps<{
  text: string
  streaming?: boolean
}>()

const html = shallowRef('')
let rafId: number | null = null
let dirty = false

function renderNow() {
  rafId = null
  if (!dirty) return
  dirty = false
  html.value = renderStreamingMarkdown(props.text, Boolean(props.streaming))
}

function scheduleRender() {
  dirty = true
  if (rafId == null && typeof requestAnimationFrame !== 'undefined') {
    rafId = requestAnimationFrame(renderNow)
  } else if (typeof requestAnimationFrame === 'undefined') {
    // SSR：同步渲染
    renderNow()
  }
}

// 首次（SSR 与客户端 hydration）同步渲染，避免闪烁
html.value = renderStreamingMarkdown(props.text, Boolean(props.streaming))

watch(
  () => [props.text, props.streaming, highlightVersion.value] as const,
  () => scheduleRender(),
  { flush: 'post' },
)

// 流结束时立刻同步做一次最终全量渲染（含全部代码高亮）
watch(
  () => props.streaming,
  (s) => {
    if (s === false) {
      dirty = true
      renderNow()
    }
  },
)

onBeforeUnmount(() => {
  if (rafId != null && typeof cancelAnimationFrame !== 'undefined') cancelAnimationFrame(rafId)
})

void computed
</script>

<template>
  <!-- eslint-disable-next-line vue/no-v-html -->
  <div class="md-body" v-html="html" />
</template>
