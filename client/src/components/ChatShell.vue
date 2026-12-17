<script setup lang="ts">
import { onMounted, ref } from 'vue'
import { useRouter } from 'vue-router'
import { ElButton, ElMessage, ElMessageBox } from 'element-plus'
import { Plus, ChatDotRound, Delete, Setting, Moon, Sunny, Monitor } from '@element-plus/icons-vue'
import { useChatStore } from '@/stores/chat'
import { theme, toggleTheme } from '@/theme'
import ProviderConfigDialog from '@/components/model/ProviderConfigDialog.vue'

const store = useChatStore()
const router = useRouter()

const cfgOpen = ref(false)
const cfgTab = ref<'providers' | 'speech' | 'render'>('providers')
function openConfig(tab: 'providers' | 'speech' | 'render' = 'providers') {
  cfgTab.value = tab
  cfgOpen.value = true
}

async function newChat() {
  if (store.status === 'streaming') {
    ElMessage.warning('正在生成中，请先停止')
    return
  }
  await router.push('/chat')
  store.resetConversation()
}

async function removeConversation(id: string, title: string) {
  try {
    await ElMessageBox.confirm(`确定删除会话「${title || '新对话'}」？`, '删除会话', {
      type: 'warning',
      confirmButtonText: '删除',
      cancelButtonText: '取消',
    })
  } catch {
    return
  }
  await store.deleteConversation(id)
  if (store.conversationId === id) {
    await router.push('/chat')
  }
}

function formatTime(ts: number): string {
  const d = new Date(ts)
  const now = new Date()
  const hh = String(d.getHours()).padStart(2, '0')
  const mm = String(d.getMinutes()).padStart(2, '0')
  if (d.toDateString() === now.toDateString()) return `${hh}:${mm}`
  return `${d.getMonth() + 1}/${d.getDate()} ${hh}:${mm}`
}

onMounted(async () => {
  await Promise.all([store.loadProvidersAndSettings(), store.refreshConversationList()])
})
</script>

<template>
  <div class="chat-layout">
    <!-- 侧边栏 -->
    <aside class="sidebar">
      <div class="sidebar-head">
        <div class="brand">
          <img class="brand-logo" src="/logo.png" alt="logo" />
          <span>AI Chat · 学习</span>
        </div>
        <ElButton type="primary" :icon="Plus" size="small" round @click="newChat">新对话</ElButton>
      </div>

      <div class="conv-list">
        <div v-if="!store.conversations.length" class="conv-empty muted small">还没有会话，发送第一条消息试试</div>
        <RouterLink
          v-for="c in store.conversations"
          :key="c.id"
          :to="`/chat/${c.id}`"
          class="conv-item"
          :class="{ active: c.id === store.conversationId }"
          @click="store.status === 'streaming' && $event.preventDefault()"
        >
          <ElIcon class="conv-icon"><ChatDotRound /></ElIcon>
          <div class="conv-main">
            <div class="conv-title">{{ c.title || '新对话' }}</div>
            <div class="conv-meta muted small">
              {{ c.model || '未指定模型' }} · {{ c.messageCount }} 条 · {{ formatTime(c.updatedAt) }}
            </div>
          </div>
          <ElButton
            class="conv-del"
            text
            size="small"
            :icon="Delete"
            @click.prevent.stop="removeConversation(c.id, c.title)"
          />
        </RouterLink>
      </div>

      <div class="sidebar-foot">
        <ElButton text size="small" :icon="Setting" @click="openConfig('providers')">模型与设置</ElButton>
        <ElButton text size="small" :icon="Monitor" @click="router.push('/admin')">管理后台</ElButton>
        <ElButton text size="small" :icon="theme === 'dark' ? Sunny : Moon" @click="toggleTheme">
          {{ theme === 'dark' ? '浅色' : '深色' }}
        </ElButton>
      </div>
    </aside>

    <!-- 主区域 -->
    <div class="chat-main">
      <slot />
    </div>

    <ProviderConfigDialog v-model="cfgOpen" :initial-tab="cfgTab" />
  </div>
</template>

<style scoped>
.chat-layout {
  display: flex;
  height: 100vh;
  overflow: hidden;
  background: var(--bg);
}

.sidebar {
  width: 272px;
  flex: 0 0 272px;
  display: flex;
  flex-direction: column;
  background: var(--panel);
  border-right: 1px solid var(--border);
}

.sidebar-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  padding: 14px 12px 10px;
  gap: 8px;
}

.brand {
  display: flex;
  align-items: center;
  gap: 8px;
  font-weight: 600;
  font-size: 15px;
  white-space: nowrap;
}

.brand-logo {
  width: 30px;
  height: 30px;
  border-radius: 50%;
  object-fit: cover;
  object-position: center 22%;
  border: 2px solid var(--border);
  flex: 0 0 30px;
}

.conv-list {
  flex: 1;
  overflow-y: auto;
  padding: 4px 8px;
}

.conv-empty {
  padding: 16px 8px;
  text-align: center;
}

.conv-item {
  display: flex;
  align-items: center;
  gap: 8px;
  padding: 8px 8px;
  border-radius: 8px;
  color: var(--text);
  margin-bottom: 2px;
  text-decoration: none;
  transition: background 0.15s;
}

.conv-item:hover {
  background: var(--code-bg);
}

.conv-item.active {
  background: var(--user-bubble);
}

.conv-icon {
  width: 16px;
  height: 16px;
  flex: 0 0 16px;
  color: var(--text-3);
}

.conv-item.active .conv-icon {
  color: var(--primary);
}

.conv-main {
  flex: 1;
  min-width: 0;
}

.conv-title {
  font-size: 13px;
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}

.conv-meta {
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
  font-size: 11px;
}

.conv-del {
  opacity: 0;
  flex: 0 0 auto;
  padding: 2px !important;
  height: auto !important;
}

.conv-item:hover .conv-del {
  opacity: 0.8;
}

.sidebar-foot {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 2px;
  padding: 8px 8px;
  border-top: 1px solid var(--border);
  flex-wrap: wrap;
}

.sidebar-foot :deep(.el-button + .el-button) {
  margin-left: 0;
}

.chat-main {
  flex: 1;
  min-width: 0;
  display: flex;
  flex-direction: column;
  overflow: hidden;
}
</style>
