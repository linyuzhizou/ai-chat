<script setup lang="ts">
import { onMounted, ref } from 'vue'
import { ElCard, ElButton, ElTag, ElMessage, ElMessageBox, ElDialog, ElDrawer } from 'element-plus'
import { Plus, Edit, Delete, Connection, Refresh } from '@element-plus/icons-vue'
import type { ProviderPublic } from '@shared/types'
import ProviderForm, { type ProviderFormValue } from '@/components/model/ProviderForm.vue'
import { api, errorMessage } from '@/utils/api'

const providers = ref<ProviderPublic[]>([])
const loading = ref(false)
const settings = ref<{ activeProviderId: string; activeModelId: string } | null>(null)

async function load() {
  loading.value = true
  try {
    providers.value = await api.get<ProviderPublic[]>('/api/providers')
    settings.value = await api.get('/api/settings')
  } finally {
    loading.value = false
  }
}

// ── 编辑/新增 ──
const editorOpen = ref(false)
const editing = ref<ProviderPublic | null>(null)
const form = ref<ProviderFormValue>(emptyForm())
const saving = ref(false)

function emptyForm(): ProviderFormValue {
  return { name: '', protocol: 'openai', baseURL: '', apiKey: '', models: [] }
}

function openCreate() {
  editing.value = null
  form.value = emptyForm()
  editorOpen.value = true
}

function openEdit(p: ProviderPublic) {
  editing.value = p
  form.value = {
    name: p.name,
    protocol: p.protocol,
    baseURL: p.baseURL,
    apiKey: '', // 留空保留
    models: p.models.map(m => ({ ...m, capabilities: { vision: !!m.capabilities.vision, reasoning: !!m.capabilities.reasoning, webSearch: !!m.capabilities.webSearch } })),
  }
  editorOpen.value = true
}

async function save() {
  const f = form.value
  if (!f.name.trim()) return ElMessage.error('请填写名称')
  if (!/^https?:\/\//i.test(f.baseURL.trim())) return ElMessage.error('网关路径必须以 http:// 或 https:// 开头')
  if (!editing.value && !f.apiKey) return ElMessage.error('请填写 API Key')
  const ids = f.models.map(m => m.id.trim())
  if (ids.some(i => !i)) return ElMessage.error('模型名不能为空')
  if (new Set(ids).size !== ids.length) return ElMessage.error('模型名不能重复')

  saving.value = true
  try {
    const body = {
      ...f,
      models: f.models.map(m => ({
        id: m.id.trim(),
        label: (m.label || m.id).trim(),
        capabilities: m.capabilities,
        isDefault: m.isDefault,
      })),
    }
    if (editing.value) {
      await api.put(`/api/providers/${editing.value.id}`, body)
      ElMessage.success('已保存')
    } else {
      await api.post('/api/providers', body)
      ElMessage.success('已新增')
    }
    editorOpen.value = false
    await load()
  } catch (e) {
    ElMessage.error(`保存失败：${errorMessage(e)}`)
  } finally {
    saving.value = false
  }
}

async function remove(p: ProviderPublic) {
  try {
    await ElMessageBox.confirm(`确定删除 Provider「${p.name}」？使用它的设置会被清理。`, '删除 Provider', { type: 'warning' })
  } catch {
    return
  }
  await api.del(`/api/providers/${p.id}`)
  ElMessage.success('已删除')
  await load()
}

// ── 测试连接 ──
const testingId = ref('')
const testResult = ref<Record<string, { ok: boolean; latencyMs: number; models?: string[]; error?: string }>>({})
async function test(p: ProviderPublic) {
  testingId.value = p.id
  try {
    testResult.value[p.id] = await api.post(`/api/providers/${p.id}/test`)
  } catch (e) {
    testResult.value[p.id] = { ok: false, latencyMs: 0, error: errorMessage(e) }
  } finally {
    testingId.value = ''
  }
}

onMounted(load)
</script>

<template>
  <div class="page">
    <ElCard shadow="never">
      <template #header>
        <div class="row" style="justify-content: space-between">
          <span>Provider 配置（Key 仅保存在服务端，列表只显示掩码）</span>
          <div class="row gap-8">
            <ElButton :icon="Refresh" size="small" @click="load">刷新</ElButton>
            <ElButton type="primary" :icon="Plus" size="small" @click="openCreate">新增 Provider</ElButton>
          </div>
        </div>
      </template>

      <div v-loading="loading" class="prov-list">
        <div v-for="p in providers" :key="p.id" class="prov-card">
          <div class="prov-info">
            <div class="prov-name">
              <ElTag size="small" :type="p.protocol === 'anthropic' ? 'warning' : 'primary'" effect="plain">
                {{ p.protocol === 'anthropic' ? 'Anthropic' : 'OpenAI 兼容' }}
              </ElTag>
              <span>{{ p.name }}</span>
              <ElTag v-if="p.id === settings?.activeProviderId" size="small" type="success" effect="light">当前</ElTag>
            </div>
            <div class="mono small muted">{{ p.baseURL }}</div>
            <div class="small muted">
              Key：{{ p.hasKey ? p.keyHint : '未配置' }} · 更新于 {{ new Date(p.updatedAt).toLocaleString() }}
            </div>
            <div class="models-row">
              <div v-for="m in p.models" :key="m.id" class="model-chip">
                <span class="mono">{{ m.id }}</span>
                <span v-if="m.label && m.label !== m.id" class="muted">（{{ m.label }}）</span>
                <ElTag v-if="m.capabilities.vision" size="small" type="success" effect="plain">视觉</ElTag>
                <ElTag v-if="m.capabilities.reasoning" size="small" type="warning" effect="plain">推理</ElTag>
                <ElTag v-if="m.capabilities.webSearch" size="small" type="primary" effect="plain">联网</ElTag>
              </div>
              <span v-if="!p.models.length" class="muted small">未配置模型</span>
            </div>
            <div v-if="testResult[p.id]" class="small" :class="testResult[p.id]!.ok ? 'ok' : 'fail'">
              <template v-if="testResult[p.id]!.ok">
                ✓ 连接成功 · {{ testResult[p.id]!.latencyMs }}ms
                <template v-if="testResult[p.id]!.models"> · 网关返回 {{ testResult[p.id]!.models!.length }} 个模型</template>
              </template>
              <template v-else>✗ {{ testResult[p.id]!.error }}（{{ testResult[p.id]!.latencyMs }}ms）</template>
            </div>
          </div>
          <div class="prov-actions">
            <ElButton size="small" :icon="Connection" :loading="testingId === p.id" @click="test(p)">测试连接</ElButton>
            <ElButton size="small" :icon="Edit" @click="openEdit(p)">编辑</ElButton>
            <ElButton size="small" :icon="Delete" type="danger" text @click="remove(p)">删除</ElButton>
          </div>
        </div>
        <div v-if="!providers.length && !loading" class="muted" style="text-align: center; padding: 24px">
          暂无 Provider，点击右上角「新增 Provider」。也可以到聊天页的「模型与设置」里用 Mock 示例快速开始。
        </div>
      </div>
    </ElCard>

    <ElDialog v-model="editorOpen" :title="editing ? `编辑：${editing.name}` : '新增 Provider'" width="760px" :close-on-click-modal="false" top="6vh">
      <ProviderForm v-model="form" :editing="editing" />
      <template #footer>
        <ElButton @click="editorOpen = false">取消</ElButton>
        <ElButton type="primary" :loading="saving" @click="save">{{ editing ? '保存修改' : '新增' }}</ElButton>
      </template>
    </ElDialog>
  </div>
</template>

<style scoped>
.prov-list {
  display: flex;
  flex-direction: column;
  gap: 10px;
}

.prov-card {
  display: flex;
  gap: 12px;
  padding: 12px 14px;
  border: 1px solid var(--border);
  border-radius: 8px;
  align-items: flex-start;
}

.prov-info {
  flex: 1;
  min-width: 0;
  display: flex;
  flex-direction: column;
  gap: 4px;
}

.prov-name {
  display: flex;
  align-items: center;
  gap: 6px;
  font-weight: 600;
}

.prov-actions {
  display: flex;
  flex-direction: column;
  gap: 6px;
  flex: 0 0 auto;
}

.prov-actions :deep(.el-button + .el-button) {
  margin-left: 0;
}

.models-row {
  display: flex;
  flex-wrap: wrap;
  gap: 6px;
  margin-top: 4px;
}

.model-chip {
  display: inline-flex;
  align-items: center;
  gap: 4px;
  padding: 2px 8px;
  border-radius: 6px;
  background: var(--code-bg);
  font-size: 12px;
}

.ok {
  color: #67c23a;
}
.fail {
  color: #f56c6c;
}
</style>
