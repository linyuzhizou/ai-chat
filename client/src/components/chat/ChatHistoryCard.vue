<script setup lang="ts">
import { ref } from 'vue'
import { ElIcon, ElTooltip } from 'element-plus'
import { Clock, DArrowLeft, DArrowRight } from '@element-plus/icons-vue'

export interface HistoryItem {
  id: string
  text: string
}

const props = defineProps<{
  items: HistoryItem[]
}>()

const emit = defineEmits<{
  jump: [id: string]
}>()

const STORAGE_KEY = 'ai-chat.history-collapsed'
const collapsed = ref(localStorage.getItem(STORAGE_KEY) === '1')
const activeId = ref('')

function toggle() {
  collapsed.value = !collapsed.value
  localStorage.setItem(STORAGE_KEY, collapsed.value ? '1' : '0')
}

function preview(text: string): string {
  return text.replace(/\s+/g, ' ').trim()
}

function onJump(item: HistoryItem) {
  activeId.value = item.id
  emit('jump', item.id)
}

void props
</script>

<template>
  <div class="history-card" :class="{ collapsed }">
    <!-- 收起态：贴右边的胶囊按钮 -->
    <button v-if="collapsed" class="history-pill" type="button" title="展开对话历史" @click="toggle">
      <ElIcon><Clock /></ElIcon>
      <span>历史 {{ items.length }}</span>
      <ElIcon><DArrowLeft /></ElIcon>
    </button>

    <!-- 展开态：卡片列表 -->
    <template v-else>
      <div class="history-head">
        <div class="history-title">
          <ElIcon><Clock /></ElIcon>
          <span>本轮对话历史</span>
          <span class="history-count">{{ items.length }}</span>
        </div>
        <ElTooltip content="收起" placement="left">
          <button class="history-toggle" type="button" @click="toggle">
            <ElIcon><DArrowRight /></ElIcon>
          </button>
        </ElTooltip>
      </div>

      <div v-if="!items.length" class="history-empty">暂无对话</div>
      <div v-else class="history-list">
        <button
          v-for="(item, i) in items"
          :key="item.id"
          type="button"
          class="history-item"
          :class="{ active: activeId === item.id }"
          :title="item.text"
          @click="onJump(item)"
        >
          <span class="history-index">{{ i + 1 }}</span>
          <span class="history-text">{{ preview(item.text) || '（无文本内容）' }}</span>
        </button>
      </div>
    </template>
  </div>
</template>

<style scoped>
.history-card {
  position: absolute;
  top: 16px;
  right: 18px;
  z-index: 10;
  width: 210px;
  max-height: calc(100% - 32px);
  display: flex;
  flex-direction: column;
  background: var(--panel);
  border: 1px solid var(--border);
  border-radius: 10px;
  box-shadow: 0 4px 16px rgba(0, 0, 0, 0.08);
  overflow: hidden;
  font-size: 12.5px;
}

html.dark .history-card {
  box-shadow: 0 4px 16px rgba(0, 0, 0, 0.4);
}

.history-card.collapsed {
  width: auto;
  max-height: none;
  overflow: visible;
  background: transparent;
  border: none;
  box-shadow: none;
}

.history-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 6px;
  padding: 8px 8px 8px 10px;
  border-bottom: 1px solid var(--border);
  flex: 0 0 auto;
}

.history-title {
  display: flex;
  align-items: center;
  gap: 5px;
  font-weight: 600;
  color: var(--text);
  min-width: 0;
  white-space: nowrap;
}

.history-title .el-icon {
  color: var(--primary);
}

.history-count {
  color: var(--text-3);
  font-weight: 400;
  font-size: 11.5px;
}

.history-toggle {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 22px;
  height: 22px;
  border: none;
  border-radius: 6px;
  background: transparent;
  color: var(--text-3);
  cursor: pointer;
}

.history-toggle:hover {
  background: var(--code-bg);
  color: var(--text);
}

.history-list {
  overflow-y: auto;
  padding: 6px;
  display: flex;
  flex-direction: column;
  gap: 2px;
}

.history-empty {
  padding: 14px 10px;
  text-align: center;
  color: var(--text-3);
}

.history-item {
  display: flex;
  align-items: flex-start;
  gap: 6px;
  width: 100%;
  padding: 6px 6px;
  border: none;
  border-radius: 6px;
  background: transparent;
  color: var(--text-2);
  text-align: left;
  cursor: pointer;
  font-size: 12.5px;
  line-height: 1.45;
  transition: background 0.15s, color 0.15s;
}

.history-item:hover {
  background: var(--code-bg);
  color: var(--text);
}

.history-item.active {
  background: var(--user-bubble);
  color: var(--text);
}

.history-index {
  flex: 0 0 auto;
  min-width: 16px;
  height: 16px;
  line-height: 16px;
  text-align: center;
  border-radius: 4px;
  background: var(--code-bg);
  color: var(--text-3);
  font-size: 11px;
}

.history-item.active .history-index {
  background: var(--primary);
  color: #fff;
}

.history-text {
  display: -webkit-box;
  -webkit-line-clamp: 2;
  -webkit-box-orient: vertical;
  overflow: hidden;
  word-break: break-word;
  white-space: normal;
}

.history-pill {
  display: inline-flex;
  align-items: center;
  gap: 5px;
  padding: 6px 10px;
  border: 1px solid var(--border);
  border-radius: 16px;
  background: var(--panel);
  color: var(--text-2);
  font-size: 12px;
  cursor: pointer;
  box-shadow: 0 2px 10px rgba(0, 0, 0, 0.1);
  white-space: nowrap;
}

.history-pill:hover {
  color: var(--primary);
  border-color: var(--primary);
}
</style>
