<script setup lang="ts">
import { computed } from 'vue'
import { ElButton, ElTooltip, ElTag, ElIcon } from 'element-plus'
import {
  Refresh,
  CopyDocument,
  VideoPlay,
  VideoPause,
  Document,
  WarningFilled,
  Loading,
  User,
  Link,
} from '@element-plus/icons-vue'
import type { ChatMessage, ImageAttachment, FileAttachment } from '@shared/types'
import { useTtsQueue } from '@/composables/useTts'
import { useChatStore } from '@/stores/chat'
import { formatBytes } from '@/utils/image'
import MessageContent from '@/components/chat/MessageContent.vue'
import ReasoningBlock from '@/components/chat/ReasoningBlock.vue'

const props = defineProps<{
  message: ChatMessage
  /** 是否是最后一条 assistant 消息（显示"重新生成"） */
  isLastAssistant?: boolean
}>()

const emit = defineEmits<{
  regenerate: []
  copy: [text: string]
}>()

const store = useChatStore()
const tts = useTtsQueue()

const isUser = computed(() => props.message.role === 'user')
const isStreaming = computed(() => props.message.status === 'streaming')
const images = computed(() => (props.message.attachments || []).filter((a): a is ImageAttachment => a.kind === 'image'))
const files = computed(() => (props.message.attachments || []).filter((a): a is FileAttachment => a.kind === 'file'))

const speaking = computed(() => tts.isSpeaking(props.message.id))

function toggleSpeak() {
  if (speaking.value) {
    tts.stop()
  } else {
    tts.speakNow(props.message.id, props.message.text, store.settings?.tts ?? null)
  }
}

const statusLabel = computed(() => {
  switch (props.message.status) {
    case 'aborted':
      return '已停止（保留已生成内容）'
    case 'error':
      return '生成失败'
    case 'interrupted':
      return '上次生成未完成（页面已刷新或离开）'
    default:
      return ''
  }
})

const metrics = computed(() => props.message.metrics)
</script>

<template>
  <div class="msg" :class="isUser ? 'msg-user' : 'msg-assistant'">
    <!-- 头像：助手用项目 logo，用户用图标头像 -->
    <div v-if="isUser" class="msg-avatar msg-avatar-user" aria-hidden="true">
      <ElIcon><User /></ElIcon>
    </div>
    <img v-else class="msg-avatar msg-avatar-assistant" src="/logo.png" alt="AI" />

    <div class="msg-bubble">
      <!-- 图片附件 -->
      <div v-if="images.length" class="msg-images">
        <ElImage
          v-for="(img, i) in images"
          :key="i"
          :src="img.dataUrl"
          :preview-src-list="images.map(x => x.dataUrl)"
          :initial-index="i"
          fit="cover"
          class="msg-image"
          :alt="img.name"
        />
      </div>

      <!-- 文件附件 -->
      <div v-if="files.length" class="msg-files">
        <div v-for="(f, i) in files" :key="i" class="msg-file">
          <ElIcon><Document /></ElIcon>
          <span class="file-name">{{ f.name }}</span>
          <span class="muted small">
            {{ f.text.length }} 字符{{ f.pages ? ` · ${f.pages} 页` : '' }}{{ f.truncated ? ' · 已截断' : '' }}
          </span>
        </div>
      </div>

      <!-- 推理过程 -->
      <ReasoningBlock
        v-if="message.reasoning"
        :reasoning="message.reasoning"
        :streaming="isStreaming && !message.text"
      />

      <!-- 正文 -->
      <MessageContent v-if="message.text" :text="message.text" :streaming="isStreaming" />
      <div v-else-if="isStreaming" class="typing muted">
        <ElIcon class="is-loading"><Loading /></ElIcon>
        <span>{{ message.reasoning ? '正在整理答案…' : '等待模型响应…' }}</span>
      </div>

      <!-- 状态行 -->
      <div v-if="statusLabel" class="msg-status small" :class="message.status">
        <ElIcon><WarningFilled /></ElIcon>
        <span>{{ statusLabel }}</span>
      </div>
      <div v-if="message.error" class="msg-error small">
        <div class="err-title"><ElIcon><WarningFilled /></ElIcon> {{ message.error }}</div>
        <div v-if="message.status === 'error'" class="muted">这属于{{ message.text ? '流中错误（已保留收到的内容）' : '首字节前错误（可重试或换模型）' }}</div>
      </div>

      <!-- 联网搜索参考来源 -->
      <div v-if="!isUser && message.sources && message.sources.length" class="msg-sources">
        <div class="sources-title"><ElIcon><Link /></ElIcon> 参考来源（{{ message.sources.length }}）</div>
        <ol class="sources-list">
          <li v-for="(src, i) in message.sources" :key="src.url + i">
            <a :href="src.url" target="_blank" rel="noopener noreferrer">{{ src.title || src.url }}</a>
          </li>
        </ol>
      </div>

      <!-- 指标条 -->
      <div v-if="!isUser && !isStreaming && metrics" class="msg-metrics small muted">
        <span v-if="metrics.ttftMs != null" class="metric" title="请求发出 → 首个内容事件">
          首字 {{ metrics.ttftMs }}ms
          <template v-if="metrics.serverTtftMs != null">（服务端 {{ metrics.serverTtftMs }}ms）</template>
        </span>
        <span v-if="metrics.totalMs != null" class="metric" title="请求发出 → 流结束">总耗时 {{ metrics.totalMs }}ms</span>
        <span v-if="metrics.tokensPerSec != null" class="metric" :title="metrics.estimated ? '无 usage，按字符估算' : '按 usage.completion_tokens 计算'">
          {{ metrics.tokensPerSec }} tok/s{{ metrics.estimated ? '（估算）' : '' }}
        </span>
        <span v-if="message.usage" class="metric">
          {{ message.usage.promptTokens }} → {{ message.usage.completionTokens }} tokens
        </span>
        <ElTag v-if="message.model" size="small" effect="plain">{{ message.model }}</ElTag>
      </div>

      <!-- 操作 -->
      <div v-if="!isStreaming && (message.text || message.reasoning)" class="msg-actions">
        <ElTooltip v-if="!isUser && message.text" content="复制正文" placement="top">
          <ElButton size="small" text :icon="CopyDocument" @click="emit('copy', message.text)" />
        </ElTooltip>
        <ElTooltip v-if="!isUser && message.text" :content="speaking ? '停止朗读' : '朗读这条回答'" placement="top">
          <ElButton size="small" text :icon="speaking ? VideoPause : VideoPlay" @click="toggleSpeak" />
        </ElTooltip>
        <ElTooltip v-if="!isUser && isLastAssistant" content="重新生成" placement="top">
          <ElButton size="small" text :icon="Refresh" @click="emit('regenerate')" />
        </ElTooltip>
      </div>
    </div>
  </div>
</template>

<style scoped>
.msg {
  display: flex;
  align-items: flex-start;
  gap: 10px;
  margin-bottom: 18px;
}

.msg-user {
  flex-direction: row-reverse;
}

.msg-assistant {
  flex-direction: row;
}

/* 头像 */
.msg-avatar {
  width: 36px;
  height: 36px;
  flex: 0 0 36px;
  border-radius: 50%;
  margin-top: 2px;
  user-select: none;
}

.msg-avatar-assistant {
  object-fit: cover;
  object-position: center 22%;
  border: 2px solid #fff;
  box-shadow: 0 0 0 1px var(--border), 0 2px 6px rgba(0, 0, 0, 0.08);
  background: var(--panel);
}

html.dark .msg-avatar-assistant {
  border-color: #2b2b2c;
}

.msg-avatar-user {
  display: flex;
  align-items: center;
  justify-content: center;
  background: linear-gradient(135deg, #dbeafe, #bfdbfe);
  color: #2563eb;
  font-size: 18px;
  border: 2px solid #fff;
  box-shadow: 0 0 0 1px var(--border);
}

html.dark .msg-avatar-user {
  background: linear-gradient(135deg, #1e3a5f, #1e40af);
  color: #bfdbfe;
  border-color: #2b2b2c;
}

.msg-bubble {
  max-width: min(820px, 92%);
  min-width: 0;
  padding: 12px 16px;
  border-radius: 14px;
  border: 1px solid var(--border);
  background: var(--assistant-bubble);
  line-height: 1.65;
  font-size: 14.5px;
}

.msg-user .msg-bubble {
  background: var(--user-bubble);
  border-color: transparent;
}

/* 用户消息同样走 MessageContent（markdown-it 输出），换行已由 breaks:true 转成 <br>；
   这里不能再设 white-space: pre-wrap——markdown-it 输出块之间与末尾的换行会被当成空白行显示，导致气泡下方留白 */
.msg-user .msg-bubble :deep(.md-body) {
  white-space: normal;
}

.msg-images {
  display: flex;
  flex-wrap: wrap;
  gap: 8px;
  margin-bottom: 8px;
}

.msg-image {
  width: 96px;
  height: 96px;
  border-radius: 8px;
  overflow: hidden;
  cursor: zoom-in;
}

.msg-image :deep(img) {
  width: 100%;
  height: 100%;
  object-fit: cover;
}

.msg-files {
  display: flex;
  flex-direction: column;
  gap: 4px;
  margin-bottom: 8px;
}

.msg-file {
  display: flex;
  align-items: center;
  gap: 6px;
  padding: 4px 8px;
  border-radius: 6px;
  background: var(--code-bg);
  font-size: 13px;
}

.file-name {
  font-weight: 500;
}

.typing {
  display: flex;
  align-items: center;
  gap: 6px;
  font-size: 13px;
}

.msg-status {
  display: flex;
  align-items: center;
  gap: 4px;
  margin-top: 8px;
  color: var(--text-3);
}

.msg-status.aborted .el-icon,
.msg-status.interrupted .el-icon,
.msg-status.error .el-icon {
  color: #e6a23c;
}

.msg-error {
  margin-top: 8px;
  padding: 8px 10px;
  border-radius: 8px;
  background: rgba(245, 108, 108, 0.08);
  border: 1px solid rgba(245, 108, 108, 0.25);
  color: #f56c6c;
}

.err-title {
  display: flex;
  align-items: center;
  gap: 4px;
  word-break: break-word;
}

.msg-sources {
  margin-top: 10px;
  padding: 8px 10px;
  border-radius: 8px;
  background: var(--code-bg);
  font-size: 12.5px;
}

.sources-title {
  display: flex;
  align-items: center;
  gap: 4px;
  color: var(--text-2);
  margin-bottom: 4px;
  font-weight: 500;
}

.sources-list {
  margin: 0;
  padding-left: 1.4em;
  display: flex;
  flex-direction: column;
  gap: 2px;
}

.sources-list a {
  word-break: break-all;
}

.msg-metrics {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 6px 12px;
  margin-top: 10px;
  padding-top: 8px;
  border-top: 1px dashed var(--border);
  font-size: 12px;
}

.metric {
  white-space: nowrap;
}

.msg-actions {
  display: flex;
  gap: 2px;
  margin-top: 6px;
  margin-left: -6px;
}

.msg-actions :deep(.el-button + .el-button) {
  margin-left: 0;
}
</style>
