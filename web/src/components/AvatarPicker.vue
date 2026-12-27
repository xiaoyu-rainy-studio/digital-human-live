<script setup lang="ts">
import { computed, onBeforeUnmount, ref, watch } from 'vue'
import { imageIssue } from '../../../shared/call-input'
import { compressAvatarImage } from '../utils/media'

const props = defineProps<{ maxSize?: number }>()
const image = defineModel<string>({ default: '' })
const emit = defineEmits<{ busy: [value: boolean]; invalid: [value: boolean]; preview: [uri: string] }>()
const fileInput = ref<HTMLInputElement>()
const previewImage = ref<HTMLImageElement>()
const previewSrc = ref('')
const previewReady = ref(false)
const previewFailed = ref(false)
const processing = ref(false)
const fileError = ref('')
const uri = computed(() => image.value.trim())
const issue = computed(() => imageIssue(uri.value))
const embedded = computed(() => /^data:/i.test(uri.value))
const errorText = computed(() => fileError.value || issue.value ||
  (embedded.value && previewFailed.value ? '图片数据损坏或格式不受支持，请重新选择图片' : ''))
const busy = computed(() => processing.value || (embedded.value && !errorText.value && !previewReady.value))
let request = 0

// 切换联系人或清除图片时，丢弃之前仍在解码的文件。
function reset() {
  request++
  fileError.value = ''
  processing.value = false
}
watch(image, reset)

watch([uri, processing, fileError], ([value, loading, failed], _, onCleanup) => {
  previewSrc.value = ''
  previewReady.value = previewFailed.value = false
  emit('preview', '')
  if (!value || loading || failed || issue.value) return
  if (embedded.value) {
    previewSrc.value = value
    return
  }
  const timer = window.setTimeout(() => { previewSrc.value = value }, 350)
  onCleanup(() => window.clearTimeout(timer))
}, { immediate: true })

watch(busy, value => emit('busy', value), { immediate: true })
watch(errorText, value => emit('invalid', Boolean(value)), { immediate: true })
onBeforeUnmount(() => {
  request++
  emit('busy', false)
  emit('invalid', false)
  emit('preview', '')
})

function previewFinished(event: Event) {
  const img = previewImage.value
  if (!img || event.currentTarget !== img || previewSrc.value !== uri.value) return
  previewReady.value = event.type === 'load' && !!img.naturalWidth && !!img.naturalHeight
  previewFailed.value = !previewReady.value
  if (previewReady.value) emit('preview', previewSrc.value)
}

function pickImage(event: Event) {
  const input = event.target as HTMLInputElement
  const file = input.files?.[0]
  input.value = ''
  if (file) void loadFile(file)
}

function pasteImage(event: ClipboardEvent) {
  const file = Array.from(event.clipboardData?.files ?? []).find(item => item.type.startsWith('image/'))
    ?? Array.from(event.clipboardData?.items ?? []).find(item => item.kind === 'file' && item.type.startsWith('image/'))?.getAsFile()
  if (!file) return
  event.preventDefault()
  void loadFile(file)
}

async function loadFile(file: File) {
  const id = ++request
  fileError.value = ''
  processing.value = true
  try {
    const data = await compressAvatarImage(file, props.maxSize)
    if (id === request) image.value = data
  } catch (error) {
    if (id === request) fileError.value = error instanceof Error ? error.message : '图片处理失败'
  } finally {
    if (id === request) processing.value = false
  }
}
</script>

<template>
  <div class="avatar-picker" :aria-busy="busy" @paste="pasteImage">
    <button type="button" class="avatar-preview" aria-label="选择形象图片" @click="fileInput?.click()">
      <img v-if="previewSrc && !previewFailed" ref="previewImage" :key="previewSrc" :src="previewSrc"
        alt="形象预览" referrerpolicy="no-referrer" @load="previewFinished" @error="previewFinished" />
      <span v-else>{{ errorText || previewFailed ? '重新选择' : '上传' }}</span>
    </button>
    <input ref="fileInput" hidden type="file" accept="image/*" @change="pickImage" />
    <div class="card-main">
      <div v-if="embedded || processing" class="picked-image" role="status">
        {{ busy ? '正在处理图片…' : errorText ? '图片未载入' : '已载入形象图片' }}
      </div>
      <input
        v-else v-model.trim="image" class="input" aria-label="形象图片地址" :aria-invalid="!!errorText"
        placeholder="上传图片，或直接粘贴公网图片地址 https://…" spellcheck="false"
      />
      <div class="card-actions">
        <button type="button" class="btn small" @click="fileInput?.click()">
          {{ image || processing ? '更换图片' : '选择图片' }}
        </button>
        <button v-if="fileError && image" type="button" class="btn small ghost" @click="reset">保留原图</button>
        <button v-if="image || processing || fileError" type="button" class="btn small ghost" @click="reset(); image = ''">清除</button>
      </div>
      <div v-if="errorText" class="field-error" role="alert">{{ errorText }}</div>
      <div v-else-if="previewFailed" class="preview-warning" role="status">无法预览此地址。仍可使用，请确认通话服务能访问该图片。</div>
    </div>
  </div>
</template>

<style scoped>
.avatar-preview { padding: 0; cursor: pointer; }
.picked-image { line-height: 38px; color: var(--text-dim); font-size: 13px; }
.card-actions { margin-top: 8px; flex-wrap: wrap; }
.preview-warning { color: var(--warn); font-size: 12px; margin-top: 6px; }
</style>
