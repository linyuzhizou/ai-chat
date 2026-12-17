<script setup lang="ts">
import { computed, onBeforeUnmount, ref, watch } from 'vue'
import { useRoute, useRouter } from 'vue-router'
import { ElButton, ElAlert, ElMessage, ElTag, ElTooltip } from 'element-plus'
import { Setting, Monitor, Moon, Sunny } from '@element-plus/icons-vue'
import { useChatStore } from '@/stores/chat'
import { useChatStream } from '@/composables/useChatStream'
import { api, errorMessage } from '@/utils/api'
import { theme, toggleTheme } from '@/theme'
import type { Conversation } from '@shared/types'
import ChatShell from '@/components/ChatShell.vue'
import ChatMessages from '@/components/chat/ChatMessages.vue'
import ChatInput from '@/components/chat/ChatInput.vue'
import ModelPicker from '@/components/chat/ModelPicker.vue'
import ProviderConfigDialog from '@/components/model/ProviderConfigDialog.vue'

// 纯客户端路由：/chat 是新对话，/chat/:id 是已有会话
const route = useRoute()
const router = useRouter()
const store = useChatStore()
const chat = useChatStream()

const conversationId = computed(() => {
  const id = route.params.id
  return typeof id === 'string' && id ? id : undefined
})

const loading = ref(false)
const loadError = ref('')

async function fetchConversation(id: string) {
  loading.value = true
  loadError.value = ''
  try {
    const conv = await api.get<Conversation>(`/api/conversations/${id}`)
    store.loadConversation(conv)
  } catch (e) {
    loadError.value = errorMessage(e, '加载会话失败')
    store.resetConversation()
  } finally {
    loading.value = false
  }
}

// 首次进入 + 路由切换（侧边栏点另一个会话 / 点新对话）
watch(
  conversationId,
  (id) => {
    if (store.status === 'streaming') return // 生成中不加载别的会话
    if (id) {
      if (store.conversationId === id && store.messages.length) return
      void fetchConversation(id)
    } else {
      if (store.conversationId) store.resetConversation()
      loadError.value = ''
    }
  },
  { immediate: true },
)

// ── 模型 / 设置对话框 ──
const configOpen = ref(false)
const configTab = ref<'providers' | 'speech' | 'render'>('providers')
function openConfig(tab: 'providers' | 'speech' | 'render' = 'providers') {
  configTab.value = tab
  configOpen.value = true
}

// ── 渲染模式切换（对比实验） ──
const renderMode = computed(() => store.settings?.renderMode ?? 'smooth')
async function toggleRenderMode() {
  const next = renderMode.value === 'smooth' ? 'raw' : 'smooth'
  await store.saveSettings({ renderMode: next })
  ElMessage.success(next === 'smooth' ? '已切换到平滑渲染（smooth）' : '已切换到原始渲染（raw）')
}

// ── 新会话：首条消息发出后才拿到 conversationId → 流结束后用 replace 改 URL（不刷新、不打断） ──
let poll: ReturnType<typeof setInterval> | null = null
function stopPoll() {
  if (poll) {
    clearInterval(poll)
    poll = null
  }
}
watch(
  () => store.status,
  (s) => {
    if (s === 'streaming' && !route.params.id) {
      stopPoll()
      poll = setInterval(() => {
        if (store.status !== 'streaming') {
          stopPoll()
          if (store.conversationId && route.params.id !== store.conversationId) {
            void router.replace(`/chat/${store.conversationId}`)
          }
        }
      }, 250)
    }
  },
)
onBeforeUnmount(stopPoll)
</script>

<template>
  <ChatShell>
    <header class="chat-header">
      <div class="row gap-8 grow">
        <span class="title">{{ store.conversationTitle || '新对话' }}</span>
        <ElTag v-if="!conversationId && store.conversationId" size="small" type="info" effect="plain">新会话</ElTag>
      </div>
      <div class="row gap-8 header-actions">
        <ElTooltip :content="`当前渲染模式：${renderMode}（点击切换，用于对比低延迟渲染）`" placement="bottom">
          <ElButton size="small" plain @click="toggleRenderMode">
            {{ renderMode === 'smooth' ? '平滑渲染' : '原始渲染' }}
          </ElButton>
        </ElTooltip>
        <ModelPicker
          :settings="store.settings"
          :provider-name="store.activeProvider?.name"
          :model-label="store.activeModel?.label || store.activeModel?.id"
          @configure="openConfig('providers')"
        />
        <ElButton size="small" :icon="Setting" @click="openConfig('providers')" />
        <ElButton size="small" :icon="Monitor" @click="router.push('/admin')" />
        <ElButton size="small" :icon="theme === 'dark' ? Sunny : Moon" @click="toggleTheme" />
      </div>
    </header>

    <ElAlert
      v-if="store.providersLoaded && !store.providers.length"
      class="no-provider-alert"
      type="warning"
      :closable="false"
      show-icon
      title="尚未配置模型"
    >
      <template #default>
        点击
        <ElButton size="small" type="primary" link @click="openConfig('providers')">打开模型设置</ElButton>
        新增 Provider（网关路径 + API Key + 模型名），或直接点击对话框里的「填充 Mock 网关示例」配合本地 mock 网关体验。
      </template>
    </ElAlert>

    <div v-if="loading" class="conv-loading muted small">加载会话中…</div>
    <div v-else-if="loadError" class="conv-error small">{{ loadError }}</div>

    <ChatMessages v-else @regenerate="chat.regenerate()">
      <template #empty>
        <div class="empty-state">
          <img class="empty-logo" src="/logo.png" alt="logo" />
          <h2>流式响应 · 低延迟 · 多模态 学习台</h2>
          <p class="muted">
            每次回答都会显示 <b>首字延迟（TTFT）</b>、<b>总耗时</b>、<b>tok/s</b> 与 token 用量；可在设置中切换平滑/原始渲染对比。
          </p>
          <div class="quick-list">
            <ElButton size="small" plain @click="openConfig('providers')">① 配置模型 / 填充 Mock 示例</ElButton>
            <ElButton size="small" plain @click="openConfig('speech')">② 语音 STT / TTS 设置</ElButton>
            <ElButton size="small" plain @click="openConfig('render')">③ 渲染模式 & 故障实验说明</ElButton>
          </div>
          <div class="empty-tips muted small">
            试试：发送「写一段长文介绍一下流式响应」 · 粘贴一张截图 · 点麦克风录音 · 上传 PDF · 点击「自动朗读」
          </div>
        </div>
      </template>
    </ChatMessages>

    <ChatInput />

    <ProviderConfigDialog v-model="configOpen" :initial-tab="configTab" />
  </ChatShell>
</template>

<style scoped>
.chat-header {
  display: flex;
  align-items: center;
  gap: 12px;
  padding: 10px 16px;
  min-height: 52px;
  border-bottom: 1px solid var(--border);
  background: var(--panel);
}

.chat-header .title {
  font-weight: 600;
  font-size: 15px;
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}

.header-actions :deep(.el-button + .el-button) {
  margin-left: 0;
}

.no-provider-alert {
  margin: 10px 16px 0;
}

.conv-loading,
.conv-error {
  padding: 16px;
  text-align: center;
}
.conv-error {
  color: #f56c6c;
}

.empty-state {
  max-width: 640px;
  margin: 8vh auto 0;
  text-align: center;
  padding: 0 16px;
}

.empty-logo {
  width: 96px;
  height: 96px;
  display: block;
  margin: 0 auto 16px;
  border-radius: 50%;
  object-fit: cover;
  object-position: center 22%;
  border: 3px solid #fff;
  box-shadow: 0 8px 24px rgba(64, 158, 255, 0.28), 0 0 0 1px var(--border);
}

.empty-state h2 {
  font-size: 20px;
  font-weight: 600;
  margin: 0 0 8px;
}

.empty-state p {
  line-height: 1.7;
  margin: 0 0 18px;
}

.quick-list {
  display: flex;
  gap: 8px;
  justify-content: center;
  flex-wrap: wrap;
  margin-bottom: 18px;
}

.quick-list .el-button {
  margin-left: 0;
}

.empty-tips {
  line-height: 1.8;
}
</style>
