<script setup lang="ts">
import { onMounted, ref } from 'vue'
import { ElCard, ElTable, ElTableColumn, ElTag, ElButton, ElInput, ElDrawer, ElMessageBox, ElMessage, ElPagination } from 'element-plus'
import { Search, Refresh, Delete, View } from '@element-plus/icons-vue'
import type { Conversation, ConversationSummary } from '@shared/types'
import { api, errorMessage } from '@/utils/api'

const q = ref('')
const loading = ref(false)
const page = ref(1)
const pageSize = 20
const list = ref<ConversationSummary[]>([])
const total = ref(0)

async function load() {
  loading.value = true
  try {
    const all = await api.get<ConversationSummary[]>('/api/admin/conversations', { query: { q: q.value || undefined } })
    total.value = all.length
    // 前端分页：数据量小，直接切
    list.value = all.slice((page.value - 1) * pageSize, page.value * pageSize)
  } finally {
    loading.value = false
  }
}

const detailOpen = ref(false)
const detail = ref<Conversation | null>(null)
async function openDetail(id: string) {
  detailOpen.value = true
  detail.value = null
  detail.value = await api.get<Conversation>(`/api/admin/conversations/${id}`)
}

async function remove(id: string, title: string) {
  try {
    await ElMessageBox.confirm(`确定删除会话「${title || '新对话'}」？`, '删除会话', { type: 'warning' })
  } catch {
    return
  }
  await api.del(`/api/admin/conversations/${id}`)
  ElMessage.success('已删除')
  if (detailOpen.value && detail.value?.id === id) detailOpen.value = false
  await load()
}

function onSearch() {
  page.value = 1
  void load()
}

function onPage(p: number) {
  page.value = p
  void load()
}

onMounted(load)
void errorMessage
</script>

<template>
  <div class="page">
    <ElCard shadow="never">
      <template #header>
        <div class="row gap-8" style="justify-content: space-between">
          <div class="row gap-8 grow">
            <ElInput v-model="q" placeholder="按标题搜索" clearable style="max-width: 260px" @keyup.enter="onSearch" @clear="onSearch" />
            <ElButton :icon="Search" @click="onSearch">搜索</ElButton>
          </div>
          <ElButton :icon="Refresh" @click="load">刷新</ElButton>
        </div>
      </template>

      <ElTable :data="list" v-loading="loading" size="small" stripe>
        <ElTableColumn label="标题" min-width="240" show-overflow-tooltip>
          <template #default="{ row }">
            <ElButton link type="primary" @click="openDetail(row.id)">{{ row.title || '新对话' }}</ElButton>
          </template>
        </ElTableColumn>
        <ElTableColumn prop="model" label="模型" min-width="130" />
        <ElTableColumn prop="provider" label="Provider" min-width="120" />
        <ElTableColumn prop="messageCount" label="消息数" width="80" />
        <ElTableColumn label="更新时间" width="170">
          <template #default="{ row }">{{ new Date(row.updatedAt).toLocaleString() }}</template>
        </ElTableColumn>
        <ElTableColumn label="操作" width="150" fixed="right">
          <template #default="{ row }">
            <ElButton size="small" :icon="View" text @click="openDetail(row.id)">查看</ElButton>
            <ElButton size="small" :icon="Delete" text type="danger" @click="remove(row.id, row.title)">删除</ElButton>
          </template>
        </ElTableColumn>
      </ElTable>

      <ElPagination
        v-if="total > pageSize"
        style="margin-top: 12px; justify-content: flex-end"
        layout="total, prev, pager, next"
        :total="total"
        :page-size="pageSize"
        :current-page="page"
        @current-change="onPage"
      />
    </ElCard>

    <ElDrawer v-model="detailOpen" :title="detail?.title || '会话详情'" size="720px">
      <div v-if="!detail" class="muted">加载中…</div>
      <template v-else>
        <div class="muted small" style="margin-bottom: 12px">
          {{ detail.provider }} / {{ detail.model }} · 创建于 {{ new Date(detail.createdAt).toLocaleString() }}
        </div>
        <div v-for="m in detail.messages" :key="m.id" class="d-msg" :class="m.role">
          <div class="d-role">
            <b>{{ m.role === 'user' ? '用户' : '助手' }}</b>
            <ElTag size="small" :type="m.status === 'done' ? 'success' : m.status === 'error' ? 'danger' : m.status === 'streaming' ? 'primary' : 'warning'" effect="plain">
              {{ m.status }}
            </ElTag>
            <span class="muted small">{{ new Date(m.createdAt).toLocaleString() }}</span>
          </div>
          <div v-if="m.reasoning" class="d-reasoning"><b class="small">思考过程：</b>{{ m.reasoning }}</div>
          <div v-if="m.attachments?.length" class="d-att">
            <ElTag v-for="(a, i) in m.attachments" :key="i" size="small" effect="plain">
              {{ a.kind === 'image' ? `图片 ${a.name}` : `文档 ${a.name}` }}
            </ElTag>
          </div>
          <div class="d-text">{{ m.text || '（无文本）' }}</div>
          <div v-if="m.error" class="d-error small">错误：{{ m.error }}</div>
          <div v-if="m.metrics || m.usage" class="muted small">
            <template v-if="m.metrics?.ttftMs != null">TTFT {{ m.metrics.ttftMs }}ms · </template>
            <template v-if="m.metrics?.totalMs != null">总耗时 {{ m.metrics.totalMs }}ms · </template>
            <template v-if="m.metrics?.tokensPerSec != null">{{ m.metrics.tokensPerSec }} tok/s{{ m.metrics.estimated ? '（估算）' : '' }} · </template>
            <template v-if="m.usage">tokens {{ m.usage.promptTokens }} → {{ m.usage.completionTokens }}</template>
          </div>
        </div>
      </template>
    </ElDrawer>
  </div>
</template>

<style scoped>
.d-msg {
  border: 1px solid var(--border);
  border-radius: 8px;
  padding: 10px 12px;
  margin-bottom: 10px;
}

.d-msg.user {
  background: var(--user-bubble);
}

.d-role {
  display: flex;
  align-items: center;
  gap: 8px;
  margin-bottom: 6px;
}

.d-reasoning {
  background: var(--reasoning-bg);
  border-radius: 6px;
  padding: 6px 8px;
  margin-bottom: 6px;
  white-space: pre-wrap;
  word-break: break-word;
  color: var(--text-2);
}

.d-text {
  white-space: pre-wrap;
  word-break: break-word;
  line-height: 1.65;
}

.d-att {
  display: flex;
  gap: 4px;
  flex-wrap: wrap;
  margin-bottom: 6px;
}

.d-error {
  color: #f56c6c;
  margin-top: 6px;
}
</style>
