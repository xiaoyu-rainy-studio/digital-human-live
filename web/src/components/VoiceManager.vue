<script setup lang="ts">
import { computed, onBeforeUnmount, ref, shallowRef, watch } from 'vue'
import type { useLiveSession } from '../composables/useLiveSession'
import { liveApi } from '../api/live'
import { prepareVoiceCloneAudio, VOICE_CLONE_MAX_SECONDS, VOICE_CLONE_MIN_SECONDS } from '../utils/media'
import { isVoiceUnavailable } from '../utils/voice'
import type { LiveVoiceOption } from '../types'

const props = defineProps<{
  live: ReturnType<typeof useLiveSession>
  active: boolean
  cloneEnabled: boolean
  providerConfigured: boolean
}>()

const live = computed(() => props.live)

const voiceId = ref('')
const referenceText = ref('')
const fileInput = ref<HTMLInputElement | null>(null)
const pickedFile = ref<File | null>(null)
const uploadedUrl = ref('')
const waitingId = ref('')
const busy = ref(false)
const statusText = ref('')
const errorText = ref('')

const desktop = Boolean(window.digitalHumanDesktop)
const matchingVoice = computed(() => {
  const id = voiceId.value.trim().toLowerCase()
  return live.value.voiceOptions.value.find(voice => voice.id.toLowerCase() === id)
})
const retryUnconfirmed = computed(() => {
  const voice = matchingVoice.value
  return voice?.state === 'unknown' && voice.retryUnconfirmed === true && voice.id === voiceId.value.trim()
})
const pendingNotice = computed(() => {
  if (matchingVoice.value?.state === 'processing') return '音色仍在克隆中，请稍后刷新列表。'
  if (matchingVoice.value?.state === 'unknown' && !retryUnconfirmed.value) return '克隆结果待确认，请刷新列表并核对上游记录。'
  return ''
})

type Preview = File | LiveVoiceOption
const playing = shallowRef<Preview>()
const previewError = shallowRef<Preview>()
let player: HTMLAudioElement | undefined

function demoUrl(voice: LiveVoiceOption) {
  if (!voice.demoAudio || isVoiceUnavailable(voice)) return
  try {
    const url = new URL(voice.demoAudio)
    if (url.protocol === 'https:' && !url.username && !url.password) return url.href
  } catch { /* 不展示无效的试听地址。 */ }
}

function stopPreview() {
  playing.value = previewError.value = undefined
  if (!player) return
  player.onended = player.onerror = null
  player.pause()
  if (player.src.startsWith('blob:')) URL.revokeObjectURL(player.src)
  player.removeAttribute('src')
  player.load()
  player = undefined
}

function togglePreview(source: Preview) {
  const same = playing.value === source
  stopPreview()
  if (same || !props.active || live.value.inCall.value) return
  // 仅点击时才请求样音，选择的本地录音使用临时地址。
  const url = source instanceof File ? URL.createObjectURL(source) : demoUrl(source)
  if (!url) return
  const audio = new Audio()
  player = audio
  playing.value = source
  const fail = () => {
    if (player !== audio) return
    stopPreview()
    previewError.value = source
  }
  audio.onended = stopPreview
  audio.onerror = fail
  audio.src = url
  void audio.play().catch(fail)
}

watch([() => props.active, () => props.live.form.voice, props.live.inCall, props.live.voiceOptions], stopPreview)
onBeforeUnmount(stopPreview)

function completeClone(id: string) {
  waitingId.value = ''
  statusText.value = live.value.form.voice === id ? `已克隆并选用「${id}」` : `音色「${id}」已克隆，可在列表中选用`
  errorText.value = ''
  voiceId.value = ''
  pickedFile.value = null
  uploadedUrl.value = ''
  referenceText.value = ''
}

// 异步克隆稍后才完成。已改过的表单和当前联系人不应被目录刷新影响。
watch([voiceId, pickedFile, referenceText], () => { waitingId.value = '' })
watch([matchingVoice, busy], ([voice, submitting]) => {
  if (!submitting && waitingId.value && voice?.id === waitingId.value && !isVoiceUnavailable(voice)) completeClone(voice.id)
})

function pickFile(event: Event) {
  const input = event.target as HTMLInputElement
  const file = input.files?.[0]
  input.value = ''
  if (!file || busy.value) return
  stopPreview()
  pickedFile.value = file
  uploadedUrl.value = ''
  errorText.value = ''
  statusText.value = ''
}

async function submitClone() {
  if (busy.value || !props.providerConfigured || !props.cloneEnabled || live.value.voiceLoading.value) return
  errorText.value = ''
  statusText.value = ''
  const id = voiceId.value.trim()
  if (!/^[A-Za-z0-9_]{1,64}$/.test(id)) {
    errorText.value = '声音 ID 需为 1 到 64 位，仅允许英文字母、数字和下划线'
    return
  }
  const existing = matchingVoice.value
  const retry = retryUnconfirmed.value
  if (pendingNotice.value) return
  if (existing && (existing.source === 'official' || existing.id !== id || (existing.state !== 'failed' && !retry))) {
    errorText.value = '这个声音 ID 已被使用，请换一个再试'
    return
  }
  const file = pickedFile.value
  if (!file) {
    errorText.value = '请选择一段清晰的人声录音'
    return
  }
  if (retry && !window.confirm('上次克隆的结果尚未确认，重复提交可能再次计费。确认你已核对上游记录，仍要重新提交吗？')) return
  const text = referenceText.value.trim() || undefined
  const { voice, contactId } = live.value.form
  stopPreview()
  busy.value = true
  try {
    if (!uploadedUrl.value) {
      statusText.value = '正在检查参考音频…'
      const prepared = await prepareVoiceCloneAudio(file, () => { statusText.value = '正在转换为 WAV…' })
      statusText.value = `正在上传 ${prepared.duration.toFixed(1)} 秒的录音…`
      const buffer = await prepared.file.arrayBuffer()
      uploadedUrl.value = (await liveApi.uploadAudio(buffer, prepared.file.type || 'audio/wav')).url
    }
    statusText.value = '正在提交音色克隆（约需 1~3 分钟）…'
    waitingId.value = ''
    await live.value.cloneVoice({ audioUrl: uploadedUrl.value, voice: id, text, ...(retry ? { retryUnconfirmed: true } : {}) })
    const result = matchingVoice.value
    if (!result || result.id !== id || isVoiceUnavailable(result)) {
      if (result?.state === 'processing' || result?.state === 'unknown') waitingId.value = id
      statusText.value = ''
      if (!pendingNotice.value) errorText.value = result?.cloneError || '音色暂不可用，请刷新列表核对克隆结果。'
      return
    }
    // 转换、上传或克隆期间可能已经切换联系人或选用了另一种音色。
    if (!live.value.inCall.value && voice === live.value.form.voice && contactId === live.value.form.contactId) {
      live.value.form.voice = id
    }
    completeClone(id)
  } catch (error: any) {
    errorText.value = error?.message || '音色克隆失败'
    statusText.value = ''
  } finally {
    busy.value = false
  }
}

function stateBadge(voice: LiveVoiceOption) {
  if (voice.state === 'processing') return { text: '克隆中', cls: 'warn' }
  if (voice.state === 'unknown') return { text: '结果待确认', cls: 'warn' }
  if (voice.state === 'failed') return { text: '失败', cls: 'err' }
  if (voice.source === 'custom') return { text: '自定义', cls: 'accent' }
  if (voice.source === 'official') return { text: '官方', cls: 'ok' }
  return { text: voice.source || '上游', cls: '' }
}
</script>

<template>
  <div>
    <div v-if="!providerConfigured" class="notice">
      请先按「通话」页的提示配置上游服务，再克隆音色。
    </div>
    <div v-else-if="!cloneEnabled" class="notice">
      可直接选用已有音色。如需克隆，请在 <code>.env</code> 配置
      <code>{{ desktop ? 'DHL_AUDIO_UPLOAD_URL' : 'PUBLIC_BASE_URL' }}</code> 后重启。
    </div>

    <div v-else class="card" style="margin-bottom: 16px">
      <div class="card-title" style="margin-bottom: 10px">克隆专属音色</div>
      <div class="field">
        <div class="field-label"><label for="voice-id">声音 ID</label> <span class="hint">英文、数字或下划线，最多 64 位</span></div>
        <input id="voice-id" v-model="voiceId" :disabled="busy" class="input" placeholder="例：my_voice_01" @input="errorText = ''; statusText = ''" />
      </div>
      <div class="field">
        <div class="field-label">
          参考音频
          <span class="hint">{{ VOICE_CLONE_MIN_SECONDS }}~{{ VOICE_CLONE_MAX_SECONDS }} 秒清晰人声</span>
        </div>
        <div class="card-row">
          <button class="btn file-choice" :disabled="busy" :title="pickedFile?.name" @click="fileInput?.click()">
            {{ pickedFile ? pickedFile.name : '选择参考音频' }}
          </button>
          <button v-if="pickedFile" class="btn small" :disabled="busy || live.inCall.value" @click="togglePreview(pickedFile)">
            {{ playing === pickedFile ? '停止' : '试听录音' }}
          </button>
        </div>
        <input ref="fileInput" type="file" :disabled="busy" accept="audio/*,.wav,.mp3,.m4a,.aac,.ogg,.flac,.amr,.3gp" style="display: none" @change="pickFile" />
        <div v-if="previewError === pickedFile" class="field-error" role="alert">无法试听这段录音，请检查文件格式。</div>
        <p v-if="uploadedUrl" class="voice-note">录音已上传，再次提交会沿用原地址。地址失效时，请重新选择文件。</p>
        <p v-else class="voice-note">试听录音仅在本机进行。开始克隆后会上传录音，供上游服务通过公网地址读取。</p>
      </div>
      <div class="field">
        <div class="field-label"><label for="voice-text">参考文本</label> <span class="hint">可选，音频里说的话</span></div>
        <textarea id="voice-text" v-model="referenceText" :disabled="busy" class="textarea" rows="2" maxlength="4096" placeholder="例：大家好，欢迎来到我的直播间。" />
      </div>
      <button class="btn primary block" :disabled="busy || live.voiceLoading.value || !!pendingNotice" @click="submitClone">
        {{ busy ? '处理中…' : live.voiceLoading.value ? '正在加载音色…' : retryUnconfirmed ? '重新提交克隆' : '开始克隆' }}
      </button>
      <div v-if="!busy && pendingNotice" class="voice-note" role="status">{{ pendingNotice }}</div>
      <div v-if="statusText" role="status" style="color: var(--accent); font-size: 12.5px; margin-top: 8px">{{ statusText }}</div>
      <div v-if="errorText && !pendingNotice" role="alert" class="field-error">{{ errorText }}</div>
    </div>

    <div class="field-label" style="margin-bottom: 8px">
      音色列表（{{ live.voiceOptions.value.length }}）
      <button class="btn small ghost" :disabled="live.voiceLoading.value || busy" @click="live.loadVoiceOptions(true)">
        {{ live.voiceLoading.value ? '刷新中…' : '刷新' }}
      </button>
    </div>
    <div v-if="live.voiceCatalogError.value" role="status" class="notice">{{ live.voiceCatalogError.value }}</div>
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
          </div>
          <div class="card-actions">
            <button v-if="demoUrl(voice)" class="btn small ghost" :disabled="live.inCall.value"
              :aria-label="(playing === voice ? '停止试听 ' : '试听 ') + voice.name" @click="togglePreview(voice)">
              {{ playing === voice ? '停止' : '试听' }}
            </button>
            <button
              class="btn small"
              :class="{ primary: live.form.voice === voice.id }"
              :disabled="live.inCall.value || isVoiceUnavailable(voice)"
              @click="live.form.voice = voice.id"
            >
              {{ live.form.voice === voice.id ? '使用中' : '使用' }}
            </button>
          </div>
        </div>
        <div v-if="previewError === voice" class="field-error" role="alert">样音暂时无法播放，请刷新列表或稍后再试。</div>
        <div v-if="voice.cloneError" class="field-error">{{ voice.cloneError }}</div>
        <div v-else-if="voice.state === 'unknown'" class="voice-note">请刷新列表核对结果，避免重复提交。</div>
      </div>
      <div v-if="!live.voiceOptions.value.length" class="empty">{{ live.voiceLoading.value ? '音色目录加载中…' : '暂无音色' }}</div>
    </div>
  </div>
</template>

<style scoped>
.file-choice { flex: 1; min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.voice-note { color: var(--text-dim); font-size: 12px; line-height: 1.6; margin: 6px 0 0; }
</style>
