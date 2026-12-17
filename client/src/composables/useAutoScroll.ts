import { onBeforeUnmount, ref, watchEffect, type Ref } from 'vue'

/**
 * 聊天列表贴底滚动：
 *  - 仅当用户本来就在底部（距底部 < threshold）时才自动跟随新内容
 *  - 用户上滑后释放跟随，显示"有 N 条新内容 / 回到底部"按钮
 *  - 用 scrollTop = scrollHeight 直接跳，不用 scroll-behavior: smooth（会和流式高频更新打架）
 *
 * 用法：
 *   const { containerRef, contentRef, showJump, scrollToBottom, onScroll, onWheel, follow } = useAutoScroll()
 *   <div ref="containerRef" @scroll="onScroll" @wheel="onWheel"><div ref="contentRef">...</div></div>
 *   // 内容长度变化时调用 follow()（或用 contentRef 的 ResizeObserver 自动处理高度变化，如图片加载）
 */
export function useAutoScroll(opts: { threshold?: number } = {}) {
  const threshold = opts.threshold ?? 80
  const containerRef: Ref<HTMLElement | null> = ref(null)
  const contentRef: Ref<HTMLElement | null> = ref(null)
  const autoScroll = ref(true)
  const showJump = ref(false)

  function isNearBottom(): boolean {
    const el = containerRef.value
    if (!el) return true
    return el.scrollHeight - el.scrollTop - el.clientHeight < threshold
  }

  function scrollToBottom() {
    const el = containerRef.value
    if (!el) return
    el.scrollTop = el.scrollHeight
    autoScroll.value = true
    showJump.value = false
  }

  function onScroll() {
    const near = isNearBottom()
    autoScroll.value = near
    if (near) showJump.value = false
  }

  /** 内容变化后调用：在底部就贴底，不在底部就显示"回到底部" */
  function follow() {
    const el = containerRef.value
    if (!el) return
    if (autoScroll.value) {
      el.scrollTop = el.scrollHeight
    } else {
      showJump.value = true
    }
  }

  /** 用户主动向上滚动时立刻释放（wheel 比 scroll 事件更及时） */
  function onWheel(e: WheelEvent) {
    if (e.deltaY < 0) autoScroll.value = false
  }

  let ro: ResizeObserver | null = null
  // 内容高度变化（流式文本换行、图片加载、指标条出现）时：仍在跟随则贴底，否则显示跳转按钮
  watchEffect((onCleanup) => {
    const content = contentRef.value
    if (!content || typeof ResizeObserver === 'undefined') return
    ro?.disconnect()
    ro = new ResizeObserver(() => {
      const el = containerRef.value
      if (!el) return
      if (autoScroll.value) {
        el.scrollTop = el.scrollHeight
      } else {
        showJump.value = true
      }
    })
    ro.observe(content)
    onCleanup(() => {
      ro?.disconnect()
      ro = null
    })
  })

  onBeforeUnmount(() => ro?.disconnect())

  return { containerRef, contentRef, autoScroll, showJump, scrollToBottom, onScroll, onWheel, follow, isNearBottom }
}
