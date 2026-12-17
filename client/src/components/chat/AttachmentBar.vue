<script setup lang="ts">
import { computed } from 'vue'
import { ElIcon, ElButton } from 'element-plus'
import { Picture, Document, Close, Loading } from '@element-plus/icons-vue'
import type { Attachment, ImageAttachment, FileAttachment } from '@shared/types'
import { estimateDataUrlBytes, estimateTokens, formatBytes } from '@/utils/image'

const props = defineProps<{
  attachments: Attachment[]
  parsing?: boolean
}>()

const emit = defineEmits<{
  remove: [index: number]
}>()

const totalBytes = computed(() =>
  props.attachments.reduce((sum, a) => sum + (a.kind === 'image' ? estimateDataUrlBytes(a.dataUrl) : a.text.length), 0),
)

const totalTokens = computed(() =>
  props.attachments.reduce((sum, a) => sum + (a.kind === 'file' ? estimateTokens(a.text) : 0), 0),
)

function isImage(a: Attachment): a is ImageAttachment {
  return a.kind === 'image'
}
function isFile(a: Attachment): a is FileAttachment {
  return a.kind === 'file'
}
</script>

<template>
  <div v-if="attachments.length || parsing" class="att-bar">
    <div v-for="(a, i) in attachments" :key="i" class="att-item">
      <template v-if="isImage(a)">
        <img :src="a.dataUrl" :alt="a.name" class="att-thumb" />
        <div class="att-meta">
          <div class="att-name">{{ a.name }}</div>
          <div class="muted small">{{ a.width }}×{{ a.height }} · {{ formatBytes(estimateDataUrlBytes(a.dataUrl)) }}</div>
        </div>
      </template>
      <template v-else-if="isFile(a)">
        <ElIcon class="att-icon"><Document /></ElIcon>
        <div class="att-meta">
          <div class="att-name">{{ a.name }}</div>
          <div class="muted small">
            {{ a.text.length }} 字符{{ a.pages ? ` · ${a.pages} 页` : '' }} · ≈{{ estimateTokens(a.text) }} tokens
            <span v-if="a.truncated" class="warn"> · 已截断</span>
          </div>
        </div>
      </template>
      <ElButton size="small" text :icon="Close" class="att-remove" @click="emit('remove', i)" />
    </div>
    <div v-if="parsing" class="att-item parsing">
      <ElIcon class="is-loading"><Loading /></ElIcon>
      <span class="small">正在解析文档…</span>
    </div>
    <div v-if="attachments.length" class="att-summary muted small">
      <ElIcon><Picture /></ElIcon>
      共 {{ attachments.length }} 个附件 · 请求体约 {{ formatBytes(totalBytes) }}<template v-if="totalTokens"> · 文档 ≈{{ totalTokens }} tokens</template>
    </div>
  </div>
</template>

<style scoped>
.att-bar {
  display: flex;
  flex-wrap: wrap;
  gap: 8px;
  margin-bottom: 8px;
}

.att-item {
  display: flex;
  align-items: center;
  gap: 8px;
  padding: 6px 8px;
  border: 1px solid var(--border);
  border-radius: 8px;
  background: var(--panel);
  max-width: 100%;
}

.att-thumb {
  width: 44px;
  height: 44px;
  object-fit: cover;
  border-radius: 6px;
  flex: 0 0 44px;
}

.att-icon {
  width: 28px;
  height: 28px;
  color: var(--primary);
  flex: 0 0 28px;
}

.att-meta {
  min-width: 0;
}

.att-name {
  font-size: 12.5px;
  max-width: 220px;
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}

.att-remove {
  padding: 2px !important;
}

.att-summary {
  display: flex;
  align-items: center;
  gap: 4px;
  width: 100%;
}

.warn {
  color: #e6a23c;
}

.parsing {
  color: var(--text-2);
  padding: 10px 12px;
}
</style>
