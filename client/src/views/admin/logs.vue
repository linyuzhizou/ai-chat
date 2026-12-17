<script setup lang="ts">
import { onMounted, ref } from 'vue'
import { ElCard, ElTable, ElTableColumn, ElTag, ElButton, ElInput, ElSelect, ElOption, ElPagination } from 'element-plus'
import { Refresh, Search } from '@element-plus/icons-vue'
import type { GenerationRecord, ProviderPublic } from '@shared/types'
import { api } from '@/utils/api'

const page = ref(1)
const pageSize = ref(20)
const status = ref('')
const providerId = ref('')
const model = ref('')
const loading = ref(false)
const items = ref<GenerationRecord[]>([])
const total = ref(0)
const providers = ref<ProviderPublic[]>([])

async function load() {
  loading.value = true
  try {
    const res = await api.get<{ items: GenerationRecord[]; total: number }>('/api/admin/generations', {
      query: {
        page: page.value,
        pageSize: pageSize.value,
        status: status.value || undefined,
        providerId: providerId.value || undefined,
        model: model.value || undefined,
      },
    })
    items.value = res.items
    total.value = res.total
  } finally {
    loading.value = false
  }
}

function search() {
  page.value = 1
  void load()
}

function reset() {
  status.value = ''
  providerId.value = ''
  model.value = ''
  search()
}

function onPage(p: number) {
  page.value = p
  void load()
}

function onSize(s: number) {
  pageSize.value = s
  page.value = 1
  void load()
}

function statusType(s: string) {
  return s === 'done' ? 'success' : s === 'aborted' ? 'warning' : 'danger'
}

onMounted(async () => {
  providers.value = await api.get<ProviderPublic[]>('/api/providers').catch(() => [])
  await load()
})
</script>

<template>
  <div class="page">
    <ElCard shadow="never">
      <template #header>
        <div class="row gap-8" style="flex-wrap: wrap">
          <ElSelect v-model="status" placeholder="状态" clearable style="width: 120px" @change="search">
            <ElOption label="done" value="done" />
            <ElOption label="aborted" value="aborted" />
            <ElOption label="error" value="error" />
          </ElSelect>
          <ElSelect v-model="providerId" placeholder="Provider" clearable style="width: 180px" @change="search">
            <ElOption v-for="p in providers" :key="p.id" :label="p.name" :value="p.id" />
          </ElSelect>
          <ElInput v-model="model" placeholder="模型名包含…" clearable style="width: 180px" @keyup.enter="search" @clear="search" />
          <ElButton :icon="Search" @click="search">查询</ElButton>
          <ElButton text @click="reset">重置</ElButton>
          <div class="grow" />
          <ElButton :icon="Refresh" @click="load">刷新</ElButton>
        </div>
      </template>

      <ElTable :data="items" v-loading="loading" size="small" stripe>
        <ElTableColumn label="时间" width="160">
          <template #default="{ row }">{{ new Date(row.createdAt).toLocaleString() }}</template>
        </ElTableColumn>
        <ElTableColumn prop="providerName" label="Provider" min-width="120" show-overflow-tooltip />
        <ElTableColumn prop="protocol" label="协议" width="90" />
        <ElTableColumn prop="model" label="模型" min-width="130" show-overflow-tooltip />
        <ElTableColumn label="状态" width="86">
          <template #default="{ row }">
            <ElTag size="small" :type="statusType(row.status)">{{ row.status }}</ElTag>
          </template>
        </ElTableColumn>
        <ElTableColumn label="TTFT 前端" width="96">
          <template #default="{ row }">{{ row.ttftMs != null ? `${row.ttftMs} ms` : '—' }}</template>
        </ElTableColumn>
        <ElTableColumn label="TTFT 服务端" width="104">
          <template #default="{ row }">{{ row.serverTtftMs != null ? `${row.serverTtftMs} ms` : '—' }}</template>
        </ElTableColumn>
        <ElTableColumn label="总耗时" width="96">
          <template #default="{ row }">{{ row.totalMs != null ? `${row.totalMs} ms` : '—' }}</template>
        </ElTableColumn>
        <ElTableColumn label="生成耗时" width="96">
          <template #default="{ row }">{{ row.genMs != null ? `${row.genMs} ms` : '—' }}</template>
        </ElTableColumn>
        <ElTableColumn label="tok/s" width="110">
          <template #default="{ row }">
            {{ row.tokensPerSec != null ? `${row.tokensPerSec}${row.estimated ? ' *' : ''}` : '—' }}
          </template>
        </ElTableColumn>
        <ElTableColumn label="Tokens 入→出" width="130">
          <template #default="{ row }">
            {{ row.promptTokens ?? '—' }} → {{ row.completionTokens ?? '—' }}
          </template>
        </ElTableColumn>
        <ElTableColumn prop="error" label="错误信息" min-width="200" show-overflow-tooltip />
      </ElTable>

      <ElPagination
        style="margin-top: 12px; justify-content: flex-end"
        layout="total, sizes, prev, pager, next"
        :total="total"
        :page-size="pageSize"
        :current-page="page"
        :page-sizes="[10, 20, 50, 100]"
        @current-change="onPage"
        @size-change="onSize"
      />
      <div class="muted small" style="margin-top: 8px">* tok/s 为估算值（上游未返回 usage）。</div>
    </ElCard>
  </div>
</template>
