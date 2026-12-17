<script setup lang="ts">
import { computed } from 'vue'
import type { ModelConfig, Protocol, ProviderPublic } from '@shared/types'
import { ElButton, ElInput, ElSelect, ElOption, ElSwitch, ElTooltip, ElForm } from 'element-plus'
import { Plus, Delete, WarningFilled } from '@element-plus/icons-vue'

export interface ProviderFormValue {
  name: string
  protocol: Protocol
  baseURL: string
  apiKey: string
  models: ModelConfig[]
}

const props = defineProps<{
  /** 编辑已有 Provider 时传入，用于显示 Key 掩码占位 */
  editing?: ProviderPublic | null
}>()

// 表单状态由父组件通过 v-model 传入；这里用 defineModel 提升到父级（对话框/后台页复用）
const value = defineModel<ProviderFormValue>({ required: true })

const isEditing = computed(() => Boolean(props.editing))

const placeholderBase = computed(() =>
  value.value.protocol === 'anthropic'
    ? 'https://api.anthropic.com（/v1 会自动补全）'
    : 'https://api.openai.com/v1',
)

const placeholderKey = computed(() => {
  if (isEditing.value) {
    return value.value.apiKey || `留空则保持不变（当前 ${props.editing?.keyHint || '已配置'}）`
  }
  return value.value.protocol === 'anthropic' ? 'sk-ant-…' : 'sk-…'
})

function addModel() {
  value.value.models.push({
    id: '',
    label: '',
    capabilities: { vision: false, reasoning: false, webSearch: false },
  })
}

function removeModel(idx: number) {
  value.value.models.splice(idx, 1)
}

function setDefault(idx: number) {
  value.value.models.forEach((m, i) => {
    m.isDefault = i === idx
  })
}
</script>

<template>
  <ElForm label-position="top" class="provider-form" @submit.prevent>
    <div class="grid-2">
      <ElForm-item label="名称" required>
        <ElInput v-model="value.name" placeholder="例如：OpenAI 官方 / 公司网关 / Mock 网关" maxlength="60" />
      </ElForm-item>
      <ElForm-item label="协议（决定请求格式与端点拼接）" required>
        <ElSelect v-model="value.protocol" style="width: 100%">
          <ElOption label="OpenAI 兼容（/chat/completions）" value="openai" />
          <ElOption label="Anthropic 兼容（/v1/messages）" value="anthropic" />
        </ElSelect>
      </ElForm-item>
    </div>

    <ElForm-item label="网关路径（baseURL，不含 /chat/completions 等端点）" required>
      <ElInput v-model="value.baseURL" :placeholder="placeholderBase" class="mono" />
      <div class="hint muted small">
        示例：OpenAI 官方 <code>https://api.openai.com/v1</code> · OpenRouter <code>https://openrouter.ai/api/v1</code> ·
        本地 mock <code>http://localhost:8787/v1</code>
      </div>
    </ElForm-item>

    <ElForm-item label="API Key（只保存在服务端 SQLite，页面与接口只回显掩码）" :required="!isEditing">
      <ElInput
        v-model="value.apiKey"
        type="password"
        show-password
        autocomplete="new-password"
        :placeholder="placeholderKey"
      />
      <div v-if="isEditing" class="hint muted small">
        编辑时留空 = 保留数据库中的原 Key。若要更换，直接输入新 Key。
      </div>
    </ElForm-item>

    <div class="models-head row">
      <div class="section-title">模型列表</div>
      <div class="muted small">模型名会原样发给网关（model 字段）；视觉/推理/联网用于能力校验与请求参数</div>
    </div>

    <div v-if="!value.models.length" class="empty-models muted small">
      <WarningFilled class="warn-icon" /> 还没有模型，请点击下方「添加模型」
    </div>

    <div v-for="(m, idx) in value.models" :key="idx" class="model-row">
      <ElInput v-model="m.id" placeholder="模型名（如 gpt-4o）" class="model-id mono" />
      <ElInput v-model="m.label" placeholder="显示名（可选）" class="model-label" />
      <ElTooltip content="支持图片输入" placement="top">
        <label class="cap"><ElSwitch v-model="m.capabilities.vision" size="small" /> <span class="small">视觉</span></label>
      </ElTooltip>
      <ElTooltip content="会输出思考过程（reasoning）" placement="top">
        <label class="cap"><ElSwitch v-model="m.capabilities.reasoning" size="small" /> <span class="small">推理</span></label>
      </ElTooltip>
      <ElTooltip content="允许模型联网搜索（OpenAI 兼容：web_search_options；Anthropic：web_search 服务端工具）" placement="top">
        <label class="cap"><ElSwitch v-model="m.capabilities.webSearch" size="small" /> <span class="small">联网</span></label>
      </ElTooltip>
      <ElTooltip content="设为默认模型" placement="top">
        <ElButton size="small" :type="m.isDefault ? 'primary' : 'default'" plain @click="setDefault(idx)">
          {{ m.isDefault ? '默认' : '设默认' }}
        </ElButton>
      </ElTooltip>
      <ElButton size="small" :icon="Delete" text type="danger" @click="removeModel(idx)" />
    </div>

    <ElButton size="small" :icon="Plus" plain @click="addModel">添加模型</ElButton>
  </ElForm>
</template>

<style scoped>
.provider-form {
  display: flex;
  flex-direction: column;
  gap: 2px;
}

.grid-2 {
  display: grid;
  grid-template-columns: 1fr 1fr;
  gap: 12px;
}

.hint {
  margin-top: 4px;
  line-height: 1.5;
}

.hint code {
  font-family: var(--mono);
  background: var(--code-bg);
  padding: 1px 4px;
  border-radius: 3px;
}

.section-title {
  font-weight: 600;
  font-size: 13px;
  margin-right: 8px;
}

.models-head {
  margin: 6px 0 8px;
  gap: 8px;
  flex-wrap: wrap;
}

.empty-models {
  padding: 10px 12px;
  border: 1px dashed var(--border);
  border-radius: 8px;
  margin-bottom: 8px;
  display: flex;
  align-items: center;
  gap: 6px;
}

.warn-icon {
  width: 14px;
  color: #e6a23c;
}

.model-row {
  display: flex;
  align-items: center;
  gap: 8px;
  margin-bottom: 8px;
  flex-wrap: wrap;
}

.model-id {
  width: 200px;
  flex: 0 1 200px;
}

.model-label {
  width: 140px;
  flex: 0 1 140px;
}

.cap {
  display: inline-flex;
  align-items: center;
  gap: 4px;
  white-space: nowrap;
}
</style>
