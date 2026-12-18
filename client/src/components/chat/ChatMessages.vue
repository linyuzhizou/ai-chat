<script setup lang="ts">
import { computed, nextTick, onMounted, watch } from 'vue'
import { ElButton, ElMessage } from 'element-plus'
import { ArrowDown } from '@element-plus/icons-vue'
import { useChatStore } from '@/stores/chat'
import { useAutoScroll } from '@/composables/useAutoScroll'
import ChatMessage from '@/components/chat/ChatMessage.vue'
import ChatHistoryCard, { type HistoryItem } from '@/components/chat/ChatHistoryCard.vue'

const store = useChatStore()
const { containerRef, contentRef, autoScroll, showJump, scrollToBottom, onScroll, onWheel, follow } = useAutoScroll()

const emit = defineEmits<{
  regenerate: []
}>()

// 本轮对话历史卡片：取所有用户消息作为跳转锚点
const historyItems = computed<HistoryItem[]>(() =>
  store.messages
    .filter(m => m.role === 'user')
    .map(m => {
      const text = m.text?.trim() || (m.attachments?.length ? `[${m.attachments.length} 个附件]` : '')
      return { id: m.id, text }
    }),
)

function jumpToMessage(id: string) {
  const container = containerRef.value
  if (!container) return
  const target = container.querySelector<HTMLElement>(`[data-msg-id="${CSS.escape(id)}"]`)
  if (!target) return
  // 点击历史卡片跳转时释放"贴底跟随"，否则流式更新会把视图拉回底部
  autoScroll.value = false
  const delta = target.getBoundingClientRect().top - container.getBoundingClientRect().top
  const top = container.scrollTop + delta - 16
  container.scrollTo({ top: Math.max(0, top), behavior: 'smooth' })
  target.classList.add('msg-jump-flash')
  window.setTimeout(() => target.classList.remove('msg-jump-flash'), 900)
}

async function copy(text: string) {
  try {
    await navigator.clipboard.writeText(text)
    ElMessage.success('已复制')
  } catch {
    ElMessage.error('复制失败')
  }
}

// 消息数量变化 / 文本增长：内容高度变化时 follow()
watch(
  () => store.messages.length,
  async () => {
    await nextTick()
    scrollToBottom()
  },
)

// 流式文本增长：每条消息对象在平滑器每帧更新时被整体替换，这里观察最后一条的文本长度
watch(
  () => {
    const last = store.messages[store.messages.length - 1]
    if (!last) return 0
    return (last.text?.length ?? 0) + (last.reasoning?.length ?? 0) + (last.attachments?.length ?? 0) + (last.status === 'streaming' ? 1 : 0)
  },
  async () => {
    await nextTick()
    follow()
  },
  { flush: 'post' },
)

// 用户发送后强制回到底部
watch(
  () => store.streamingMessageId,
  async (id) => {
    if (!id) return
    await nextTick()
    scrollToBottom()
  },
)

onMounted(() => {
  nextTick(scrollToBottom)
})
</script>

<template>
  <div class="messages-wrap">
    <div ref="containerRef" class="messages-scroll" @scroll="onScroll" @wheel="onWheel">
      <div ref="contentRef" class="messages-inner">
        <slot v-if="store.messages.length === 0" name="empty" />
        <ChatMessage
          v-for="(m, i) in store.messages"
          :key="m.id"
          :data-msg-id="m.id"
          :message="m"
          :is-last-assistant="m.role === 'assistant' && i === store.messages.length - 1"
          @regenerate="emit('regenerate')"
          @copy="copy"
        />
      </div>
    </div>
    <ChatHistoryCard :items="historyItems" @jump="jumpToMessage" />
    <Transition name="fade">
      <ElButton v-if="showJump" class="jump-btn" circle :icon="ArrowDown" @click="scrollToBottom" />
    </Transition>
  </div>
</template>

<style scoped>
.messages-wrap {
  position: relative;
  flex: 1;
  min-height: 0;
  display: flex;
}

.messages-scroll {
  flex: 1;
  overflow-y: auto;
  padding: 24px 20px 12px;
  scrollbar-gutter: stable;
}

.messages-inner {
  max-width: 860px;
  margin: 0 auto;
}

.jump-btn {
  position: absolute;
  right: 24px;
  bottom: 16px;
  box-shadow: 0 2px 10px rgba(0, 0, 0, 0.15);
}

.messages-inner :deep(.msg-jump-flash) {
  animation: msg-jump-flash 0.9s ease;
}

@keyframes msg-jump-flash {
  0% {
    background: rgba(64, 158, 255, 0.16);
    border-radius: 12px;
  }
  100% {
    background: transparent;
  }
}

.fade-enter-active,
.fade-leave-active {
  transition: opacity 0.15s;
}
.fade-enter-from,
.fade-leave-to {
  opacity: 0;
}
</style>
