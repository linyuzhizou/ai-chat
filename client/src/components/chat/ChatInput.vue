<script setup lang="ts">
import { computed, nextTick, onMounted, ref, watch } from 'vue'
import { ElButton, ElMessage, ElTooltip, ElSwitch } from 'element-plus'
import {
  Promotion,
  Paperclip,
  Picture,
  VideoPause,
  VideoPlay,
  Close,
  Plus,
} from '@element-plus/icons-vue'
import type { Attachment, FileAttachment } from '@shared/types'
import { useChatStore } from '@/stores/chat'
import { useChatStream } from '@/composables/useChatStream'
import { MAX_IMAGES, processImageFile } from '@/utils/image'
import { useTtsQueue } from '@/composables/useTts'
import { api, errorMessage } from '@/utils/api'
import AttachmentBar from '@/components/chat/AttachmentBar.vue'
import VoiceRecorder from '@/components/chat/VoiceRecorder.vue'

const store = useChatStore()
const chat = useChatStream()
const tts = useTtsQueue()

const text = ref('')
const attachments = ref<Attachment[]>([])
const parsing = ref(false)
const dragging = ref(false)
const textareaRef = ref<HTMLTextAreaElement | null>(null)
const imageInput = ref<HTMLInputElement | null>(null)
const fileInput = ref<HTMLInputElement | null>(null)
const sending = ref(false)

const isStreaming = computed(() => store.status === 'streaming')
const canSend = computed(() => (text.value.trim().length > 0 || attachments.value.length > 0) && !isStreaming.value)
const imageCount = computed(() => attachments.value.filter(a => a.kind === 'image').length)
const activeModelCaps = computed(() => store.activeModel?.capabilities ?? { vision: false, reasoning: false, webSearch: false })
const webSearchSupported = computed(() => Boolean(store.activeModel?.capabilities?.webSearch))
const webSearchOn = computed(() => Boolean(store.settings?.webSearch))
const autoRead = computed(() => Boolean(store.settings?.tts.autoRead))

// ───────── 自动增高 textarea ─────────
function autoResize() {
  const el = textareaRef.value
  if (!el) return
  el.style.height = 'auto'
  el.style.height = `${Math.min(el.scrollHeight, 220)}px`
}
watch(text, () => nextTick(autoResize))

// ───────── 图片 ─────────
async function addImageFiles(files: File[]) {
  const room = MAX_IMAGES - imageCount.value
  if (room <= 0) {
    ElMessage.warning(`最多 ${MAX_IMAGES} 张图片`)
    return
  }
  for (const file of files.slice(0, room)) {
    try {
      attachments.value.push(await processImageFile(file))
    } catch (e) {
      ElMessage.error((e as Error).message)
    }
  }
  if (files.length > room) ElMessage.warning(`最多 ${MAX_IMAGES} 张图片，多余的已忽略`)
}

function onPickImage(e: Event) {
  const input = e.target as HTMLInputElement
  if (input.files?.length) void addImageFiles(Array.from(input.files))
  input.value = ''
}

function onPaste(e: ClipboardEvent) {
  const items = e.clipboardData?.items
  if (!items) return
  const files: File[] = []
  for (const it of Array.from(items)) {
    if (it.kind === 'file' && it.type.startsWith('image/')) {
      const f = it.getAsFile()
      if (f) files.push(f)
    }
  }
  if (files.length) {
    e.preventDefault()
    void addImageFiles(files)
  }
}

// ───────── 文档 ─────────
async function addDocumentFiles(files: File[]) {
  for (const file of files) {
    if (file.size > 10 * 1024 * 1024) {
      ElMessage.error(`文件过大（>10MB）：${file.name}`)
      continue
    }
    parsing.value = true
    try {
      const form = new FormData()
      form.append('file', file)
      const res = await api.postForm<{ name: string; text: string; pages?: number; truncated?: boolean }>('/api/files/parse', form)
      const att: FileAttachment = {
        kind: 'file',
        name: res.name,
        text: res.text,
        pages: res.pages,
        truncated: res.truncated,
      }
      attachments.value.push(att)
      if (res.truncated) ElMessage.warning(`「${res.name}」内容过长，已截断`)
      if (!res.text) ElMessage.warning(`「${res.name}」未解析出文本`)
    } catch (e) {
      ElMessage.error(errorMessage(e, `解析失败：${file.name}`))
    } finally {
      parsing.value = false
    }
  }
}

function onPickFile(e: Event) {
  const input = e.target as HTMLInputElement
  if (input.files?.length) void addDocumentFiles(Array.from(input.files))
  input.value = ''
}

function onDrop(e: DragEvent) {
  dragging.value = false
  const files = e.dataTransfer?.files
  if (!files?.length) return
  const imgs: File[] = []
  const docs: File[] = []
  for (const f of Array.from(files)) {
    if (f.type.startsWith('image/')) imgs.push(f)
    else docs.push(f)
  }
  if (imgs.length) void addImageFiles(imgs)
  if (docs.length) void addDocumentFiles(docs)
}

function onDragOver(e: DragEvent) {
  if (e.dataTransfer?.types?.includes('Files')) {
    e.preventDefault()
    dragging.value = true
  }
}

function onDragLeave(e: DragEvent) {
  // 只在离开整个拖放区域时取消高亮
  const related = e.relatedTarget as Node | null
  if (related && (e.currentTarget as HTMLElement).contains(related)) return
  dragging.value = false
}

function removeAttachment(i: number) {
  attachments.value.splice(i, 1)
}

// ───────── 语音输入回调 ─────────
function onTranscribed(t: string) {
  text.value = text.value ? `${text.value}${text.value.endsWith(' ') ? '' : ' '}${t}` : t
  nextTick(() => {
    autoResize()
    textareaRef.value?.focus()
  })
}

// ───────── 发送 / 停止 / 重新生成 ─────────
async function submit() {
  if (!canSend.value || sending.value) return
  if (imageCount.value > 0 && !activeModelCaps.value.vision) {
    ElMessage.warning('当前模型未标记视觉能力：请在「模型」设置里开启该模型的「视觉」，或移除图片')
    return
  }
  if (webSearchOn.value && !webSearchSupported.value) {
    ElMessage.warning('当前模型未开启联网搜索能力：请在「模型」设置里打开「联网」，或关闭联网搜索开关')
    return
  }
  const t = text.value
  const atts = attachments.value.slice()
  text.value = ''
  attachments.value = []
  nextTick(autoResize)
  sending.value = true
  try {
    await chat.send(t, atts)
  } catch (e) {
    ElMessage.error((e as Error).message)
  } finally {
    sending.value = false
  }
}

function stop() {
  chat.stop()
}

async function regenerate() {
  try {
    await chat.regenerate()
  } catch (e) {
    ElMessage.error((e as Error).message)
  }
}

/** 键盘：Enter 发送；Shift+Enter 换行；IME 组合态按 Enter 不发送 */
function onKeydown(e: KeyboardEvent) {
  if (e.key !== 'Enter') return
  if (e.isComposing || e.keyCode === 229) return // 中文输入法选词中
  if (e.shiftKey) return
  e.preventDefault()
  if (isStreaming.value) return
  void submit()
}

function toggleWebSearch() {
  // 模型未开启「联网」能力时不允许打开（服务端也会校验）
  if (!webSearchSupported.value && !webSearchOn.value) {
    ElMessage.warning('当前模型未开启联网搜索能力：请在「模型」设置里编辑该模型并打开「联网」')
    return
  }
  void store.saveSettings({ webSearch: !webSearchOn.value })
}

function toggleAutoRead() {
  void store.saveSettings({ tts: { ...(store.settings?.tts ?? { providerId: '', model: '', voice: 'alloy', autoRead: false }), autoRead: !autoRead.value } })
}

function toggleSpeak() {
  if (tts.state.value !== 'idle') tts.stop()
  else void submit()
}

// 新会话时聚焦
onMounted(() => textareaRef.value?.focus())
watch(
  () => store.conversationId,
  () => nextTick(() => textareaRef.value?.focus()),
)
</script>

<template>
  <div class="composer-wrap">
    <div
      class="composer"
      :class="{ dragging, disabled: isStreaming }"
      @paste="onPaste"
      @drop="onDrop"
      @dragover="onDragOver"
      @dragleave="onDragLeave"
    >
      <div v-if="dragging" class="drop-mask">松开以添加图片或文档（PDF / DOCX / TXT / MD / CSV）</div>

      <AttachmentBar :attachments="attachments" :parsing="parsing" @remove="removeAttachment" />

      <textarea
        ref="textareaRef"
        v-model="text"
        class="composer-input"
        rows="2"
        :placeholder="isStreaming ? '正在生成中…点击停止可中断' : '输入消息，Enter 发送 · Shift+Enter 换行 · 可粘贴/拖拽图片与文档'"
        :disabled="isStreaming"
        @keydown="onKeydown"
      />

      <div class="composer-toolbar">
        <div class="row gap-4">
          <ElTooltip content="添加图片（也可直接粘贴或拖入）" placement="top">
            <ElButton circle text :icon="Picture" :disabled="isStreaming" @click="imageInput?.click()" />
          </ElTooltip>
          <ElTooltip content="添加文档：PDF / DOCX / TXT / MD / CSV（≤10MB）" placement="top">
            <ElButton circle text :icon="Paperclip" :disabled="isStreaming || parsing" @click="fileInput?.click()" />
          </ElTooltip>
          <VoiceRecorder @transcribed="onTranscribed" />
          <ElTooltip :content="webSearchSupported ? '联网搜索：开启后请求会携带联网参数（OpenAI: web_search_options / Anthropic: web_search 工具），回答附参考来源' : '当前模型未开启联网能力（在「模型」设置中编辑模型打开「联网」）'" placement="top">
            <label class="auto-read" :class="{ disabled: !webSearchSupported && !webSearchOn }">
              <ElSwitch :model-value="webSearchOn" size="small" :disabled="!webSearchSupported && !webSearchOn" @change="toggleWebSearch" />
              <span class="small" :class="webSearchOn ? 'web-on' : 'muted'">联网搜索</span>
            </label>
          </ElTooltip>
          <ElTooltip content="生成时自动朗读回答（按句合成播放，可随时停止）" placement="top">
            <label class="auto-read">
              <ElSwitch :model-value="autoRead" size="small" @change="toggleAutoRead" />
              <span class="small muted">自动朗读</span>
            </label>
          </ElTooltip>
          <ElButton v-if="isStreaming && tts.state.value !== 'idle'" circle text :icon="VideoPause" @click="tts.stop()" />
        </div>

        <div class="row gap-12">
          <span v-if="imageCount > 0 && !activeModelCaps.vision" class="small warn">当前模型未标记视觉能力</span>
          <ElTooltip v-if="!isStreaming" :disabled="canSend" content="请先输入内容或添加附件" placement="top">
            <ElButton type="primary" :icon="Promotion" :disabled="!canSend" :loading="sending" @click="submit">
              发送
            </ElButton>
          </ElTooltip>
          <ElButton v-else type="danger" :icon="VideoPause" @click="stop">停止</ElButton>
        </div>
      </div>

      <input ref="imageInput" type="file" accept="image/*" multiple hidden @change="onPickImage" />
      <input
        ref="fileInput"
        type="file"
        accept=".pdf,.docx,.txt,.md,.markdown,.csv,.json,.log"
        multiple
        hidden
        @change="onPickFile"
      />
    </div>
    <div class="composer-foot muted small">
      流式渲染：
      <b>{{ store.settings?.renderMode === 'raw' ? '原始（raw）' : '平滑（smooth）' }}</b>
      · 请求经服务端 <code>/api/chat</code> 代理到网关（Key 不经过浏览器）
    </div>
  </div>
</template>

<style scoped>
.composer-wrap {
  padding: 8px 20px 14px;
  border-top: 1px solid var(--border);
  background: var(--bg);
}

.composer {
  position: relative;
  max-width: 860px;
  margin: 0 auto;
  background: var(--panel);
  border: 1px solid var(--border);
  border-radius: 14px;
  padding: 10px 12px 8px;
  transition: border-color 0.15s, box-shadow 0.15s;
}

.composer:focus-within {
  border-color: var(--primary);
  box-shadow: 0 0 0 3px rgba(64, 158, 255, 0.12);
}

.composer.dragging {
  border-color: var(--primary);
  border-style: dashed;
}

.drop-mask {
  position: absolute;
  inset: 0;
  z-index: 5;
  display: flex;
  align-items: center;
  justify-content: center;
  background: rgba(64, 158, 255, 0.1);
  border-radius: 14px;
  color: var(--primary);
  font-weight: 500;
  pointer-events: none;
}

.composer-input {
  width: 100%;
  border: none;
  outline: none;
  resize: none;
  background: transparent;
  color: var(--text);
  font: inherit;
  font-size: 14.5px;
  line-height: 1.6;
  padding: 4px 2px;
  max-height: 220px;
}

.composer-input::placeholder {
  color: var(--text-3);
}

.composer-toolbar {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  margin-top: 4px;
  flex-wrap: wrap;
}

.gap-4 {
  gap: 4px;
}

.gap-4 :deep(.el-button + .el-button) {
  margin-left: 0;
}

.auto-read {
  display: inline-flex;
  align-items: center;
  gap: 4px;
  margin-left: 4px;
  cursor: pointer;
}

.warn {
  color: #e6a23c;
}

.web-on {
  color: var(--primary);
  font-weight: 500;
}

.auto-read.disabled {
  opacity: 0.6;
  cursor: not-allowed;
}

.composer-foot {
  max-width: 860px;
  margin: 8px auto 0;
  text-align: center;
}

.composer-foot code {
  font-family: var(--mono);
}

@media (max-width: 720px) {
  .composer-wrap {
    padding: 8px 10px 10px;
  }
}
</style>
