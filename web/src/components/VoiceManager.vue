<script setup lang="ts">
import { computed, onMounted, ref } from 'vue'
import type { useLiveSession } from '../composables/useLiveSession'
import { api } from '../api/client'
import { prepareVoiceCloneAudio, VOICE_CLONE_MAX_SECONDS, VOICE_CLONE_MIN_SECONDS } from '../utils/media'
import type { LiveVoiceOption } from '../types'

const props = defineProps<{
  live: ReturnType<typeof useLiveSession>
  cloneEnabled: boolean
  desktop: boolean
}>()

const live = computed(() => props.live)

const voiceId = ref('')
const referenceText = ref('')
const fileInput = ref<HTMLInputElement | null>(null)
const pickedFile = ref<File | null>(null)
const publicAudioUrl = ref('')
const preparedDuration = ref(0)
const busy = ref(false)
const statusText = ref('')
const errorText = ref('')

onMounted(() => {
  void live.value.loadVoiceOptions()
})

function pickFile(event: Event) {
  const input = event.target as HTMLInputElement
  const file = input.files?.[0] || null
  pickedFile.value = file
  preparedDuration.value = 0
  errorText.value = ''
  statusText.value = file ? `已选择：${file.name}` : ''
}

async function submitClone() {
  errorText.value = ''
  statusText.value = ''
  const id = voiceId.value.trim()
  if (!/^[A-Za-z0-9_]{1,64}$/.test(id)) {
    errorText.value = '声音 ID 需为 1 到 64 位，仅允许英文字母、数字和下划线'
    return
  }
  const source = pickedFile.value
  const audioUrl = publicAudioUrl.value.trim()
  if (props.desktop && !/^https?:\/\//i.test(audioUrl)) {
    errorText.value = '请输入上游可访问的公网音频链接'
    return
  }
  if (!props.desktop && !source) {
    errorText.value = '请选择参考音频（10~60 秒、清晰人声效果最佳）'
    return
  }
  busy.value = true
  try {
    let referenceUrl = audioUrl
    if (!props.desktop && source) {
      statusText.value = '正在转换音频为标准 WAV…'
      const prepared = await prepareVoiceCloneAudio(source)
      preparedDuration.value = Math.round(prepared.duration)
      statusText.value = '正在上传参考音频…'
      const uploaded = await api<{ url: string }>('/api/upload/audio', {
        method: 'POST',
        rawBody: await prepared.file.arrayBuffer(),
        contentType: prepared.file.type || 'audio/wav',
      })
      referenceUrl = uploaded.url
    }
    statusText.value = '正在提交音色克隆（约需 1~3 分钟）…'
    await live.value.cloneVoice({ audioUrl: referenceUrl, voice: id, text: referenceText.value.trim() || undefined })
    statusText.value = `克隆完成，已切换到音色「${id}」`
    pickedFile.value = null
    publicAudioUrl.value = ''
    referenceText.value = ''
  } catch (error: any) {
    errorText.value = error?.message || '音色克隆失败'
    statusText.value = ''
  } finally {
    busy.value = false
  }
}

function stateBadge(voice: LiveVoiceOption) {
  if (voice.state === 'processing') return { text: '克隆中', cls: 'warn' }
  if (voice.state === 'failed') return { text: '失败', cls: 'err' }
  if (voice.source === 'custom') return { text: '自定义', cls: 'accent' }
  if (voice.source === 'official') return { text: '官方', cls: 'ok' }
  return { text: voice.source || '上游', cls: '' }
}
</script>

<template>
  <div>
    <div v-if="!desktop && !cloneEnabled" class="notice">
      音色克隆未启用：上游需要公网拉取参考音频，请在服务端 <code>.env</code> 配置
      <code>PUBLIC_BASE_URL</code> 后重启。官方音色仍可直接使用。
    </div>

    <div class="card" style="margin-bottom: 16px">
      <div class="card-title" style="margin-bottom: 10px">克隆专属音色</div>
      <div class="field">
        <div class="field-label">声音 ID <span class="hint">英文/数字/下划线，克隆后用于选用</span></div>
        <input v-model="voiceId" class="input" placeholder="例：my_voice_01" />
      </div>
      <label v-if="desktop" class="field">
        <span class="field-label">参考音频公网链接</span>
        <input v-model="publicAudioUrl" class="input" type="url" placeholder="https://…/sample.wav" />
      </label>
      <div v-else class="field">
        <div class="field-label">
          参考音频
          <span class="hint">{{ VOICE_CLONE_MIN_SECONDS }}~{{ VOICE_CLONE_MAX_SECONDS }} 秒清晰人声</span>
        </div>
        <button class="btn block" :disabled="!cloneEnabled" @click="fileInput?.click()">
          {{ pickedFile ? `已选择：${pickedFile.name}` : '选择音频文件（自动转为 16k 单声道 WAV）' }}
        </button>
        <input ref="fileInput" type="file" accept="audio/*,.wav,.mp3,.m4a,.aac,.ogg,.flac,.amr,.3gp" style="display: none" @change="pickFile" />
      </div>
      <div class="field">
        <div class="field-label">参考文本 <span class="hint">可选，音频里说的话</span></div>
        <textarea v-model="referenceText" class="textarea" rows="2" placeholder="例：大家好，欢迎来到我的直播间。" />
      </div>
      <button class="btn primary block" :disabled="busy || (!desktop && !cloneEnabled)" @click="submitClone">
        {{ busy ? '处理中…' : '开始克隆' }}
      </button>
      <div v-if="statusText" style="color: var(--accent); font-size: 12.5px; margin-top: 8px">{{ statusText }}</div>
      <div v-if="errorText" style="color: var(--danger); font-size: 12.5px; margin-top: 8px">{{ errorText }}</div>
    </div>

    <div class="field-label" style="margin-bottom: 8px">音色列表（{{ live.voiceOptions.value.length }}）</div>
    <div class="list">
      <div v-for="voice in live.voiceOptions.value" :key="voice.id" class="card">
        <div class="card-row">
          <div class="card-main">
            <div class="card-title">
              {{ voice.name }}
              <span class="badge" :class="stateBadge(voice).cls">{{ stateBadge(voice).text }}</span>
            </div>
            <div class="card-sub">
              {{ voice.id }}<template v-if="voice.description"> · {{ voice.description }}</template>
            </div>
            <div v-if="voice.cloneError" style="color: var(--danger); font-size: 12px; margin-top: 4px">{{ voice.cloneError }}</div>
          </div>
          <div class="card-actions">
            <button
              class="btn small"
              :class="{ primary: live.form.voice === voice.id }"
              :disabled="voice.state === 'processing' || voice.state === 'failed'"
              @click="live.form.voice = voice.id"
            >
              {{ live.form.voice === voice.id ? '使用中' : '使用' }}
            </button>
          </div>
        </div>
      </div>
      <div v-if="!live.voiceOptions.value.length" class="empty">音色目录加载中…</div>
    </div>
  </div>
</template>
