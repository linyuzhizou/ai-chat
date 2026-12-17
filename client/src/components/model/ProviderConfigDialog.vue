<script setup lang="ts">
import { computed, ref, watch } from 'vue'
import { ElMessage, ElMessageBox } from 'element-plus'
import { Sunny, Moon, Search, Plus, Delete, View } from '@element-plus/icons-vue'
import type { ProviderPublic, Settings, SttSettings, TtsSettings } from '@shared/types'
import { useChatStore } from '@/stores/chat'
import { api, errorMessage } from '@/utils/api'
import { theme, toggleTheme } from '@/theme'
import ProviderForm, { type ProviderFormValue } from './ProviderForm.vue'

type Tab = 'providers' | 'speech' | 'render'

const props = withDefaults(
  defineProps<{
    initialTab?: Tab
  }>(),
  { initialTab: 'providers' },
)

const open = defineModel<boolean>({ default: false })
const store = useChatStore()

const tab = ref<Tab>(props.initialTab)
watch(open, (v) => {
  if (v) {
    tab.value = props.initialTab
    editingId.value = ''
    resetForm()
    void store.loadProvidersAndSettings()
  }
})

// ───────────── 视觉模式（仅用于对比展示，核心在 CSS） ─────────────

// ───────────── Provider 列表 / 编辑 ─────────────
const editingId = ref('')
const form = ref<ProviderFormValue>(emptyForm())

function emptyForm(protocol: ProviderFormValue['protocol'] = 'openai'): ProviderFormValue {
  return {
    name: '',
    protocol,
    baseURL: protocol === 'anthropic' ? 'https://api.anthropic.com' : '',
    apiKey: '',
    models: [],
  }
}

const editing = computed<ProviderPublic | null>(() => store.providers.find(p => p.id === editingId.value) || null)
const isCreating = computed(() => !editingId.value)

const mockPreset = ref(false)
function applyMockPreset() {
  form.value = {
    name: 'Mock 网关',
    protocol: 'openai',
    baseURL: 'http://localhost:8787/v1',
    apiKey: 'test',
    models: [
      { id: 'mock-gpt', label: 'Mock GPT（含推理/联网）', capabilities: { vision: true, reasoning: true, webSearch: true } },
      { id: 'mock-reasoner', label: 'Mock Reasoner', capabilities: { vision: false, reasoning: true, webSearch: false } },
      { id: 'mock-fail-stream', label: '故障：流中错误', capabilities: { vision: false, reasoning: false, webSearch: false } },
      { id: 'mock-slow-first', label: '故障：首块前错误', capabilities: { vision: false, reasoning: false, webSearch: false } },
    ],
  }
  mockPreset.value = true
}
function applyAnthropicMockPreset() {
  form.value = {
    name: 'Mock Anthropic 网关',
    protocol: 'anthropic',
    baseURL: 'http://localhost:8787',
    apiKey: 'test',
    models: [
      { id: 'mock-claude', label: 'Mock Claude（含推理/联网）', capabilities: { vision: true, reasoning: true, webSearch: true } },
      { id: 'mock-fail-stream', label: '故障：流中错误', capabilities: { vision: false, reasoning: false, webSearch: false } },
    ],
  }
  mockPreset.value = true
}

function resetForm() {
  editingId.value = ''
  form.value = emptyForm()
  testResult.value = null
}

function startEdit(p: ProviderPublic) {
  editingId.value = p.id
  form.value = {
    name: p.name,
    protocol: p.protocol,
    baseURL: p.baseURL,
    apiKey: '', // 留空 = 保留原 Key
    models: p.models.map(m => ({ ...m, capabilities: { vision: !!m.capabilities.vision, reasoning: !!m.capabilities.reasoning, webSearch: !!m.capabilities.webSearch } })),
  }
  testResult.value = null
}

const saving = ref(false)
const testing = ref(false)
const testResult = ref<{ ok: boolean; latencyMs: number; models?: string[]; error?: string } | null>(null)

function validateForm(): string | null {
  const f = form.value
  if (!f.name.trim()) return '请填写名称'
  if (!f.baseURL.trim()) return '请填写网关路径'
  if (!/^https?:\/\//i.test(f.baseURL.trim())) return '网关路径必须以 http:// 或 https:// 开头'
  if (!isCreating.value && !f.apiKey && !editing.value?.hasKey) return '请填写 API Key'
  if (isCreating.value && !f.apiKey) return '请填写 API Key'
  const ids = f.models.map(m => m.id.trim())
  if (ids.some(id => !id)) return '模型名不能为空'
  if (new Set(ids).size !== ids.length) return '模型名不能重复'
  return null
}

async function save() {
  const err = validateForm()
  if (err) {
    ElMessage.error(err)
    return
  }
  saving.value = true
  try {
    const body = {
      ...form.value,
      models: form.value.models.map(m => ({
        id: m.id.trim(),
        label: (m.label || m.id).trim(),
        capabilities: m.capabilities,
        isDefault: m.isDefault,
      })),
    }
    let saved: ProviderPublic
    if (isCreating.value) {
      saved = await api.post<ProviderPublic>('/api/providers', body)
      ElMessage.success('已新增 Provider')
    } else {
      saved = await api.put<ProviderPublic>(`/api/providers/${editingId.value}`, body)
      ElMessage.success('已保存')
    }
    await store.loadProvidersAndSettings()
    // 保存后停留在该 provider 的编辑态，方便立即点"测试连接"
    startEdit(saved)
    mockPreset.value = false
  } catch (e) {
    ElMessage.error(`保存失败：${errorMessage(e)}`)
  } finally {
    saving.value = false
  }
}

async function testConnection(id?: string) {
  const target = id || editingId.value
  if (!target) {
    ElMessage.info('请先保存 Provider，再测试连接')
    return
  }
  testing.value = true
  testResult.value = null
  try {
    const res = await api.post<{ ok: boolean; latencyMs: number; models?: string[]; error?: string }>(`/api/providers/${target}/test`)
    testResult.value = res
  } catch (e) {
    testResult.value = { ok: false, latencyMs: 0, error: errorMessage(e) }
  } finally {
    testing.value = false
  }
}

async function removeProvider(p: ProviderPublic) {
  try {
    await ElMessageBox.confirm(`确定删除 Provider「${p.name}」？使用它的设置会被清理。`, '删除 Provider', {
      type: 'warning',
      confirmButtonText: '删除',
      cancelButtonText: '取消',
    })
  } catch {
    return
  }
  await api.del(`/api/providers/${p.id}`)
  ElMessage.success('已删除')
  await store.loadProvidersAndSettings()
  if (editingId.value === p.id) resetForm()
}


async function activateProvider(p: ProviderPublic) {
  await store.selectModel(p.id, p.models[0]?.id || '')
  ElMessage.success(`当前模型：${p.models[0]?.label || p.models[0]?.id || '未指定'}`)
}

// ───────────── 语音设置 ─────────────
const speech = ref<{ stt: SttSettings; tts: TtsSettings }>({
  stt: { providerId: '', model: 'whisper-1', language: 'zh' },
  tts: { providerId: '', model: 'tts-1', voice: 'alloy', autoRead: false },
})
watch(
  () => store.settings,
  (s) => {
    if (s) speech.value = { stt: { ...s.stt }, tts: { ...s.tts } }
  },
  { immediate: true },
)

const VOICES = ['alloy', 'ash', 'coral', 'echo', 'fable', 'nova', 'onyx', 'sage', 'shimmer']
const saveSpeech = ref(false)
async function saveSpeechSettings() {
  saveSpeech.value = true
  try {
    await store.saveSettings({ stt: speech.value.stt, tts: speech.value.tts })
    ElMessage.success('语音设置已保存')
  } finally {
    saveSpeech.value = false
  }
}

// ───────────── 渲染设置 ─────────────
async function setRenderMode(mode: 'raw' | 'smooth') {
  await store.saveSettings({ renderMode: mode })
}

const renderMode = computed(() => store.settings?.renderMode ?? 'smooth')
</script>

<template>
  <ElDialog v-model="open" title="模型与设置" width="860px" :close-on-click-modal="false" top="4vh" destroy-on-close>
    <ElTabs v-model="tab">
      <!-- ─────────── Provider ─────────── -->
      <ElTabPane label="模型 / Provider" name="providers">
        <div class="prov-row">
          <div
            v-for="p in store.providers"
            :key="p.id"
            class="prov-card"
            :class="{ active: p.id === store.settings?.activeProviderId, editing: p.id === editingId }"
          >
            <div class="prov-info">
              <div class="prov-name">
                <ElTag size="small" :type="p.protocol === 'anthropic' ? 'warning' : 'primary'" effect="plain">
                  {{ p.protocol === 'anthropic' ? 'Anthropic' : 'OpenAI' }}
                </ElTag>
                <span>{{ p.name }}</span>
                <ElTag v-if="p.id === store.settings?.activeProviderId" size="small" type="success" effect="light">当前</ElTag>
              </div>
              <div class="prov-url muted small mono">{{ p.baseURL }}</div>
              <div class="prov-meta muted small">
                Key: {{ p.hasKey ? p.keyHint : '未配置' }} · 模型 {{ p.models.length }} 个
                <template v-if="p.models.length">（{{ p.models.map(m => m.id).join('、') }}）</template>
              </div>
            </div>
            <div class="prov-actions">
              <ElButton size="small" type="primary" plain :disabled="p.id === store.settings?.activeProviderId" @click="activateProvider(p)">
                设为当前
              </ElButton>
              <ElButton size="small" @click="startEdit(p)">编辑</ElButton>
              <ElButton size="small" :loading="testing" @click="testConnection(p.id)">测试连接</ElButton>
              <ElButton size="small" type="danger" text @click="removeProvider(p)">删除</ElButton>
            </div>
          </div>
          <div v-if="!store.providers.length" class="prov-empty muted">
            还没有配置任何 Provider。可以先点下方「填充 Mock 网关示例」，配合 <code>pnpm mock</code> 零成本体验全部功能。
          </div>
        </div>

        <div class="mock-presets">
          <ElButton size="small" plain @click="applyMockPreset">填充 Mock 网关示例（OpenAI 兼容）</ElButton>
          <ElButton size="small" plain @click="applyAnthropicMockPreset">填充 Mock 网关示例（Anthropic 兼容）</ElButton>
        </div>

        <div class="editor">
          <div class="editor-head row">
            <span class="section-title">{{ isCreating ? '新增 Provider' : `编辑：${editing?.name}` }}</span>
            <ElButton v-if="!isCreating" size="small" text @click="resetForm">取消编辑 / 新增</ElButton>
          </div>
          <ProviderForm v-model="form" :editing="isCreating ? null : editing" />
          <div class="editor-actions row">
            <ElButton type="primary" :loading="saving" @click="save">{{ isCreating ? '新增 Provider' : '保存修改' }}</ElButton>
            <ElButton :loading="testing" :disabled="isCreating && !editingId" @click="testConnection()">
              {{ isCreating ? '保存后可测试连接' : '测试连接' }}
            </ElButton>
            <span v-if="testResult" class="test-result small" :class="testResult.ok ? 'ok' : 'fail'">
              <template v-if="testResult.ok">
                ✓ 连接成功 · {{ testResult.latencyMs }}ms
                <template v-if="testResult.models !== undefined"> · 网关返回 {{ testResult.models.length }} 个模型</template>
              </template>
              <template v-else>✗ {{ testResult.error }}（{{ testResult.latencyMs }}ms）</template>
            </span>
          </div>
          <div class="muted small note">
            安全提示：Key 明文保存在本地 SQLite（data/app.db），仅用于本机学习。接口返回只含掩码（如
            <code>sk-…abcd</code>）；编辑时留空不会清空原 Key；聊天请求全部由服务端代发，浏览器不接触 Key 与网关地址细节。
          </div>
        </div>
      </ElTabPane>

      <!-- ─────────── 语音 ─────────── -->
      <ElTabPane label="语音（STT / TTS）" name="speech">
        <ElForm label-position="top">
          <div class="section-title mb">语音输入（STT，OpenAI 兼容 /audio/transcriptions）</div>
          <div class="grid-3">
            <ElForm-item label="Provider（留空复用当前 Provider）">
              <ElSelect v-model="speech.stt.providerId" clearable placeholder="复用当前" style="width: 100%">
                <ElOption v-for="p in store.providers.filter(p => p.protocol === 'openai')" :key="p.id" :label="p.name" :value="p.id" />
              </ElSelect>
            </ElForm-item>
            <ElForm-item label="STT 模型">
              <ElInput v-model="speech.stt.model" placeholder="whisper-1" class="mono" />
            </ElForm-item>
            <ElForm-item label="语言（可选，ISO 639-1）">
              <ElInput v-model="speech.stt.language" placeholder="zh" />
            </ElForm-item>
          </div>

          <div class="section-title mb">语音播报（TTS，OpenAI 兼容 /audio/speech）</div>
          <div class="grid-3">
            <ElForm-item label="Provider（留空复用当前 Provider）">
              <ElSelect v-model="speech.tts.providerId" clearable placeholder="复用当前" style="width: 100%">
                <ElOption v-for="p in store.providers.filter(p => p.protocol === 'openai')" :key="p.id" :label="p.name" :value="p.id" />
              </ElSelect>
            </ElForm-item>
            <ElForm-item label="TTS 模型（留空则降级为浏览器朗读）">
              <ElInput v-model="speech.tts.model" placeholder="tts-1" class="mono" />
            </ElForm-item>
            <ElForm-item label="音色">
              <ElSelect v-model="speech.tts.voice" style="width: 100%" filterable allow-create>
                <ElOption v-for="v in VOICES" :key="v" :label="v" :value="v" />
              </ElSelect>
            </ElForm-item>
          </div>
          <ElForm-item>
            <label class="row gap-8">
              <ElSwitch v-model="speech.tts.autoRead" />
              <span>生成时自动朗读（边生成边按句播报；需用户手势开启，符合浏览器自动播放策略）</span>
            </label>
          </ElForm-item>
          <ElButton type="primary" :loading="saveSpeech" @click="saveSpeechSettings">保存语音设置</ElButton>
          <div class="muted small note">
            Mock 网关已实现 <code>/v1/audio/speech</code>（返回 WAV 音调）与 <code>/v1/audio/transcriptions</code>，可直接体验。
          </div>
        </ElForm>
      </ElTabPane>

      <!-- ─────────── 渲染 / 实验 ─────────── -->
      <ElTabPane label="渲染与实验" name="render">
        <div class="section-title mb">流式文本渲染模式（可切换对比）</div>
        <ElRadioGroup :model-value="renderMode" @change="(v: string | number | boolean | undefined) => setRenderMode(v as 'raw' | 'smooth')">
          <ElRadioButton value="smooth">平滑（smooth）</ElRadioButton>
          <ElRadioButton value="raw">原始（raw）</ElRadioButton>
        </ElRadioGroup>
        <ul class="tips small">
          <li><b>平滑</b>：字符队列 + requestAnimationFrame，速度随积压长度自适应——输出匀速、单帧合批，Markdown 不会被每个 token 触发重渲染。</li>
          <li><b>原始</b>：收到多少立刻写入状态（仍按帧合并），能更直观地看到上游 token 到达的"一顿一顿"；配合 mock 网关的节奏差异观察最明显。</li>
          <li>流式期间未闭合的代码块不高亮；闭合后或消息结束后再交给 shiki 高亮。</li>
        </ul>

        <div class="section-title mb">外观</div>
        <ElButton :icon="theme === 'dark' ? Sunny : Moon" @click="toggleTheme">
          {{ theme === 'dark' ? '切换到浅色' : '切换到深色' }}
        </ElButton>

        <div class="section-title mb mt">对比实验建议</div>
        <ul class="tips small">
          <li>切换 smooth / raw 发送同一条长问题，对比观感与帧率。</li>
          <li>选 <code>mock-fail-stream</code> 模型观察"流中错误"；选 <code>mock-slow-first</code> 观察"首字节前错误"；把 Key 改成 <code>bad</code> 观察 401 错误。</li>
          <li>生成过程中点击「停止」：浏览器中止 fetch → 服务端中止上游 → mock 网关日志打印 <code>客户端断开</code>。</li>
        </ul>
      </ElTabPane>
    </ElTabs>
  </ElDialog>
</template>

<style scoped>
.prov-row {
  display: flex;
  flex-direction: column;
  gap: 8px;
  margin-bottom: 10px;
}

.prov-card {
  display: flex;
  align-items: center;
  gap: 10px;
  padding: 10px 12px;
  border: 1px solid var(--border);
  border-radius: 8px;
  background: var(--panel);
}

.prov-card.active {
  border-color: #67c23a;
}

.prov-card.editing {
  box-shadow: 0 0 0 2px rgba(64, 158, 255, 0.25);
}

.prov-info {
  flex: 1;
  min-width: 0;
}

.prov-name {
  display: flex;
  align-items: center;
  gap: 6px;
  font-weight: 600;
  margin-bottom: 2px;
}

.prov-url {
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}

.prov-meta {
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}

.prov-actions {
  display: flex;
  gap: 6px;
  flex: 0 0 auto;
  flex-wrap: wrap;
  justify-content: flex-end;
}

.prov-actions :deep(.el-button + .el-button) {
  margin-left: 0;
}

.prov-empty {
  padding: 14px;
  border: 1px dashed var(--border);
  border-radius: 8px;
  text-align: center;
  line-height: 1.6;
}

.mock-presets {
  display: flex;
  gap: 8px;
  flex-wrap: wrap;
  margin-bottom: 14px;
}

.mock-presets :deep(.el-button + .el-button) {
  margin-left: 0;
}

.editor {
  border-top: 1px solid var(--border);
  padding-top: 12px;
}

.editor-head {
  justify-content: space-between;
  margin-bottom: 8px;
}

.section-title {
  font-weight: 600;
  font-size: 13px;
}

.mb {
  margin-bottom: 8px;
}

.mt {
  margin-top: 18px;
}

.editor-actions {
  gap: 10px;
  margin-top: 10px;
  flex-wrap: wrap;
}

.editor-actions :deep(.el-button + .el-button) {
  margin-left: 0;
}

.test-result.ok {
  color: #67c23a;
}

.test-result.fail {
  color: #f56c6c;
}

.note {
  margin-top: 10px;
  line-height: 1.6;
}

.note code,
.tips code,
.prov-empty code {
  font-family: var(--mono);
  background: var(--code-bg);
  padding: 1px 4px;
  border-radius: 3px;
}

.grid-3 {
  display: grid;
  grid-template-columns: repeat(3, 1fr);
  gap: 12px;
}

.tips {
  padding-left: 18px;
  line-height: 1.8;
  color: var(--text-2);
}

@media (max-width: 720px) {
  .grid-3 {
    grid-template-columns: 1fr;
  }
  .prov-card {
    flex-direction: column;
    align-items: stretch;
  }
}
</style>
