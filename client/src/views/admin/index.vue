<script setup lang="ts">
import { onMounted, ref } from 'vue'
import { ElCard, ElTable, ElTableColumn, ElTag, ElButton } from 'element-plus'
import type { AdminOverview } from '@shared/types'
import { api, errorMessage } from '@/utils/api'

const data = ref<AdminOverview | null>(null)
const error = ref('')
const loading = ref(false)

async function refresh() {
  loading.value = true
  error.value = ''
  try {
    data.value = await api.get<AdminOverview>('/api/admin/overview')
  } catch (e) {
    error.value = errorMessage(e, '加载失败')
  } finally {
    loading.value = false
  }
}
onMounted(refresh)

const fmt = (n: number | null | undefined, suffix = '') => (n == null ? '—' : `${n}${suffix}`)

function statusType(s: string) {
  return s === 'done' ? 'success' : s === 'aborted' ? 'warning' : 'danger'
}
</script>

<template>
  <div class="page">
    <div v-if="error" class="muted">加载失败：{{ error }}</div>
    <template v-else-if="data">
      <div class="cards">
        <div class="stat-card">
          <div class="label">会话数</div>
          <div class="value">{{ data.totals.conversations }}</div>
          <div class="sub">消息 {{ data.totals.messages }} 条</div>
        </div>
        <div class="stat-card">
          <div class="label">生成次数</div>
          <div class="value">{{ data.totals.generations }}</div>
          <div class="sub">错误 {{ data.totals.errors }} · 中断 {{ data.totals.aborted }}</div>
        </div>
        <div class="stat-card">
          <div class="label">Token 用量</div>
          <div class="value">{{ data.totals.promptTokens + data.totals.completionTokens }}</div>
          <div class="sub">输入 {{ data.totals.promptTokens }} · 输出 {{ data.totals.completionTokens }}</div>
        </div>
        <div class="stat-card">
          <div class="label">平均 TTFT（首字延迟）</div>
          <div class="value">{{ fmt(data.latency.avgTtftMs, ' ms') }}</div>
          <div class="sub">P50 {{ fmt(data.latency.p50TtftMs, ' ms') }} · P95 {{ fmt(data.latency.p95TtftMs, ' ms') }}</div>
        </div>
        <div class="stat-card">
          <div class="label">平均吞吐</div>
          <div class="value">{{ fmt(data.latency.avgTokensPerSec, ' tok/s') }}</div>
          <div class="sub">生成阶段（首字之后）</div>
        </div>
        <div class="stat-card">
          <div class="label">错误率</div>
          <div class="value">{{ data.latency.errorRate == null ? '—' : `${(data.latency.errorRate * 100).toFixed(1)}%` }}</div>
          <div class="sub">error / 总生成次数</div>
        </div>
      </div>

      <ElCard v-loading="loading" shadow="never">
        <template #header>
          <div class="row" style="justify-content: space-between">
            <span>最近 10 次生成</span>
            <ElButton size="small" text @click="refresh()">刷新</ElButton>
          </div>
        </template>
        <ElTable :data="data.recent" size="small" stripe>
          <ElTableColumn label="时间" width="150">
            <template #default="{ row }">{{ new Date(row.createdAt).toLocaleString() }}</template>
          </ElTableColumn>
          <ElTableColumn prop="providerName" label="Provider" min-width="120" />
          <ElTableColumn prop="model" label="模型" min-width="140" />
          <ElTableColumn label="协议" width="90">
            <template #default="{ row }">
              <ElTag size="small" effect="plain">{{ row.protocol }}</ElTag>
            </template>
          </ElTableColumn>
          <ElTableColumn label="状态" width="80">
            <template #default="{ row }">
              <ElTag size="small" :type="statusType(row.status)">{{ row.status }}</ElTag>
            </template>
          </ElTableColumn>
          <ElTableColumn label="TTFT(前端/服务端)" min-width="150">
            <template #default="{ row }">
              {{ row.ttftMs ?? '—' }} / {{ row.serverTtftMs ?? '—' }} ms
            </template>
          </ElTableColumn>
          <ElTableColumn label="总耗时" width="100">
            <template #default="{ row }">{{ row.totalMs != null ? `${row.totalMs} ms` : '—' }}</template>
          </ElTableColumn>
          <ElTableColumn label="tok/s" width="110">
            <template #default="{ row }">
              {{ row.tokensPerSec != null ? `${row.tokensPerSec}${row.estimated ? '*' : ''}` : '—' }}
            </template>
          </ElTableColumn>
          <ElTableColumn label="Tokens 入→出" width="120">
            <template #default="{ row }">{{ row.promptTokens ?? '—' }} → {{ row.completionTokens ?? '—' }}</template>
          </ElTableColumn>
          <ElTableColumn prop="error" label="错误" min-width="180" show-overflow-tooltip />
        </ElTable>
        <div class="muted small" style="margin-top: 8px">* 表示无 usage，tok/s 为按字符估算；TTFT 前一个数为浏览器测得，后一个数为服务端观测到的上游首块耗时。</div>
      </ElCard>
    </template>
  </div>
</template>
